/**
 * @module ol/render/webgpu/buffers
 */
import {orderByKeys} from '../../array.js';
import {asArray} from '../../color.js';
import {getPatternImage} from '../../colorlike.js';
import {warn} from '../../console.js';
import {
  createEmpty,
  extend as extendExtent,
  intersects,
  isEmpty,
} from '../../extent.js';
import {clipFlatLineStrings} from '../../geom/flat/clip.js';
import {lineAnchors} from '../../geom/flat/lineanchors.js';
import {lineChunk} from '../../geom/flat/linechunk.js';
import {inflateEnds} from '../../geom/flat/orient.js';
import {matchingChunk} from '../../geom/flat/straightchunk.js';
import {fromCircle} from '../../geom/Polygon.js';
import ImageState from '../../ImageState.js';
import {
  defaultLineCap,
  defaultLineJoin,
  defaultMiterLimit,
} from '../../render/canvas.js';
import RenderFeature from '../../render/Feature.js';
import {getImageStyleData} from '../../render/ImageStyle.js';
import CircleStyle from '../../style/Circle.js';
import {getUid} from '../../util.js';
import {CollisionRecorder} from './collision.js';
import {
  CLASS_CIRCLE,
  CLASS_IMAGE,
  CLASS_LINE,
  CLASS_POLYGON,
  CLASS_TEXT,
  compareDraw,
} from './drawOrder.js';
import {buildGeometryBuffers, worldCopyShifts} from './geometryBuffers.js';
import {
  MAX_RASTER_SCALE,
  layoutLineLabel,
  layoutPointLabel,
} from './glyphLayout.js';
import {NumberSink} from './numberSink.js';
import {snapshotStyle} from './styleSnapshot.js';

/**
 * @typedef {Object} FilterExtentOptions
 * @property {import("../../extent.js").Extent} [filterExtent] Only build geometries that intersect this extent.
 * @property {number} [squaredTolerance] Simplify geometries to this squared
 * tolerance in map units, as Canvas does.
 * @property {Map<import("../../Feature.js").FeatureLike, import("../../extent.js").Extent>} [anchorExtents] Only build labels
 * and symbols of a feature in this map whose anchor lies in its extent.
 * @property {Array<import("../../extent.js").Extent>} [lineLabelExtents] Label
 * the part of a line in each of these extents, unless the text has an alignment.
 */

/**
 * @typedef {import("./tessellate.js").TessellateOptions & FilterExtentOptions} VectorReprojOptions
 */

/**
 * @typedef {Object} ResolvedStyleGeometry
 * @property {import("../../style/Style.js").default} style Style snapshot.
 * @property {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Resolved geometry.
 * @property {string} key Style/geometry key within the feature.
 */

/**
 * Resolve a feature's function styles and alternate geometries once.
 *
 * @param {import("../../Feature.js").FeatureLike} feature Feature.
 * @param {import("./style.js").StyleFunction} styleFunction Style function.
 * @param {number} resolution Resolution.
 * @param {number} zoom View zoom.
 * @param {import("./styleSnapshot.js").StyleSnapshots} [snapshots] Snapshot
 * the styles, and the geometries they carry, for reuse. Style functions may
 * change a shared style, or rewrite its geometry, for every feature they style.
 * @return {Array<ResolvedStyleGeometry>} Resolved style geometries.
 */
export function resolveFeatureStyles(
  feature,
  styleFunction,
  resolution,
  zoom,
  snapshots,
) {
  const geometry = feature.getGeometry();
  if (!geometry) {
    return [];
  }
  const featureStyle = feature.getStyleFunction();
  const styles = featureStyle
    ? featureStyle(feature, resolution)
    : styleFunction(feature, resolution, zoom);
  if (!styles) {
    return [];
  }
  const styleArray = Array.isArray(styles) ? styles : [styles];
  /** @type {Array<ResolvedStyleGeometry>} */
  const resolved = [];
  for (let s = 0; s < styleArray.length; ++s) {
    const style = snapshots
      ? snapshotStyle(styleArray[s], snapshots, s)
      : styleArray[s];
    const styledGeometry = style.getGeometryFunction()(feature) || geometry;
    if (!styledGeometry) {
      continue;
    }
    if (styledGeometry.getType() !== 'GeometryCollection') {
      resolved.push({style, geometry: styledGeometry, key: String(s)});
      continue;
    }
    const members =
      /** @type {import("../../geom/GeometryCollection.js").default} */ (
        styledGeometry
      ).getGeometriesArrayRecursive();
    for (let m = 0; m < members.length; ++m) {
      resolved.push({style, geometry: members[m], key: `${s}.${m}`});
    }
  }
  return resolved;
}

/**
 * Geometry types an image with `placement: 'line'` is drawn along.
 * @type {Set<string>}
 */
const LINE_IMAGE_TYPES = new Set([
  'LineString',
  'MultiLineString',
  'Polygon',
  'MultiPolygon',
]);

/**
 * Floats per point symbol instance: anchor (2), pixel offset (2), size (2),
 * fill color (4), hit color (4), stroke color (4), stroke width (1), and
 * radius (1). The hit color stays at offset 10.
 * @type {number}
 */
export const SYMBOL_STRIDE = 20;

/**
 * Floats per textured image instance: anchor (2), pixel offset (2), size (2),
 * atlas rectangle (4), hit color (4), opacity, rotation, and rotate-with-view.
 * @type {number}
 */
export const ICON_STRIDE = 17;

/**
 * @param {number} id Feature ref.
 * @return {Array<number>} RGBA 0-1.
 */
export function encodeHitColor(id) {
  return [
    (id & 255) / 255,
    ((id >> 8) & 255) / 255,
    ((id >> 16) & 255) / 255,
    1,
  ];
}

/**
 * @param {Array<number>} color RGBA 0-1 (or 0-255 from readPixels).
 * @return {number} Id.
 */
export function decodeHitColor(color) {
  const r = color[0] > 1 ? color[0] : color[0] * 255;
  const g = color[1] > 1 ? color[1] : color[1] * 255;
  const b = color[2] > 1 ? color[2] : color[2] * 255;
  return (Math.round(r) | (Math.round(g) << 8) | (Math.round(b) << 16)) >>> 0;
}

/**
 * Warn only once, because a pattern is usually used by many features.
 * @type {boolean}
 */
let patternWarned = false;

/**
 * Half of one 8-bit alpha step. A smaller alpha is stored as 0, which is what
 * the framebuffer would hold, and the fill and stroke builders then skip the
 * geometry instead of tessellating something that cannot be seen.
 * @type {number}
 */
const MIN_VISIBLE_ALPHA = 0.5 / 255;

/**
 * @param {import("../../color.js").Color|import("../../colorlike.js").ColorLike|import("../../colorlike.js").PatternDescriptor|null|undefined} color Color.
 * @return {Array<number>} RGBA 0-1. Canvas patterns and gradients cannot be
 * drawn and come out transparent.
 */
function toRgba(color) {
  if (typeof color !== 'string' && !Array.isArray(color)) {
    if (color && !patternWarned) {
      patternWarned = true;
      warn(
        'The WebGPU renderer cannot draw CanvasPattern or CanvasGradient colors, and draws them transparent. Use a PatternDescriptor for polygon fill patterns.',
      );
    }
    return [0, 0, 0, 0];
  }
  const array = asArray(color);
  let alpha = array[3] ?? 1;
  if (!(alpha >= MIN_VISIBLE_ALPHA)) {
    alpha = 0;
  }
  return [array[0] / 255, array[1] / 255, array[2] / 255, alpha];
}

/**
 * @typedef {import("./geometryBuffers.js").LocalGrid} LocalGrid
 */

/**
 * @typedef {Object} VectorBuffers
 * @property {Int16Array} fillPositions Fill positions in grid units.
 * @property {Uint32Array} fillStyles Style index per fill vertex.
 * @property {Uint32Array} fillIndices Fill indices.
 * @property {Float32Array} fillExtrusions Outward offset and coverage per
 *     fill vertex. See `geometryBuffers.js`.
 * @property {Int16Array} strokePositions Stroke positions in grid units.
 * @property {Float32Array} strokeAttributes Normal x, normal y, width signed
 *     by the side of the line, distance along the line in drawn map units, and
 *     cap end, per stroke vertex.
 * @property {Float32Array} strokeOffsets Line offset per stroke vertex. See
 *     `geometryBuffers.js`.
 * @property {Uint32Array} strokeStyles Style index per stroke vertex.
 * @property {Uint32Array} strokeIndices Stroke indices.
 * @property {Float32Array} styles Styles, `STYLE_STRIDE` floats each.
 * @property {LocalGrid} grid Grid the positions are expressed in.
 * @property {Float32Array} symbolInstances Symbol instances.
 * @property {Float32Array} iconInstances Icon instances.
 * @property {Array<import("./glyphLayout.js").GlyphInstance>} glyphs Glyphs.
 * @property {Array<import("./declutter.js").Label>} labels Declutter labels.
 * @property {Object<number, import("../../Feature.js").FeatureLike>} featuresByRef Hit refs.
 * @property {Object<number, import("../../geom/Geometry.js").default|import("../../render/Feature.js").default>} geometriesByRef
 * Geometries the hit refs were drawn with, where it is not the feature's own.
 * @property {Array<import("../../webgpu/ImageAtlas.js").ImageAtlasEntry>} imageEntries Image atlas entries the icons and pattern fills are drawn from.
 * @property {Array<import("./drawOrder.js").DrawCommand>} commands Paint order.
 */

/**
 * Floats per style table entry: color (4), hit color (4), up to eight dash
 * lengths (8), and dash offset, dash pattern length, dash count, and dash cap
 * (4), matching the `Style` struct of the vector shaders. A fill has no dashes,
 * so its first four dash lengths hold the atlas rectangle of its pattern
 * instead, with a zero width when there is none, the fifth holds the pattern's
 * scale, and the final four values hold displacement x, displacement y,
 * displacement anchor, and padding.
 * @type {number}
 */
