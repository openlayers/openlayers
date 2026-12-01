/**
 * @module ol/render/webgpu/geometryBuffers
 */
import {clipFlatLineStrings} from '../../geom/flat/clip.js';
import {douglasPeucker, quantize} from '../../geom/flat/simplify.js';
import {compareDraw} from './drawOrder.js';
import {LOCAL_EXTENT} from './localGrid.js';
import {NumberSink} from './numberSink.js';
import {
  clipPolygonRings,
  densifyPolygonRings,
  projectFlatCoordinates,
  tessellatePolygon,
} from './tessellate.js';
import {warpGridSampler} from './warpGrid.js';

const INT16_MIN = -32768;
const INT16_MAX = 32767;

/**
 * @typedef {Object} LocalGrid
 * @property {number} originX Grid origin x in map units.
 * @property {number} originY Grid origin y in map units.
 * @property {number} scaleX Map units per grid step in x.
 * @property {number} scaleY Map units per grid step in y.
 */

/**
 * Each axis gets its own step, so a batch that is wide and short keeps full
 * precision on both. A polar view is the extreme case: it sees every meridian
 * but only a narrow band of latitude, and a square grid would quantize that
 * latitude to kilometres.
 *
 * Stroke normals are unaffected, because they are stored as separate float32
 * attributes in map units and are never quantized.
 *
 * @param {import("../../extent.js").Extent} extent Extent the batch covers.
 * @return {LocalGrid} Grid.
 */
export function createLocalGrid(extent) {
  const width = extent[2] - extent[0];
  const height = extent[3] - extent[1];
  return {
    originX: extent[0],
    originY: extent[1],
    scaleX: width > 0 ? width / LOCAL_EXTENT : 1,
    scaleY: height > 0 ? height / LOCAL_EXTENT : 1,
  };
}

/**
 * @param {number} value Map coordinate.
 * @param {number} origin Grid origin.
 * @param {number} scale Map units per step.
 * @return {number} Grid coordinate, clamped to the int16 range.
 */
function toLocal(value, origin, scale) {
  const local = Math.round((value - origin) / scale);
  return local < INT16_MIN ? INT16_MIN : local > INT16_MAX ? INT16_MAX : local;
}

/**
 * @param {import("../../extent.js").Extent} extent Extent.
 * @return {number} Epsilon for clip-edge tests.
 */
function clipEdgeEpsilon(extent) {
  return Math.max(extent[2] - extent[0], extent[3] - extent[1]) * 1e-6;
}

/**
 * True when both endpoints lie on the same side of `extent` (an MVT clip edge).
 *
 * @param {number} x1 Start x.
 * @param {number} y1 Start y.
 * @param {number} x2 End x.
 * @param {number} y2 End y.
 * @param {import("../../extent.js").Extent} extent Clip extent.
 * @param {number} eps Distance tolerance.
 * @return {boolean} Segment is a clip edge.
 */
function segmentOnClipEdge(x1, y1, x2, y2, extent, eps) {
  return (
    (Math.abs(x1 - extent[0]) <= eps && Math.abs(x2 - extent[0]) <= eps) ||
    (Math.abs(x1 - extent[2]) <= eps && Math.abs(x2 - extent[2]) <= eps) ||
    (Math.abs(y1 - extent[1]) <= eps && Math.abs(y2 - extent[1]) <= eps) ||
    (Math.abs(y1 - extent[3]) <= eps && Math.abs(y2 - extent[3]) <= eps)
  );
}

/**
 * Reused by `simplifyJob()`, so a job that loses no vertices allocates nothing.
 * @type {Array<number>}
 */
const tmpCoords = [];

/**
 * Length above which `tmpCoords` is released after a request, so one very
 * long geometry does not keep it large.
 * @type {number}
 */
const MAX_TMP_COORDS_LENGTH = 65536;

/**
 * One polygon or line to turn into triangles.
 *
 * @typedef {Object} GeometryJob
 * @property {'fill'|'stroke'} kind What to emit.
 * @property {number} start First vertex in the shared coordinate array.
 * @property {number} count Vertex count.
 * @property {Array<number>} [holes] Ring starts relative to `start`, for fills.
 * @property {number} styleIndex Index into the style table.
 * @property {number} [width] Stroke width in pixels.
 * @property {CanvasLineCap} [lineCap] Stroke cap.
 * @property {CanvasLineJoin} [lineJoin] Stroke join.
 * @property {number} [miterLimit] Stroke miter limit.
 * @property {number} [offset] Stroke offset in pixels, positive to the right.
 * @property {boolean} [closed] Whether the stroke is a closed ring.
 * @property {boolean} [fringe] Fade the fill's outline. Set when the style has
 *     no stroke, which would otherwise cover the aliased edge.
 * @property {boolean} [skipClipEdges] Drop segments lying on the clip extent.
 * @property {number} [zIndex] Style z-index.
 * @property {number} [classRank] Canvas class order.
 * @property {number} [sequence] Render sequence.
 * @property {number} [featureRef] Feature ref.
 */

/**
 * @typedef {Object} GeometryRequest
 * @property {Array<GeometryJob>} jobs Jobs.
 * @property {Float64Array} coordinates Shared x/y pairs in map units.
 * @property {Float32Array} styles Styles, `STYLE_STRIDE` floats each (see `buffers.js`).
 * @property {import("../../extent.js").Extent} gridExtent Extent the local grid covers.
 * @property {import("../../extent.js").Extent} [clipExtent] Clip extent.
 * @property {number} [maxSegmentLength] Densify source segments.
 * @property {number} [maxSpanX] Maximum source segment span in x.
 * @property {number} [maxTargetEdge] Maximum target edge before cut filtering.
 * @property {number} [worldWidth] Source world width, for wrapping into the grid.
 * @property {import("./warpGrid.js").WarpGrid} [warpGrid] Sampled projection the GPU will warp with.
 * @property {import("../../extent.js").Extent} [warpExtent] Source extent `warpGrid` covers.
 * @property {number} [maxTargetError] Target distance a straight triangle edge may stray by.
 * @property {number} [squaredTolerance] Simplify geometries to this squared
 *     tolerance in map units, as Canvas does.
 * @property {number} [offsetResolution] View units per pixel, for removing
 *     the loops of offset lines, as Canvas does.
 * @property {function(import("../../coordinate.js").Coordinate): (import("../../coordinate.js").Coordinate|null)} [projectToTarget]
 *     Source to target transform. Main thread only; not transferable.
 */

/**
 * @typedef {Object} GeometryBuffers
 * @property {Int16Array} fillPositions Fill positions in grid units.
 * @property {Uint32Array} fillStyles Style index per fill vertex.
 * @property {Uint32Array} fillIndices Fill indices.
 * @property {Float32Array} fillExtrusions Outward offset, in map units, and
 *     coverage, per fill vertex. The offset is one pixel long on a fill's
 *     outer fringe and zero everywhere else; coverage is 1 on the fill and 0
 *     at the fringe's outer edge. Empty when no fill has a fringe, as a fill
 *     without one would only repeat a zero offset and full coverage.
 * @property {Int16Array} strokePositions Stroke positions in grid units.
 * @property {Float32Array} strokeAttributes Extrusion x, extrusion y, width,
 *     distance along the line in drawn map units, and cap end, per stroke
 *     vertex. The sign of the width tells the side of the line the vertex is
 *     on, so the shader can fade out the edges. Cap end is 0 on the body, ±1
 *     on a square cap's outer edge, and ±2 on a butt cap's.
 * @property {Float32Array} strokeOffsets Shift of the line, in pixels along
 *     source map directions, per stroke vertex: the offset times the
 *     segment's left normal, or times the miter at a join. Followed by the
 *     length, in pixels, the offset line gained up to the vertex, for dashes.
 *     Empty when no stroke has an offset.
 * @property {Uint32Array} strokeStyles Style index per stroke vertex.
 * @property {Uint32Array} strokeIndices Stroke indices.
 * @property {Float32Array} styles Styles, `STYLE_STRIDE` floats each (see `buffers.js`).
 * @property {LocalGrid} grid Grid the positions are expressed in.
 * @property {Array<import("./drawOrder.js").DrawCommand>} ranges Index ranges in draw order.
 */

