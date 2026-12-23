/**
 * @module ol/renderer/webgpu/warpPlan
 */
import {getHeight, getWidth} from '../../extent.js';
import {getTransform} from '../../proj.js';
import {LOCAL_EXTENT} from '../../render/webgpu/localGrid.js';
import {
  clipExtentToProjection,
  estimateSourceExtent,
  sourceResolutionForView,
} from '../../webgpu/reproj.js';

/**
 * @typedef {Object} WarpSetup
 * @property {import("../../extent.js").Extent} extent Source extent the grid covers.
 * @property {import("../../proj/Projection.js").default} sourceProj Source projection.
 * @property {import("../../proj/Projection.js").default} targetProj Target projection.
 * @property {number} maxEdge Target distance treated as a projection cut.
 * @property {number} resolution Source units per pixel.
 * @property {function(import("../../coordinate.js").Coordinate): (import("../../coordinate.js").Coordinate|null)} projectToTarget Source to target.
 */

/**
 * @typedef {Object} WarpPlan
 * @property {import("../../render/webgpu/tessellate.js").TessellateOptions} tessellate Tessellation options.
 * @property {WarpSetup} warp Warp setup.
 */

/**
 * How to tessellate geometry in the source projection, and how to warp it into
 * the view projection afterwards.
 *
 * @param {import("../../proj/Projection.js").default} sourceProj Source projection.
 * @param {import("../../proj/Projection.js").default} viewProj View projection.
 * @param {import("../../coordinate.js").Coordinate} viewCenter View center.
 * @param {number} viewResolution View resolution.
 * @param {import("../../extent.js").Extent} viewExtent Extent geometry is built for.
 * @param {import("../../extent.js").Extent} onScreen Extent the view actually shows.
 * @return {WarpPlan|null} Plan, or null if the extent is outside the source projection.
 */
export function getWarpPlan(
  sourceProj,
  viewProj,
  viewCenter,
  viewResolution,
  viewExtent,
  onScreen,
) {
  const transformFn = getTransform(sourceProj, viewProj);
  if (!transformFn) {
    return null;
  }

  // Geometry is clipped to this extent and quantized against it, so it has to
  // cover everything the view can see and stay inside the source's own world.
  // Geometry is built for more than the view shows so panning need not rebuild
  // it. Whether a pole is on screen is judged by the view alone: a pole just
  // outside it would widen the extent to every longitude, and a batch that
  // wide loses the precision its grid is quantised to.
  const estimated = estimateSourceExtent(
    viewExtent,
    sourceProj,
    viewProj,
    undefined,
    onScreen,
  );
  const sourceExtent =
    estimated &&
    clipExtentToProjection(estimated, sourceProj, sourceProj.canWrapX());
  if (!sourceExtent) {
    return null;
  }
  const sourceResolution = sourceResolutionForView(
    sourceProj,
    viewProj,
    viewCenter,
    viewResolution,
    viewExtent,
  );
  // Subdivision granularity follows the zoom, as tile renderers do: coarser
  // when zoomed out, finer as the view closes in.
  const bucket = Math.pow(2, Math.round(Math.log2(sourceResolution) || 0));
  // Geometry is quantised onto a grid spanning the clip extent, so densifying
  // below one step of it cannot add anything: the points land on the
  // coordinate their neighbours already have. Without the floor, a resolution
  // that comes out near zero asks for an unbounded number of them.
  const gridStep =
    Math.max(getWidth(sourceExtent), getHeight(sourceExtent)) / LOCAL_EXTENT;
  const sourceWorld = sourceProj.getExtent();
  const worldWidth =
    sourceProj.canWrapX() && sourceWorld ? getWidth(sourceWorld) : 0;
  const viewCut = Math.min(getWidth(viewExtent), getHeight(viewExtent));

  return {
    tessellate: {
      clipExtent: sourceExtent,
      maxSegmentLength: Math.max(bucket * 8, gridStep),
      maxSpanX: worldWidth > 0 ? worldWidth * 0.5 : 0,
      worldWidth,
    },
    warp: {
      extent: sourceExtent,
      sourceProj,
      targetProj: viewProj,
      maxEdge: viewCut > 0 ? viewCut : 0,
      resolution: sourceResolution,
      projectToTarget: (coord) => {
        const projected = transformFn(coord);
        if (!projected || !isFinite(projected[0]) || !isFinite(projected[1])) {
          return null;
        }
        return [projected[0], projected[1]];
      },
    },
  };
}