export const STYLE_STRIDE = 20;

/**
 * Most dash lengths a style table entry holds. Longer patterns are truncated.
 * @type {number}
 */
const MAX_DASHES = 8;

/**
 * Normalizes a line dash the way Canvas does: an odd number of lengths is
 * repeated to make it even, and a pattern with a negative or non-finite length,
 * or only zero lengths, means a solid line.
 *
 * @param {Array<number>|null|undefined} lineDash Line dash, in CSS pixels.
 * @return {Array<number>} Dash lengths, empty for a solid line.
 */
export function normalizeLineDash(lineDash) {
  if (!lineDash || lineDash.length === 0) {
    return [];
  }
  let total = 0;
  for (const length of lineDash) {
    if (!(length >= 0) || !isFinite(length)) {
      return [];
    }
    total += length;
  }
  if (total === 0) {
    return [];
  }
  const dashes =
    lineDash.length % 2 === 1 ? lineDash.concat(lineDash) : lineDash.slice();
  return dashes.slice(0, MAX_DASHES);
}

/**
 * @classdesc
 * Collects the distinct styles of a batch, so vertices only carry an index
 * instead of the `STYLE_STRIDE` floats of a style.
 */
class StyleTable {
  constructor() {
    /**
     * @type {Array<number>}
     */
    this.values = [];

    /**
     * @private
     * @type {Map<string, number>}
     */
    this.indices_ = new Map();
  }

  /**
   * @param {Array<number>} color RGBA 0-1.
   * @param {Array<number>} hit Hit color RGBA 0-1.
   * @param {Array<number>} [lineDash] Dash lengths in CSS pixels, as returned
   * by `normalizeLineDash`. Empty or omitted for a solid line.
   * @param {number} [lineDashOffset] Dash offset in CSS pixels.
   * @param {number} [dashCap] Half the line width in CSS pixels for square
   * dash caps, its negative for round ones, 0 for butt.
   * @param {import("../../coordinate.js").Coordinate} [fillDisplacement] Fill
   * displacement in CSS pixels. Omitted for strokes.
   * @param {'map'|'viewport'} [fillDisplacementAnchor] Fill displacement anchor.
   * @return {number} Style index.
   */
  add(
    color,
    hit,
    lineDash = [],
    lineDashOffset = 0,
    dashCap = 0,
    fillDisplacement,
    fillDisplacementAnchor = 'map',
  ) {
    const displacementKey = fillDisplacement
      ? `|${fillDisplacement.join(',')}|${fillDisplacementAnchor}`
      : '';
    const key =
      color.join(',') +
      '|' +
      hit.join(',') +
      '|' +
      lineDash.join(',') +
      '|' +
      (lineDash.length ? lineDashOffset : 0) +
      '|' +
      (lineDash.length ? dashCap : 0) +
      displacementKey;
    const existing = this.indices_.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const index = this.values.length / STYLE_STRIDE;
    this.values.push(...color, ...hit);
    let total = 0;
    for (let i = 0; i < MAX_DASHES; ++i) {
      const length = lineDash[i] ?? 0;
      total += length;
      this.values.push(length);
    }
    if (fillDisplacement) {
      this.values.push(
        fillDisplacement[0],
        fillDisplacement[1],
        fillDisplacementAnchor === 'map' ? 1 : 0,
        0,
      );
    } else {
      this.values.push(
        lineDash.length ? lineDashOffset : 0,
        total,
        lineDash.length,
        lineDash.length ? dashCap : 0,
      );
    }
    this.indices_.set(key, index);
    return index;
  }

  /**
   * @param {Array<number>} rect Pattern rectangle in the image atlas: x, y,
   * width, and height in texels.
   * @param {number} scale Pattern scale.
   * @param {Array<number>} hit Hit color RGBA 0-1.
   * @param {import("../../coordinate.js").Coordinate} fillDisplacement Fill
   * displacement in CSS pixels.
   * @param {'map'|'viewport'} fillDisplacementAnchor Fill displacement anchor.
   * @return {number} Style index.
   */
  addPattern(rect, scale, hit, fillDisplacement, fillDisplacementAnchor) {
    const key =
      'pattern|' +
      rect.join(',') +
      '|' +
      scale +
      '|' +
      hit.join(',') +
      '|' +
      fillDisplacement.join(',') +
      '|' +
      fillDisplacementAnchor;
    const existing = this.indices_.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const index = this.values.length / STYLE_STRIDE;
    this.values.push(
      1,
      1,
      1,
      1,
      ...hit,
      ...rect,
      scale,
      0,
      0,
      0,
      fillDisplacement[0],
      fillDisplacement[1],
      fillDisplacementAnchor === 'map' ? 1 : 0,
      0,
    );
    this.indices_.set(key, index);
    return index;
  }
}

/**
 * Fallback extent for the local grid when the caller has no clip extent.
 *
 * @param {Array<import("../../Feature.js").FeatureLike>} features Features.
 * @return {import("../../extent.js").Extent} Extent.
 */
function boundsOf(features) {
  const extent = createEmpty();
  for (const feature of features) {
    const geometry = feature.getGeometry();
    if (geometry) {
      extendExtent(extent, geometry.getExtent());
    }
  }
  return isEmpty(extent) ? [0, 0, 0, 0] : extent;
}

/**
 * Labels, symbols, and hit references. These stay on the main thread because
 * they need the font atlas and the feature objects.
 *
 * @typedef {Object} LabelData
 * @property {Float32Array} symbolInstances Symbol instances.
 * @property {Float32Array} iconInstances Icon instances.
 * @property {Array<import("./glyphLayout.js").GlyphInstance>} glyphs Glyphs.
 * @property {Array<import("./declutter.js").Label>} labels Declutter labels.
 * @property {Object<number, import("../../Feature.js").FeatureLike>} featuresByRef Hit refs.
 * @property {Object<number, import("../../geom/Geometry.js").default|import("../../render/Feature.js").default>} geometriesByRef
 * Geometries the hit refs were drawn with, where it is not the feature's own.
 * @property {Array<import("../../style/Image.js").default|import("../../style/Fill.js").default>} pendingImageStyles Images and pattern fills being loaded.
 * @property {Array<import("../../webgpu/ImageAtlas.js").ImageAtlasEntry>} imageEntries Image atlas entries the icons and pattern fills are drawn from.
 * @property {import("./collision.js").CollisionRecords} [collisions] Collision
 * records of the labels, if requested.
 */

/**
 * Features in uid order, which is the order they are rendered in without a
 * render order function. Features already in that order are returned as is.
 * @param {Array<import("../../Feature.js").FeatureLike>} features Features.
 * @return {Array<import("../../Feature.js").FeatureLike>} Features in uid order.
 */
export function inUidOrder(features) {
  const uids = new Float64Array(features.length);
  for (let i = 0; i < features.length; ++i) {
    uids[i] = Number(getUid(features[i]));
  }
  return orderByKeys(features, [uids]);
}

/**
 * Style evaluation and geometry extraction, with the resulting tessellation
 * work described as plain data so it can run here or on a worker.
 *
 * The features are processed by `run()`, which stops when a deadline passes
 * and can be called again to continue, so a large tile does not have to block
 * a frame. `finish()` then returns the work and the labels.
 */
export class VectorRequestBuilder {
  /**
   * @param {Array<import("../../Feature.js").FeatureLike>} features Features.
   * @param {import("./style.js").StyleFunction} styleFunction Style function.
   * @param {number} resolution Resolution.
   * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
   * @param {VectorReprojOptions} [reproj] Reprojection options.
   * @param {number} [pixelRatio] Device pixel ratio for glyph rasterization.
   * @param {number} [zoom] View zoom level, for `['zoom']` expressions.
   * @param {import("../../render.js").OrderFunction|null} [renderOrder] Feature order. The default is uid order.
   * @param {import("../../webgpu/ImageAtlas.js").default} [imageAtlas] Image atlas.
   * @param {WeakMap<import("../../Feature.js").FeatureLike, Array<ResolvedStyleGeometry>>} [styleCache] Resolved style cache.
   */
  constructor(
    features,
    styleFunction,
    resolution,
    atlas,
    reproj,
    pixelRatio = 1,
    zoom = NaN,
    renderOrder,
    imageAtlas,
    styleCache,
  ) {
    /**
     * @private
     */
    this.features_ = features;

    /**
     * @private
     */
    this.styleFunction_ = styleFunction;

    /**
     * @private
     */
    this.resolution_ = resolution;

    /**
     * @private
     */
    this.reproj_ = reproj;

    /**
     * @private
     */
    this.zoom_ = zoom;

    /**
     * @private
     */
    this.styleCache_ = styleCache;

    /**
     * @private
     * @type {import("./styleSnapshot.js").StyleSnapshots|undefined}
     */
    this.snapshots_ = styleCache ? [] : undefined;

    /**
     * @private
     * @type {StyleTable}
     */
    this.styleTable_ = new StyleTable();

    /**
     * @private
     * @type {BuildState}
     */
    this.state_ = {
      jobs: [],
      coordinates: new NumberSink(Float64Array),
      symbolInstances: [],
      iconInstances: [],
      glyphs: [],
      labels: [],
      styleTable: this.styleTable_,
      atlas,
      imageAtlas,
      pendingImageStyles: new Set(),
      imageEntries: new Set(),
      reproj,
      resolution,
      pixelRatio,
      nextPairId: 1,
      nextSequence: 0,
      anchorExtent: undefined,
      viewDependent: !styleFunction.viewIndependent,
    };

    /**
     * @private
     * @type {Object<number, import("../../Feature.js").FeatureLike>}
     */
    this.featuresByRef_ = {};

    /**
     * @private
     * @type {Object<number, import("../../geom/Geometry.js").default|import("../../render/Feature.js").default>}
     */
    this.geometriesByRef_ = {};

    /**
     * Geometries of the feature being processed, in ref order.
     * @private
     * @type {Array<import("../../geom/Geometry.js").default|import("../../render/Feature.js").default>}
     */
    this.featureGeometries_ = [];

    /**
     * Indices into `featureGeometries_`, for features with many geometries.
     * @private
     * @type {Map<import("../../geom/Geometry.js").default|import("../../render/Feature.js").default, number>}
     */
    this.featureGeometryIndices_ = new Map();

    /**
     * Hit colors of the feature being processed, by ref.
     * @private
     * @type {Array<Array<number>>}
     */
    this.featureHits_ = [];

    /**
     * @private
     * @type {number}
     */
    this.featureIndex_ = 0;

    /**
     * Position in the sorted features.
     * @private
     * @type {number}
     */
    this.position_ = 0;

    /**
     * @private
     * @type {Array<import("../../Feature.js").FeatureLike>}
     */
    this.sorted_ = renderOrder
      ? features.slice().sort(renderOrder)
      : inUidOrder(features);

    /**
     * @private
     * @type {CollisionRecorder|null}
     */
    this.collisions_ = null;
  }

