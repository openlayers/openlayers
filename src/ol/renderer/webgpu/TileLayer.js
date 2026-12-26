/**
 * @module ol/renderer/webgpu/TileLayer
 */
import TileRange from '../../TileRange.js';
import TileState from '../../TileState.js';
import {descending} from '../../array.js';
import {listen, unlistenByKey} from '../../events.js';
import EventType from '../../events/EventType.js';
import {
  compileTileColorPipeline,
  getStringNumberEquivalent,
} from '../../expr/wgsl.js';
import {
  boundingExtent,
  containsCoordinate,
  getBottomLeft,
  getBottomRight,
  getCenter,
  getIntersection,
  getRotatedViewport,
  getTopLeft,
  getTopRight,
  getWidth,
  isEmpty,
} from '../../extent.js';
import {fromUserExtent, getTransform} from '../../proj.js';
import {toSize} from '../../size.js';
import LRUCache from '../../structs/LRUCache.js';
import {
  createOrUpdate as createTileCoord,
  getKey as getTileCoordKey,
} from '../../tilecoord.js';
import {wrapX} from '../../tilegrid.js';
import {
  apply as applyTransform,
  create as createTransform,
  reset as resetTransform,
  rotate as rotateTransform,
  scale as scaleTransform,
  translate as translateTransform,
} from '../../transform.js';
import {getUid} from '../../util.js';
import {
  create as createMat4,
  fromTransform as mat4FromTransform,
} from '../../vec/mat4.js';
import TileTexture, {TileDrawResources} from '../../webgpu/TileTexture.js';
import {
  buildReprojMesh,
  clipExtentToProjection,
  DEFAULT_REPROJ_SAMPLES,
  estimateSourceExtent,
  getSourceMatrix,
  localCoordinateToPixel,
  needsReprojection,
  projectionMatrixFromFrame,
  reprojMeshCacheKey,
  reprojMeshSamples,
  sourceResolutionForView,
} from '../../webgpu/reproj.js';
import {
  REPROJ_TILE_SHADER,
  TILE_SHADER,
  withTileColorPipeline,
  withUnfilterableTileSampling,
} from '../../webgpu/shaders.js';
import WebGPULayerRenderer from './Layer.js';

/**
 * Reprojection meshes outlive the tiles on screen so panning back does not
 * rebuild them, but a tile is meshed once per sample count and the densest of
 * those are the largest buffers this renderer holds, so they are bounded. The
 * bound only applies beyond what a frame itself needs.
 * @type {number}
 */
const REPROJ_MESH_CACHE_SIZE = 512;

/**
 * Meshes refined to match a finer neighbour cost a projection call per sample,
 * so no more than this many are built in one frame.
 * @type {number}
 */
const REPROJ_MESH_REFINES_PER_FRAME = 2;

/**
 * @param {number} z Zoom.
 * @return {number} Depth.
 */
function depthForZ(z) {
  return 1 / (z + 2);
}

/**
 * @param {import("../../source/Tile.js").default} source Source.
 * @param {import("../../tilecoord.js").TileCoord} tileCoord Coord.
 * @param {string} [key] Source key.
 * @return {string} Cache key.
 */
function getCacheKey(source, tileCoord, key = source.getKey()) {
  return `${getUid(source)},${key},${getTileCoordKey(tileCoord)}`;
}

/**
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {import("../../extent.js").Extent} extent Extent.
 * @return {import("../../extent.js").Extent} Render extent.
 */
function getRenderExtent(frameState, extent) {
  const layerState = frameState.layerStatesArray[frameState.layerIndex];
  if (layerState.extent) {
    extent = getIntersection(
      extent,
      fromUserExtent(layerState.extent, frameState.viewState.projection),
    );
  }
  const layer = layerState.layer;
  if (!layer) {
    return extent;
  }
  const source = /** @type {import("../../source/Tile.js").default|null} */ (
    layer.getRenderSource()
  );
  if (source && !source.getWrapX()) {
    const gridExtent = source
      .getTileGridForProjection(frameState.viewState.projection)
      .getExtent();
    if (gridExtent) {
      extent = getIntersection(extent, gridExtent);
    }
  }
  return extent;
}

/**
 * Float index of `resolution` in the non-reprojected tile uniform buffer.
 * `zoom` and `time` follow, then one float per style variable.
 * @type {number}
 */
const TILE_STYLE_RESOLUTION_INDEX = 29;

/**
 * Float index of `resolution` in the reprojection uniform buffer.
 * @type {number}
 */
const REPROJ_STYLE_RESOLUTION_INDEX = 29;

/**
 * Subdivisions along each edge of a raster tile quad. A single oversized
 * triangle whose three vertices sit outside the clip volume can be dropped
 * by the rasterizer; a grid keeps some vertices inside the viewport when
 * zooming in on a parent tile.
 */
const TILE_QUAD_DIVISIONS = 16;

/**
 * @param {number} divisions Subdivisions per edge.
 * @return {{vertices: Float32Array, indices: Uint16Array}} Tessellated unit square.
 */
function createTessellatedQuad(divisions) {
  const stride = divisions + 1;
  const vertices = new Float32Array(stride * stride * 2);
  let i = 0;
  for (let y = 0; y <= divisions; ++y) {
    for (let x = 0; x <= divisions; ++x) {
      vertices[i++] = x / divisions;
      vertices[i++] = y / divisions;
    }
  }
  const indices = new Uint16Array(divisions * divisions * 6);
  let j = 0;
  for (let y = 0; y < divisions; ++y) {
    for (let x = 0; x < divisions; ++x) {
      const a = y * stride + x;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices[j++] = a;
      indices[j++] = b;
      indices[j++] = c;
      indices[j++] = b;
      indices[j++] = d;
      indices[j++] = c;
    }
  }
  return {vertices, indices};
}

/**
 * @param {import("../../tilecoord.js").TileCoord} tileCoord Tile coordinate.
 * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid.
 * @param {import("../../proj/Projection.js").default} projection Projection of the grid.
 * @return {import("../../extent.js").Extent|null} Extent of the grid, in the world of the tile.
 */
function getClipExtent(tileCoord, tileGrid, projection) {
  const extent = tileGrid.getExtent();
  if (!extent) {
    return null;
  }
  const [z, x, y] = tileCoord;
  const range = tileGrid.getFullTileRange(z);
  if (!projection.canWrapX() || !range || range.containsXY(x, y)) {
    return extent;
  }
  const worldWidth = getWidth(projection.getExtent());
  const distance =
    tileGrid.getTileCoordCenter(tileCoord)[0] - getCenter(extent)[0];
  const offset = Math.round(distance / worldWidth) * worldWidth;
  return [extent[0] + offset, extent[1], extent[2] + offset, extent[3]];
}

/**
 * @typedef {Object} TileLookup
 * @property {Set<string>} tileIds Tile ids.
 * @property {Object<number, Set<TileTexture>>} representationsByZ By zoom.
 */

/**
 * Tiles chosen for one source, queued already, waiting to be drawn.
 * @typedef {Object} PreparedTiles
 * @property {TileLookup} lookup Representations to draw.
 * @property {Object<string, number>} alphaLookup Fading target-zoom tiles.
 * @property {number} z Target zoom.
 * @property {number} gutter Gutter.
 * @property {import("../../extent.js").Extent} extent Extent to clip to, in the view projection.
 * @property {import("../../tilegrid/TileGrid.js").default} tileGrid Grid.
 * @property {boolean} needsReproj Draw through the reprojection mesh.
 * @property {import("../../proj/Projection.js").default|null} sourceProj Source projection.
 * @property {import("../../transform.js").Transform|null} sourceMatrix Matrix from source projection to tile grid coordinates.
 * @property {number} wanted Tiles this source contributed to the frame queue.
 */

/**
 * @param {TileLookup} lookup Lookup.
 * @param {import("../../Tile.js").default} tile Tile.
 * @return {boolean} The tile is already in the lookup.
 */
