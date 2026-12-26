/**
 * @module ol/renderer/webgl/TileLayerBase
 */
import TileRange from '../../TileRange.js';
import TileState from '../../TileState.js';
import ViewHint from '../../ViewHint.js';
import {descending} from '../../array.js';
import {
  extend,
  getForViewAndSize,
  getIntersection,
  getRotatedViewport,
  getWidth,
  isEmpty,
} from '../../extent.js';
import {equivalent, fromUserExtent} from '../../proj.js';
import {toSize} from '../../size.js';
import LRUCache from '../../structs/LRUCache.js';
import {
  createOrUpdate as createTileCoord,
  getKey as getTileCoordKey,
} from '../../tilecoord.js';
import {isWorldAligned} from '../../tilegrid.js';
import {
  apply as applyTransform,
  create as createTransform,
  reset as resetTransform,
  rotate as rotateTransform,
  scale as scaleTransform,
  translate as translateTransform,
} from '../../transform.js';
import {abstract, getUid} from '../../util.js';
import {create as createMat4} from '../../vec/mat4.js';
import {DefaultUniform} from '../../webgl/Helper.js';
import WebGLLayerRenderer from './Layer.js';

export const Uniforms = {
  ...DefaultUniform,
  TILE_TRANSFORM: 'u_tileTransform',
  TRANSITION_ALPHA: 'u_transitionAlpha',
  DEPTH: 'u_depth',
  RENDER_EXTENT: 'u_renderExtent', // intersection of layer, source, and view extent
  GLOBAL_ALPHA: 'u_globalAlpha',
};

/**
 * Transform a zoom level into a depth value; zoom level zero has a depth value of 0.5, and increasing values
 * have a depth trending towards 0
 * @param {number} z A zoom level.
 * @return {number} A depth value.
 */
function depthForZ(z) {
  return 1 / (z + 2);
}

/**
 * @typedef {import("../../webgl/BaseTileRepresentation.js").default<import("../../Tile.js").default>} AbstractTileRepresentation
 */
/**
 * @typedef {Object} TileRepresentationLookup
 * @property {Set<string>} tileIds The set of tile ids in the lookup.
 * @property {Object<number, Set<AbstractTileRepresentation>>} representationsByZ Tile representations by zoom level.
 */

/**
 * @return {TileRepresentationLookup} A new tile representation lookup.
 */
export function newTileRepresentationLookup() {
  return {tileIds: new Set(), representationsByZ: {}};
}

/**
 * Check if a tile is already in the tile representation lookup.
 * @param {TileRepresentationLookup} tileRepresentationLookup Lookup of tile representations by zoom level.
 * @param {import("../../Tile.js").default} tile A tile.
 * @return {boolean} The tile is already in the lookup.
 */
function lookupHasTile(tileRepresentationLookup, tile) {
  return tileRepresentationLookup.tileIds.has(getUid(tile));
}

/**
 * Add a tile representation to the lookup.
 * @param {TileRepresentationLookup} tileRepresentationLookup Lookup of tile representations by zoom level.
 * @param {AbstractTileRepresentation} tileRepresentation A tile representation.
 * @param {number} z The zoom level.
 */
function addTileRepresentationToLookup(
  tileRepresentationLookup,
  tileRepresentation,
  z,
) {
  const representationsByZ = tileRepresentationLookup.representationsByZ;
  if (!(z in representationsByZ)) {
    representationsByZ[z] = new Set();
  }
  representationsByZ[z].add(tileRepresentation);
  tileRepresentationLookup.tileIds.add(getUid(tileRepresentation.tile));
}

/**
 * Remove a tile representation from the lookup.
 * @param {TileRepresentationLookup} tileRepresentationLookup Lookup of tile representations by zoom level.
 * @param {AbstractTileRepresentation} tileRepresentation A tile representation.
 * @param {number} z The zoom level.
 */
function removeTileRepresentationFromLookup(
  tileRepresentationLookup,
  tileRepresentation,
  z,
) {
  const representations = tileRepresentationLookup.representationsByZ[z];
  if (representations) {
    representations.delete(tileRepresentation);
  }
  tileRepresentationLookup.tileIds.delete(getUid(tileRepresentation.tile));
}