/**
 * Whole worlds to add to an x coordinate so it lands in the world copy
 * nearest the grid. A view straddling the antimeridian gets a grid that runs
 * past the edge of the world, and geometry on the far side has to move in, as
 * do the symbols and labels drawn for it. Geometry half a world away is as
 * near in either direction, and stays where it is.
 *
 * @param {number} centerX Center of what is shifted, in source units.
 * @param {number} gridCenterX Center of the grid, in source units.
 * @param {number} worldWidth Source world width, 0 when the source does not wrap.
 * @return {number} Shift in source units.
 */
export function worldShift(centerX, gridCenterX, worldWidth) {
  if (!(worldWidth > 0)) {
    return 0;
  }
  const worlds = (gridCenterX - centerX) / worldWidth;
  return worldWidth * Math.sign(worlds) * Math.ceil(Math.abs(worlds) - 0.5);
}

/**
 * Shifts that place a geometry in every world copy the grid covers.
 *
 * The nearest copy is always included. A grid wider than one world also gets
 * the copies on either side, so a view that shows the world more than once
 * draws the feature in each of them. A copy that misses the grid is left out.
 *
 * @param {number} minX Minimum x of the geometry, before shifting.
 * @param {number} maxX Maximum x of the geometry, before shifting.
 * @param {number} gridCenterX Center of the grid.
 * @param {number} gridMinX Minimum x of the grid.
 * @param {number} gridMaxX Maximum x of the grid.
 * @param {number} worldWidth Source world width, 0 when the source does not wrap.
 * @return {Array<number>} Shifts in source units.
 */
export function worldCopyShifts(
  minX,
  maxX,
  gridCenterX,
  gridMinX,
  gridMaxX,
  worldWidth,
) {
  const nearest = worldShift((minX + maxX) / 2, gridCenterX, worldWidth);
  if (!(worldWidth > 0)) {
    return [nearest];
  }
  const shiftedMin = minX + nearest;
  const shiftedMax = maxX + nearest;
  /** @type {Array<number>} */
  const shifts = [];
  const kMin = Math.floor((gridMinX - shiftedMax) / worldWidth) - 1;
  const kMax = Math.ceil((gridMaxX - shiftedMin) / worldWidth) + 1;
  for (let k = kMin; k <= kMax; ++k) {
    const shift = nearest + k * worldWidth;
    const copyMin = minX + shift;
    const copyMax = maxX + shift;
    if (copyMax >= gridMinX && copyMin <= gridMaxX) {
      shifts.push(shift);
    }
  }
  return shifts.length > 0 ? shifts : [nearest];
}

/**
 * Turn tessellation jobs into the typed arrays the WebGPU vector pipelines
 * consume. Nothing here touches features, styles, or the DOM, so the same code
 * runs on the main thread and inside {@link module:ol/worker/webgpuvector}.
 *
 * @param {GeometryRequest} request Request.
 * @return {GeometryBuffers} Buffers.
 */
export function buildGeometryBuffers(request) {
  const grid = createLocalGrid(request.gridExtent);
  const coordinates = request.coordinates;
  const reproj = {
    projectToTarget: request.projectToTarget,
    clipExtent: request.clipExtent,
    maxSegmentLength: request.maxSegmentLength,
    maxSpanX: request.maxSpanX,
    maxTargetEdge: request.maxTargetEdge,
    warpGrid: request.warpGrid,
    warpExtent: request.warpExtent,
    maxTargetError: request.maxTargetError,
  };

  const fillPositions = new NumberSink(Int16Array);
  const fillStyles = new NumberSink(Uint32Array);
  const fillIndices = new NumberSink(Uint32Array);
  const fillExtrusions = request.jobs.some(
    (job) => job.kind === 'fill' && job.fringe,
  )
    ? new NumberSink(Float32Array)
    : null;
  const strokePositions = new NumberSink(Int16Array);
  const strokeAttributes = new NumberSink(Float32Array);
  const strokeOffsets = request.jobs.some(
    (job) => job.kind === 'stroke' && job.offset,
  )
    ? new NumberSink(Float32Array)
    : null;
  const strokeStyles = new NumberSink(Uint32Array);
  const strokeIndices = new NumberSink(Uint32Array);

  const worldWidth = request.worldWidth || 0;
  const gridCenterX = (request.gridExtent[0] + request.gridExtent[2]) / 2;
  /** @type {Array<import("./drawOrder.js").DrawCommand>} */
  const ranges = [];
  const jobs = request.jobs.slice().sort((a, b) =>
    compareDraw(
      {
        zIndex: a.zIndex || 0,
        classRank: a.classRank || 0,
        sequence: a.sequence || 0,
        pipeline: a.kind,
        start: 0,
        count: 0,
        featureRef: a.featureRef || 0,
      },
      {
        zIndex: b.zIndex || 0,
        classRank: b.classRank || 0,
        sequence: b.sequence || 0,
        pipeline: b.kind,
        start: 0,
        count: 0,
        featureRef: b.featureRef || 0,
      },
    ),
  );

  const squaredTolerance = request.squaredTolerance || 0;
  for (let job of jobs) {
    /** @type {Float64Array} */
    let source = coordinates;
    let base = job.start * 2;
    let count = job.count * 2;
    if (squaredTolerance) {
      const simplified = simplifyJob(
        coordinates,
        base,
        count,
        job,
        squaredTolerance,
      );
      if (simplified) {
        source = simplified.xy;
        base = 0;
        count = source.length;
        if (simplified.holes) {
          job = {...job, holes: simplified.holes};
        }
      }
    }
    // Per geometry rather than per point, so shapes that cross the edge
    // themselves stay in one piece. A grid wider than one world is drawn
    // once per copy it covers. The unshifted range is a view of the request
    // coordinates; only a world copy needs its own array.
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < count; i += 2) {
      const x = source[base + i];
      if (x < minX) {
        minX = x;
      }
      if (x > maxX) {
        maxX = x;
      }
    }
    const shifts = worldCopyShifts(
      minX,
      maxX,
      gridCenterX,
      request.gridExtent[0],
      request.gridExtent[2],
      worldWidth,
    );
    for (const shift of shifts) {
      const placed = placeJob(source, base, count, shift);
      if (job.kind === 'fill') {
        const indexStart = fillIndices.length;
        emitFill(
          placed,
          job,
          grid,
          reproj,
          fillPositions,
          fillStyles,
          fillIndices,
          fillExtrusions,
        );
        pushRange(ranges, job, indexStart, fillIndices.length - indexStart);
      } else {
        const indexStart = strokeIndices.length;
        emitStroke(
          placed,
          job,
          grid,
          reproj,
          strokePositions,
          strokeAttributes,
          strokeOffsets,
          strokeStyles,
          strokeIndices,
          request.offsetResolution || 0,
        );
        pushRange(ranges, job, indexStart, strokeIndices.length - indexStart);
      }
    }
  }

  if (tmpCoords.length > MAX_TMP_COORDS_LENGTH) {
    tmpCoords.length = 0;
  }

  return {
    fillPositions: /** @type {Int16Array} */ (fillPositions.finish()),
    fillStyles: /** @type {Uint32Array} */ (fillStyles.finish()),
    fillIndices: /** @type {Uint32Array} */ (fillIndices.finish()),
    fillExtrusions: fillExtrusions
      ? /** @type {Float32Array} */ (fillExtrusions.finish())
      : new Float32Array(0),
    strokePositions: /** @type {Int16Array} */ (strokePositions.finish()),
    strokeAttributes: /** @type {Float32Array} */ (strokeAttributes.finish()),
    strokeOffsets: strokeOffsets
      ? /** @type {Float32Array} */ (strokeOffsets.finish())
      : new Float32Array(0),
    strokeStyles: /** @type {Uint32Array} */ (strokeStyles.finish()),
    strokeIndices: /** @type {Uint32Array} */ (strokeIndices.finish()),
    styles: request.styles,
    grid,
    ranges,
  };
}