function lookupHasTile(lookup, tile) {
  return lookup.tileIds.has(getUid(tile));
}

/**
 * @param {TileLookup} lookup Lookup.
 * @param {TileTexture} tileRepresentation Tile representation.
 * @param {number} z Zoom.
 */
function addTileRepresentationToLookup(lookup, tileRepresentation, z) {
  const representationsByZ = lookup.representationsByZ;
  if (!(z in representationsByZ)) {
    representationsByZ[z] = new Set();
  }
  representationsByZ[z].add(tileRepresentation);
  lookup.tileIds.add(getUid(tileRepresentation.tile));
}

/**
 * @param {TileLookup} lookup Lookup.
 * @param {TileTexture} tileRepresentation Tile representation.
 * @param {number} z Zoom.
 */
function removeTileRepresentationFromLookup(lookup, tileRepresentation, z) {
  const representations = lookup.representationsByZ[z];
  if (representations) {
    representations.delete(tileRepresentation);
  }
  lookup.tileIds.delete(getUid(tileRepresentation.tile));
}

/**
 * @param {TileTexture} tileRepresentation Tile representation.
 * @return {boolean} Ready to draw.
 */
function isDrawable(tileRepresentation) {
  return !!(tileRepresentation.ready && tileRepresentation.texture);
}

/**
 * Re-upload if the source tile is loaded but the GPU texture was lost.
 * @param {TileTexture} tileRepresentation Tile representation.
 * @return {boolean} Ready to draw.
 */
function ensureDrawable(tileRepresentation) {
  if (isDrawable(tileRepresentation)) {
    return true;
  }
  tileRepresentation.ensureUploaded();
  return isDrawable(tileRepresentation);
}

/**
 * @typedef {Object} Options
 * @property {number} [cacheSize] Cache size.
 * @property {import("../../expr/wgsl.js").TileStyle} [style] Style.
 */

/**
 * @classdesc
 * WebGPU renderer for raster tile layers.
 * @extends {WebGPULayerRenderer<import("../../layer/Tile.js").default>}
 */
class WebGPUTileLayerRenderer extends WebGPULayerRenderer {
  /**
   * @param {import("../../layer/Tile.js").default} layer Layer.
   * @param {Options} [options] Options.
   */
  constructor(layer, options) {
    super(layer);

    const cacheSize =
      options?.cacheSize !== undefined ? options.cacheSize : 512;

    /**
     * @private
     * @type {import("../../expr/wgsl.js").TileStyle|undefined}
     */
    this.style_ = options?.style;

    /**
     * @protected
     * @type {import("../../structs/LRUCache.js").default<TileTexture>}
     */
    this.tileRepresentationCache = new LRUCache(cacheSize);
    this.maxStaleKeys = cacheSize * 0.5;

    /**
     * @private
     * @type {import("../../transform.js").Transform}
     */
    this.tileTransform_ = createTransform();

    /**
     * @private
     * @type {import("../../tilecoord.js").TileCoord}
     */
    this.tempTileCoord_ = createTileCoord(0, 0, 0);

    /**
     * @private
     * @type {import("../../TileRange.js").default}
     */
    this.tempTileRange_ = new TileRange(0, 0, 0, 0);

    /**
     * @private
     * @type {import("../../size.js").Size}
     */
    this.tempSize_ = [0, 0];

    /**
     * @private
     * @type {Float32Array}
     */
    this.uniformData_ = new Float32Array(32);

    /**
     * Style variable names, in the order they were appended to the uniform struct.
     * @private
     * @type {Array<string>}
     */
    this.styleVariableNames_ = [];

    /**
     * Bumped when the style changes so a new pipeline is not served from the
     * helper's pipeline cache.
     * @private
     * @type {number}
     */
    this.styleGeneration_ = 0;

    /**
     * Sources chosen for the frame in prepareFrame, so render does not ask a
     * sources function for a second set of instances.
     * @private
     * @type {Array<import("../../source/Tile.js").default>|null}
     */
    this.frameSources_ = null;

    /**
     * Resolution of the last frame with all sources and tiles loaded.
     * @private
     * @type {number}
     */
    this.renderedResolution_ = NaN;

    /**
     * Times the source was refreshed. Part of the cache key, so tiles from
     * before a refresh are only drawn until their replacements load.
     * @private
     * @type {number}
     */
    this.refreshCount_ = 0;

    /**
     * Tiles chosen during `renderFrame`. Drawn there when nothing declutters,
     * and from `renderDeferred` otherwise. Null when this frame has nothing to paint.
     * @private
     * @type {Array<PreparedTiles>|null}
     */
    this.pendingPaints_ = null;

    /**
     * Wanted-tile count for `pendingPaints_`, used to size the representation cache.
     * @private
     * @type {number}
     */
    this.pendingWanted_ = 0;

    /**
     * Change listeners on frame sources that are not ready yet, until they
     * become ready or a frame no longer uses them.
     * @private
     * @type {Map<import("../../source/Tile.js").default, import("../../events.js").EventsKey>}
     */
    this.loadingSources_ = new Map();

    /**
     * @private
     * @type {GPURenderPipeline|null}
     */
    this.pipeline_ = null;

    /**
     * @private
     * @type {GPURenderPipeline|null}
     */
    this.reprojPipeline_ = null;

    /**
     * @private
     * @type {GPURenderPipeline|null}
     */
    this.floatPipeline_ = null;

    /**
     * @private
     * @type {GPURenderPipeline|null}
     */
    this.floatReprojPipeline_ = null;

    /**
     * @protected
     * @type {import("../../Map.js").FrameState|null}
     */
    this.frameState = null;

    /**
     * @type {boolean}
     */
    this.renderComplete = false;

    /**
     * @private
     * @type {import("../../structs/LRUCache.js").default<{origin: import("../../coordinate.js").Coordinate, vertexBuffer: GPUBuffer, indexBuffer: GPUBuffer, indexCount: number}>}
     */
    this.reprojMeshes_ = new LRUCache(REPROJ_MESH_CACHE_SIZE);

    /**
     * @private
     * @type {number}
     */
    this.meshRefineBudget_ = 0;

    /**
     * @private
     * @type {number}
     */
    this.meshesThisFrame_ = 0;

    /**
     * @private
     * @type {Float32Array}
     */
    this.projMat_ = new Float32Array(16);

    /**
     * @private
     * @type {import("../../transform.js").Transform}
     */
    this.meshTransform_ = createTransform();

    /**
     * Identity-based 4x4 used by {@link module:ol/vec/mat4.fromTransform}.
     * Starting from zeros leaves clip-space w at 0 and discards all vertices.
     * @private
     * @type {Array<number>}
     */
    this.tmpMat4_ = createMat4();

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.tileQuadBuffer_ = null;

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.tileQuadIndexBuffer_ = null;

    /**
     * @private
     * @type {number}
     */
    this.tileQuadIndexCount_ = 0;
  }