/**
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {import("../../extent.js").Extent} extent The frame extent.
 * @return {import("../../extent.js").Extent} Frame extent intersected with layer extents.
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
  const source = /** @type {import("../../source/Tile.js").default} */ (
    layer.getRenderSource()
  );
  if (!source.getWrapX()) {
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
 * @param {import("../../source/Tile.js").default} source The source.
 * @param {import('../../tilecoord.js').TileCoord} tileCoord The tile coordinate.
 * @param {string} [key] The source key to use; defaults to the current key.
 * @return {string} The cache key.
 */
export function getCacheKey(source, tileCoord, key = source.getKey()) {
  return `${getUid(source)},${key},${getTileCoordKey(tileCoord)}`;
}

/**
 * @typedef {Object} Options
 * @property {Object<string, import("../../webgl/Helper.js").UniformValue>} [uniforms] Additional uniforms
 * made available to shaders.
 * @property {number} [cacheSize=512] The tile representation cache size.
 * @property {Array<import('./Layer.js').PostProcessesOptions>} [postProcesses] Post-processes definitions.
 */

/**
 * @typedef {import("../../layer/BaseTile.js").default<any, any>} BaseLayerType
 */

/**
 * @classdesc
 * Base WebGL renderer for tile layers.
 * @template {BaseLayerType} LayerType
 * @template {import("../../Tile.js").default} TileType
 * @template {import("../../webgl/BaseTileRepresentation.js").default<TileType>} TileRepresentation
 * @extends {WebGLLayerRenderer<LayerType>}
 */
class WebGLBaseTileLayerRenderer extends WebGLLayerRenderer {
  /**
   * @param {LayerType} tileLayer Tile layer.
   * @param {Options} options Options.
   */
  constructor(tileLayer, options) {
    super(tileLayer, {
      uniforms: options.uniforms,
      postProcesses: options.postProcesses,
    });

    /**
     * The last call to `renderFrame` was completed with all tiles loaded
     * @type {boolean}
     */
    this.renderComplete = false;

    /**
     * This transform converts representation coordinates to screen coordinates.
     * @type {import("../../transform.js").Transform}
     * @private
     */
    this.tileTransform_ = createTransform();

    /**
     * @protected
     */
    this.tmpCoords_ = [0, 0];
    /**
     * @protected
     */
    this.tmpCoords2_ = [0, 0];
    /**
     * @protected
     */
    this.tmpExtent_ = [0, 0, 0, 0];
    /**
     * @protected
     */
    this.tmpTransform_ = createTransform();
    /**
     * @protected
     */
    this.tmpMat4_ = createMat4();

    /**
     * @type {import("../../TileRange.js").default}
     * @private
     */
    this.tempTileRange_ = new TileRange(0, 0, 0, 0);

    /**
     * @type {import("../../tilecoord.js").TileCoord}
     * @private
     */
    this.tempTileCoord_ = createTileCoord(0, 0, 0);

    /**
     * @type {import("../../size.js").Size}
     * @private
     */
    this.tempSize_ = [0, 0];

    const cacheSize = options.cacheSize !== undefined ? options.cacheSize : 512;
    /**
     * @type {import("../../structs/LRUCache.js").default<TileRepresentation>}
     * @protected
     */
    this.tileRepresentationCache = new LRUCache(cacheSize);

    this.maxStaleKeys = cacheSize * 0.5;

    /**
     * @protected
     * @type {import("../../Map.js").FrameState|null}
     */
    this.frameState = null;

    /**
     * @private
     * @type {import("../../proj/Projection.js").default|undefined}
     */
    this.renderedProjection_ = undefined;

    /**
     * @private
     * @type {import("../../structs/LRUCache.js").default<import("../../Tile.js").default>|null}
     */
    this.sourceTileCache_ = null;

    /**
     * Load tiles outside the viewport while fewer tiles than this are queued or
     * loading. Layers that support this set it before they render a source.
     * @type {number}
     */
    this.lookAhead = 0;

    /**
     * View state of the last frame that looked ahead.
     * @private
     * @type {import("../../View.js").State|null}
     */
    this.lookAheadView_ = null;

    /**
     * Id of the map that `lookAheadView_` belongs to.
     * @private
     * @type {string|undefined}
     */
    this.lookAheadMapId_ = undefined;

    /**
     * Recent movement of the view in pixels, the direction to look ahead.
     * @private
     * @type {import("../../coordinate.js").Coordinate}
     */
    this.lookAheadPan_ = [0, 0];

    /**
     * Number of tiles that the last deferred preload added to those of its frame.
     * @private
     * @type {number}
     */
    this.preloadCount_ = 0;
  }

  /**
   * @param {Options} options Options.
   * @override
   */
  reset(options) {
    super.reset({
      uniforms: options.uniforms,
    });
  }

  /**
   * Determine whether renderFrame should be called.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Layer is ready to be rendered.
   * @override
   */
  prepareFrameInternal(frameState) {
    if (!this.renderedProjection_) {
      this.renderedProjection_ = frameState.viewState.projection;
    } else if (frameState.viewState.projection !== this.renderedProjection_) {
      this.clearCache();
      this.renderedProjection_ = frameState.viewState.projection;
    }

    const layer = this.getLayer();
    const source = layer.getRenderSource();
    if (!source) {
      return false;
    }

    const extent = frameState.extent;
    if (!extent || isEmpty(getRenderExtent(frameState, extent))) {
      return false;
    }
    return source.getState() === 'ready';
  }

  /**
   * @abstract
   * @param {import("../../webgl/BaseTileRepresentation.js").TileRepresentationOptions<TileType>} options tile representation options
   * @return {TileRepresentation} A new tile representation
   * @protected
   */
  createTileRepresentation(options) {
    return abstract();
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {import("../../extent.js").Extent} extent The extent to be rendered.
   * @param {number} initialZ The zoom level.
   * @param {TileRepresentationLookup} tileRepresentationLookup The zoom level.
   * @param {number} preload Number of additional levels to load.
   */
  enqueueTiles(
    frameState,
    extent,
    initialZ,
    tileRepresentationLookup,
    preload,
  ) {
    const viewState = frameState.viewState;
    const tileLayer = this.getLayer();
    const tileSource = tileLayer.getRenderSource();
    const tileGrid = tileSource.getTileGridForProjection(viewState.projection);
    const gutter = tileSource.getGutterForProjection(viewState.projection);

    const tileSourceKey = getUid(tileSource);
    if (!(tileSourceKey in frameState.wantedTiles)) {
      frameState.wantedTiles[tileSourceKey] = {};
    }

    const wantedTiles = frameState.wantedTiles[tileSourceKey];
    const tileRepresentationCache = this.tileRepresentationCache;

    const map = tileLayer.getMapInternal();
    const minZ = Math.max(
      initialZ - preload,
      tileGrid.getMinZoom(),
      tileGrid.getZForResolution(
        Math.min(
          tileLayer.getMaxResolution(),
          map
            ? map
                .getView()
                .getResolutionForZoom(Math.max(tileLayer.getMinZoom(), 0))
            : tileGrid.getResolution(0),
        ),
        tileSource.zDirection,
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

      const tileResolution = tileGrid.getResolution(z);

      for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
        for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
          if (
            rotation &&
            !tileGrid.tileCoordIntersectsViewport([z, x, y], viewport)
          ) {
            continue;
          }
          const tileCoord = createTileCoord(z, x, y, this.tempTileCoord_);
          const cacheKey = getCacheKey(tileSource, tileCoord);

          /** @type {TileRepresentation|undefined} */
          let tileRepresentation;

          /** @type {TileType|undefined} */
          let tile;

          if (tileRepresentationCache.containsKey(cacheKey)) {
            tileRepresentation = tileRepresentationCache.get(cacheKey);
            tile = tileRepresentation.tile;
          }
          if (
            !tileRepresentation ||
            tileRepresentation.tile.key !== tileSource.getKey()
          ) {
            const sourceProjection = tileSource.getProjection();
            const sourceTileCache =
              sourceProjection &&
              !equivalent(sourceProjection, viewState.projection)
                ? this.getSourceTileCache_()
                : undefined;
            tile = tileSource.getTile(
              z,
              x,
              y,
              frameState.pixelRatio,
              viewState.projection,
              sourceTileCache,
            );
            if (!tile) {
              continue;
            }
          }

          if (!tile) {
            continue;
          }

          if (lookupHasTile(tileRepresentationLookup, tile)) {
            continue;
          }

          if (!tileRepresentation) {
            tileRepresentation = this.createTileRepresentation({
              tile: tile,
              grid: tileGrid,
              helper: this.helper,
              gutter: gutter,
            });
            tileRepresentationCache.set(cacheKey, tileRepresentation);
          } else {
            tileRepresentation.setTile(tile);
          }

          addTileRepresentationToLookup(
            tileRepresentationLookup,
            tileRepresentation,
            z,
          );

          const tileQueueKey = tile.getKey();
          wantedTiles[tileQueueKey] = true;

          if (tile.getState() === TileState.IDLE) {
            if (!frameState.tileQueue.isKeyQueued(tileQueueKey)) {
              frameState.tileQueue.enqueue([
                tile,
                tileSourceKey,
                tileGrid.getTileCoordCenter(tileCoord),
                tileResolution,
              ]);
            }
          }
        }
      }
    }
  }

  /**
   * Update the direction to look ahead. A jump by more than the viewport size in
   * one frame is not a pan, and clears the direction.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @private
   */
  updateLookAhead_(frameState) {
    const {mapId, viewState, size} = frameState;
    const previous = this.lookAheadView_;
    this.lookAheadView_ = viewState;
    if (!previous || this.lookAheadMapId_ !== mapId) {
      this.lookAheadMapId_ = mapId;
      this.lookAheadPan_ = [0, 0];
      return;
    }
    const {center, resolution} = viewState;
    if (previous.resolution !== resolution) {
      return;
    }
    const dx = (center[0] - previous.center[0]) / resolution;
    const dy = (center[1] - previous.center[1]) / resolution;
    const distance = Math.hypot(dx, dy);
    const maxSize = Math.max(size[0], size[1]);
    if (distance > maxSize) {
      this.lookAheadPan_ = [0, 0];
      return;
    }
    // Older movement fades with distance, not time, so the direction outlasts
    // a pause between drags and a small move back when a drag ends.
    const keep = Math.exp((-8 * distance) / maxSize);
    const pan = this.lookAheadPan_;
    pan[0] = pan[0] * keep + dx;
    pan[1] = pan[1] * keep + dy;
  }

  /**
   * Enqueue tiles of the rendered zoom level outside the viewport, so they are
   * ready when the view pans there. First come the tiles up to a viewport ahead
   * of the last pan, in the order the pan reaches them. Unless the view is animating
   * or interacting, one tile on each side of the viewport follows. Tiles that were
   * ready in a frame before they came into view do not fade in.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {number} z The rendered zoom level.
   * @param {TileRepresentationLookup} tileRepresentationLookup The lookup of the
   * frame, after its tiles are drawn.
   * @private
   */
  enqueueLookAheadTiles_(frameState, z, tileRepresentationLookup) {
    const {viewState, viewHints, size, tileQueue} = frameState;
    const {center, resolution, rotation} = viewState;
    // The map renders again when the hints end
    const moving =
      viewHints[ViewHint.ANIMATING] || viewHints[ViewHint.INTERACTING];
    const zooming = moving && this.lookAheadView_?.resolution !== resolution;
    this.updateLookAhead_(frameState);
    if (zooming) {
      return;
    }

    let maxPending = this.lookAhead;
    if (moving) {
      // The map loads at most 8 tiles then, leave some for the tiles in view
      maxPending = Math.min(maxPending, 4);
    }
    const tileSource = this.getLayer().getRenderSource();
    const tileGrid = tileSource.getTileGridForProjection(viewState.projection);
    const [tileWidth, tileHeight] = toSize(tileGrid.getTileSize(z)).map(
      (value) => (value * tileGrid.getResolution(z)) / resolution,
    );

    // u and v are pixel distances along the sides of the rotated viewport
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const tileU = Math.abs(cos) * tileWidth + Math.abs(sin) * tileHeight;
    const tileV = Math.abs(sin) * tileWidth + Math.abs(cos) * tileHeight;

    const pan = this.lookAheadPan_;
    const panU = pan[0] * cos + pan[1] * sin;
    const panV = pan[1] * cos - pan[0] * sin;
    // Until the viewport has moved by its width or height, or at least a tile
    const scale =
      panU || panV
        ? Math.min(
            Math.max(size[0], tileU) / Math.abs(panU),
            Math.max(size[1], tileV) / Math.abs(panV),
          )
        : 0;
    const aheadU = panU * scale;
    const aheadV = panV * scale;

    // A tile farther than this from the center of the viewport is not in view
    const maxU = (size[0] + tileU) / 2;
    const maxV = (size[1] + tileV) / 2;

    const bufferedSize = [size[0] + 2 * tileU, size[1] + 2 * tileV];
    const extent = getRenderExtent(
      frameState,
      extend(
        getForViewAndSize(center, resolution, rotation, bufferedSize),
        getForViewAndSize(
          [
            center[0] + pan[0] * scale * resolution,
            center[1] + pan[1] * scale * resolution,
          ],
          resolution,
          rotation,
          bufferedSize,
        ),
      ),
    );

    const candidates = [];
    for (const copy of this.getCopies_(frameState, extent, z)) {
      const range = tileGrid.getTileRangeForExtentAndZ(copy.extent, z);
      for (let x = range.minX; x <= range.maxX; ++x) {
        for (let y = range.minY; y <= range.maxY; ++y) {
          const tileCenter = tileGrid.getTileCoordCenter([z, x, y]);
          const dx = (tileCenter[0] + copy.offset - center[0]) / resolution;
          const dy = (tileCenter[1] - center[1]) / resolution;
          const u = dx * cos + dy * sin;
          const v = dy * cos - dx * sin;
          // The part of the way ahead where the tile enters and leaves the view
          const u1 = (u - maxU) / aheadU;
          const u2 = (u + maxU) / aheadU;
          const v1 = (v - maxV) / aheadV;
          const v2 = (v + maxV) / aheadV;
          const enter = Math.max(Math.min(u1, u2), Math.min(v1, v2));
          const leave = Math.min(Math.max(u1, u2), Math.max(v1, v2));
          if (enter <= 1 && leave > Math.max(enter, 0)) {
            candidates.push({tileCoord: [z, x, y], order: Math.max(enter, 0)});
          } else if (
            !moving &&
            Math.abs(u) < maxU + tileU &&
            Math.abs(v) < maxV + tileV
          ) {
            candidates.push({tileCoord: [z, x, y], order: 2});
          }
        }
      }
    }
    candidates.sort((a, b) => a.order - b.order);

    // Use half of the cache at most, and leave room for the deferred preload:
    // tiles that expire before they are in view would load again in every frame.
    const tileRepresentationCache = this.tileRepresentationCache;
    const cacheSize = tileRepresentationCache.highWaterMark || Infinity;
    const maxCount = Math.min(cacheSize / 2, cacheSize - this.preloadCount_);
    // Avoid that enqueueTiles() skips the tiles outside the rotated viewport
    const unrotatedFrameState = {
      ...frameState,
      viewState: {...viewState, rotation: 0},
    };
    for (const {tileCoord, order} of candidates) {
      if (tileRepresentationLookup.tileIds.size >= maxCount) {
        break;
      }
      const tileRepresentation = tileRepresentationCache.peek(
        getCacheKey(tileSource, tileCoord),
      );
      const tile = tileRepresentation?.tile;
      if (tileQueue.getCount() + tileQueue.getTilesLoading() >= maxPending) {
        // Tiles that are queued already must still be marked as wanted
        if (
          !tile ||
          (tile.getState() === TileState.IDLE &&
            !tileQueue.isKeyQueued(tile.getKey()))
        ) {
          continue;
        }
      }
      // Tiles in view have order 0, or are in the lookup for another world copy
      if (
        order > 0 &&
        tile &&
        tileRepresentation?.ready &&
        !lookupHasTile(tileRepresentationLookup, tile)
      ) {
        tile.endTransition(getUid(this));
      }
      this.enqueueTiles(
        unrotatedFrameState,
        tileGrid.getTileCoordExtent(tileCoord),
        z,
        tileRepresentationLookup,
        0,
      );
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {boolean} tilesWithAlpha True if at least one of the rendered tiles has alpha
   * @protected
   */
  beforeTilesRender(frameState, tilesWithAlpha) {
    const currentFrameState = this.frameState ?? frameState;
    this.helper.prepareDraw(currentFrameState, !tilesWithAlpha, true);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} If returns false, tile mask rendering will be skipped
   * @protected
   */
  beforeTilesMaskRender(frameState) {
    return false;
  }

  /**
   * @param {TileRepresentation} tileRepresentation Tile representation
   * @param {import("../../transform.js").Transform} tileTransform Tile transform
   * @param {import("../../Map.js").FrameState} frameState Frame state
   * @param {import("../../extent.js").Extent} renderExtent Render extent
   * @param {number} tileResolution Tile resolution
   * @param {import("../../size.js").Size} tileSize Tile size
   * @param {import("../../coordinate.js").Coordinate} tileOrigin Tile origin
   * @param {import("../../extent.js").Extent} tileExtent tile Extent
   * @param {number} depth Depth
   * @param {number} gutter Gutter
   * @param {number} alpha Alpha
   * @protected
   */
  renderTile(
    tileRepresentation,
    tileTransform,
    frameState,
    renderExtent,
    tileResolution,
    tileSize,
    tileOrigin,
    tileExtent,
    depth,
    gutter,
    alpha,
  ) {}

  /**
   * @param {TileRepresentation} tileRepresentation Tile representation
   * @param {number} tileZ Tile Z
   * @param {import("../../extent.js").Extent} extent Render extent
   * @param {number} depth Depth
   * @protected
   */
  renderTileMask(tileRepresentation, tileZ, extent, depth) {}

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {TileRepresentation} tileRepresentation Tile representation.
   * @param {number} tileZ Tile Z.
   * @param {number} gutter Gutter.
   * @param {import("../../extent.js").Extent} extent Render extent.
   * @param {Object<string, number>} alphaLookup Alpha lookup.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid.
   * @param {number} [offset] Horizontal offset of the rendered copy of the tile grid.
   * @private
   */
  drawTile_(
    frameState,
    tileRepresentation,
    tileZ,
    gutter,
    extent,
    alphaLookup,
    tileGrid,
    offset = 0,
  ) {
    if (!tileRepresentation.ready) {
      return;
    }
    const tile = tileRepresentation.tile;
    const tileCoord = tile.tileCoord;
    const tileCoordKey = getTileCoordKey(tileCoord);
    const alpha = tileCoordKey in alphaLookup ? alphaLookup[tileCoordKey] : 1;

    const tileResolution = tileGrid.getResolution(tileZ);
    const tileSize = toSize(tileGrid.getTileSize(tileZ), this.tempSize_);
    const tileOrigin = tileGrid.getOrigin(tileZ);
    const tileExtent = tileGrid.getTileCoordExtent(tileCoord);
    // tiles with alpha are rendered last to allow blending
    const depth = alpha < 1 ? -1 : depthForZ(tileZ);
    if (alpha < 1) {
      frameState.animate = true;
    }

    const viewState = frameState.viewState;
    const centerX = viewState.center[0] - offset;
    const centerY = viewState.center[1];

    const tileWidthWithGutter = tileSize[0] + 2 * gutter;
    const tileHeightWithGutter = tileSize[1] + 2 * gutter;

    const aspectRatio = tileWidthWithGutter / tileHeightWithGutter;

    const centerI = (centerX - tileOrigin[0]) / (tileSize[0] * tileResolution);
    const centerJ = (tileOrigin[1] - centerY) / (tileSize[1] * tileResolution);

    const tileScale = viewState.resolution / tileResolution;

    const tileCenterI = tileCoord[1];
    const tileCenterJ = tileCoord[2];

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
      (tileSize[0] * (tileCenterI - centerI) - gutter) / tileWidthWithGutter,
      (tileSize[1] * (tileCenterJ - centerJ) - gutter) / tileHeightWithGutter,
    );

    this.renderTile(
      /** @type {TileRepresentation} */ (tileRepresentation),
      this.tileTransform_,
      frameState,
      extent,
      tileResolution,
      tileSize,
      tileOrigin,
      tileExtent,
      depth,
      gutter,
      alpha,
    );
  }

  /**
   * Render the layer.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {HTMLElement} The rendered element.
   * @override
   */
  renderFrame(frameState) {
    this.frameState = frameState;
    this.renderComplete = true;
    const gl = this.helper.getGL();
    this.preRender(gl, frameState);

    const viewState = frameState.viewState;
    const tileLayer = this.getLayer();
    const tileSource = tileLayer.getRenderSource();
    const tileGrid = tileSource.getTileGridForProjection(viewState.projection);
    const gutter = tileSource.getGutterForProjection(viewState.projection);
    const frameExtent = frameState.extent;
    if (!frameExtent) {
      return this.helper.getCanvas();
    }
    const extent = getRenderExtent(frameState, frameExtent);
    const z = tileGrid.getZForResolution(
      viewState.resolution,
      tileSource.zDirection,
    );

    this.updateStaleKeys(tileSource.getKey());

    /**
     * @type {TileRepresentationLookup}
     */
    const tileRepresentationLookup = newTileRepresentationLookup();

    const preload = tileLayer.getPreload();
    if (frameState.nextExtent) {
      const targetZ = tileGrid.getZForResolution(
        viewState.nextResolution,
        tileSource.zDirection,
      );
      const nextExtent = getRenderExtent(frameState, frameState.nextExtent);
      for (const copy of this.getCopies_(frameState, nextExtent, targetZ)) {
        this.enqueueTiles(
          frameState,
          copy.extent,
          targetZ,
          tileRepresentationLookup,
          preload,
        );
      }
    }

    const copies = this.getCopies_(frameState, extent, z);
    for (const copy of copies) {
      this.enqueueTiles(
        frameState,
        copy.extent,
        z,
        tileRepresentationLookup,
        0,
      );
    }
    if (preload > 0) {
      setTimeout(() => {
        /** Skip the deferred preload if the layer was disposed before the timeout ran, to avoid a runtime error */
        if (!this.getLayer()) {
          return;
        }
        const count = tileRepresentationLookup.tileIds.size;
        for (const copy of copies) {
          this.enqueueTiles(
            frameState,
            copy.extent,
            z - 1,
            tileRepresentationLookup,
            preload - 1,
          );
        }
        this.preloadCount_ = tileRepresentationLookup.tileIds.size - count;
      }, 0);
    } else {
      this.preloadCount_ = 0;
    }

    /**
     * A lookup of alpha values for tiles at the target rendering resolution
     * for tiles that are in transition.  If a tile coord key is absent from
     * this lookup, the tile should be rendered at alpha 1.
     * @type {Object<string, number>}
     */
    const alphaLookup = {};

    let blend = false;
    const representationsByZ = tileRepresentationLookup.representationsByZ;

    // look for cached tiles to use if a target tile is not ready
    if (z in representationsByZ) {
      const uid = getUid(this);
      const time = frameState.time;
      for (const tileRepresentation of representationsByZ[z]) {
        const tile = tileRepresentation.tile;
        if (tile.getState() === TileState.EMPTY) {
          continue;
        }
        const tileCoord = tile.tileCoord;

        const tileCoordKey = getTileCoordKey(tileCoord);
        if (tileRepresentation.ready) {
          const alpha = tile.getAlpha(uid, time);
          if (alpha === 1) {
            // no need to look for alt tiles
            tile.endTransition(uid);
            continue;
          }
          blend = true;
          alphaLookup[tileCoordKey] = alpha;
        }
        this.renderComplete = false;

        // look for a tile from a previous key before falling back to other zoom levels
        const hasStaleTile = this.findStaleTile_(
          tileCoord,
          tileRepresentationLookup,
        );
        if (hasStaleTile) {
          // show the stale tile at full opacity until the new tile has faded in
          delete alphaLookup[tileCoordKey];
          removeTileRepresentationFromLookup(
            tileRepresentationLookup,
            tileRepresentation,
            z,
          );
          frameState.animate = true;
          continue;
        }

        // first look for child tiles (at z + 1)
        const coveredByChildren = this.findAltTiles_(
          tileGrid,
          tileCoord,
          z + 1,
          tileRepresentationLookup,
        );

        if (coveredByChildren) {
          continue;
        }

        // next look for parent tiles
        const minZoom = tileGrid.getMinZoom();
        for (let parentZ = z - 1; parentZ >= minZoom; --parentZ) {
          const coveredByParent = this.findAltTiles_(
            tileGrid,
            tileCoord,
            parentZ,
            tileRepresentationLookup,
          );

          if (coveredByParent) {
            break;
          }
        }
      }
    }

    const zs = Object.keys(representationsByZ).map(Number).sort(descending);

    const renderTileMask = this.beforeTilesMaskRender(frameState);

    if (renderTileMask) {
      for (let j = 0, jj = zs.length; j < jj; ++j) {
        const tileZ = zs[j];
        for (const tileRepresentation of representationsByZ[tileZ]) {
          const tileCoord = tileRepresentation.tile.tileCoord;
          const tileCoordKey = getTileCoordKey(tileCoord);
          // do not render the tile mask if alpha < 1
          if (tileCoordKey in alphaLookup) {
            continue;
          }
          const tileExtent = tileGrid.getTileCoordExtent(tileCoord);
          for (const copy of copies) {
            this.renderTileMask(
              /** @type {TileRepresentation} */ (tileRepresentation),
              tileZ,
              [
                tileExtent[0] + copy.offset,
                tileExtent[1],
                tileExtent[2] + copy.offset,
                tileExtent[3],
              ],
              depthForZ(tileZ),
            );
          }
        }
      }
    }

    this.beforeTilesRender(frameState, blend);

    for (let j = 0, jj = zs.length; j < jj; ++j) {
      const tileZ = zs[j];
      for (const tileRepresentation of representationsByZ[tileZ]) {
        const tileCoord = tileRepresentation.tile.tileCoord;
        const tileCoordKey = getTileCoordKey(tileCoord);
        if (tileCoordKey in alphaLookup) {
          continue;
        }

        for (const copy of copies) {
          this.drawTile_(
            frameState,
            /** @type {TileRepresentation} */ (tileRepresentation),
            tileZ,
            gutter,
            copy.extent,
            alphaLookup,
            tileGrid,
            copy.offset,
          );
        }
      }
    }

    if (z in representationsByZ) {
      for (const tileRepresentation of representationsByZ[z]) {
        const tileCoord = tileRepresentation.tile.tileCoord;
        const tileCoordKey = getTileCoordKey(tileCoord);
        if (tileCoordKey in alphaLookup) {
          for (const copy of copies) {
            this.drawTile_(
              frameState,
              /** @type {TileRepresentation} */ (tileRepresentation),
              z,
              gutter,
              copy.extent,
              alphaLookup,
              tileGrid,
              copy.offset,
            );
          }
        }
      }
    }

    this.beforeFinalize(frameState);
    this.helper.finalizeDraw(
      frameState,
      this.dispatchPreComposeEvent,
      this.dispatchPostComposeEvent,
    );

    const canvas = this.helper.getCanvas();

    if (this.lookAhead > 0) {
      this.enqueueLookAheadTiles_(frameState, z, tileRepresentationLookup);
    }

    const tileRepresentationCache = this.tileRepresentationCache;
    tileRepresentationCache.expireCache();

    this.postRender(gl, frameState);
    return canvas;
  }

  /**
   * Tile grids that are not aligned with the world cannot be wrapped by their
   * tile coordinates, so copies of the whole tile grid are rendered instead.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {import("../../extent.js").Extent} extent Render extent.
   * @param {number} z Zoom level.
   * @return {Array<{offset: number, extent: import("../../extent.js").Extent}>} The
   * horizontal offsets of the copies with the render extent in tile grid coordinates.
   * @private
   */
  getCopies_(frameState, extent, z) {
    const projection = frameState.viewState.projection;
    const tileSource = this.getLayer().getRenderSource();
    const tileGrid = tileSource.getTileGridForProjection(projection);
    const gridExtent = tileGrid.getExtent();
    if (
      !tileSource.getWrapX() ||
      !projection.canWrapX() ||
      !gridExtent ||
      isWorldAligned(tileGrid, z, projection)
    ) {
      return [{offset: 0, extent: extent}];
    }
    const worldWidth = getWidth(projection.getExtent());
    const start = Math.ceil((extent[0] - gridExtent[2]) / worldWidth);
    const end = Math.floor((extent[2] - gridExtent[0]) / worldWidth);
    const copies = [];
    for (let i = start; i <= end; ++i) {
      const offset = i * worldWidth;
      const copyExtent = getIntersection(extent, [
        gridExtent[0] + offset,
        gridExtent[1],
        gridExtent[2] + offset,
        gridExtent[3],
      ]);
      if (!isEmpty(copyExtent)) {
        copyExtent[0] -= offset;
        copyExtent[2] -= offset;
        copies.push({offset: offset, extent: copyExtent});
      }
    }
    return copies;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @protected
   */
  beforeFinalize(frameState) {}

  /**
   * Look for a ready tile at the same coordinate from a previous source key.
   * A match is added to the provided lookup at the target zoom level.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord The target tile coordinate.
   * @param {TileRepresentationLookup} tileRepresentationLookup Lookup of
   * tile representations by zoom level.
   * @return {boolean} A stale tile was found and added to the lookup.
   * @private
   */
  findStaleTile_(tileCoord, tileRepresentationLookup) {
    const tileRepresentationCache = this.tileRepresentationCache;
    const source = this.getLayer().getRenderSource();
    const z = tileCoord[0];
    const staleKeys = this.getStaleKeys();
    for (let i = 0, ii = staleKeys.length; i < ii; ++i) {
      const cacheKey = getCacheKey(source, tileCoord, staleKeys[i]);
      if (tileRepresentationCache.containsKey(cacheKey)) {
        const tileRepresentation = tileRepresentationCache.get(cacheKey);
        if (
          tileRepresentation.ready &&
          !lookupHasTile(tileRepresentationLookup, tileRepresentation.tile)
        ) {
          // end the transition so the stale tile renders opaque and is not
          // re-processed as a target tile (which could loop)
          tileRepresentation.tile.endTransition(getUid(this));
          addTileRepresentationToLookup(
            tileRepresentationLookup,
            tileRepresentation,
            z,
          );
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Look for tiles covering the provided tile coordinate at an alternate
   * zoom level.  Loaded tiles will be added to the provided tile representation lookup.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid The tile grid.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord The target tile coordinate.
   * @param {number} altZ The alternate zoom level.
   * @param {TileRepresentationLookup} tileRepresentationLookup Lookup of
   * tile representations by zoom level.
   * @return {boolean} The tile coordinate is covered by loaded tiles at the alternate zoom level.
   * @private
   */
  findAltTiles_(tileGrid, tileCoord, altZ, tileRepresentationLookup) {
    const tileRange = tileGrid.getTileRangeForTileCoordAndZ(
      tileCoord,
      altZ,
      this.tempTileRange_,
    );

    if (!tileRange) {
      return false;
    }

    let covered = true;
    const tileRepresentationCache = this.tileRepresentationCache;
    const source = this.getLayer().getRenderSource();
    for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
      for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
        const cacheKey = getCacheKey(source, [altZ, x, y]);
        let loaded = false;
        if (tileRepresentationCache.containsKey(cacheKey)) {
          const tileRepresentation = tileRepresentationCache.get(cacheKey);
          if (
            tileRepresentation.ready &&
            !lookupHasTile(tileRepresentationLookup, tileRepresentation.tile)
          ) {
            addTileRepresentationToLookup(
              tileRepresentationLookup,
              tileRepresentation,
              altZ,
            );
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
   * @override
   */
  /**
   * @return {import("../../structs/LRUCache.js").default<import("../../Tile.js").default>} Source tile cache.
   * @private
   */
  getSourceTileCache_() {
    if (!this.sourceTileCache_) {
      this.sourceTileCache_ = new LRUCache(512);
    }
    return this.sourceTileCache_;
  }

  /**
   * @override
   */
  clearCache() {
    super.clearCache();

    const tileRepresentationCache = this.tileRepresentationCache;
    tileRepresentationCache.forEach((tileRepresentation) =>
      tileRepresentation.dispose(),
    );
    tileRepresentationCache.clear();
    this.sourceTileCache_?.clear();
  }

  /**
   * @override
   */
  afterHelperCreated() {
    super.afterHelperCreated();

    this.tileRepresentationCache.forEach((tileRepresentation) =>
      tileRepresentation.setHelper(this.helper),
    );
  }

  /**
   * Clean up.
   * @override
   */
  disposeInternal() {
    super.disposeInternal();
    this.frameState = null;
  }

  /**
   * Apply the render extent as a uniform; the render extent uniform is expressed in the same coordinate space as the geometries in the render buffers,
   * whereas the input render extent is expressed in full world coordinates.
   * @protected
   * @param {import("../../extent.js").Extent} renderExtent Render extent in map units (world coordinates)
   * @param {import('../../transform.js').Transform} worldToLocalTransform Transform.
   */
  applyRenderExtentUniform(renderExtent, worldToLocalTransform) {
    // minx, miny
    this.tmpCoords_[0] = renderExtent[0];
    this.tmpCoords_[1] = renderExtent[1];
    applyTransform(worldToLocalTransform, this.tmpCoords_);

    // maxx, maxy
    this.tmpCoords2_[0] = renderExtent[2];
    this.tmpCoords2_[1] = renderExtent[3];
    applyTransform(worldToLocalTransform, this.tmpCoords2_);

    this.tmpExtent_[0] = this.tmpCoords_[0];
    this.tmpExtent_[1] = this.tmpCoords_[1];
    this.tmpExtent_[2] = this.tmpCoords2_[0];
    this.tmpExtent_[3] = this.tmpCoords2_[1];
    this.helper.setUniformFloatVec4(Uniforms.RENDER_EXTENT, this.tmpExtent_);
  }
}

export default WebGLBaseTileLayerRenderer;