/**
 * Coordinates of one job, shifted into a world copy when `shift` is not zero.
 * @param {Float64Array} coordinates Request coordinates.
 * @param {number} base First element of the job.
 * @param {number} count Element count.
 * @param {number} shift X shift in source units.
 * @return {ArrayLike<number>} Job coordinates.
 */
function placeJob(coordinates, base, count, shift) {
  if (shift === 0) {
    return coordinates.subarray(base, base + count);
  }
  const placed = new Float64Array(count);
  for (let i = 0; i < count; i += 2) {
    placed[i] = coordinates[base + i] + shift;
    placed[i + 1] = coordinates[base + i + 1];
  }
  return placed;
}

/**
 * Simplify a job's coordinates as Canvas simplifies geometries: rings by
 * quantizing, which keeps a fill and its outline on the same points, and
 * lines with Douglas-Peucker. Rings that collapse are left out.
 * @param {Float64Array} coordinates Shared coordinates.
 * @param {number} base First value of the job.
 * @param {number} count Values of the job.
 * @param {GeometryJob} job Job.
 * @param {number} squaredTolerance Squared tolerance.
 * @return {{xy: Float64Array, holes: (Array<number>|undefined)}|null} Simplified
 *     coordinates and hole starts, or null when nothing was removed.
 */
function simplifyJob(coordinates, base, count, job, squaredTolerance) {
  const simplified = tmpCoords;
  const end = base + count;
  if (job.kind !== 'fill') {
    const length = job.closed
      ? quantize(
          /** @type {any} */ (coordinates),
          base,
          end,
          2,
          Math.sqrt(squaredTolerance),
          simplified,
          0,
        )
      : douglasPeucker(
          /** @type {any} */ (coordinates),
          base,
          end,
          2,
          squaredTolerance,
          simplified,
          0,
        );
    if (length >= count) {
      return null;
    }
    return {xy: copyTmpCoords(length), holes: undefined};
  }
  const tolerance = Math.sqrt(squaredTolerance);
  const starts = job.holes || [];
  /** @type {Array<number>} */
  const holes = [];
  let length = 0;
  for (let r = 0; r <= starts.length; ++r) {
    const ringStart = base + (r ? starts[r - 1] * 2 : 0);
    const ringEnd = r < starts.length ? base + starts[r] * 2 : end;
    const ringLength =
      quantize(
        /** @type {any} */ (coordinates),
        ringStart,
        ringEnd,
        2,
        tolerance,
        simplified,
        length,
      ) - length;
    if (ringLength < 6) {
      if (!r) {
        return {xy: new Float64Array(0), holes: []};
      }
      continue;
    }
    if (r) {
      holes.push(length / 2);
    }
    length += ringLength;
  }
  if (length >= count) {
    return null;
  }
  return {xy: copyTmpCoords(length), holes};
}

/**
 * @param {number} length Values to copy.
 * @return {Float64Array} The first values of `tmpCoords`.
 */
function copyTmpCoords(length) {
  const xy = new Float64Array(length);
  for (let i = 0; i < length; ++i) {
    xy[i] = tmpCoords[i];
  }
  return xy;
}

/**
 * @param {Array<import("./drawOrder.js").DrawCommand>} ranges Ranges.
 * @param {GeometryJob} job Job.
 * @param {number} start First index.
 * @param {number} count Index count.
 */
function pushRange(ranges, job, start, count) {
  if (!count) {
    return;
  }
  ranges.push({
    zIndex: job.zIndex || 0,
    classRank: job.classRank || 0,
    sequence: job.sequence || 0,
    pipeline: job.kind,
    start,
    count,
    featureRef: job.featureRef || 0,
    styleIndex: job.styleIndex,
  });
}

/**
 * @param {ArrayLike<number>} xy Flat x/y pairs.
 * @param {GeometryJob} job Job.
 * @param {LocalGrid} grid Grid.
 * @param {import("./tessellate.js").TessellateOptions} reproj Tessellation options.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {NumberSink|null} extrusions Extrusion x, y, and coverage out, or
 *     null when no fill has a fringe.
 */
function emitFill(
  xy,
  job,
  grid,
  reproj,
  positions,
  styleIndices,
  indices,
  extrusions,
) {
  if (xy.length < 6) {
    return;
  }
  const mesh = tessellatePolygon(xy, job.holes || [], reproj);
  const base = positions.length / 2;
  for (let i = 0; i < mesh.vertices.length; i += 2) {
    positions.push(
      toLocal(mesh.vertices[i], grid.originX, grid.scaleX),
      toLocal(mesh.vertices[i + 1], grid.originY, grid.scaleY),
    );
    styleIndices.push(job.styleIndex);
    extrusions?.push(0, 0, 1);
  }
  // Positions are rounded onto the grid, and a triangle thinner than one of
  // its steps either collapses or turns inside out. Drawing an inside-out one
  // paints a sliver that is not part of the polygon, which a translucent fill
  // shows as a darker streak, so those are left out. What they covered was
  // narrower than the grid can hold in the first place.
  const indexBefore = indices.length;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i];
    const b = mesh.indices[i + 1];
    const c = mesh.indices[i + 2];
    const before = crossOf(mesh.vertices, a, b, c);
    const after = crossOf(positions.values, base + a, base + b, base + c);
    if (after === 0 || (before !== 0 && after > 0 !== before > 0)) {
      continue;
    }
    indices.push(a + base, b + base, c + base);
  }
  if (extrusions && job.fringe && indices.length > indexBefore) {
    emitFillFringe(
      xy,
      job,
      grid,
      reproj,
      positions,
      styleIndices,
      indices,
      extrusions,
    );
  }
}

/**
 * A one-pixel fringe outside a fill, so the edge fades out instead of stepping.
 * The fringe is part of the fill, drawn after it, and only on edges that are
 * really the polygon's. An edge the clip extent introduced is where a tile or
 * a view cut the polygon, and fading it would open a seam.
 *
 * @param {ArrayLike<number>} xy Flat x/y pairs in source space.
 * @param {GeometryJob} job Job.
 * @param {LocalGrid} grid Grid.
 * @param {import("./tessellate.js").TessellateOptions} reproj Tessellation options.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {NumberSink} extrusions Extrusions out.
 */
function emitFillFringe(
  xy,
  job,
  grid,
  reproj,
  positions,
  styleIndices,
  indices,
  extrusions,
) {
  let rings = xy;
  let holes = job.holes || [];
  if (reproj.clipExtent) {
    const clipped = clipPolygonRings(rings, holes, reproj.clipExtent);
    rings = clipped.flatCoordinates;
    holes = clipped.holes;
  }
  if ((reproj.maxSegmentLength || 0) > 0) {
    const dense = densifyPolygonRings(
      rings,
      holes,
      reproj.maxSegmentLength || 0,
      reproj.maxSpanX,
    );
    rings = dense.flatCoordinates;
    holes = dense.holes;
  }
  const ends = holes.slice();
  ends.push(rings.length / 2);
  let start = 0;
  for (const end of ends) {
    emitFringeRing(
      rings,
      start,
      end,
      job,
      grid,
      reproj,
      positions,
      styleIndices,
      indices,
      extrusions,
    );
    start = end;
  }
}