  /**
   * @override
   */
  afterHelperCreated() {
    const helper = this.helper;
    if (!helper) {
      return;
    }
    if (this.tileQuadBuffer_) {
      this.tileQuadBuffer_.destroy();
      this.tileQuadBuffer_ = null;
    }
    if (this.tileQuadIndexBuffer_) {
      this.tileQuadIndexBuffer_.destroy();
      this.tileQuadIndexBuffer_ = null;
    }
    const quad = createTessellatedQuad(TILE_QUAD_DIVISIONS);
    this.tileQuadBuffer_ = helper.createBuffer(
      quad.vertices,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    this.tileQuadIndexBuffer_ = helper.createBuffer(
      quad.indices,
      GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    );
    this.tileQuadIndexCount_ = quad.indices.length;
    this.createPipelines_();

    this.tileRepresentationCache.forEach((tileTexture) =>
      tileTexture.setHelper(helper),
    );
  }

  /**
   * @param {import("../../expr/wgsl.js").TileStyle|undefined} style Style.
   */
  setStyle(style) {
    this.style_ = style;
    ++this.styleGeneration_;
    if (this.helper) {
      this.createPipelines_();
    }
  }

  /**
   * @override
   */
  handleStyleChange() {
    this.setStyle(this.getLayer().getStyle());
  }

  /**
   * Compile the current style and build the filterable and float pipelines.
   * @private
   */
  createPipelines_() {
    const helper = this.helper;
    if (!helper) {
      return;
    }
    const compiled = compileTileColorPipeline(this.style_);
    const names = Array.from(compiled.context.variables.keys());
    const variables = this.getLayer().getStyleVariables();
    for (const name of names) {
      if (!(name in variables)) {
        throw new Error(`Missing '${name}' in style variables`);
      }
    }
    this.styleVariableNames_ = names;
    const floatCount =
      Math.ceil(
        Math.max(
          TILE_STYLE_RESOLUTION_INDEX + 3 + names.length,
          REPROJ_STYLE_RESOLUTION_INDEX + 3 + names.length,
        ) / 4,
      ) * 4;
    if (this.uniformData_.length < floatCount) {
      this.uniformData_ = new Float32Array(floatCount);
    }

    const tileShader = withTileColorPipeline(
      TILE_SHADER,
      compiled.fragmentBody,
      compiled.functions,
      names,
    );
    const reprojShader = withTileColorPipeline(
      REPROJ_TILE_SHADER,
      compiled.fragmentBody,
      compiled.functions,
      names,
    );
    const generation = this.styleGeneration_;
    this.pipeline_ = this.createTilePipeline_(
      helper,
      `tile-grid/${generation}`,
      tileShader,
      false,
    );
    this.floatPipeline_ = this.createTilePipeline_(
      helper,
      `tile-grid-float/${generation}`,
      withUnfilterableTileSampling(tileShader),
      false,
    );
    this.reprojPipeline_ = this.createTilePipeline_(
      helper,
      `tile-reproj/${generation}`,
      reprojShader,
      true,
    );
    this.floatReprojPipeline_ = this.createTilePipeline_(
      helper,
      `tile-reproj-float/${generation}`,
      withUnfilterableTileSampling(reprojShader),
      true,
    );
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {string} key Pipeline cache key.
   * @param {string} shader Shader source.
   * @param {boolean} reproj Reprojection vertex layout.
   * @return {GPURenderPipeline} Pipeline.
   * @private
   */
  createTilePipeline_(helper, key, shader, reproj) {
    const module = helper.createShaderModule(shader);
    return helper.getRenderPipeline(key, {
      layout: 'auto',
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: [
          reproj
            ? {
                arrayStride: 16,
                attributes: [
                  {shaderLocation: 0, offset: 0, format: 'float32x2'},
                  {shaderLocation: 1, offset: 8, format: 'float32x2'},
                ],
              }
            : {
                arrayStride: 8,
                attributes: [
                  {shaderLocation: 0, offset: 0, format: 'float32x2'},
                ],
              },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [
          {
            format: helper.getFormat(),
            blend: {
              color: {
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
              alpha: {
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
            },
          },
        ],
      },
      primitive: {topology: 'triangle-list'},
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less-equal',
      },
    });
  }

  /**
   * @param {Float32Array} data Uniform data.
   * @param {number} resolutionIndex Index of the resolution field.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @private
   */
  writeStyleUniforms_(data, resolutionIndex, frameState) {
    const viewState = frameState.viewState;
    data[resolutionIndex] = viewState.resolution;
    data[resolutionIndex + 1] = viewState.zoom;
    data[resolutionIndex + 2] = frameState.time || 0;
    const variables = this.getLayer().getStyleVariables();
    const names = this.styleVariableNames_;
    for (let i = 0; i < names.length; ++i) {
      let value = variables[names[i]];
      if (typeof value === 'string') {
        value = getStringNumberEquivalent(value);
      }
      data[resolutionIndex + 3 + i] =
        typeof value === 'number' ? value : -9999999;
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} The layer has a source to render.
   * @protected
   * @override
   */
  hasSource(frameState) {
    this.frameSources_ = this.collectFrameSources_(frameState);
    return this.frameSources_.length > 0;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Ready.
   * @override
   */
  prepareFrameInternal(frameState) {
    const extent = frameState.extent;
    if (!extent || isEmpty(getRenderExtent(frameState, extent))) {
      this.frameSources_ = [];
      return false;
    }
    const sources = this.frameSources_ || [];
    return (
      sources.some((source) => source.getState() === 'ready') ||
      this.getPreviousSources_(frameState, sources).length > 0
    );
  }

  /**
   * Choose the tile grid used for fetching (source grid when reprojecting).
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {import("../../extent.js").Extent} viewExtent View render extent.
   * @param {number} [resolution] Resolution (defaults to the current view resolution).
   * @return {{reprojecting: boolean, tileGrid: import("../../tilegrid/TileGrid.js").default, gutter: number, projection: import("../../proj/Projection.js").default, extent: import("../../extent.js").Extent, z: number}|null} Query.
   * @private
   */
  getTileQuery_(frameState, viewExtent, resolution) {
    const viewState = frameState.viewState;
    const viewResolution =
      resolution !== undefined ? resolution : viewState.resolution;
    const tileSource = this.getLayer().getRenderSource();
    if (!tileSource) {
      return null;
    }
    const sourceProj = tileSource.getProjection();
    const reprojecting = needsReprojection(tileSource, viewState.projection);
    if (!reprojecting || !sourceProj) {
      const tileGrid = tileSource.getTileGridForProjection(
        viewState.projection,
      );
      return {
        reprojecting: false,
        tileGrid,
        gutter: tileSource.getGutterForProjection(viewState.projection),
        projection: viewState.projection,
        extent: viewExtent,
        z: tileGrid.getZForResolution(viewResolution, tileSource.zDirection),
      };
    }
    const tileGrid =
      tileSource.getTileGrid() ||
      tileSource.getTileGridForProjection(sourceProj);
    const estimated =
      estimateSourceExtent(viewExtent, sourceProj, viewState.projection) ||
      viewExtent;
    // Keep the part across the dateline, unless the view shows it as another world.
    const crossDateline =
      tileSource.getWrapX() ||
      (sourceProj.canWrapX() && !viewState.projection.canWrapX());
    let sourceExtent =
      clipExtentToProjection(estimated, sourceProj, crossDateline) || estimated;
    const sourceMatrix = getSourceMatrix(tileSource);
    if (sourceMatrix) {
      sourceExtent = boundingExtent(
        [getBottomLeft, getBottomRight, getTopRight, getTopLeft].map((corner) =>
          applyTransform(sourceMatrix, corner(sourceExtent)),
        ),
      );
    }
    const sourceResolution = sourceResolutionForView(
      sourceProj,
      viewState.projection,
      viewState.center,
      viewResolution,
      viewExtent,
    );
    return {
      reprojecting: true,
      tileGrid,
      gutter: tileSource.getGutterForProjection(sourceProj),
      projection: sourceProj,
      extent: sourceExtent,
      z: tileGrid.getZForResolution(sourceResolution, tileSource.zDirection),
    };
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {import("../../extent.js").Extent} extent Extent.
   * @param {number} initialZ Z.
   * @param {TileLookup} lookup Lookup.
   * @param {number} preload Preload.
   * @param {import("../../proj/Projection.js").default} tileProjection Projection used for getTile.
   */
  enqueueTiles(frameState, extent, initialZ, lookup, preload, tileProjection) {
    const viewState = frameState.viewState;
    const tileLayer = this.getLayer();
    const tileSource = tileLayer.getRenderSource();
    if (!tileSource) {
      return;
    }
    const reprojecting = needsReprojection(tileSource, viewState.projection);
    const tileGrid = reprojecting
      ? tileSource.getTileGrid() ||
        tileSource.getTileGridForProjection(tileProjection)
      : tileSource.getTileGridForProjection(tileProjection);
    // With a projection, sources with a matrix return reprojected tiles.
    const requestProjection =
      /** @type {import("../../proj/Projection.js").default} */ (
        reprojecting && getSourceMatrix(tileSource) ? undefined : tileProjection
      );
    const gutter = tileSource.getGutterForProjection(tileProjection);
    const tileSourceKey = getUid(tileSource);
    if (!(tileSourceKey in frameState.wantedTiles)) {
      frameState.wantedTiles[tileSourceKey] = {};
    }
    const wantedTiles = frameState.wantedTiles[tileSourceKey];
    const wrapTiles =
      reprojecting && !tileSource.getWrapX() && tileProjection.canWrapX();
    const cache = this.tileRepresentationCache;
    const helper = this.helper;
    if (!helper) {
      return;
    }

    const map = tileLayer.getMapInternal();
    let minZoomResolution = tileGrid.getResolution(0);
    if (map) {
      const viewResolutionAtMinZoom = map
        .getView()
        .getResolutionForZoom(Math.max(tileLayer.getMinZoom(), 0));
      minZoomResolution = reprojecting
        ? sourceResolutionForView(
            tileProjection,
            viewState.projection,
            viewState.center,
            viewResolutionAtMinZoom,
          )
        : viewResolutionAtMinZoom;
    }
    // Never skip the target zoom: a 4326 view resolution in degrees used on a
    // mercator grid looks like a huge Z and emptied this loop.
    const minZ = Math.min(
      initialZ,
      Math.max(
        initialZ - preload,
        tileGrid.getMinZoom(),
        tileGrid.getZForResolution(
          Math.min(tileLayer.getMaxResolution(), minZoomResolution),
          tileSource.zDirection,
        ),
      ),
    );
    const rotation = viewState.rotation;
    const viewport = rotation
      ? getRotatedViewport(
          viewState.center,
          viewState.resolution,
          rotation,
          frameState.size,
        )
      : undefined;

    for (let z = initialZ; z >= minZ; --z) {
      const tileRange = tileGrid.getTileRangeForExtentAndZ(
        extent,
        z,
        this.tempTileRange_,
      );
      for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
        for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
          if (
            !needsReprojection(tileSource, viewState.projection) &&
            rotation &&
            viewport &&
            !tileGrid.tileCoordIntersectsViewport([z, x, y], viewport)
          ) {
            continue;
          }
          const fullRange = tileGrid.getFullTileRange(z);
          if (fullRange && (y < fullRange.minY || y > fullRange.maxY)) {
            continue;
          }
          let tileCoord = createTileCoord(z, x, y, this.tempTileCoord_);
          if (wrapTiles && fullRange && !fullRange.containsXY(x, y)) {
            tileCoord = wrapX(tileGrid, tileCoord, tileProjection);
          }
          const cacheKey = getCacheKey(
            tileSource,
            tileCoord,
            this.getSourceKey_(tileSource),
          );
          /** @type {TileTexture|undefined} */
          let tileRepresentation;
          /** @type {import("../../Tile.js").default|undefined} */
          let tile;
          if (cache.containsKey(cacheKey)) {
            tileRepresentation = cache.get(cacheKey);
            tile = tileRepresentation.tile;
          }
          if (
            !tileRepresentation ||
            tileRepresentation.tile.key !== tileSource.getKey()
          ) {
            tile =
              tileSource.getTile(
                z,
                tileCoord[1],
                tileCoord[2],
                frameState.pixelRatio,
                requestProjection,
              ) || undefined;
            if (!tile) {
              continue;
            }
          }
          if (!tile) {
            continue;
          }
          if (lookupHasTile(lookup, tile)) {
            continue;
          }
          if (!tileRepresentation) {
            tileRepresentation = new TileTexture({
              tile,
              helper,
              gutter,
              nodataBand:
                'nodataBandIndex' in tileSource
                  ? /** @type {number|undefined} */ (tileSource.nodataBandIndex)
                  : undefined,
            });
            cache.set(cacheKey, tileRepresentation);
          } else {
            tileRepresentation.setTile(tile);
          }
          addTileRepresentationToLookup(lookup, tileRepresentation, z);

          const tileQueueKey = tile.getKey();
          wantedTiles[tileQueueKey] = true;
          if (tile.getState() === TileState.IDLE) {
            if (!frameState.tileQueue.isKeyQueued(tileQueueKey)) {
              frameState.tileQueue.enqueue([
                tile,
                tileSourceKey,
                tileGrid.getTileCoordCenter(tileCoord),
                tileGrid.getResolution(z),
              ]);
            }
          }
        }
      }
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {HTMLElement|null} target Target.
   * @return {HTMLElement} Canvas.
   * @override
   */
  renderFrame(frameState, target) {
    this.frameState = frameState;
    this.renderComplete = true;
    this.preRender(frameState);

    const helper = this.helper;
    if (!helper || !frameState.extent) {
      this.pendingPaints_ = null;
      return helper ? helper.getElement() : /** @type {HTMLElement} */ (target);
    }
    const sources = this.frameSources_ || this.collectFrameSources_(frameState);
    this.frameSources_ = null;
    if (!sources.length) {
      this.pendingPaints_ = null;
      return helper.getElement();
    }
    /** @type {Array<PreparedTiles>} */
    let prepared = [];
    let wanted = 0;
    for (let i = 0; i < sources.length; ++i) {
      const source = sources[i];
      if (source.getState() !== 'ready') {
        this.renderComplete = false;
        continue;
      }
      const tiles = this.prepareTiles_(frameState, source);
      if (tiles) {
        prepared.push(tiles);
        wanted += tiles.wanted;
      }
    }
    if (this.renderComplete) {
      this.renderedResolution_ = frameState.viewState.resolution;
    } else {
      const previous = this.getPreviousSources_(frameState, sources)
        .map((source) => this.prepareTiles_(frameState, source))
        .filter((tiles) => tiles !== null);
      prepared = [...previous, ...prepared];
    }
    this.pendingPaints_ = prepared;
    this.pendingWanted_ = wanted;
    if (!frameState.declutter) {
      this.paintFrame_(frameState);
    }
    return helper.getElement();
  }

  /**
   * Draw the tiles chosen for this frame.
   *
   * Called from `renderFrame` when nothing declutters, and from `renderDeferred`
   * otherwise. Tile layers share a canvas with vector layers, so this has to
   * commit in map order with them: a decluttered vector layer below must not
   * paint after these tiles.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @private
   */
  paintFrame_(frameState) {
    const prepared = this.pendingPaints_;
    this.pendingPaints_ = null;
    if (!prepared) {
      return;
    }
    const helper = this.helper;
    if (!helper) {
      return;
    }
    helper.prepareDraw(frameState, true, this.getClearColor(frameState));
    const pass = helper.getRenderPass();
    const count = prepared.length;
    this.meshesThisFrame_ = 0;
    for (let i = 0; i < count; ++i) {
      if (count > 1) {
        // Draw each source over the previous ones.
        helper.setDepthRange((count - 1 - i) / count, (count - i) / count);
      }
      this.paintPrepared_(frameState, prepared[i], pass);
    }
    helper.finalizeDraw(frameState);
    this.expireMeshes_();
    if (this.renderComplete) {
      this.tileRepresentationCache.highWaterMark = Math.max(
        this.tileRepresentationCache.highWaterMark,
        this.pendingWanted_ * 2,
      );
      this.tileRepresentationCache.expireCache();
    }
    this.postRender(frameState);
  }

  /**
   * Paint in ascending layer order once decluttered layers have placed their labels.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @override
   */
  renderDeferred(frameState) {
    if (!frameState.declutter) {
      return;
    }
    this.paintFrame_(frameState);
  }

  /**
   * Choose tiles for one of the layer's sources.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {import("../../source/Tile.js").default} source Source.
   * @return {PreparedTiles|null} Tiles to draw.
   * @private
   */
  prepareTiles_(frameState, source) {
    const layer = this.getLayer();
    layer.setRenderSource(source);
    const tiles = this.prepareSource_(frameState);
    layer.setRenderSource(null);
    return tiles;
  }

  /**
   * Sources of the last complete frame that this frame no longer uses.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {Array<import("../../source/Tile.js").default>} sources Sources for this frame.
   * @return {Array<import("../../source/Tile.js").default>} Sources.
   * @private
   */
  getPreviousSources_(frameState, sources) {
    const resolution = this.renderedResolution_;
    if (
      !frameState.extent ||
      !(resolution > 0.5 * frameState.viewState.resolution)
    ) {
      return [];
    }
    return this.getLayer()
      .getSources(frameState.extent, resolution)
      .filter(
        (source) => source.getState() === 'ready' && !sources.includes(source),
      );
  }

  /**
   * Sources for this frame. A layer `sources` function or array is used when
   * present; otherwise the single layer source.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {Array<import("../../source/Tile.js").default>} Sources.
   * @private
   */
  collectFrameSources_(frameState) {
    const layer = this.getLayer();
    /** @type {Array<import("../../source/Tile.js").default>} */
    let sources = [];
    if (frameState.extent && typeof layer.getSources === 'function') {
      sources =
        layer.getSources(frameState.extent, frameState.viewState.resolution) ||
        [];
    }
    if (!sources.length) {
      const single = layer.getSource();
      if (single) {
        sources = [single];
      }
    }
    this.watchLoadingSources_(sources);
    return sources;
  }

  /**
   * Render again when a frame source that is still loading becomes ready or
   * fails. Sources the frame no longer uses are not watched any more.
   * @param {Array<import("../../source/Tile.js").default>} sources Frame sources.
   * @private
   */
  watchLoadingSources_(sources) {
    const watched = this.loadingSources_;
    for (const [source, key] of watched) {
      if (!sources.includes(source)) {
        unlistenByKey(key);
        watched.delete(source);
      }
    }
    for (const source of sources) {
      if (source.getState() !== 'loading' || watched.has(source)) {
        continue;
      }
      const key = listen(source, EventType.CHANGE, () => {
        const state = source.getState();
        if (state === 'ready') {
          unlistenByKey(key);
          watched.delete(source);
        }
        if (state === 'ready' || state === 'error') {
          this.getLayer().changed();
        }
      });
      watched.set(source, key);
    }
  }

  /**
   * @private
   */
  unwatchLoadingSources_() {
    for (const key of this.loadingSources_.values()) {
      unlistenByKey(key);
    }
    this.loadingSources_.clear();
  }

  /**
   * @param {import("../../source/Tile.js").default} source Source.
   * @return {string} Source key for the tile cache.
   * @private
   */
  getSourceKey_(source) {
    return source.getKey() + '#' + this.refreshCount_;
  }

  /**
   * Choose tiles for the current render source and queue any that are missing.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {PreparedTiles|null} Tiles to draw.
   * @private
   */
  prepareSource_(frameState) {
    const tileLayer = this.getLayer();
    const tileSource = tileLayer.getRenderSource();
    if (!tileSource || !frameState.extent) {
      return null;
    }
    const viewExtent = getRenderExtent(frameState, frameState.extent);
    const query = this.getTileQuery_(frameState, viewExtent);
    if (!query) {
      return null;
    }
    const {tileGrid, gutter, projection, extent, z} = query;

    if (this.sourceRefreshed(tileSource)) {
      ++this.refreshCount_;
    }
    this.updateStaleKeys(this.getSourceKey_(tileSource));

    /** @type {TileLookup} */
    const lookup = {tileIds: new Set(), representationsByZ: {}};
    const preload = tileLayer.getPreload();
    if (frameState.nextExtent) {
      const nextExtent = getRenderExtent(frameState, frameState.nextExtent);
      const nextQuery = this.getTileQuery_(
        frameState,
        nextExtent,
        frameState.viewState.nextResolution,
      );
      if (nextQuery) {
        this.enqueueTiles(
          frameState,
          nextQuery.extent,
          nextQuery.z,
          lookup,
          preload,
          nextQuery.projection,
        );
      }
    }
    this.enqueueTiles(frameState, extent, z, lookup, 0, projection);
    if (preload > 0) {
      setTimeout(() => {
        this.enqueueTiles(
          frameState,
          extent,
          z - 1,
          lookup,
          preload - 1,
          projection,
        );
      }, 0);
    }

    const representationsByZ = lookup.representationsByZ;
    /**
     * Alpha for target-zoom tiles that are still fading in. Absent keys are
     * drawn opaque. Matching WebGL, fading tiles are drawn after parent/child
     * fallbacks so the map never flashes empty.
     * @type {Object<string, number>}
     */
    const alphaLookup = {};

    if (z in representationsByZ) {
      const uid = getUid(this);
      const time = frameState.time;
      for (const tileRepresentation of Array.from(representationsByZ[z])) {
        const tile = tileRepresentation.tile;
        if (tile.getState() === TileState.EMPTY) {
          continue;
        }
        const tileCoord = tile.tileCoord;
        const tileCoordKey = getTileCoordKey(tileCoord);
        if (isDrawable(tileRepresentation)) {
          const alpha = tile.getAlpha(uid, time);
          if (alpha === 1) {
            tile.endTransition(uid);
            continue;
          }
          alphaLookup[tileCoordKey] = alpha;
        }
        if (tile.getState() !== TileState.ERROR) {
          this.renderComplete = false;
        }

        if (this.findStaleTile_(tileCoord, lookup)) {
          delete alphaLookup[tileCoordKey];
          removeTileRepresentationFromLookup(lookup, tileRepresentation, z);
          continue;
        }

        const coveredByChildren = this.findAltTiles_(
          tileGrid,
          tileCoord,
          z + 1,
          lookup,
        );
        if (coveredByChildren) {
          continue;
        }

        const minZoom = tileGrid.getMinZoom();
        for (let parentZ = z - 1; parentZ >= minZoom; --parentZ) {
          if (this.findAltTiles_(tileGrid, tileCoord, parentZ, lookup)) {
            break;
          }
        }
      }
    }

    if (!this.renderComplete) {
      const minZoom = tileGrid.getMinZoom();
      for (let parentZ = z - 1; parentZ >= minZoom; --parentZ) {
        this.addCachedTilesAtZ_(tileGrid, tileSource, parentZ, extent, lookup);
        if (lookup.representationsByZ[parentZ]?.size) {
          break;
        }
      }
      frameState.animate = true;
    }

    const sourceProj = tileSource.getProjection();
    const wantedTiles = frameState.wantedTiles[getUid(tileSource)];
    const layerExtent =
      frameState.layerStatesArray[frameState.layerIndex].extent;
    const reprojExtent = layerExtent
      ? fromUserExtent(layerExtent, frameState.viewState.projection)
      : [-Infinity, -Infinity, Infinity, Infinity];
    return {
      lookup,
      alphaLookup,
      z,
      gutter,
      extent: query.reprojecting ? reprojExtent : extent,
      tileGrid,
      needsReproj: query.reprojecting,
      sourceProj,
      sourceMatrix: getSourceMatrix(tileSource),
      wanted: wantedTiles ? Object.keys(wantedTiles).length : 0,
    };
  }

  /**
   * Draw one prepared source into an open pass.
   *
   * Tiles only meet without a seam when they mesh their shared edge at the
   * same spacing, so every tile in the frame is meshed at the spacing of the
   * finest one on screen. Stand-ins can be finer as well as coarser than the
   * zoom the view asked for.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {PreparedTiles} prepared Tiles chosen for this source.
   * @param {GPURenderPassEncoder} pass Pass.
   * @private
   */
  paintPrepared_(frameState, prepared, pass) {
    const {
      lookup,
      alphaLookup,
      z,
      gutter,
      extent,
      tileGrid,
      needsReproj,
      sourceProj,
      sourceMatrix,
    } = prepared;
    const representationsByZ = lookup.representationsByZ;
    const zs = Object.keys(representationsByZ).map(Number).sort(descending);
    const finestZ = zs.length ? Math.max(zs[0], z) : z;
    this.meshRefineBudget_ = REPROJ_MESH_REFINES_PER_FRAME;

    for (let j = 0, jj = zs.length; j < jj; ++j) {
      const tileZ = zs[j];
      for (const tileRepresentation of representationsByZ[tileZ]) {
        const tileCoordKey = getTileCoordKey(tileRepresentation.tile.tileCoord);
        if (tileCoordKey in alphaLookup) {
          continue;
        }
        this.drawRepresentation_(
          frameState,
          tileRepresentation,
          tileZ,
          gutter,
          extent,
          tileGrid,
          1,
          pass,
          needsReproj,
          sourceProj,
          sourceMatrix,
          finestZ,
        );
      }
    }

    if (z in representationsByZ) {
      for (const tileRepresentation of representationsByZ[z]) {
        const tileCoordKey = getTileCoordKey(tileRepresentation.tile.tileCoord);
        if (tileCoordKey in alphaLookup) {
          this.drawRepresentation_(
            frameState,
            tileRepresentation,
            z,
            gutter,
            extent,
            tileGrid,
            alphaLookup[tileCoordKey],
            pass,
            needsReproj,
            sourceProj,
            sourceMatrix,
            finestZ,
          );
        }
      }
    }
  }

  /**
   * @param {import("../../pixel.js").Pixel} pixel Pixel.
   * @return {Uint8ClampedArray|Uint8Array|Float32Array|DataView|null} Data at the pixel location.
   * @override
   */
  getData(pixel) {
    const frameState = this.frameState;
    if (!frameState) {
      return null;
    }
    const layer = this.getLayer();
    const sources = this.collectFrameSources_(frameState);
    let result = null;
    for (let i = 0; i < sources.length && !result; ++i) {
      layer.setRenderSource(sources[i]);
      result = this.readPixel_(pixel);
    }
    layer.setRenderSource(null);
    return result;
  }

  /**
   * @param {import("../../pixel.js").Pixel} pixel Pixel.
   * @return {Uint8ClampedArray|Uint8Array|Float32Array|DataView|null} Data.
   * @private
   */
  readPixel_(pixel) {
    const frameState = this.frameState;
    if (!frameState) {
      return null;
    }

    const layer = this.getLayer();
    const tileSource = layer.getRenderSource();
    if (!tileSource) {
      return null;
    }

    const coordinate = applyTransform(
      frameState.pixelToCoordinateTransform,
      pixel.slice(),
    );

    const viewState = frameState.viewState;
    const layerExtent = layer.getExtent();
    if (layerExtent) {
      if (
        !containsCoordinate(
          fromUserExtent(layerExtent, viewState.projection),
          coordinate,
        )
      ) {
        return null;
      }
    }

    const reprojecting = needsReprojection(tileSource, viewState.projection);
    const sourceProj = tileSource.getProjection() || viewState.projection;
    const tileGrid = reprojecting
      ? tileSource.getTileGrid() ||
        tileSource.getTileGridForProjection(sourceProj)
      : tileSource.getTileGridForProjection(viewState.projection);

    let sampleCoordinate = coordinate;
    let sourceResolution = viewState.resolution;
    if (reprojecting) {
      const inverse = getTransform(viewState.projection, sourceProj);
      if (!inverse) {
        return null;
      }
      sampleCoordinate = inverse(coordinate.slice(), undefined, undefined, 2);
      const sourceMatrix = getSourceMatrix(tileSource);
      if (sourceMatrix) {
        applyTransform(sourceMatrix, sampleCoordinate);
      }
      sourceResolution = sourceResolutionForView(
        sourceProj,
        viewState.projection,
        viewState.center,
        viewState.resolution,
        frameState.extent
          ? getRenderExtent(frameState, frameState.extent)
          : undefined,
      );
    }

    const gridExtent = tileGrid.getExtent();
    if (
      !tileSource.getWrapX() &&
      gridExtent &&
      !containsCoordinate(gridExtent, sampleCoordinate)
    ) {
      return null;
    }

    const tileTextureCache = this.tileRepresentationCache;
    for (
      let z = tileGrid.getZForResolution(sourceResolution);
      z >= tileGrid.getMinZoom();
      --z
    ) {
      const tileCoord = tileGrid.getTileCoordForCoordAndZ(sampleCoordinate, z);
      const cacheKey = getCacheKey(
        tileSource,
        tileCoord,
        this.getSourceKey_(tileSource),
      );
      if (!tileTextureCache.containsKey(cacheKey)) {
        continue;
      }
      const tileTexture = tileTextureCache.get(cacheKey);
      const tile = tileTexture.tile;
      if (tile.getState() === TileState.EMPTY) {
        return null;
      }
      if (!tileTexture.loaded) {
        continue;
      }
      const tileOrigin = tileGrid.getOrigin(z);
      const tileSize = toSize(tileGrid.getTileSize(z));
      const tileResolution = tileGrid.getResolution(z);

      const col =
        (sampleCoordinate[0] - tileOrigin[0]) / tileResolution -
        tileCoord[1] * tileSize[0];

      const row =
        (tileOrigin[1] - sampleCoordinate[1]) / tileResolution -
        tileCoord[2] * tileSize[1];

      return tileTexture.getPixelData(col, row) ?? null;
    }
    return null;
  }

  /**
   * Look for a ready tile at the same coordinate from a previous source key.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Tile coordinate.
   * @param {TileLookup} lookup Lookup.
   * @return {boolean} A stale tile was found.
   * @private
   */
  findStaleTile_(tileCoord, lookup) {
    const cache = this.tileRepresentationCache;
    const source = this.getLayer().getRenderSource();
    if (!source) {
      return false;
    }
    const z = tileCoord[0];
    const staleKeys = this.getStaleKeys();
    for (let i = 0, ii = staleKeys.length; i < ii; ++i) {
      const cacheKey = getCacheKey(source, tileCoord, staleKeys[i]);
      if (!cache.containsKey(cacheKey)) {
        continue;
      }
      const tileRepresentation = cache.get(cacheKey);
      if (
        ensureDrawable(tileRepresentation) &&
        !lookupHasTile(lookup, tileRepresentation.tile)
      ) {
        tileRepresentation.tile.endTransition(getUid(this));
        addTileRepresentationToLookup(lookup, tileRepresentation, z);
        return true;
      }
    }
    return false;
  }

  /**
   * Look for cached tiles covering `tileCoord` at an alternate zoom level.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Target tile coordinate.
   * @param {number} altZ Alternate zoom.
   * @param {TileLookup} lookup Lookup.
   * @return {boolean} The tile is fully covered by loaded tiles at altZ.
   * @private
   */
  findAltTiles_(tileGrid, tileCoord, altZ, lookup) {
    const tileRange = tileGrid.getTileRangeForTileCoordAndZ(
      tileCoord,
      altZ,
      this.tempTileRange_,
    );
    if (!tileRange) {
      return false;
    }
    let covered = true;
    const cache = this.tileRepresentationCache;
    const source = this.getLayer().getRenderSource();
    if (!source) {
      return false;
    }
    for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
      for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
        const cacheKey = getCacheKey(
          source,
          [altZ, x, y],
          this.getSourceKey_(source),
        );
        let loaded = false;
        if (cache.containsKey(cacheKey)) {
          const tileRepresentation = cache.get(cacheKey);
          if (ensureDrawable(tileRepresentation)) {
            if (!lookupHasTile(lookup, tileRepresentation.tile)) {
              addTileRepresentationToLookup(lookup, tileRepresentation, altZ);
            }
            loaded = true;
          }
        }
        if (!loaded) {
          covered = false;
        }
      }
    }
    return covered;
  }

  /**
   * Add GPU tiles already in the representation cache that cover `extent` at `z`.
   * Parent lookup by tile-coord can miss wrapX and previously cached tiles that
   * still overlap the view; this uses the same range as enqueueTiles.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Grid.
   * @param {import("../../source/Tile.js").default} source Source.
   * @param {number} z Zoom.
   * @param {import("../../extent.js").Extent} extent Extent.
   * @param {TileLookup} lookup Lookup.
   * @private
   */
  addCachedTilesAtZ_(tileGrid, source, z, extent, lookup) {
    const tileRange = tileGrid.getTileRangeForExtentAndZ(
      extent,
      z,
      this.tempTileRange_,
    );
    const cache = this.tileRepresentationCache;
    for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
      for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
        const cacheKey = getCacheKey(
          source,
          [z, x, y],
          this.getSourceKey_(source),
        );
        if (!cache.containsKey(cacheKey)) {
          continue;
        }
        const tileRepresentation = cache.get(cacheKey);
        if (
          ensureDrawable(tileRepresentation) &&
          !lookupHasTile(lookup, tileRepresentation.tile)
        ) {
          addTileRepresentationToLookup(lookup, tileRepresentation, z);
        }
      }
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {TileTexture} tileRepresentation Tile.
   * @param {number} tileZ Z.
   * @param {number} gutter Gutter.
   * @param {import("../../extent.js").Extent} extent Extent.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Grid.
   * @param {number} alpha Alpha.
   * @param {GPURenderPassEncoder} pass Pass.
   * @param {boolean} needsReproj Reprojecting.
   * @param {import("../../proj/Projection.js").default|null} sourceProj Source projection.
   * @param {import("../../transform.js").Transform|null} sourceMatrix Matrix from source projection to tile grid coordinates.
   * @param {number} finestZ Zoom of the finest tiles in this frame.
   * @private
   */
  drawRepresentation_(
    frameState,
    tileRepresentation,
    tileZ,
    gutter,
    extent,
    tileGrid,
    alpha,
    pass,
    needsReproj,
    sourceProj,
    sourceMatrix,
    finestZ,
  ) {
    if (!isDrawable(tileRepresentation) || alpha <= 0) {
      return;
    }
    if (alpha < 1) {
      frameState.animate = true;
    } else {
      tileRepresentation.tile.endTransition(getUid(this));
    }
    const depth = alpha < 1 ? -1 : depthForZ(tileZ);
    if (needsReproj && sourceProj) {
      this.drawReprojTile_(
        frameState,
        tileRepresentation,
        gutter,
        extent,
        tileGrid,
        sourceProj,
        sourceMatrix,
        alpha,
        depth,
        pass,
        finestZ,
      );
    } else {
      this.drawTile_(
        frameState,
        tileRepresentation,
        tileZ,
        gutter,
        extent,
        tileGrid,
        alpha,
        depth,
        pass,
      );
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {TileTexture} tileTexture Tile.
   * @param {number} tileZ Z.
   * @param {number} gutter Gutter.
   * @param {import("../../extent.js").Extent} extent Extent.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Grid.
   * @param {number} alpha Alpha.
   * @param {number} depth Depth.
   * @param {GPURenderPassEncoder} pass Pass.
   * @private
   */
  drawTile_(
    frameState,
    tileTexture,
    tileZ,
    gutter,
    extent,
    tileGrid,
    alpha,
    depth,
    pass,
  ) {
    const helper = this.helper;
    const pipeline = tileTexture.unfilterable
      ? this.floatPipeline_
      : this.pipeline_;
    const tileQuadBuffer = this.tileQuadBuffer_;
    const tileQuadIndexBuffer = this.tileQuadIndexBuffer_;
    if (
      !helper ||
      !pipeline ||
      !tileTexture.texture ||
      !tileQuadBuffer ||
      !tileQuadIndexBuffer
    ) {
      return;
    }
    const tile = tileTexture.tile;
    const tileCoord = tile.tileCoord;
    const tileSize = toSize(tileGrid.getTileSize(tileZ), this.tempSize_);
    const tileOrigin = tileGrid.getOrigin(tileZ);
    const tileResolution = tileGrid.getResolution(tileZ);
    const tileExtent = tileGrid.getTileCoordExtent(tileCoord);
    const viewState = frameState.viewState;

    const tileWidthWithGutter = tileSize[0] + 2 * gutter;
    const tileHeightWithGutter = tileSize[1] + 2 * gutter;
    const aspectRatio = tileWidthWithGutter / tileHeightWithGutter;
    const centerX = viewState.center[0];
    const centerY = viewState.center[1];
    const centerI = (centerX - tileOrigin[0]) / (tileSize[0] * tileResolution);
    const centerJ = (tileOrigin[1] - centerY) / (tileSize[1] * tileResolution);
    const tileScale = viewState.resolution / tileResolution;

    resetTransform(this.tileTransform_);
    scaleTransform(
      this.tileTransform_,
      2 / ((frameState.size[0] * tileScale) / tileWidthWithGutter),
      -2 / ((frameState.size[1] * tileScale) / tileWidthWithGutter),
    );
    rotateTransform(this.tileTransform_, viewState.rotation);
    scaleTransform(this.tileTransform_, 1, 1 / aspectRatio);
    translateTransform(
      this.tileTransform_,
      (tileSize[0] * (tileCoord[1] - centerI) - gutter) / tileWidthWithGutter,
      (tileSize[1] * (tileCoord[2] - centerJ) - gutter) / tileHeightWithGutter,
    );

    const data = this.uniformData_;
    data.fill(0);
    data.set(mat4FromTransform(this.tmpMat4_, this.tileTransform_), 0);
    let gutterExtent = extent;
    if (gutter > 0) {
      gutterExtent = getIntersection(tileExtent.slice(), extent);
    }
    const textureOriginX =
      tileOrigin[0] +
      tileCoord[1] * tileSize[0] * tileResolution -
      gutter * tileResolution;
    const textureOriginY =
      tileOrigin[1] -
      tileCoord[2] * tileSize[1] * tileResolution +
      gutter * tileResolution;
    data[16] = gutterExtent[0] - textureOriginX;
    data[17] = gutterExtent[1] - textureOriginY;
    data[18] = gutterExtent[2] - textureOriginX;
    data[19] = gutterExtent[3] - textureOriginY;
    data[20] = Math.max(depth, 0);
    data[21] = alpha;
    data[22] = tileWidthWithGutter;
    data[23] = tileHeightWithGutter;
    data[24] = tileResolution;
    // Layer opacity is applied by the canvas element, once, after every draw.
    data[25] = 1;
    data[26] = tileTexture.premultiplied ? 1 : 0;
    data[27] = tileTexture.nodataBand;
    data[28] = tileTexture.bandCount;
    this.writeStyleUniforms_(data, TILE_STYLE_RESOLUTION_INDEX, frameState);

    const bindGroup = this.bindTile_(helper, tileTexture, pipeline, data);
    if (!bindGroup) {
      return;
    }

    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setVertexBuffer(0, tileQuadBuffer);
    pass.setIndexBuffer(tileQuadIndexBuffer, 'uint16');
    pass.drawIndexed(this.tileQuadIndexCount_);
  }

  /**
   * Drop the meshes a frame no longer needs, once its commands have been
   * submitted: a mesh drawn this frame is still referenced by them, so
   * destroying its buffers any earlier loses the whole pass. A view needing
   * more meshes than the cache holds keeps them all rather than rebuilding
   * every one on the next frame.
   * @private
   */
  expireMeshes_() {
    this.reprojMeshes_.highWaterMark = Math.max(
      REPROJ_MESH_CACHE_SIZE,
      this.meshesThisFrame_,
    );
    while (this.reprojMeshes_.canExpireCache()) {
      const expired = this.reprojMeshes_.pop();
      expired.vertexBuffer.destroy();
      expired.indexBuffer.destroy();
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {TileTexture} tileTexture Tile.
   * @param {number} gutter Gutter.
   * @param {import("../../extent.js").Extent} extent Extent to clip to.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Grid.
   * @param {import("../../proj/Projection.js").default} sourceProj Source projection.
   * @param {import("../../transform.js").Transform|null} sourceMatrix Matrix from source projection to tile grid coordinates.
   * @param {number} alpha Alpha.
   * @param {number} depth Depth.
   * @param {GPURenderPassEncoder} pass Pass.
   * @param {number} finestZ Zoom of the finest tiles in this frame.
   * @private
   */
  drawReprojTile_(
    frameState,
    tileTexture,
    gutter,
    extent,
    tileGrid,
    sourceProj,
    sourceMatrix,
    alpha,
    depth,
    pass,
    finestZ,
  ) {
    const helper = this.helper;
    const pipeline = tileTexture.unfilterable
      ? this.floatReprojPipeline_
      : this.reprojPipeline_;
    if (!helper || !pipeline || !tileTexture.texture) {
      return;
    }
    const tile = tileTexture.tile;
    const tileCoord = tile.tileCoord;
    const sourceExtent = tileGrid.getTileCoordExtent(tileCoord);
    const targetProj = frameState.viewState.projection;
    // A tile standing in for finer ones has to be meshed at their sample
    // spacing, or its straight edges cut inside theirs and the seam shows.
    let samples = reprojMeshSamples(finestZ - tileCoord[0]);
    let meshKey = reprojMeshCacheKey(
      tileCoord,
      tileGrid,
      sourceProj,
      targetProj,
      samples,
      gutter,
    );
    if (
      samples !== DEFAULT_REPROJ_SAMPLES &&
      !this.reprojMeshes_.containsKey(meshKey)
    ) {
      if (this.meshRefineBudget_ > 0) {
        --this.meshRefineBudget_;
      } else {
        // Stand-ins tend to arrive in bursts. Rather than refine them all in
        // one frame, draw at the ordinary spacing and refine on a later frame;
        // the seam that leaves lasts a frame or two.
        samples = DEFAULT_REPROJ_SAMPLES;
        meshKey = reprojMeshCacheKey(
          tileCoord,
          tileGrid,
          sourceProj,
          targetProj,
          samples,
          gutter,
        );
        frameState.animate = true;
      }
    }
    let mesh = this.reprojMeshes_.containsKey(meshKey)
      ? this.reprojMeshes_.get(meshKey)
      : null;
    if (!mesh) {
      const built = buildReprojMesh(
        sourceExtent,
        sourceProj,
        targetProj,
        samples,
        sourceMatrix,
        getClipExtent(tileCoord, tileGrid, sourceProj),
      );
      if (!built || built.indices.length === 0) {
        return;
      }
      // Relative to a vertex, because 32 bit are not enough for map coordinates.
      const first = built.indices[0] * 4;
      const origin = [built.vertices[first], built.vertices[first + 1]];
      const vertices = new Float32Array(built.vertices);
      const [tileWidth, tileHeight] = toSize(
        tileGrid.getTileSize(tileCoord[0]),
      );
      const gutterU = gutter / (tileWidth + 2 * gutter);
      const gutterV = gutter / (tileHeight + 2 * gutter);
      for (let i = 0; i < vertices.length; i += 4) {
        vertices[i] = built.vertices[i] - origin[0];
        vertices[i + 1] = built.vertices[i + 1] - origin[1];
        vertices[i + 2] = gutterU + vertices[i + 2] * (1 - 2 * gutterU);
        vertices[i + 3] = gutterV + vertices[i + 3] * (1 - 2 * gutterV);
      }
      mesh = {
        origin,
        vertexBuffer: helper.createBuffer(
          vertices,
          GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        ),
        indexBuffer: helper.createBuffer(
          built.indices,
          GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        ),
        indexCount: built.indices.length,
      };
      this.reprojMeshes_.set(meshKey, mesh);
    }
    ++this.meshesThisFrame_;

    const [originX, originY] = mesh.origin;
    projectionMatrixFromFrame(
      frameState,
      localCoordinateToPixel(
        frameState.coordinateToPixelTransform,
        originX,
        originY,
        1,
        1,
        this.meshTransform_,
      ),
      this.projMat_,
    );
    const data = this.uniformData_;
    data.fill(0);
    data.set(this.projMat_, 0);
    data[16] = extent[0] - originX;
    data[17] = extent[1] - originY;
    data[18] = extent[2] - originX;
    data[19] = extent[3] - originY;
    data[20] = Math.max(depth, 0);
    data[21] = alpha;
    // Layer opacity is applied by the canvas element, once, after every draw.
    data[22] = 1;
    data[23] = tileTexture.texture.width;
    data[24] = tileTexture.texture.height;
    // In units of the source projection, like the tile grid.
    data[25] = tileGrid.getResolution(tileCoord[0]);
    data[26] = tileTexture.premultiplied ? 1 : 0;
    data[27] = tileTexture.nodataBand;
    data[28] = tileTexture.bandCount;
    this.writeStyleUniforms_(data, REPROJ_STYLE_RESOLUTION_INDEX, frameState);
    const bindGroup = this.bindTile_(helper, tileTexture, pipeline, data);
    if (!bindGroup) {
      return;
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setVertexBuffer(0, mesh.vertexBuffer);
    pass.setIndexBuffer(mesh.indexBuffer, 'uint32');
    pass.drawIndexed(mesh.indexCount);
  }

  /**
   * Bind a tile for drawing, rewriting the uniforms it keeps from the last
   * frame. The texture view and bind group stay until the texture or the
   * pipeline layout changes. A tile is drawn at most once per pass, so one
   * buffer per tile is enough: every write lands before that pass runs.
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {TileTexture} tileTexture Tile.
   * @param {GPURenderPipeline} pipeline Pipeline.
   * @param {Float32Array} data Uniform data.
   * @return {GPUBindGroup|null} Bind group.
   * @private
   */
  bindTile_(helper, tileTexture, pipeline, data) {
    const texture = tileTexture.texture;
    if (!texture) {
      return null;
    }
    let resources = tileTexture.drawResources_;
    if (!resources || resources.helper !== helper) {
      resources?.dispose();
      resources = new TileDrawResources(helper);
      tileTexture.drawResources_ = resources;
    }
    const bytes = data.byteLength;
    if (!resources.buffer || resources.size < bytes) {
      resources.buffer?.destroy();
      resources.buffer = helper.getDevice().createBuffer({
        size: bytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      resources.size = bytes;
      resources.groups.clear();
    }
    helper.writeBuffer(/** @type {GPUBuffer} */ (resources.buffer), data);
    if (
      resources.viewTexture !== texture ||
      resources.styleGeneration !== this.styleGeneration_
    ) {
      resources.view = texture.createView({dimension: '2d-array'});
      resources.viewTexture = texture;
      resources.styleGeneration = this.styleGeneration_;
      resources.groups.clear();
    }
    let bindGroup = resources.groups.get(pipeline);
    if (!bindGroup) {
      /** @type {Array<GPUBindGroupEntry>} */
      const entries = [
        {
          binding: 0,
          resource: {buffer: /** @type {GPUBuffer} */ (resources.buffer)},
        },
      ];
      if (!tileTexture.unfilterable) {
        entries.push({
          binding: 1,
          resource: tileTexture.interpolate
            ? helper.getLinearSampler()
            : helper.getNearestSampler(),
        });
      }
      entries.push({
        binding: 2,
        resource: /** @type {GPUTextureView} */ (resources.view),
      });
      bindGroup = helper.getDevice().createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries,
      });
      resources.groups.set(pipeline, bindGroup);
    }
    return bindGroup;
  }

  /**
   * @override
   */
  clearCache() {
    this.unwatchLoadingSources_();
    this.tileRepresentationCache.forEach((tileTexture) =>
      tileTexture.dispose(),
    );
    this.tileRepresentationCache.clear();
    this.reprojMeshes_.forEach((mesh) => {
      mesh.vertexBuffer.destroy();
      mesh.indexBuffer.destroy();
    });
    this.reprojMeshes_.clear();
  }

  /**
   * @override
   */
  removeHelper() {
    this.tileQuadBuffer_?.destroy();
    this.tileQuadBuffer_ = null;
    this.tileQuadIndexBuffer_?.destroy();
    this.tileQuadIndexBuffer_ = null;
    this.tileQuadIndexCount_ = 0;
    super.removeHelper();
  }
}

export default WebGPUTileLayerRenderer;