  /**
   * Process features until all are done or the deadline has passed.
   * @param {number} [deadline] `performance.now()` time to stop at.
   * @return {boolean} All features are processed.
   */
  run(deadline = Infinity) {
    const sorted = this.sorted_;
    const state = this.state_;
    const reproj = this.reproj_;
    const styleCache = this.styleCache_;
    while (this.position_ < sorted.length) {
      const feature = sorted[this.position_++];
      if (feature.getStyleFunction()) {
        state.viewDependent = true;
      }
      let resolved = styleCache?.get(feature);
      if (!resolved) {
        resolved = resolveFeatureStyles(
          feature,
          this.styleFunction_,
          this.resolution_,
          this.zoom_,
          this.snapshots_,
        );
        styleCache?.set(feature, resolved);
      }
      if (resolved.length) {
        const labelId = Number(getUid(feature));
        state.anchorExtent = reproj?.anchorExtents?.get(feature);
        const firstRef = this.featureIndex_ + 1;
        let lastGeometry = null;
        let lastRef = 0;
        /** @type {Array<number>|null} */
        let lastHit = null;

        for (const item of resolved) {
          const geometry = item.geometry;
          if (
            reproj?.filterExtent &&
            !intersects(geometry.getExtent(), reproj.filterExtent)
          ) {
            continue;
          }
          if (geometry !== lastGeometry) {
            lastRef =
              lastGeometry === null
                ? this.addRef_(feature, geometry)
                : this.refForGeometry_(feature, geometry, firstRef);
            lastHit = this.featureHits_[lastRef - firstRef];
            lastGeometry = geometry;
          }
          appendStyledGeometry(
            state,
            geometry,
            item.style,
            item.key,
            /** @type {Array<number>} */ (lastHit),
            labelId,
            lastRef,
          );
        }
        this.featureHits_.length = 0;
        if (this.featureGeometries_.length) {
          this.featureGeometries_.length = 0;
          this.featureGeometryIndices_.clear();
        }
      }
      if (deadline !== Infinity && performance.now() >= deadline) {
        break;
      }
    }
    this.collisions_?.add(state.labels, state.glyphs);
    return this.position_ >= sorted.length;
  }

  /**
   * Give a geometry of a feature the next hit ref.
   * @param {import("../../Feature.js").FeatureLike} feature Feature.
   * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Geometry.
   * @return {number} Ref.
   * @private
   */
  addRef_(feature, geometry) {
    const ref = ++this.featureIndex_;
    this.featuresByRef_[ref] = feature;
    if (geometry !== feature.getGeometry()) {
      this.geometriesByRef_[ref] = geometry;
    }
    this.featureHits_.push(encodeHitColor(ref));
    return ref;
  }

  /**
   * The hit ref of a geometry of a feature that draws more than one.
   * @param {import("../../Feature.js").FeatureLike} feature Feature.
   * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Geometry.
   * @param {number} firstRef Ref of the feature's first geometry.
   * @return {number} Ref.
   * @private
   */
  refForGeometry_(feature, geometry, firstRef) {
    const geometries = this.featureGeometries_;
    const indices = this.featureGeometryIndices_;
    if (!geometries.length) {
      geometries.push(
        this.geometriesByRef_[firstRef] ||
          /** @type {import("../../geom/Geometry.js").default} */ (
            feature.getGeometry()
          ),
      );
    }
    const index =
      geometries.length > 16
        ? (indices.get(geometry) ?? -1)
        : geometries.indexOf(geometry);
    if (index !== -1) {
      return firstRef + index;
    }
    geometries.push(geometry);
    if (geometries.length === 17) {
      for (let i = 0; i < geometries.length; ++i) {
        indices.set(geometries[i], i);
      }
    } else if (geometries.length > 17) {
      indices.set(geometry, geometries.length - 1);
    }
    return this.addRef_(feature, geometry);
  }

  /**
   * Record the collision boxes of the labels while they are built, see
   * `CollisionRecorder`.
   * @param {number} margin Margin around text and images, in pixels.
   */
  recordCollisions(margin) {
    this.collisions_ = new CollisionRecorder(margin);
    this.collisions_.add(this.state_.labels, this.state_.glyphs);
  }

  /**
   * @return {boolean} Styles or placements of the features processed so far
   * depend on the resolution or zoom.
   */
  dependsOnView() {
    return this.state_.viewDependent;
  }

  /**
   * @return {{request: import("./geometryBuffers.js").GeometryRequest, labelData: LabelData}} Work and labels.
   */
  finish() {
    const {
      jobs,
      coordinates,
      symbolInstances,
      iconInstances,
      glyphs,
      labels,
      pendingImageStyles,
      imageEntries,
    } = this.state_;
    const reproj = this.reproj_;
    // Before packing, which moves the glyphs of the labels.
    this.collisions_?.add(labels, glyphs);
    const collisions = this.collisions_?.finish();

    // The GPU stores anchors as float32. An absolute web mercator coordinate is
    // only good to about a metre there, which is several pixels once the view is
    // past zoom 16, and the error changes with the view matrix — labels shake
    // while the local-grid geometry stays still. Keep the anchor relative to the
    // same origin the grid uses; the label matrix adds it back in float64.
    // Glyph instances stay absolute until they are packed, because declutter
    // still projects them on the CPU.
    packLabelsInDrawOrder(labels, glyphs, symbolInstances, iconInstances);

    const gridExtent = reproj?.clipExtent || boundsOf(this.features_);
    const originX = gridExtent[0];
    const originY = gridExtent[1];
    for (let i = 0; i < symbolInstances.length; i += SYMBOL_STRIDE) {
      symbolInstances[i] -= originX;
      symbolInstances[i + 1] -= originY;
    }
    for (let i = 0; i < iconInstances.length; i += ICON_STRIDE) {
      iconInstances[i] -= originX;
      iconInstances[i + 1] -= originY;
    }

    return {
      request: {
        jobs,
        coordinates: /** @type {Float64Array} */ (coordinates.finish()),
        styles: new Float32Array(this.styleTable_.values),
        gridExtent,
        clipExtent: reproj?.clipExtent,
        maxSegmentLength: reproj?.maxSegmentLength,
        maxSpanX: reproj?.maxSpanX,
        worldWidth: reproj?.worldWidth,
        warpGrid: reproj?.warpGrid,
        warpExtent: reproj?.warpExtent,
        maxTargetError: reproj?.maxTargetError,
        maxTargetEdge: reproj?.maxTargetEdge,
        projectToTarget: reproj?.projectToTarget,
        squaredTolerance: reproj?.squaredTolerance,
        offsetResolution: this.resolution_,
      },
      labelData: {
        symbolInstances: new Float32Array(symbolInstances),
        iconInstances: new Float32Array(iconInstances),
        glyphs,
        labels,
        featuresByRef: this.featuresByRef_,
        geometriesByRef: this.geometriesByRef_,
        pendingImageStyles: Array.from(pendingImageStyles),
        imageEntries: Array.from(imageEntries),
        collisions,
      },
    };
  }
}

/**
 * Style evaluation and geometry extraction, with the resulting tessellation
 * work described as plain data so it can run here or on a worker.
 *
 * @param {Array<import("../../Feature.js").FeatureLike>} features Features.
 * @param {import("./style.js").StyleFunction} styleFunction Style function.
 * @param {number} resolution Resolution.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {VectorReprojOptions} [reproj] Reprojection options.
 * @param {number} [pixelRatio] Device pixel ratio for glyph rasterization.
 * @param {number} [zoom] View zoom level, for `['zoom']` expressions.
 * @param {import("../../render.js").OrderFunction|null} [renderOrder] Feature order. The default is uid order.
 * @param {import("../../webgpu/ImageAtlas.js").default} [imageAtlas] Image atlas.
 * @param {WeakMap<import("../../Feature.js").FeatureLike, Array<ResolvedStyleGeometry>>} [styleCache] Resolved style cache.
 * @return {{request: import("./geometryBuffers.js").GeometryRequest, labelData: LabelData}} Work and labels.
 */
export function buildVectorRequest(
  features,
  styleFunction,
  resolution,
  atlas,
  reproj,
  pixelRatio = 1,
  zoom = NaN,
  renderOrder,
  imageAtlas,
  styleCache,
) {
  const builder = new VectorRequestBuilder(
    features,
    styleFunction,
    resolution,
    atlas,
    reproj,
    pixelRatio,
    zoom,
    renderOrder,
    imageAtlas,
    styleCache,
  );
  builder.run();
  return builder.finish();
}