/**
 * @param {ArrayLike<number>} xy Flat x/y pairs.
 * @param {number} start First vertex of the ring.
 * @param {number} end Vertex after the ring.
 * @param {GeometryJob} job Job.
 * @param {LocalGrid} grid Grid.
 * @param {import("./tessellate.js").TessellateOptions} reproj Tessellation options.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {NumberSink} extrusions Extrusions out.
 */
function emitFringeRing(
  xy,
  start,
  end,
  job,
  grid,
  reproj,
  positions,
  styleIndices,
  indices,
  extrusions,
) {
  if (end - start < 3) {
    return;
  }
  /** @type {Array<{x: number, y: number}>} */
  const source = [];
  for (let i = start; i < end; ++i) {
    source.push({x: xy[i * 2], y: xy[i * 2 + 1]});
  }
  const closed =
    source.length > 1 &&
    source[0].x === source[source.length - 1].x &&
    source[0].y === source[source.length - 1].y;
  if (closed) {
    source.pop();
  }
  if (source.length < 3) {
    return;
  }
  const project = reproj.projectToTarget;
  /** @type {Array<{x: number, y: number}>} */
  const points = [];
  for (const point of source) {
    if (!project) {
      points.push(point);
      continue;
    }
    const projected = project([point.x, point.y]);
    if (!projected || !isFinite(projected[0]) || !isFinite(projected[1])) {
      return;
    }
    points.push({x: projected[0], y: projected[1]});
  }
  const count = points.length;
  const clipExtent = reproj.clipExtent;
  const eps = clipExtent ? clipEdgeEpsilon(clipExtent) : 0;
  /** @type {Array<StrokeVector|null>} */
  const normals = [];
  /** @type {Array<boolean>} */
  const clipped = [];
  for (let i = 0; i < count; ++i) {
    const a = source[i];
    const b = source[(i + 1) % count];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    normals.push(length ? {x: -dy / length, y: dx / length} : null);
    clipped.push(
      !!clipExtent && segmentOnClipEdge(a.x, a.y, b.x, b.y, clipExtent, eps),
    );
  }
  // Normals of a reprojected ring follow the projected edge, so the fringe
  // stays outside the fill the shader actually draws.
  if (project) {
    for (let i = 0; i < count; ++i) {
      if (!normals[i]) {
        continue;
      }
      const a = points[i];
      const b = points[(i + 1) % count];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      normals[i] = length ? {x: -dy / length, y: dx / length} : null;
    }
  }

  /**
   * @param {number} x X.
   * @param {number} y Y.
   * @param {number} ex Extrusion x.
   * @param {number} ey Extrusion y.
   * @param {number} coverage Coverage.
   * @return {number} Vertex index.
   */
  const add = (x, y, ex, ey, coverage) => {
    const index = positions.length / 2;
    positions.push(
      toLocal(x, grid.originX, grid.scaleX),
      toLocal(y, grid.originY, grid.scaleY),
    );
    styleIndices.push(job.styleIndex);
    extrusions.push(ex, ey, coverage);
    return index;
  };

  /** @type {Array<number|undefined>} */
  const inner = new Array(count);
  /** @type {Array<number|undefined>} */
  const outerStart = new Array(count);
  /** @type {Array<number|undefined>} */
  const outerEnd = new Array(count);
  /**
   * @param {number} i Ring vertex index.
   * @return {number} Fill vertex index.
   */
  const innerAt = (i) => (inner[i] ??= add(points[i].x, points[i].y, 0, 0, 1));

  for (let i = 0; i < count; ++i) {
    const normal = normals[i];
    if (!normal || clipped[i]) {
      continue;
    }
    const next = (i + 1) % count;
    const a = points[i];
    const b = points[next];
    const innerA = innerAt(i);
    const outerA = add(a.x, a.y, normal.x, normal.y, 0);
    outerStart[i] = outerA;
    const innerB = innerAt(next);
    const outerB = add(b.x, b.y, normal.x, normal.y, 0);
    outerEnd[i] = outerB;
    indices.push(innerA, outerA, innerB, outerA, outerB, innerB);
  }
  for (let i = 0; i < count; ++i) {
    const previousIndex = (i + count - 1) % count;
    const previous = normals[(i + count - 1) % count];
    const next = normals[i];
    if (!previous || !next || clipped[previousIndex] || clipped[i]) {
      continue;
    }
    const dot = previous.x * next.x + previous.y * next.y;
    if (dot > 1 - 1e-6) {
      continue;
    }
    indices.push(
      innerAt(i),
      /** @type {number} */ (outerEnd[previousIndex]),
      /** @type {number} */ (outerStart[i]),
    );
  }
}

/**
 * Twice the signed area of a triangle, from a flat array of x/y pairs.
 *
 * @param {ArrayLike<number>} xy Flat x/y pairs.
 * @param {number} a First vertex.
 * @param {number} b Second vertex.
 * @param {number} c Third vertex.
 * @return {number} Cross product of the two edges leaving `a`.
 */
function crossOf(xy, a, b, c) {
  return (
    (xy[b * 2] - xy[a * 2]) * (xy[c * 2 + 1] - xy[a * 2 + 1]) -
    (xy[c * 2] - xy[a * 2]) * (xy[b * 2 + 1] - xy[a * 2 + 1])
  );
}

/**
 * Emits a connected strip with cap and join geometry. Each vertex carries an
 * extrusion vector and its distance along the line for the dash pattern.
 * Distances are measured where the line is drawn: after the GPU warp when
 * there is one, so dashes keep their length on screen. They start again at
 * zero for each part a clip cuts the line into, and keep counting across
 * segments that are left out.
 *
 * @param {ArrayLike<number>} xy Flat x/y pairs.
 * @param {GeometryJob} job Job.
 * @param {LocalGrid} grid Grid.
 * @param {import("./tessellate.js").TessellateOptions} reproj Tessellation options.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} attributes Extrusion x, extrusion y, width, and distance out.
 * @param {NumberSink|null} offsets Line offsets out, when a stroke has one.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {number} resolution View units per pixel, 0 if unknown.
 */
function emitStroke(
  xy,
  job,
  grid,
  reproj,
  positions,
  attributes,
  offsets,
  styleIndices,
  indices,
  resolution,
) {
  const projected = projectCoordinates(xy, reproj);
  if (!projected || projected.length < 4) {
    return;
  }
  const clipExtent = reproj.clipExtent;
  let parts = projected;
  let ends = [projected.length];
  if (clipExtent) {
    const clipped = clipFlatLineStrings(
      /** @type {Array<number>} */ (projected),
      [projected.length],
      2,
      clipExtent,
    );
    parts = clipped.flatCoordinates;
    ends = clipped.ends;
    if (!parts.length) {
      return;
    }
  }
  const eps = clipExtent ? clipEdgeEpsilon(clipExtent) : 0;
  const maxEdge = reproj.maxTargetEdge || 0;
  const drawnLength = drawnSegmentLength(reproj);
  const toView = job.offset && resolution ? viewCoordinates(reproj) : undefined;
  let offset = 0;
  for (const end of ends) {
    /** @type {Array<{x: number, y: number, distance: number}>} */
    let run = [];
    let distance = 0;
    const partStart = offset;
    const partClosed =
      !!job.closed &&
      parts[offset] === parts[end - 2] &&
      parts[offset + 1] === parts[end - 1];
    const realStart =
      !clipExtent ||
      (parts[offset] === projected[0] && parts[offset + 1] === projected[1]);
    const realEnd =
      !clipExtent ||
      (parts[end - 2] === projected[projected.length - 2] &&
        parts[end - 1] === projected[projected.length - 1]);
    for (let i = offset; i < end - 2; i += 2) {
      const x1 = parts[i];
      const y1 = parts[i + 1];
      const x2 = parts[i + 2];
      const y2 = parts[i + 3];
      const d1 = distance;
      distance += drawnLength(x1, y1, x2, y2);
      const d2 = distance;
      const skipped =
        (job.skipClipEdges &&
          clipExtent &&
          segmentOnClipEdge(x1, y1, x2, y2, clipExtent, eps)) ||
        (maxEdge > 0 && Math.hypot(x2 - x1, y2 - y1) > maxEdge);
      if (skipped) {
        emitStrokeRun(
          run,
          false,
          'butt',
          'butt',
          job,
          grid,
          positions,
          attributes,
          offsets,
          styleIndices,
          indices,
          resolution,
          toView,
        );
        run = [];
        continue;
      }
      if (!run.length) {
        run.push({x: x1, y: y1, distance: d1});
      }
      if (run[run.length - 1].x !== x2 || run[run.length - 1].y !== y2) {
        run.push({x: x2, y: y2, distance: d2});
      }
    }
    if (run.length >= 2) {
      const startsAtPart =
        run[0].x === parts[partStart] && run[0].y === parts[partStart + 1];
      const endsAtPart =
        run[run.length - 1].x === parts[end - 2] &&
        run[run.length - 1].y === parts[end - 1];
      emitStrokeRun(
        run,
        partClosed && startsAtPart && endsAtPart,
        startsAtPart && realStart ? job.lineCap || 'round' : 'butt',
        endsAtPart && realEnd ? job.lineCap || 'round' : 'butt',
        job,
        grid,
        positions,
        attributes,
        offsets,
        styleIndices,
        indices,
        resolution,
        toView,
      );
    }
    offset = end;
  }
}

/**
 * @typedef {{x: number, y: number, distance: number}} StrokePoint
 */

/**
 * @typedef {{x: number, y: number}} StrokeVector
 */

/**
 * @typedef {Object} StrokeMeshWriter
 * @property {function(number, number, number, number, number, number, number=): number} vertex Add a
 * vertex on the left (1) or right (-1) edge of the line. Vertices on the
 * centerline, without extrusion, may give either side. The last argument is
 * the cap end: 0 on the body, ±1 on a square cap's outer edge, ±2 on a butt.
 * @property {function(number, number, number, number, number, number, number, number=): Array<number>} pair Add a left/right pair.
 * @property {function(number, number, number): void} triangle Add a triangle.
 * @property {number} left Last left-side vertex.
 * @property {number} right Last right-side vertex.
 * @property {number} arcStep Largest angle of one segment of a round join or cap.
 * @property {number} radius Half width the stroke shader draws, in pixels.
 * @property {number} shiftX Left shift of the line at the current point, per
 * pixel of offset: the left normal, or the miter at a join.
 * @property {number} shiftY Left shift y.
 * @property {number} offset Offset in pixels, positive to the right.
 * @property {number} dash Length the offset line gained up to the current
 * point, in pixels, for the dash pattern.
 * @property {number} dashTotal Length the offset line gained up to the
 * current point, including the start of the segment after it.
 */

/**
 * Longest miter, in half widths, that an offset line follows at a join; the
 * one for an interior angle of about 3.6°, where Canvas stops mitering.
 * @type {number}
 */
const MAX_OFFSET_MITER_LENGTH = 1 / Math.sin(Math.acos(0.998) / 2);

/**
 * Pixels a chord of a round join or cap may stray from the arc.
 * @type {number}
 */
const ARC_TOLERANCE = 0.1;

/**
 * Round joins and caps of thin lines need fewer segments than wide ones.
 * @param {number} width Stroke width in pixels.
 * @return {number} Largest angle of one arc segment, at least 20°.
 */
function arcStep(width) {
  return Math.max(
    Math.PI / 9,
    2 * Math.acos(1 - ARC_TOLERANCE / strokeRadius(width)),
  );
}

/**
 * Whether a round join would look the same as a miter: when the turn is so
 * flat that the miter tip stays within `ARC_TOLERANCE` of the arc, or when the
 * line is no wider than a pixel, so the join's shape is smaller than the
 * edge fade. A sharp turn of a thin line still gets its arc, so the miter
 * tip cannot spike out.
 * @param {number} radius Half width the stroke shader draws.
 * @param {number} miterLength Miter length, in half widths.
 * @return {boolean} The miter can stand in for the round join.
 */
function roundJoinAsMiter(radius, miterLength) {
  return (
    radius * (miterLength - 1) <= ARC_TOLERANCE ||
    (radius <= strokeRadius(1) && miterLength <= 2)
  );
}

/**
 * @param {number} width Stroke width in pixels.
 * @return {number} The half width the stroke shader draws, with its edge fade.
 */
function strokeRadius(width) {
  return Math.max(width, 1) / 2 + 0.5;
}

/**
 * @param {number} angle Angle of the arc.
 * @param {number} step Largest angle of one segment.
 * @return {number} Number of segments.
 */
function arcSteps(angle, step) {
  // The epsilon keeps 180° at 9 steps of 20°, despite rounding
  return Math.max(1, Math.ceil(Math.abs(angle) / step - 1e-9));
}

/**
 * @param {Array<StrokePoint>} input Points.
 * @param {boolean} closed Closed ring.
 * @param {CanvasLineCap} startCap Start cap.
 * @param {CanvasLineCap} endCap End cap.
 * @param {GeometryJob} job Job.
 * @param {LocalGrid} grid Grid.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} attributes Attributes out.
 * @param {NumberSink|null} offsets Line offsets out, when a stroke has one.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {number} resolution View units per pixel, 0 if unknown.
 * @param {ViewCoordinates|null} [toView] Finds the view coordinates of points
 * the GPU warps. Null when it cannot.
 */