/**
 * What one `buildVectorRequest()` call accumulates, shared by every geometry it
 * draws.
 *
 * @typedef {Object} BuildState
 * @property {Array<import("./geometryBuffers.js").GeometryJob>} jobs Fill and stroke jobs.
 * @property {NumberSink} coordinates Shared x/y pairs the jobs refer to.
 * @property {Array<number>} symbolInstances Point symbol instances, `SYMBOL_STRIDE` floats each.
 * @property {Array<number>} iconInstances Icon instances, `ICON_STRIDE` floats each.
 * @property {Array<import("./glyphLayout.js").GlyphInstance>} glyphs Glyphs.
 * @property {Array<import("./declutter.js").Label>} labels Declutter labels.
 * @property {StyleTable} styleTable Style table.
 * @property {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @property {import("../../webgpu/ImageAtlas.js").default|undefined} imageAtlas Image atlas.
 * @property {Set<import("../../style/Image.js").default|import("../../style/Fill.js").default>} pendingImageStyles Images and pattern fills being loaded.
 * @property {Set<import("../../webgpu/ImageAtlas.js").ImageAtlasEntry>} imageEntries Image atlas entries drawn from.
 * @property {VectorReprojOptions|undefined} reproj Reprojection options.
 * @property {number} resolution Resolution.
 * @property {number} pixelRatio Device pixel ratio for glyph rasterization.
 * @property {number} nextPairId Next image and text pair id.
 * @property {number} nextSequence Next render sequence.
 * @property {import("../../extent.js").Extent|undefined} anchorExtent Extent the anchors of the current feature's labels and symbols must lie in.
 * @property {boolean} viewDependent Styles or placements depend on the resolution or zoom.
 */

/**
 * @param {import("../../extent.js").Extent|undefined} extent Extent, min inclusive, max exclusive.
 * @param {import("../../coordinate.js").Coordinate|undefined} anchor Anchor.
 * @return {boolean} There is no extent, or the anchor lies in it.
 */
function inAnchorExtent(extent, anchor) {
  if (!extent || !anchor) {
    return true;
  }
  return (
    anchor[0] >= extent[0] &&
    anchor[0] < extent[2] &&
    anchor[1] >= extent[1] &&
    anchor[1] < extent[3]
  );
}

/**
 * Sides for drawing a circle as a regular polygon, so the straight edges stay
 * within half a pixel of the arc.
 *
 * @param {number} radius Radius in map units.
 * @param {number} resolution Map units per pixel.
 * @return {number} Side count, from 32 to 128.
 */
function circleSides(radius, resolution) {
  if (!(radius > 0) || !(resolution > 0)) {
    return 32;
  }
  const sides = Math.ceil(Math.PI * Math.sqrt(radius / resolution));
  return Math.max(32, Math.min(128, sides));
}

/**
 * Append the fills, strokes, symbols, and labels that one style gives one
 * geometry. A geometry collection is drawn by calling this once per member,
 * each with its own `styleKey` so their labels keep distinct identities.
 *
 * @param {BuildState} state Build state.
 * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geom Geometry, never a collection.
 * @param {import("../../style/Style.js").default} style Style.
 * @param {string} styleKey Style index, plus member index for a collection member.
 * @param {Array<number>} hit Hit color of the feature.
 * @param {number} labelId Stable label id of the feature.
 * @param {number} featureRef Feature ref.
 */
function appendStyledGeometry(
  state,
  geom,
  style,
  styleKey,
  hit,
  labelId,
  featureRef,
) {
  const {jobs, coordinates, glyphs, labels, styleTable, atlas, reproj} = state;
  const zIndex = style.getZIndex() || 0;
  const type = geom.getType();
  const sequence = state.nextSequence++;
  /** @type {import("./drawOrder.js").DrawStamp} */
  const stamp = {
    zIndex,
    classRank: classRankFor(type),
    sequence,
    featureRef,
  };
  const fill = style.getFill();
  const stroke = style.getStroke();
  const image = style.getImage();
  const text = style.getText();
  const rawText = text?.getText();
  const textKey = Array.isArray(rawText) ? rawText.join('\n') : rawText || '';
  // Not the feature id: vector tile ids are only unique within one tile, so
  // the same label from a neighbor or another zoom level would never match.
  const featureKey = type + '|' + textKey;

  if (type === 'Circle' && (fill || stroke)) {
    state.viewDependent = true;
    const circle = /** @type {import("../../geom/Circle.js").default} */ (geom);
    const polygon = fromCircle(
      circle,
      circleSides(circle.getRadius(), state.resolution),
    );
    if (fill) {
      appendFills(
        polygon,
        fill,
        hit,
        jobs,
        coordinates,
        styleTable,
        state,
        stamp,
        !stroke,
      );
    }
    if (stroke) {
      appendStrokes(polygon, stroke, hit, jobs, coordinates, styleTable, stamp);
    }
  } else if (fill && (type === 'Polygon' || type === 'MultiPolygon')) {
    appendFills(
      /** @type {any} */ (geom),
      fill,
      hit,
      jobs,
      coordinates,
      styleTable,
      state,
      stamp,
      !stroke,
    );
  }
  if (stroke?.getOffset()) {
    // Loops of the offset line are removed at the build resolution.
    state.viewDependent = true;
  }
  if (
    stroke &&
    type !== 'Point' &&
    type !== 'MultiPoint' &&
    type !== 'Circle'
  ) {
    appendStrokes(
      /** @type {any} */ (geom),
      stroke,
      hit,
      jobs,
      coordinates,
      styleTable,
      stamp,
    );
  }

  const placement = text?.getPlacement ? text.getPlacement() : 'point';
  const linePlacement =
    text &&
    placement === 'line' &&
    (type === 'LineString' || type === 'MultiLineString');
  /** @type {Array<number>} */
  const anchorParts = [];
  /** @type {Array<number>} */
  const anchorWidths = [];
  const imageAnchors =
    image && (type === 'Point' || type === 'MultiPoint')
      ? getAnchors(/** @type {any} */ (geom), reproj, anchorParts)
      : [];
  const textAnchors =
    text && !linePlacement
      ? getAnchors(/** @type {any} */ (geom), reproj, anchorParts, anchorWidths)
      : [];
  if (image?.getPlacement?.() === 'line' && LINE_IMAGE_TYPES.has(type)) {
    state.viewDependent = true;
    const placed = lineImageAnchors(geom, image, state.resolution, reproj);
    for (let a = 0; a < placed.length; ++a) {
      if (!inAnchorExtent(state.anchorExtent, placed[a].anchor)) {
        continue;
      }
      appendImageLabel(state, image, placed[a].anchor, hit, {
        priority: -zIndex,
        zIndex,
        classRank: CLASS_IMAGE,
        sequence,
        featureRef,
        id: labelId,
        pairId: undefined,
        optional: undefined,
        identityKey: `${featureKey}|${styleKey}|line|${placed[a].part}|image`,
        rotation: placed[a].rotation,
      });
    }
  }
  const maxAnchors = Math.max(imageAnchors.length, textAnchors.length);
  // without an optional setting, a pair only hides together when both declutter
  const independent =
    (image?.getDeclutterMode?.() || 'declutter') !== 'declutter' ||
    (text?.getDeclutterMode?.() || 'declutter') !== 'declutter';
  const imageOptional = image?.getOptional?.() ?? independent;
  const textOptional = text?.getOptional?.() ?? independent;
  const fitToWidth = anchorWidths.length > 0 && !text?.getOverflow();
  for (let a = 0; a < maxAnchors; ++a) {
    if (
      !inAnchorExtent(state.anchorExtent, imageAnchors[a] || textAnchors[a])
    ) {
      continue;
    }
    const pid =
      imageAnchors[a] && textAnchors[a] ? state.nextPairId++ : undefined;
    if (image && imageAnchors[a]) {
      appendImageLabel(state, image, imageAnchors[a], hit, {
        priority: -zIndex,
        zIndex,
        classRank: CLASS_IMAGE,
        sequence,
        featureRef,
        id: labelId,
        pairId: pid,
        optional: pid ? imageOptional : undefined,
        identityKey: `${featureKey}|${styleKey}|${anchorParts[a]}|${pid ? 'pair' : 'image'}`,
      });
    }
    if (!text || !textAnchors[a]) {
      continue;
    }
    const start = glyphs.length;
    const box = layoutPointLabel(
      glyphs,
      text,
      textAnchors[a],
      atlas,
      hit,
      state.pixelRatio,
    );
    if (!box) {
      continue;
    }
    const [x1, y1, x2, y2] = box.textBox;
    if (fitToWidth) {
      const textStroke = text.getStroke();
      // the width of the label image of Canvas 2D
      const width =
        x2 -
        x1 +
        ((textStroke ? (textStroke.getWidth() ?? 1) : 0) + 2) *
          text.getScaleArray()[0];
      if (!(anchorWidths[a] / state.resolution >= width)) {
        glyphs.length = start;
        continue;
      }
      state.viewDependent = true;
    }
    labels.push({
      minX: box.minX,
      minY: box.minY,
      maxX: box.maxX,
      maxY: box.maxY,
      priority: -zIndex,
      zIndex,
      classRank: CLASS_TEXT,
      sequence,
      featureRef,
      id: labelId,
      mode: text.getDeclutterMode?.() || 'declutter',
      pairId: pid,
      optional: pid ? textOptional : undefined,
      padding: text.getPadding() || [0, 0, 0, 0],
      glyphStart: start,
      glyphCount: glyphs.length - start,
      layout: glyphs[start] ? undefined : box.layout,
      hitColor: hit,
      text: textKey,
      anchor: textAnchors[a],
      // collides with its text box, not with the glyph quads
      corners: [x1, y1, x2, y1, x2, y2, x1, y2],
      rotation: text.getRotation() || 0,
      rotateWithView: !!text.getRotateWithView(),
      identityKey: `${featureKey}|${styleKey}|${anchorParts[a]}|${pid ? 'pair' : 'text'}`,
    });
  }
  if (!linePlacement) {
    return;
  }
  state.viewDependent = true;
  let flat = /** @type {any} */ (geom).getFlatCoordinates();
  let ends =
    type === 'MultiLineString'
      ? /** @type {any} */ (geom).getEnds()
      : [flat.length];
  let stride = /** @type {any} */ (geom).getStride();
  const repeat = text.getRepeat?.();
  const maxAngle = text.getMaxAngle?.() ?? Math.PI / 4;
  const gridCenterX = wrapGridCenterX(reproj);
  const projectToTarget =
    reproj?.projectAnchorsToTarget || reproj?.projectToTarget;
  if (reproj?.lineLabelExtents && text.getTextAlign() === undefined) {
    const clipped = reproj.lineLabelExtents.map((extent) =>
      clipFlatLineStrings(flat, ends, stride, extent),
    );
    flat = [];
    ends = [];
    stride = 2;
    for (const part of clipped) {
      ends.push(...part.ends.map((end) => end + flat.length));
      flat.push(...part.flatCoordinates);
    }
  }
  let offset = 0;
  let lineIndex = 0;
  for (const end of ends) {
    ++lineIndex;
    const lineStart = offset;
    const line = [];
    for (let i = offset; i < end; i += stride) {
      line.push(flat[i], flat[i + 1]);
    }
    offset = end;
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < line.length; i += 2) {
      minX = Math.min(minX, line[i]);
      maxX = Math.max(maxX, line[i]);
    }
    const clipExtent = reproj?.clipExtent;
    const shifts =
      gridCenterX !== undefined && clipExtent
        ? worldCopyShifts(
            minX,
            maxX,
            gridCenterX,
            clipExtent[0],
            clipExtent[2],
            /** @type {number} */ (reproj?.worldWidth),
          )
        : [0];
    for (const shift of shifts) {
      let pathIndex = 0;
      let placed = line;
      if (projectToTarget) {
        placed = projectLine(
          flat,
          lineStart,
          end,
          stride,
          shift,
          projectToTarget,
        );
      } else if (shift !== 0) {
        placed = line.map((value, index) =>
          index % 2 === 0 ? value + shift : value,
        );
      }
      if (placed.length < 4) {
        continue;
      }
      const chunks = repeat
        ? lineChunk(repeat * state.resolution, placed, 0, placed.length, 2)
        : [placed];
      for (let chunk of chunks) {
        if (text.getTextAlign() === undefined) {
          const range = matchingChunk(maxAngle, chunk, 0, chunk.length, 2);
          chunk = chunk.slice(range[0], range[1]);
        }
        const start = glyphs.length;
        const box = layoutLineLabel(
          glyphs,
          text,
          chunk,
          state.resolution,
          atlas,
          hit,
          state.pixelRatio,
        );
        if (!box) {
          ++pathIndex;
          continue;
        }
        const count = glyphs.length - start;
        const middle = glyphs[start + Math.floor(count / 2)];
        if (
          middle &&
          !inAnchorExtent(state.anchorExtent, [middle.x, middle.y])
        ) {
          glyphs.length = start;
          ++pathIndex;
          continue;
        }
        labels.push({
          minX: box.minX,
          minY: box.minY,
          maxX: box.maxX,
          maxY: box.maxY,
          priority: -zIndex,
          zIndex,
          classRank: CLASS_TEXT,
          sequence,
          featureRef,
          id: labelId,
          mode: text.getDeclutterMode?.() || 'declutter',
          padding: text.getPadding() || [0, 0, 0, 0],
          glyphStart: start,
          glyphCount: count,
          text: textKey,
          anchor: middle ? [middle.x, middle.y] : undefined,
          identityKey: `${featureKey}|${styleKey}|line|${lineIndex}|${pathIndex}`,
        });
        ++pathIndex;
      }
    }
  }
}