function emitStrokeRun(
  input,
  closed,
  startCap,
  endCap,
  job,
  grid,
  positions,
  attributes,
  offsets,
  styleIndices,
  indices,
  resolution,
  toView,
) {
  let points = [];
  for (const point of input) {
    const last = points[points.length - 1];
    if (!last || last.x !== point.x || last.y !== point.y) {
      points.push(point);
    } else {
      last.distance = point.distance;
    }
  }
  if (points.length < 2) {
    return;
  }
  const width = job.width || 1;
  const writer = createStrokeMeshWriter(
    job.styleIndex,
    width,
    grid,
    positions,
    attributes,
    styleIndices,
    indices,
    offsets,
    job.offset || 0,
  );
  /**
   * @param {StrokePoint} a Start.
   * @param {StrokePoint} b End.
   * @return {StrokeVector} Left normal.
   */
  const normal = (a, b) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    return length ? {x: -dy / length, y: dx / length} : {x: 0, y: 1};
  };
  /** @type {Array<StrokeVector>} */
  let shifts = [];
  if (job.offset) {
    shifts = lineShifts(points, normal, closed);
    if (resolution && toView !== null) {
      const cleaned = removeOffsetLoops(
        points,
        shifts,
        job.offset * resolution,
        closed,
        normal,
        toView,
      );
      points = cleaned.points;
      shifts = cleaned.shifts;
    }
  }
  /**
   * @param {number} i Point index.
   * @param {StrokeVector|null} incoming Left normal of the segment before.
   * @param {StrokeVector|null} outgoing Left normal of the segment after.
   */
  const shift = (i, incoming, outgoing) => {
    if (!job.offset) {
      return;
    }
    writer.shiftX = shifts[i].x;
    writer.shiftY = shifts[i].y;
    advanceDash(writer, incoming, outgoing);
  };
  const firstNormal = normal(points[0], points[1]);
  const first = points[0];
  const last = points[points.length - 1];
  const lastNormal = normal(points[points.length - 2], last);
  shift(0, null, firstNormal);
  // The cap is its own quad. Putting the fade on the last segment would fade
  // the whole segment whenever that segment is long.
  if (!closed && startCap !== 'round') {
    addCapOuter(writer, first, firstNormal, startCap, -1);
  }
  addEndpointPair(writer, first, firstNormal);
  if (!closed && startCap === 'round') {
    addRoundCap(writer, first, firstNormal, -1);
  }
  for (let i = 1; i < points.length - 1; ++i) {
    const previous = normal(points[i - 1], points[i]);
    const next = normal(points[i], points[i + 1]);
    shift(i, previous, next);
    addJoin(
      writer,
      points[i],
      previous,
      next,
      job.lineJoin || 'round',
      job.miterLimit ?? 10,
    );
  }
  if (closed) {
    shift(points.length - 1, lastNormal, firstNormal);
    addJoin(
      writer,
      last,
      lastNormal,
      firstNormal,
      job.lineJoin || 'round',
      job.miterLimit ?? 10,
    );
  } else {
    shift(points.length - 1, lastNormal, null);
    addEndpointPair(writer, last, lastNormal);
    if (endCap === 'round') {
      addRoundCap(writer, last, lastNormal, 1);
    } else {
      addCapOuter(writer, last, lastNormal, endCap, 1);
    }
  }
}

/**
 * @param {number} styleIndex Style index.
 * @param {number} width Width.
 * @param {LocalGrid} grid Grid.
 * @param {NumberSink} positions Positions out.
 * @param {NumberSink} attributes Attributes out.
 * @param {NumberSink} styleIndices Style indices out.
 * @param {NumberSink} indices Indices out.
 * @param {NumberSink|null} offsets Line offsets out, when a stroke has one.
 * @param {number} offset Offset in pixels, positive to the right.
 * @return {StrokeMeshWriter} Writer.
 */
function createStrokeMeshWriter(
  styleIndex,
  width,
  grid,
  positions,
  attributes,
  styleIndices,
  indices,
  offsets,
  offset,
) {
  const writer = /** @type {StrokeMeshWriter} */ ({
    left: -1,
    right: -1,
    arcStep: arcStep(width),
    radius: strokeRadius(width),
    shiftX: 0,
    shiftY: 0,
    offset,
    dash: 0,
    dashTotal: 0,
    vertex(x, y, ex, ey, distance, side, end) {
      const index = positions.length / 2;
      positions.push(
        toLocal(x, grid.originX, grid.scaleX),
        toLocal(y, grid.originY, grid.scaleY),
      );
      attributes.push(ex, ey, width * side, distance, end || 0);
      // Shift and normals point left, the offset goes right.
      offsets?.push(
        -writer.shiftX * offset,
        -writer.shiftY * offset,
        writer.dash,
      );
      styleIndices.push(styleIndex);
      return index;
    },
    pair(x, y, lx, ly, rx, ry, distance, end) {
      const left = writer.vertex(x, y, lx, ly, distance, 1, end || 0);
      const right = writer.vertex(x, y, rx, ry, distance, -1, end || 0);
      if (writer.left >= 0 && writer.right >= 0) {
        indices.push(
          writer.left,
          left,
          writer.right,
          left,
          right,
          writer.right,
        );
      }
      writer.left = left;
      writer.right = right;
      return [left, right];
    },
    triangle(a, b, c) {
      indices.push(a, b, c);
    },
  });
  return writer;
}

/**
 * Endpoint of a stroke, with no cap extension. The body meets the cap here.
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokePoint} point Point.
 * @param {StrokeVector} normal Left normal.
 */
function addEndpointPair(writer, point, normal) {
  writer.pair(
    point.x,
    point.y,
    normal.x,
    normal.y,
    -normal.x,
    -normal.y,
    point.distance,
    0,
  );
}

/**
 * Outer edge of a butt or square cap. Square caps already extend by the stroke
 * width; the shader fades the last pixel of that extension. Butt caps extend
 * by half a pixel in the shader, which is what `end` of ±2 asks for.
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokePoint} point Point.
 * @param {StrokeVector} normal Left normal.
 * @param {CanvasLineCap} cap Cap.
 * @param {number} direction Start (-1) or end (1).
 */
function addCapOuter(writer, point, normal, cap, direction) {
  const tx = normal.y * direction;
  const ty = -normal.x * direction;
  const extension = cap === 'square' ? 1 : 0;
  const end = (cap === 'square' ? 1 : 2) * direction;
  writer.pair(
    point.x,
    point.y,
    normal.x + tx * extension,
    normal.y + ty * extension,
    -normal.x + tx * extension,
    -normal.y + ty * extension,
    point.distance,
    end,
  );
}

/**
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokePoint} point Point.
 * @param {StrokeVector} normal Left normal.
 * @param {number} direction Start (-1) or end (1).
 */
function addRoundCap(writer, point, normal, direction) {
  const center = writer.vertex(point.x, point.y, 0, 0, point.distance, 1);
  const tx = normal.y;
  const ty = -normal.x;
  const steps = arcSteps(Math.PI, writer.arcStep);
  let previous;
  for (let i = 0; i <= steps; ++i) {
    const angle = (i / steps) * Math.PI;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const ex = direction < 0 ? -normal.x * c - tx * s : normal.x * c + tx * s;
    const ey = direction < 0 ? -normal.y * c - ty * s : normal.y * c + ty * s;
    const current = writer.vertex(point.x, point.y, ex, ey, point.distance, 1);
    if (previous !== undefined) {
      writer.triangle(center, previous, current);
    }
    previous = current;
  }
}

/**
 * Lengthen the offset line by how far the current point's shift moves along
 * the segments before and after it, so dashes follow the offset line.
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokeVector|null} incoming Left normal of the segment before.
 * @param {StrokeVector|null} outgoing Left normal of the segment after.
 */
function advanceDash(writer, incoming, outgoing) {
  const left = -writer.offset;
  writer.dash = writer.dashTotal;
  if (incoming) {
    writer.dash +=
      left * (writer.shiftX * incoming.y - writer.shiftY * incoming.x);
  }
  writer.dashTotal = writer.dash;
  if (outgoing) {
    writer.dashTotal -=
      left * (writer.shiftX * outgoing.y - writer.shiftY * outgoing.x);
  }
}

/**
 * @param {StrokeVector} previous Left normal of the segment before a point.
 * @param {StrokeVector} next Left normal of the segment after it.
 * @return {StrokeVector} Left shift of an offset line at the point, per pixel
 * of offset: the miter, or as Canvas does, along the line instead of a near
 * endless miter.
 */
function joinShift(previous, next) {
  if (previous.x * next.x + previous.y * next.y > 1 - 1e-12) {
    return next;
  }
  const sumX = previous.x + next.x;
  const sumY = previous.y + next.y;
  const sumLength = Math.hypot(sumX, sumY);
  const joinX = sumLength ? sumX / sumLength : 0;
  const joinY = sumLength ? sumY / sumLength : 0;
  const cosHalf = joinX * next.x + joinY * next.y;
  const miterLength = cosHalf > 1e-12 ? 1 / cosHalf : Infinity;
  if (miterLength > MAX_OFFSET_MITER_LENGTH) {
    return {x: -previous.y, y: previous.x};
  }
  return {x: joinX * miterLength, y: joinY * miterLength};
}

/**
 * @param {Array<StrokePoint>} points Points.
 * @param {function(StrokePoint, StrokePoint): StrokeVector} normal Left normal.
 * @param {boolean} closed Closed ring.
 * @return {Array<StrokeVector>} Left shift of an offset line at each point,
 * per pixel of offset. A line that ends where it starts is shifted along the
 * miter of the corner there, as Canvas offsets such a line.
 */
function lineShifts(points, normal, closed) {
  const count = points.length;
  const first = points[0];
  const last = points[count - 1];
  const firstNormal = normal(first, points[1]);
  const lastNormal = normal(points[count - 2], last);
  const meets =
    closed ||
    Math.hypot(last.x - first.x, last.y - first.y) <=
      1e-9 * Math.max(1, Math.abs(first.x), Math.abs(first.y));
  const closing = meets ? joinShift(lastNormal, firstNormal) : null;
  const shifts = new Array(count);
  shifts[0] = closing || firstNormal;
  for (let i = 1; i < count - 1; ++i) {
    shifts[i] = joinShift(
      normal(points[i - 1], points[i]),
      normal(points[i], points[i + 1]),
    );
  }
  shifts[count - 1] = closing || lastNormal;
  return shifts;
}

/**
 * @typedef {function(number, number, Array<number>): boolean} ViewCoordinates
 */

/**
 * @param {import("./tessellate.js").TessellateOptions} reproj Options.
 * @return {ViewCoordinates|null|undefined} Finds the view coordinates of
 * points the GPU warps. Undefined when the points are in view coordinates,
 * null when it cannot.
 */
function viewCoordinates(reproj) {
  if (reproj.projectToTarget || !reproj.warpGrid) {
    return undefined;
  }
  if (!reproj.warpGrid.usable || !reproj.warpExtent) {
    return null;
  }
  return warpGridSampler(reproj.warpGrid, reproj.warpExtent);
}

/**
 * Remove the loops an offset line forms at tight bends, as Canvas does with
 * `removeOffsetCycles()`: where two segments of the offset line cross, the
 * points between them are replaced by one whose offset is at the crossing.
 * @param {Array<StrokePoint>} points Points.
 * @param {Array<StrokeVector>} shifts Left shift at each point, per unit of
 * offset.
 * @param {number} offset Offset in view units, positive to the right.
 * @param {boolean} closed The line ends where it starts.
 * @param {function(StrokePoint, StrokePoint): StrokeVector} normal Left normal.
 * @param {ViewCoordinates} [toView] Finds the view coordinates of the points,
 * when they are not in view coordinates.
 * @return {{points: Array<StrokePoint>, shifts: Array<StrokeVector>}} Points
 * and shifts whose offset line has no loops.
 */
function removeOffsetLoops(points, shifts, offset, closed, normal, toView) {
  const origin = [0, 0];
  const stepped = [0, 0];
  /**
   * @param {StrokePoint} point Point.
   * @param {number} stepX Step in x.
   * @param {number} stepY Step in y.
   * @param {Array<number>} out View coordinates gained per step.
   * @return {boolean} Found.
   */
  const viewStep = (point, stepX, stepY, out) => {
    // Backwards where the forward step leaves what can be warped.
    for (const direction of [1, -1]) {
      const found =
        !!toView &&
        toView(
          point.x + direction * stepX,
          point.y + direction * stepY,
          stepped,
        );
      out[0] = direction * (stepped[0] - origin[0]);
      out[1] = direction * (stepped[1] - origin[1]);
      if (found && (out[0] || out[1])) {
        return true;
      }
    }
    return false;
  };
  const alongX = [0, 0];
  const alongY = [0, 0];
  /**
   * @param {StrokePoint} point Point.
   * @param {number} shiftX Shift in view directions.
   * @param {number} shiftY Shift y.
   * @return {StrokeVector} The shift the GPU turns into the given one when it
   * warps the point.
   */
  const sourceShift = (point, shiftX, shiftY) => {
    const step = 1e-7 * Math.max(1, Math.abs(point.x), Math.abs(point.y));
    if (
      !toView ||
      !toView(point.x, point.y, origin) ||
      !viewStep(point, step, 0, alongX) ||
      !viewStep(point, 0, step, alongY)
    ) {
      return {x: shiftX, y: shiftY};
    }
    // The local Jacobian, inverted.
    const sourceX = alongY[1] * shiftX - alongY[0] * shiftY;
    const sourceY = alongX[0] * shiftY - alongX[1] * shiftX;
    const length = Math.hypot(sourceX, sourceY);
    if (!length) {
      return {x: shiftX, y: shiftY};
    }
    const scale =
      (Math.sign(alongX[0] * alongY[1] - alongX[1] * alongY[0]) *
        Math.hypot(shiftX, shiftY)) /
      length;
    return {x: sourceX * scale, y: sourceY * scale};
  };
  if (points.length < 4 && !toView) {
    return {points, shifts};
  }
  // The line in view coordinates, and its offset line.
  let view = points;
  let viewShifts = shifts;
  if (toView) {
    const pair = [0, 0];
    view = [];
    for (const point of points) {
      if (!toView(point.x, point.y, pair)) {
        return {points, shifts};
      }
      view.push({x: pair[0], y: pair[1], distance: 0});
    }
    // Offset at a right angle to the line as drawn, not as stored.
    viewShifts = lineShifts(view, normal, closed);
    shifts = points.map((point, k) =>
      sourceShift(point, viewShifts[k].x, viewShifts[k].y),
    );
  }
  const unchanged = {points, shifts};
  if (points.length < 4) {
    return unchanged;
  }
  // Shift and normals point left, the offset goes right.
  const baseX = view.map((point) => point.x);
  const baseY = view.map((point) => point.y);
  const xs = view.map((point, i) => point.x - viewShifts[i].x * offset);
  const ys = view.map((point, i) => point.y - viewShifts[i].y * offset);
  points = points.slice();
  shifts = shifts.slice();
  let x = 0;
  let y = 0;
  /**
   * @param {number} i Segment.
   * @return {{point: StrokePoint, shift: StrokeVector, x: number, y: number, along: number}}
   * A point on the segment, its shift to the crossing at `x`, `y`, its view
   * coordinates, and how far along the segment it is.
   */
  const onSegment = (i) => {
    const dx = baseX[i + 1] - baseX[i];
    const dy = baseY[i + 1] - baseY[i];
    const length = Math.hypot(dx, dy) || 1;
    const tx = dx / length;
    const ty = dy / length;
    // Within the segment, so its direction stays.
    const along = Math.min(
      0.999,
      Math.max(
        0.001,
        ((x - ty * offset - baseX[i]) * tx +
          (y + tx * offset - baseY[i]) * ty) /
          length,
      ),
    );
    const viewX = baseX[i] + along * dx;
    const viewY = baseY[i] + along * dy;
    const from = points[i];
    const to = points[i + 1];
    const point = {
      x: from.x + along * (to.x - from.x),
      y: from.y + along * (to.y - from.y),
      distance: from.distance + along * (to.distance - from.distance),
    };
    return {
      point,
      shift: sourceShift(point, (viewX - x) / offset, (viewY - y) / offset),
      x: viewX,
      y: viewY,
      along,
    };
  };
  let removed = false;
  for (let i = 0; i < points.length - 2; ++i) {
    const ax = xs[i + 1] - xs[i];
    const ay = ys[i + 1] - ys[i];
    const jMax = closed && i === 0 ? points.length - 3 : points.length - 2;
    for (let j = jMax; j > i + 1; --j) {
      const bx = xs[j + 1] - xs[j];
      const by = ys[j + 1] - ys[j];
      const d = by * ax - bx * ay;
      if (d === 0) {
        continue;
      }
      const cx = xs[i] - xs[j];
      const cy = ys[i] - ys[j];
      const t = (bx * cy - by * cx) / d;
      const u = (ax * cy - ay * cx) / d;
      if (!(t > 0 && t < 1 && u > 0 && u < 1)) {
        continue;
      }
      x = xs[i] + t * ax;
      y = ys[i] + t * ay;
      // A point on each of the two segments, both offset to the crossing.
      const start = onSegment(i);
      const end = onSegment(j);
      // Dashes continue as if the loop had not been there.
      end.point.distance = start.point.distance;
      const skipped =
        points[j + 1].distance -
        end.point.distance -
        (1 - end.along) * (points[j + 1].distance - points[j].distance);
      for (let k = j + 1; k < points.length; ++k) {
        points[k] = {...points[k], distance: points[k].distance - skipped};
      }
      baseX.splice(i + 1, j - i, start.x, end.x);
      baseY.splice(i + 1, j - i, start.y, end.y);
      xs.splice(i + 1, j - i, x, x);
      ys.splice(i + 1, j - i, y, y);
      points.splice(i + 1, j - i, start.point, end.point);
      shifts.splice(i + 1, j - i, start.shift, end.shift);
      // The offsets of the two points are one, so there is nothing to cross.
      ++i;
      removed = true;
      break;
    }
  }
  if (!removed) {
    return unchanged;
  }
  // Crossings can leave points on top of each other.
  const cleanPoints = [points[0]];
  const cleanShifts = [shifts[0]];
  for (let i = 1; i < points.length; ++i) {
    const previous = cleanPoints[cleanPoints.length - 1];
    if (points[i].x === previous.x && points[i].y === previous.y) {
      continue;
    }
    cleanPoints.push(points[i]);
    cleanShifts.push(shifts[i]);
  }
  return cleanPoints.length < 2
    ? unchanged
    : {points: cleanPoints, shifts: cleanShifts};
}