/**
 * Append one point symbol instance, laid out as `SYMBOL_STRIDE` describes.
 *
 * A circle style is drawn as Canvas draws it: a fill inside a stroke centred on
 * the radius, with no fill at all when the style has none. Any other image is
 * drawn as a disc filling its size, in its fill color or a placeholder orange.
 *
 * @param {Array<number>} symbolInstances Symbol instances.
 * @param {import("../../style/Image.js").default} image Image style.
 * @param {import("../../coordinate.js").Coordinate} anchor Anchor.
 * @param {Array<number>} hit Hit color.
 * @return {number} Index of the new instance.
 */
function appendSymbolInstance(symbolInstances, image, anchor, hit) {
  const size = image.getSize() || [16, 16];
  const scaleArray = image.getScaleArray?.() || [1, 1];
  const scaleX = Array.isArray(scaleArray) ? scaleArray[0] : 1;
  const scaleY = Array.isArray(scaleArray) ? scaleArray[1] : 1;
  const shape = /** @type {any} */ (image);
  const isCircle = typeof shape.getRadius === 'function';
  const fillColor = shape.getFill?.()?.getColor?.();
  const fill = toRgba(fillColor || (isCircle ? undefined : [255, 153, 0, 1]));
  const stroke = isCircle ? shape.getStroke?.() : null;
  const strokeColor = stroke
    ? toRgba(stroke.getColor() || '#000')
    : [0, 0, 0, 0];
  const strokeWidth = stroke ? (stroke.getWidth() ?? 1) * scaleX : 0;
  const radius = isCircle
    ? shape.getRadius() * scaleX
    : Math.min(size[0] * scaleX, size[1] * scaleY) / 2;
  const displacement = image.getDisplacement();
  const opacity = image.getOpacity();
  const symbolIndex = symbolInstances.length / SYMBOL_STRIDE;
  symbolInstances.push(
    anchor[0],
    anchor[1],
    displacement[0],
    -displacement[1],
    size[0] * scaleX,
    size[1] * scaleY,
    fill[0],
    fill[1],
    fill[2],
    fill[3] * opacity,
    hit[0],
    hit[1],
    hit[2],
    hit[3],
    strokeColor[0],
    strokeColor[1],
    strokeColor[2],
    strokeColor[3] * opacity,
    strokeWidth,
    radius,
  );
  return symbolIndex;
}

/**
 * @typedef {Object} ImageLabelStamp
 * @property {number} priority Priority.
 * @property {number} zIndex Z-index.
 * @property {number} classRank Class rank.
 * @property {number} sequence Sequence.
 * @property {number} featureRef Feature ref.
 * @property {number} id Label id.
 * @property {number|undefined} pairId Pair id.
 * @property {boolean|undefined} optional Optional.
 * @property {string} identityKey Identity key.
 * @property {number} [rotation] Rotation instead of the image style's, for line placement.
 */

/**
 * Append a point symbol or textured image label.
 *
 * @param {BuildState} state Build state.
 * @param {import("../../style/Image.js").default} image Image style.
 * @param {import("../../coordinate.js").Coordinate} anchor Anchor.
 * @param {Array<number>} hit Hit color.
 * @param {ImageLabelStamp} stamp Label values.
 */
function appendImageLabel(state, image, anchor, hit, stamp) {
  if (!(image instanceof CircleStyle)) {
    appendIconLabel(state, image, anchor, hit, stamp);
    return;
  }
  const size = image.getSize() || [16, 16];
  const scale = image.getScaleArray();
  const halfWidth = (size[0] * scale[0]) / 2;
  const halfHeight = (size[1] * scale[1]) / 2;
  const [dx, dy] = image.getDisplacement();
  const symbolIndex = appendSymbolInstance(
    state.symbolInstances,
    image,
    anchor,
    hit,
  );
  state.labels.push({
    minX: dx - halfWidth,
    minY: -dy - halfHeight,
    maxX: dx + halfWidth,
    maxY: -dy + halfHeight,
    priority: stamp.priority,
    zIndex: stamp.zIndex,
    classRank: stamp.classRank,
    sequence: stamp.sequence,
    featureRef: stamp.featureRef,
    id: stamp.id,
    mode: image.getDeclutterMode?.() || 'declutter',
    pairId: stamp.pairId,
    optional: stamp.optional,
    glyphStart: 0,
    glyphCount: 0,
    symbolIndex,
    anchor,
    identityKey: stamp.identityKey,
  });
}

/**
 * Append a textured image label when its image is ready.
 *
 * @param {BuildState} state Build state.
 * @param {import("../../style/Image.js").default} image Image style.
 * @param {import("../../coordinate.js").Coordinate} anchor Anchor.
 * @param {Array<number>} hit Hit color.
 * @param {ImageLabelStamp} stamp Label values.
 */
function appendIconLabel(state, image, anchor, hit, stamp) {
  let imageState = image.getImageState();
  if (imageState === ImageState.IDLE) {
    const element = image.getImage(state.pixelRatio);
    if (element && 'crossOrigin' in element && !element.crossOrigin) {
      element.crossOrigin = 'anonymous';
    }
    image.load();
    imageState = image.getImageState();
  }
  if (imageState !== ImageState.LOADED) {
    if (imageState !== ImageState.ERROR) {
      state.pendingImageStyles.add(image);
    }
    return;
  }
  if (!state.imageAtlas) {
    return;
  }
  const data = getImageStyleData(image, state.pixelRatio, false);
  if (!data) {
    return;
  }
  const scaleX = data.scale[0];
  const scaleY = data.scale[1];
  const maxScale = Math.max(Math.abs(scaleX), Math.abs(scaleY));
  const atlas = state.imageAtlas.add(
    data,
    (Math.min(maxScale, MAX_RASTER_SCALE) * state.pixelRatio) /
      data.imagePixelRatio,
  );
  state.imageEntries.add(atlas);
  const anchorX = data.anchorX / data.imagePixelRatio;
  const anchorY = data.anchorY / data.imagePixelRatio;
  const offsetX = -anchorX * scaleX;
  const offsetY = -anchorY * scaleY;
  const width = data.width * scaleX;
  const height = data.height * scaleY;
  const rotation = stamp.rotation ?? data.rotation;
  const iconIndex = state.iconInstances.length / ICON_STRIDE;
  state.iconInstances.push(
    anchor[0],
    anchor[1],
    offsetX,
    offsetY,
    width,
    height,
    atlas.texX0,
    atlas.texY0,
    atlas.texX1,
    atlas.texY1,
    hit[0],
    hit[1],
    hit[2],
    hit[3],
    data.opacity,
    rotation,
    data.rotateWithView ? 1 : 0,
  );
  const x2 = offsetX + width;
  const y2 = offsetY + height;
  state.labels.push({
    minX: Math.min(offsetX, x2),
    minY: Math.min(offsetY, y2),
    maxX: Math.max(offsetX, x2),
    maxY: Math.max(offsetY, y2),
    priority: stamp.priority,
    zIndex: stamp.zIndex,
    classRank: stamp.classRank,
    sequence: stamp.sequence,
    featureRef: stamp.featureRef,
    id: stamp.id,
    mode: data.declutterMode || 'declutter',
    pairId: stamp.pairId,
    optional: stamp.optional,
    glyphStart: 0,
    glyphCount: 0,
    iconIndex,
    anchor,
    corners: [offsetX, offsetY, x2, offsetY, x2, y2, offsetX, y2],
    rotation,
    rotateWithView: data.rotateWithView,
    identityKey: stamp.identityKey,
  });
}