/**
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokePoint} point Point.
 * @param {StrokeVector} previous Previous left normal.
 * @param {StrokeVector} next Next left normal.
 * @param {CanvasLineJoin} join Join.
 * @param {number} miterLimit Miter limit.
 */
function addJoin(writer, point, previous, next, join, miterLimit) {
  const dot = Math.max(
    -1,
    Math.min(1, previous.x * next.x + previous.y * next.y),
  );
  const cross = previous.x * next.y - previous.y * next.x;
  if (dot > 1 - 1e-12) {
    writer.pair(
      point.x,
      point.y,
      next.x,
      next.y,
      -next.x,
      -next.y,
      point.distance,
    );
    return;
  }
  const sumX = previous.x + next.x;
  const sumY = previous.y + next.y;
  const sumLength = Math.hypot(sumX, sumY);
  const joinX = sumLength ? sumX / sumLength : 0;
  const joinY = sumLength ? sumY / sumLength : 0;
  const cosHalf = joinX * next.x + joinY * next.y;
  const miterLength = cosHalf > 1e-12 ? 1 / cosHalf : Infinity;
  if (
    (join === 'miter' && miterLength <= Math.max(0, miterLimit)) ||
    (join === 'round' && roundJoinAsMiter(writer.radius, miterLength))
  ) {
    writer.pair(
      point.x,
      point.y,
      joinX * miterLength,
      joinY * miterLength,
      -joinX * miterLength,
      -joinY * miterLength,
      point.distance,
    );
    return;
  }

  const turnsLeft = cross >= 0;
  const angle = Math.atan2(cross, dot);
  // Beyond two half-widths the inner miter lies outside the stroke, and the
  // triangles back to it cover the exterior as well as the line.
  if (miterLength > 2) {
    writer.pair(
      point.x,
      point.y,
      previous.x,
      previous.y,
      -previous.x,
      -previous.y,
      point.distance,
    );
    addOuterJoin(writer, point, previous, angle, turnsLeft, join);
    writer.left = writer.vertex(
      point.x,
      point.y,
      next.x,
      next.y,
      point.distance,
      1,
    );
    writer.right = writer.vertex(
      point.x,
      point.y,
      -next.x,
      -next.y,
      point.distance,
      -1,
    );
    return;
  }

  const innerX = joinX * miterLength * (turnsLeft ? 1 : -1);
  const innerY = joinY * miterLength * (turnsLeft ? 1 : -1);
  const previousOuterX = turnsLeft ? -previous.x : previous.x;
  const previousOuterY = turnsLeft ? -previous.y : previous.y;
  if (turnsLeft) {
    writer.pair(
      point.x,
      point.y,
      innerX,
      innerY,
      previousOuterX,
      previousOuterY,
      point.distance,
    );
  } else {
    writer.pair(
      point.x,
      point.y,
      previousOuterX,
      previousOuterY,
      innerX,
      innerY,
      point.distance,
    );
  }

  addOuterJoin(writer, point, previous, angle, turnsLeft, join);
}

/**
 * @param {StrokeMeshWriter} writer Writer.
 * @param {StrokePoint} point Point.
 * @param {StrokeVector} previous Previous left normal.
 * @param {number} angle Signed turn from the previous normal to the next.
 * @param {boolean} turnsLeft The line turns left.
 * @param {CanvasLineJoin} join Join.
 */
function addOuterJoin(writer, point, previous, angle, turnsLeft, join) {
  const previousOuterX = turnsLeft ? -previous.x : previous.x;
  const previousOuterY = turnsLeft ? -previous.y : previous.y;
  const steps = join === 'round' ? arcSteps(angle, writer.arcStep) : 1;
  const hub = turnsLeft ? writer.left : writer.right;
  let outerIndex = turnsLeft ? writer.right : writer.left;
  for (let i = 1; i <= steps; ++i) {
    const currentAngle = (angle * i) / steps;
    const c = Math.cos(currentAngle);
    const s = Math.sin(currentAngle);
    const ex = previousOuterX * c - previousOuterY * s;
    const ey = previousOuterX * s + previousOuterY * c;
    const current = writer.vertex(
      point.x,
      point.y,
      ex,
      ey,
      point.distance,
      turnsLeft ? -1 : 1,
    );
    if (turnsLeft) {
      writer.triangle(hub, outerIndex, current);
      writer.right = current;
    } else {
      writer.triangle(hub, current, outerIndex);
      writer.left = current;
    }
    outerIndex = current;
  }
}

/**
 * Returns a function measuring a segment as it will be drawn. Coordinates the
 * GPU warps are run through the same grid it samples; where that grid has no
 * answer, the length before warping stands in.
 *
 * @param {import("./tessellate.js").TessellateOptions} reproj Options.
 * @return {function(number, number, number, number): number} Segment length.
 */
function drawnSegmentLength(reproj) {
  const warpGrid = reproj.warpGrid;
  if (reproj.projectToTarget || !warpGrid?.usable || !reproj.warpExtent) {
    return (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);
  }
  const sample = warpGridSampler(warpGrid, reproj.warpExtent);
  const a = [0, 0];
  const b = [0, 0];
  return (x1, y1, x2, y2) =>
    sample(x1, y1, a) && sample(x2, y2, b)
      ? Math.hypot(b[0] - a[0], b[1] - a[1])
      : Math.hypot(x2 - x1, y2 - y1);
}

/**
 * @param {ArrayLike<number>} xy Flat x/y pairs.
 * @param {import("./tessellate.js").TessellateOptions} reproj Options.
 * @return {ArrayLike<number>|null} Target coordinates.
 */
function projectCoordinates(xy, reproj) {
  return projectFlatCoordinates(
    xy,
    reproj.projectToTarget,
    reproj.maxSegmentLength,
    reproj.maxSpanX,
  );
}