/**
 * @param {import("./geometryBuffers.js").GeometryBuffers} geometry Geometry.
 * @param {LabelData} labelData Labels.
 * @return {VectorBuffers} Buffers.
 */
export function combineVectorBuffers(geometry, labelData) {
  const commands = (geometry.ranges || []).concat(
    labelCommands(labelData.labels),
  );
  commands.sort(compareDraw);
  return {
    fillPositions: geometry.fillPositions,
    fillStyles: geometry.fillStyles,
    fillIndices: geometry.fillIndices,
    fillExtrusions: geometry.fillExtrusions,
    strokePositions: geometry.strokePositions,
    strokeAttributes: geometry.strokeAttributes,
    strokeOffsets: geometry.strokeOffsets,
    strokeStyles: geometry.strokeStyles,
    strokeIndices: geometry.strokeIndices,
    styles: geometry.styles,
    grid: geometry.grid,
    symbolInstances: labelData.symbolInstances,
    iconInstances: labelData.iconInstances,
    glyphs: labelData.glyphs,
    labels: labelData.labels,
    featuresByRef: labelData.featuresByRef,
    geometriesByRef: labelData.geometriesByRef,
    imageEntries: labelData.imageEntries,
    commands,
  };
}

/**
 * Build everything on the calling thread.
 *
 * @param {Array<import("../../Feature.js").FeatureLike>} features Features.
 * @param {import("../../style/Style.js").StyleFunction} styleFunction Style function.
 * @param {number} resolution Resolution.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {VectorReprojOptions} [reproj] Reprojection options.
 * @param {number} [pixelRatio] Device pixel ratio for glyph rasterization.
 * @param {number} [zoom] View zoom level.
 * @param {import("../../render.js").OrderFunction|null} [renderOrder] Feature order.
 * @param {import("../../webgpu/ImageAtlas.js").default} [imageAtlas] Image atlas.
 * @return {VectorBuffers} Buffers.
 */
export function buildVectorBuffers(
  features,
  styleFunction,
  resolution,
  atlas,
  reproj,
  pixelRatio = 1,
  zoom = NaN,
  renderOrder,
  imageAtlas,
) {
  const {request, labelData} = buildVectorRequest(
    features,
    styleFunction,
    resolution,
    atlas,
    reproj,
    pixelRatio,
    zoom,
    renderOrder,
    imageAtlas,
  );
  const geometry = buildGeometryBuffers(request);
  return combineVectorBuffers(geometry, labelData);
}

/**
 * Point / RenderFeature-compatible coordinate.
 *
 * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Geometry.
 * @return {import("../../coordinate.js").Coordinate} Coordinate.
 */
function pointCoordinate(geometry) {
  const withCoords = /** @type {any} */ (geometry);
  if (typeof withCoords.getCoordinates === 'function') {
    const coordinates = withCoords.getCoordinates();
    if (coordinates) {
      return coordinates;
    }
  }
  const flat = withCoords.getFlatCoordinates();
  return [flat[0], flat[1]];
}

/**
 * MultiPoint / RenderFeature-compatible coordinates.
 *
 * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Geometry.
 * @return {Array<import("../../coordinate.js").Coordinate>} Coordinates.
 */
function multiPointCoordinates(geometry) {
  const withCoords = /** @type {any} */ (geometry);
  if (typeof withCoords.getCoordinates === 'function') {
    const coordinates = withCoords.getCoordinates();
    if (coordinates) {
      return coordinates;
    }
  }
  const flat = withCoords.getFlatCoordinates();
  const stride = withCoords.getStride?.() || 2;
  /** @type {Array<import("../../coordinate.js").Coordinate>} */
  const anchors = [];
  for (let i = 0; i < flat.length; i += stride) {
    anchors.push([flat[i], flat[i + 1]]);
  }
  return anchors;
}

/**
 * The center of the grid that geometry wraps into, when the source wraps.
 *
 * @param {VectorReprojOptions} [reproj] Reprojection.
 * @return {number|undefined} Grid center x, in source units.
 */
function wrapGridCenterX(reproj) {
  const clipExtent = reproj?.clipExtent;
  if (!reproj?.worldWidth || !clipExtent) {
    return undefined;
  }
  return (clipExtent[0] + clipExtent[2]) / 2;
}

/**
 * Move symbol and label anchors into every world copy their geometry is drawn
 * in (see `worldCopyShifts()`). The anchor of a single line or polygon moves
 * with the extent of the geometry, as its fill and stroke do; the anchors of
 * points and of the parts of a multi-geometry, each drawn on its own, move on
 * their own.
 *
 * @param {import("../../geom/Geometry.js").default} geometry Geometry.
 * @param {Array<import("../../coordinate.js").Coordinate>} anchors Anchors, not modified.
 * @param {VectorReprojOptions|undefined} reproj Reprojection.
 * @param {Array<number>} parts Filled with the index in `anchors` of each anchor returned.
 * @return {Array<import("../../coordinate.js").Coordinate>} Anchors in the drawn world.
 */
function wrapAnchors(geometry, anchors, reproj, parts) {
  const gridCenterX = wrapGridCenterX(reproj);
  if (gridCenterX === undefined) {
    anchors.forEach((anchor, i) => parts.push(i));
    return anchors;
  }
  const worldWidth = /** @type {number} */ (reproj?.worldWidth);
  const clipExtent = /** @type {import("../../extent.js").Extent} */ (
    reproj?.clipExtent
  );
  const type = geometry.getType();
  /** @type {number|undefined} */
  let minX;
  /** @type {number|undefined} */
  let maxX;
  if (type === 'LineString' || type === 'Polygon' || type === 'Circle') {
    const extent = geometry.getExtent();
    minX = extent[0];
    maxX = extent[2];
  }
  /** @type {Array<import("../../coordinate.js").Coordinate>} */
  const wrapped = [];
  for (let a = 0; a < anchors.length; ++a) {
    const anchor = anchors[a];
    const shifts = worldCopyShifts(
      minX ?? anchor[0],
      maxX ?? anchor[0],
      gridCenterX,
      clipExtent[0],
      clipExtent[2],
      worldWidth,
    );
    for (const shift of shifts) {
      wrapped.push(shift ? [anchor[0] + shift, anchor[1]] : anchor);
      parts.push(a);
    }
  }
  return wrapped;
}

/**
 * Project a line to the target projection, leaving out vertices that do not project.
 * @param {Array<number>} flat Flat coordinates.
 * @param {number} start Start offset.
 * @param {number} end End offset.
 * @param {number} stride Stride.
 * @param {number} shift World copy shift.
 * @param {function(import("../../coordinate.js").Coordinate): (import("../../coordinate.js").Coordinate|null)} projectToTarget Source to target.
 * @return {Array<number>} Flat target coordinates with a stride of 2.
 */
function projectLine(flat, start, end, stride, shift, projectToTarget) {
  const projected = [];
  for (let i = start; i < end; i += stride) {
    const p = projectToTarget([flat[i] + shift, flat[i + 1]]);
    if (!p || !isFinite(p[0]) || !isFinite(p[1])) {
      continue;
    }
    projected.push(p[0], p[1]);
  }
  return projected;
}

/**
 * Anchors of an image placed along the lines, or the exterior rings, of a
 * geometry, spaced as the Canvas image builder spaces them.
 * @param {import("../../geom/Geometry.js").default|import("../../render/Feature.js").default} geometry Geometry.
 * @param {import("../../style/Image.js").default} image Image style.
 * @param {number} resolution Resolution.
 * @param {VectorReprojOptions} [reproj] Reprojection.
 * @return {Array<{anchor: import("../../coordinate.js").Coordinate, rotation: number, part: string}>} Anchors, with `part` the same for all world copies.
 */
function lineImageAnchors(geometry, image, resolution, reproj) {
  const type = geometry.getType();
  const lines = /** @type {any} */ (geometry);
  const flat = lines.getFlatCoordinates();
  const stride = lines.getStride();
  // start and end of each line
  const ranges = [];
  if (type === 'LineString') {
    ranges.push(0, flat.length);
  } else if (type === 'MultiLineString') {
    let start = 0;
    for (const end of lines.getEnds()) {
      ranges.push(start, end);
      start = end;
    }
  } else if (type === 'Polygon') {
    ranges.push(0, lines.getEnds()[0]);
  } else if (type === 'MultiPolygon') {
    let start = 0;
    for (const ends of lines.getEndss()) {
      ranges.push(start, ends[0]);
      start = ends[ends.length - 1];
    }
  }
  const repeat = image.getRepeat();
  const repeatLength = repeat ? repeat * resolution : Infinity;
  const rotateWithView = image.getRotateWithView();
  const step = rotateWithView ? 3 : 2;
  const gridCenterX = wrapGridCenterX(reproj);
  const clipExtent = reproj?.clipExtent;
  const projectToTarget =
    reproj?.projectAnchorsToTarget || reproj?.projectToTarget;
  /** @type {Array<{anchor: import("../../coordinate.js").Coordinate, rotation: number, part: string}>} */
  const result = [];
  for (let r = 0; r < ranges.length; r += 2) {
    const start = ranges[r];
    const end = ranges[r + 1];
    if (end - start < 2 * stride) {
      continue;
    }
    let shifts = [0];
    if (gridCenterX !== undefined && clipExtent) {
      let minX = Infinity;
      let maxX = -Infinity;
      for (let i = start; i < end; i += stride) {
        minX = Math.min(minX, flat[i]);
        maxX = Math.max(maxX, flat[i]);
      }
      shifts = worldCopyShifts(
        minX,
        maxX,
        gridCenterX,
        clipExtent[0],
        clipExtent[2],
        /** @type {number} */ (reproj?.worldWidth),
      );
    }
    for (const shift of shifts) {
      let coordinates = flat;
      let offset = start;
      let rangeEnd = end;
      let rangeStride = stride;
      let dx = shift;
      if (projectToTarget) {
        coordinates = projectLine(
          flat,
          start,
          end,
          stride,
          shift,
          projectToTarget,
        );
        offset = 0;
        rangeEnd = coordinates.length;
        rangeStride = 2;
        dx = 0;
        if (rangeEnd < 4) {
          continue;
        }
      }
      const anchors = lineAnchors(
        repeatLength,
        coordinates,
        offset,
        rangeEnd,
        rangeStride,
        rotateWithView,
      );
      for (let i = 0; i < anchors.length; i += step) {
        const rotation = rotateWithView
          ? anchors[i + 2] + image.getRotation()
          : image.getRotation();
        result.push({
          anchor: [anchors[i] + dx, anchors[i + 1]],
          rotation,
          part: `${r}|${i}`,
        });
      }
    }
  }
  return result;
}

/**
 * @param {import("../../geom/Geometry.js").default} geometry Geometry.
 * @param {VectorReprojOptions|undefined} reproj Reprojection.
 * @param {Array<number>} parts Filled with the part each anchor belongs to,
 *     the same for all world copies of it.
 * @param {Array<number>} [widths] Filled with the width of the polygon at each anchor returned, in target units.
 * @return {Array<import("../../coordinate.js").Coordinate>} Anchors.
 */
function getAnchors(geometry, reproj, parts, widths) {
  const type = geometry.getType();
  /** @type {Array<import("../../coordinate.js").Coordinate>} */
  let anchors;
  /** @type {Array<number>} */
  const interiorWidths = [];
  if (type === 'Point') {
    anchors = [pointCoordinate(geometry)];
  } else if (type === 'MultiPoint') {
    anchors = multiPointCoordinates(geometry);
  } else if (type === 'Polygon' || type === 'MultiPolygon') {
    const polygons = /** @type {any} */ (geometry);
    const interior =
      type === 'Polygon'
        ? polygons.getFlatInteriorPoint()
        : polygons.getFlatInteriorPoints();
    anchors = [];
    for (let i = 0; i < interior.length; i += 3) {
      anchors.push([interior[i], interior[i + 1]]);
      interiorWidths.push(interior[i + 2]);
    }
  } else {
    const extent = geometry.getExtent();
    anchors = [[(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2]];
  }
  parts.length = 0;
  anchors = wrapAnchors(geometry, anchors, reproj, parts);
  // Labels are drawn in view coordinates, so their anchors are projected here
  // even when the geometry is left in the source projection for a GPU warp.
  const projectToTarget =
    reproj?.projectAnchorsToTarget || reproj?.projectToTarget;
  if (!projectToTarget) {
    if (interiorWidths.length) {
      widths?.push(...parts.map((part) => interiorWidths[part]));
    }
    return anchors;
  }
  /** @type {Array<import("../../coordinate.js").Coordinate>} */
  const projected = [];
  let kept = 0;
  for (let i = 0; i < anchors.length; ++i) {
    const p = projectToTarget(anchors[i]);
    if (p && isFinite(p[0]) && isFinite(p[1])) {
      projected.push(p);
      if (interiorWidths.length && widths) {
        const half = interiorWidths[parts[i]] / 2;
        const [x, y] = anchors[i];
        const left = projectToTarget([x - half, y]);
        const right = projectToTarget([x + half, y]);
        widths.push(
          left && right
            ? Math.hypot(right[0] - left[0], right[1] - left[1])
            : NaN,
        );
      }
      parts[kept++] = parts[i];
    }
  }
  parts.length = kept;
  return projected;
}

/**
 * @param {import("../../geom/Geometry.js").default} geometry Geometry.
 * @param {import("../../style/Fill.js").default} fill Fill.
 * @param {Array<number>} hit Hit color.
 * @param {Array<import("./geometryBuffers.js").GeometryJob>} jobs Jobs.
 * @param {NumberSink} coordinates Shared coordinates.
 * @param {StyleTable} styleTable Style table.
 * @param {BuildState} state Build state, for the image atlas.
 * @param {import("./drawOrder.js").DrawStamp} stamp Draw stamp.
 * @param {boolean} fringe Fade the outline. False when a stroke covers it.
 */
function appendFills(
  geometry,
  fill,
  hit,
  jobs,
  coordinates,
  styleTable,
  state,
  stamp,
  fringe,
) {
  const fillColor = fill.getColor();
  const displacement = fill.getDisplacement?.() || [0, 0];
  const displacementAnchor = fill.getDisplacementAnchor?.() || 'map';
  let styleIndex;
  if (
    state.imageAtlas &&
    fillColor &&
    typeof fillColor === 'object' &&
    'src' in fillColor
  ) {
    const patternImage = getPatternImage(fillColor);
    if (!patternImage) {
      // Like Canvas, draw nothing until the pattern image has loaded.
      if (fill.loading()) {
        state.pendingImageStyles.add(fill);
      }
      return;
    }
    const image = patternImage.getImage(1);
    const entry = state.imageAtlas.add(
      /** @type {import("../ImageStyle.js").ImageStyleData} */ ({
        image,
        sourceX: 0,
        sourceY: 0,
        sourceWidth: image.width,
        sourceHeight: image.height,
      }),
    );
    state.imageEntries.add(entry);
    const width = entry.texX1 - entry.texX0;
    styleIndex = styleTable.addPattern(
      [entry.texX0, entry.texY0, width, entry.texY1 - entry.texY0],
      // The pattern repeats at its atlas size times this scale, so an image
      // that was scaled down to fit the atlas needs a larger scale.
      (fillColor.scale ?? 1) * (width > 0 ? image.width / width : 1),
      hit,
      displacement,
      displacementAnchor,
    );
  } else {
    const color = toRgba(fillColor);
    if (color[3] === 0) {
      return;
    }
    styleIndex = styleTable.add(
      color,
      hit,
      undefined,
      undefined,
      undefined,
      displacement,
      displacementAnchor,
    );
  }
  const type = geometry.getType();
  if (type === 'Polygon') {
    appendPolygon(
      /** @type {import("../../geom/Polygon.js").default} */ (geometry),
      styleIndex,
      jobs,
      coordinates,
      stamp,
      fringe,
    );
  } else if (type === 'MultiPolygon') {
    const polygons =
      /** @type {import("../../geom/MultiPolygon.js").default} */ (
        geometry
      ).getPolygons();
    for (const polygon of polygons) {
      appendPolygon(polygon, styleIndex, jobs, coordinates, stamp, fringe);
    }
  }
}

/**
 * Split MVT Polygon rings by winding before earcut (same as the WebGL path).
 *
 * @param {import("../../geom/Polygon.js").default|import("../../render/Feature.js").default} polygon Polygon.
 * @param {number} styleIndex Style index.
 * @param {Array<import("./geometryBuffers.js").GeometryJob>} jobs Jobs.
 * @param {NumberSink} coordinates Shared coordinates.
 * @param {import("./drawOrder.js").DrawStamp} stamp Draw stamp.
 * @param {boolean} fringe Fade the outline.
 */
function appendPolygon(polygon, styleIndex, jobs, coordinates, stamp, fringe) {
  const stride = polygon.getStride();
  const flat = polygon.getOrientedFlatCoordinates();
  const ends = polygon.getEnds();
  if (!ends || ends.length === 0) {
    return;
  }
  const endss =
    polygon instanceof RenderFeature && ends.length > 1
      ? inflateEnds(flat, /** @type {Array<number>} */ (ends))
      : [/** @type {Array<number>} */ (ends)];
  const groups =
    endss.length > 0 ? endss : [/** @type {Array<number>} */ (ends)];
  for (let p = 0; p < groups.length; ++p) {
    const polyEnds = groups[p];
    const startIndex = p > 0 ? groups[p - 1][groups[p - 1].length - 1] : 0;
    const start = coordinates.length / 2;
    /** @type {Array<number>} */
    const holes = [];
    let offset = startIndex;
    for (let r = 0; r < polyEnds.length; ++r) {
      const end = polyEnds[r];
      if (r > 0) {
        holes.push(coordinates.length / 2 - start);
      }
      for (let i = offset; i < end; i += stride) {
        coordinates.push(flat[i], flat[i + 1]);
      }
      offset = end;
    }
    const count = coordinates.length / 2 - start;
    if (count < 3) {
      coordinates.length = start * 2;
      continue;
    }
    jobs.push(
      withStamp({kind: 'fill', start, count, holes, styleIndex, fringe}, stamp),
    );
  }
}

/**
 * @param {import("../../geom/Geometry.js").default} geometry Geometry.
 * @param {import("../../style/Stroke.js").default} stroke Stroke.
 * @param {Array<number>} hit Hit.
 * @param {Array<import("./geometryBuffers.js").GeometryJob>} jobs Jobs.
 * @param {NumberSink} coordinates Shared coordinates.
 * @param {StyleTable} styleTable Style table.
 * @param {import("./drawOrder.js").DrawStamp} stamp Draw stamp.
 */
function appendStrokes(
  geometry,
  stroke,
  hit,
  jobs,
  coordinates,
  styleTable,
  stamp,
) {
  const color = toRgba(
    /** @type {string|Array<number>} */ (stroke.getColor() || '#000'),
  );
  if (color[3] === 0) {
    return;
  }
  const width = stroke.getWidth() || 1;
  const lineCap = stroke.getLineCap() || defaultLineCap;
  const styleIndex = styleTable.add(
    color,
    hit,
    normalizeLineDash(stroke.getLineDash()),
    stroke.getLineDashOffset() || 0,
    lineCap === 'butt' ? 0 : lineCap === 'round' ? -width / 2 : width / 2,
  );
  const lineJoin = stroke.getLineJoin() || defaultLineJoin;
  const miterLimit = stroke.getMiterLimit() ?? defaultMiterLimit;
  const lineOffset = stroke.getOffset?.() || 0;
  const type = geometry.getType();
  if (type === 'LineString' || type === 'LinearRing') {
    addLineJob(
      /** @type {any} */ (geometry).getFlatCoordinates(),
      0,
      /** @type {any} */ (geometry).getFlatCoordinates().length,
      /** @type {any} */ (geometry).getStride(),
      styleIndex,
      width,
      lineCap,
      lineJoin,
      miterLimit,
      lineOffset,
      type === 'LinearRing',
      false,
      jobs,
      coordinates,
      stamp,
    );
  } else if (type === 'MultiLineString') {
    const ends =
      /** @type {import("../../geom/MultiLineString.js").default} */ (
        geometry
      ).getEnds();
    const flat = /** @type {any} */ (geometry).getFlatCoordinates();
    const stride = /** @type {any} */ (geometry).getStride();
    let offset = 0;
    for (const end of ends) {
      addLineJob(
        flat,
        offset,
        end,
        stride,
        styleIndex,
        width,
        lineCap,
        lineJoin,
        miterLimit,
        lineOffset,
        false,
        false,
        jobs,
        coordinates,
        stamp,
      );
      offset = end;
    }
  } else if (type === 'Polygon' || type === 'MultiPolygon') {
    const rings =
      type === 'Polygon'
        ? [/** @type {import("../../geom/Polygon.js").default} */ (geometry)]
        : /** @type {import("../../geom/MultiPolygon.js").default} */ (
            geometry
          ).getPolygons();
    for (const polygon of rings) {
      const flat = polygon.getOrientedFlatCoordinates();
      const ends = polygon.getEnds();
      const stride = polygon.getStride();
      let offset = 0;
      for (const end of ends) {
        addLineJob(
          flat,
          offset,
          end,
          stride,
          styleIndex,
          width,
          lineCap,
          lineJoin,
          miterLimit,
          lineOffset,
          true,
          true,
          jobs,
          coordinates,
          stamp,
        );
        offset = end;
      }
    }
  }
}

/**
 * @param {Array<number>} flat Flat coordinates.
 * @param {number} from Start index into `flat`.
 * @param {number} to End index into `flat`.
 * @param {number} stride Stride.
 * @param {number} styleIndex Style index.
 * @param {number} width Stroke width.
 * @param {CanvasLineCap} lineCap Line cap.
 * @param {CanvasLineJoin} lineJoin Line join.
 * @param {number} miterLimit Miter limit.
 * @param {number} offset Offset in pixels, positive to the right.
 * @param {boolean} closed Whether the line is a closed ring.
 * @param {boolean} skipClipEdges Drop segments lying on the clip extent.
 * @param {Array<import("./geometryBuffers.js").GeometryJob>} jobs Jobs.
 * @param {NumberSink} coordinates Shared coordinates.
 * @param {import("./drawOrder.js").DrawStamp} stamp Draw stamp.
 */
function addLineJob(
  flat,
  from,
  to,
  stride,
  styleIndex,
  width,
  lineCap,
  lineJoin,
  miterLimit,
  offset,
  closed,
  skipClipEdges,
  jobs,
  coordinates,
  stamp,
) {
  const start = coordinates.length / 2;
  for (let i = from; i < to; i += stride) {
    coordinates.push(flat[i], flat[i + 1]);
  }
  const count = coordinates.length / 2 - start;
  if (count < 2) {
    coordinates.length = start * 2;
    return;
  }
  /** @type {import("./geometryBuffers.js").GeometryJob} */
  const job = {
    kind: 'stroke',
    start,
    count,
    styleIndex,
    width,
    lineCap,
    lineJoin,
    miterLimit,
    closed,
    skipClipEdges,
  };
  if (offset) {
    job.offset = offset;
  }
  jobs.push(withStamp(job, stamp));
}

/**
 * @param {string} type Geometry type.
 * @return {number} Canvas class rank.
 */
function classRankFor(type) {
  if (type === 'Circle') {
    return CLASS_CIRCLE;
  }
  if (
    type === 'LineString' ||
    type === 'MultiLineString' ||
    type === 'LinearRing'
  ) {
    return CLASS_LINE;
  }
  return CLASS_POLYGON;
}

/**
 * @param {import("./geometryBuffers.js").GeometryJob} job Job.
 * @param {import("./drawOrder.js").DrawStamp} stamp Draw stamp.
 * @return {import("./geometryBuffers.js").GeometryJob} Stamped job.
 */
function withStamp(job, stamp) {
  job.zIndex = stamp.zIndex;
  job.classRank = stamp.classRank;
  job.sequence = stamp.sequence;
  job.featureRef = stamp.featureRef;
  return job;
}

/**
 * Pack glyph, symbol, and icon instances into draw order. The labels array itself
 * stays in creation order so declutter visibility indices do not move.
 *
 * @param {Array<import("./declutter.js").Label>} labels Labels.
 * @param {Array<import("./glyphLayout.js").GlyphInstance>} glyphs Glyphs.
 * @param {Array<number>} symbolInstances Symbol instances.
 * @param {Array<number>} iconInstances Icon instances.
 */
function packLabelsInDrawOrder(labels, glyphs, symbolInstances, iconInstances) {
  /** @type {Array<import("./declutter.js").Label>} */
  const glyphLabels = [];
  /** @type {Array<import("./declutter.js").Label>} */
  const symbolLabels = [];
  /** @type {Array<import("./declutter.js").Label>} */
  const iconLabels = [];
  for (let i = 0; i < labels.length; ++i) {
    const label = labels[i];
    if (label.glyphCount) {
      glyphLabels.push(label);
    } else if (label.symbolIndex !== undefined) {
      symbolLabels.push(label);
    } else if (label.iconIndex !== undefined) {
      iconLabels.push(label);
    }
  }
  glyphLabels.sort((a, b) =>
    compareDraw(labelKey(a, 'glyph'), labelKey(b, 'glyph')),
  );
  /** @type {Array<import("./glyphLayout.js").GlyphInstance>} */
  const nextGlyphs = [];
  for (let i = 0; i < glyphLabels.length; ++i) {
    const label = glyphLabels[i];
    const start = label.glyphStart || 0;
    const count = label.glyphCount || 0;
    label.glyphStart = nextGlyphs.length;
    for (let g = 0; g < count; ++g) {
      nextGlyphs.push(glyphs[start + g]);
    }
  }
  glyphs.length = 0;
  for (let i = 0; i < nextGlyphs.length; ++i) {
    glyphs.push(nextGlyphs[i]);
  }

  symbolLabels.sort((a, b) =>
    compareDraw(labelKey(a, 'symbol'), labelKey(b, 'symbol')),
  );
  const nextSymbols = new Array(symbolInstances.length);
  let cursor = 0;
  for (let i = 0; i < symbolLabels.length; ++i) {
    const label = symbolLabels[i];
    const from = /** @type {number} */ (label.symbolIndex) * SYMBOL_STRIDE;
    label.symbolIndex = cursor;
    for (let k = 0; k < SYMBOL_STRIDE; ++k) {
      nextSymbols[cursor * SYMBOL_STRIDE + k] = symbolInstances[from + k];
    }
    ++cursor;
  }
  for (let i = 0; i < nextSymbols.length; ++i) {
    symbolInstances[i] = nextSymbols[i];
  }

  iconLabels.sort((a, b) =>
    compareDraw(labelKey(a, 'icon'), labelKey(b, 'icon')),
  );
  const nextIcons = new Array(iconInstances.length);
  cursor = 0;
  for (let i = 0; i < iconLabels.length; ++i) {
    const label = iconLabels[i];
    const from = /** @type {number} */ (label.iconIndex) * ICON_STRIDE;
    label.iconIndex = cursor;
    for (let k = 0; k < ICON_STRIDE; ++k) {
      nextIcons[cursor * ICON_STRIDE + k] = iconInstances[from + k];
    }
    ++cursor;
  }
  for (let i = 0; i < nextIcons.length; ++i) {
    iconInstances[i] = nextIcons[i];
  }
}

/**
 * @param {import("./declutter.js").Label} label Label.
 * @param {import("./drawOrder.js").DrawPipeline} pipeline Pipeline.
 * @return {import("./drawOrder.js").DrawCommand} Sort key.
 */
function labelKey(label, pipeline) {
  return {
    zIndex: label.zIndex || 0,
    classRank: label.classRank || 0,
    sequence: label.sequence || 0,
    pipeline,
    start: 0,
    count: 0,
    featureRef: label.featureRef || 0,
  };
}

/**
 * @param {Array<import("./declutter.js").Label>} labels Labels.
 * @return {Array<import("./drawOrder.js").DrawCommand>} Label commands.
 */
function labelCommands(labels) {
  /** @type {Array<import("./drawOrder.js").DrawCommand>} */
  const commands = [];
  for (let i = 0; i < labels.length; ++i) {
    const label = labels[i];
    const key = label.glyphCount
      ? labelKey(label, 'glyph')
      : label.symbolIndex !== undefined
        ? labelKey(label, 'symbol')
        : label.iconIndex !== undefined
          ? labelKey(label, 'icon')
          : null;
    if (!key) {
      continue;
    }
    commands.push({
      zIndex: key.zIndex,
      classRank: key.classRank,
      sequence: key.sequence,
      pipeline: key.pipeline,
      start: label.glyphCount
        ? label.glyphStart || 0
        : (label.symbolIndex ?? label.iconIndex ?? 0),
      count: label.glyphCount || 1,
      featureRef: key.featureRef,
      labelIndex: i,
    });
  }
  return commands;
}
