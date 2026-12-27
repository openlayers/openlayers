/**
 * @module ol/renderer/webgpu/VectorTileLayer
 */
import {assert} from '../../asserts.js';
import Disposable from '../../Disposable.js';
import {
  buffer as bufferExtent,
  createEmpty,
  getCenter,
  getIntersection,
  getWidth,
  intersects,
} from '../../extent.js';
import {equivalent, transformExtent} from '../../proj.js';
import {
  combineVectorBuffers,
  inUidOrder,
  resolveFeatureStyles,
  VectorRequestBuilder,
} from '../../render/webgpu/buffers.js';
import {
  collectStickyIds,
  getDeclutterOccupancy,
  groupPlaces,
  joinDeclutterGroup,
  resolveDeclutter,
  retainVisibleIdentities,
  VIEWPORT_PADDING,
} from '../../render/webgpu/declutter.js';
import {buildGeometryBuffers} from '../../render/webgpu/geometryBuffers.js';
import {
  clearWidthCaches,
  GLYPH_INSTANCE_STRIDE,
} from '../../render/webgpu/glyphLayout.js';
import {
  LABEL_FADE_DURATION,
  writeGpuTransition,
} from '../../render/webgpu/labelFade.js';
import {PlacementScheduler} from '../../render/webgpu/placement.js';
import {compileStyle} from '../../render/webgpu/style.js';
import {SYMBOL_IDENTITY_MERGE_PIXELS} from '../../render/webgpu/symbolIdentity.js';
import {buildWarpGrid} from '../../render/webgpu/warpGrid.js';
import {getWorkerPool} from '../../render/webgpu/workerPool.js';
import LRUCache from '../../structs/LRUCache.js';
import {
  createOrUpdate as createTileCoord,
  getCacheKey,
  getKey as getTileCoordKey,
} from '../../tilecoord.js';
import TileRange from '../../TileRange.js';
import TileState from '../../TileState.js';
import {getUid} from '../../util.js';
import ViewHint from '../../ViewHint.js';
import FontAtlas from '../../webgpu/FontAtlas.js';
import ImageAtlas from '../../webgpu/ImageAtlas.js';
import {clipExtentToProjection} from '../../webgpu/reproj.js';
import {getSquaredTolerance as getSquaredRenderTolerance} from '../vector.js';
import {commandsToHit, hitModeForTile, queryHits} from './hitQuery.js';
import LabelFades from './LabelFades.js';
import LabelRenderer from './LabelRenderer.js';
import LabelView from './LabelView.js';
import WebGPULayerRenderer from './Layer.js';
import {
  atlasPages,
  atlasPinningBatches,
  BUILD_BUDGET_MOVING,
  BUILD_BUDGET_STILL,
  createVectorPipelines,
  FrameUniformPool,
  hasUnusedAtlasPages,
  labelUniforms,
  layerExtentClip,
  paintBatches,
  placementKey,
  shouldStartImageAtlasOver,
  startFontAtlasOver,
  startImageAtlasOver,
  VECTOR_FRAME_UNIFORM_SIZE,
  VectorGpuBuffers,
} from './vectorUtil.js';
import {getWarpPlan} from './warpPlan.js';

/**
 * @typedef {Object} Options
 * @property {import("../../style/flat.js").FlatStyleLike|import("../../style/Style.js").StyleLike} [style] Style.
 * @property {import("../../style/flat.js").StyleVariables} [variables] Variables.
 * @property {boolean} [disableHitDetection=false] Disable hit detection.
 * @property {boolean|string|number} [declutter=false] Declutter group.
 * @property {number} [cacheSize=512] Cache size.
 */

/**
 * Style cache buckets kept at once. Each settled view resolution starts a new
 * bucket, so the oldest are dropped; tiles still on an older resolution keep
 * their built batches.
 * @type {number}
 */
const MAX_STYLE_CACHES = 8;

/**
 * Most batches that are built in slices at the same time. Each holds the work
 * done so far, so the oldest is dropped, and started again if it is needed.
 * @type {number}
 */
const MAX_PENDING_BUILDS = 8;

/**
 * Sampled projections of tiles kept at once.
 * @type {number}
 */
const MAX_TILE_WARPS = 32;

/**
 * Accepted reprojection error, in pixels.
 * @type {number}
 */
const MAX_WARP_ERROR = 0.25;

/**
 * Zoom levels below a tile that is not ready whose cached tiles can stand in.
 * @type {number}
 */
const MAX_CHILD_LEVELS = 3;

/**
 * Cached batches beyond this many bytes, or twice the bytes of the current
 * frame's batches if that is more, are evicted, in addition to those beyond
 * the cache size. Tiles differ a lot in how much geometry they carry, so a
 * tile count alone does not bound memory.
 * @type {number}
 */
const MAX_CACHE_BYTES = 256 * 1024 * 1024;

/**
 * @param {number} x Anchor x.
 * @param {number} y Anchor y.
 * @param {Array<import("../../extent.js").Extent>} regions Regions.
 * @return {boolean} The anchor lies in one of the regions.
 */
function inRegions(x, y, regions) {
  for (let i = 0, ii = regions.length; i < ii; ++i) {
    const region = regions[i];
    if (x >= region[0] && x < region[2] && y >= region[1] && y < region[3]) {
      return true;
    }
  }
  return false;
}

/**
 * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
 * @return {number} Bytes of the GPU buffers built from these buffers.
 */
function getByteLength(buffers) {
  return (
    buffers.fillPositions.byteLength +
    buffers.fillStyles.byteLength +
    buffers.fillIndices.byteLength +
    buffers.fillExtrusions.byteLength +
    buffers.strokePositions.byteLength +
    buffers.strokeAttributes.byteLength +
    buffers.strokeOffsets.byteLength +
    buffers.strokeStyles.byteLength +
    buffers.strokeIndices.byteLength +
    buffers.styles.byteLength +
    buffers.symbolInstances.byteLength +
    buffers.iconInstances.byteLength +
    buffers.glyphs.length *
      GLYPH_INSTANCE_STRIDE *
      Float32Array.BYTES_PER_ELEMENT
  );
}

/**
 * @typedef {Object} StyleState
 * @property {number} resolution Resolution passed to the style function.
 * @property {number} zoom Zoom passed to the style function.
 */

/**
 * @typedef {Object} TileWarp
 * @property {import("../../render/webgpu/tessellate.js").TessellateOptions} tessellate Tessellation options.
 * @property {import("../../render/webgpu/warpGrid.js").WarpGrid} grid Sampled projection.
 * @property {number} resolution Source units per pixel.
 */

/**
 * @typedef {Object} StyleCache
 * @property {WeakMap<import("../../Feature.js").FeatureLike, Array<import("../../render/webgpu/buffers.js").ResolvedStyleGeometry>>} resolved Resolved styles by feature.
 * @property {import("../../render/webgpu/styleSnapshot.js").StyleSnapshots} snapshots Last style snapshots.
 */

/**
 * @classdesc
 * One tile's CPU geometry plus the GPU buffers built from it. Cached in an LRU
 * that disposes evicted entries, which is what releases the GPU buffers.
 */
class TileBatch extends Disposable {
  /**
   * @param {string} key Cache key.
   * @param {number} worldOffset X offset from the wrapped tile extent to the requested one.
   * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
   * @param {number} fontAtlasGeneration Generation of the font atlas the
   * labels were laid out with.
   * @param {number} imageAtlasGeneration Generation of the image atlas the
   * icons and pattern fills were placed in.
   * @param {function(TileBatch): void} onDispose Called when the batch is
   * disposed, so the renderer can drop all references to it.
   * @param {import("../../render/webgpu/warpGrid.js").WarpGrid} [warpGrid] Sampled
   * projection to warp the geometry with.
   */
  constructor(
    key,
    worldOffset,
    buffers,
    fontAtlasGeneration,
    imageAtlasGeneration,
    onDispose,
    warpGrid,
  ) {
    super();

    /**
     * @private
     * @type {import("../../render/webgpu/warpGrid.js").WarpGrid|undefined}
     */
    this.warpGrid_ = warpGrid;

    /**
     * @private
     * @type {function(TileBatch): void}
     */
    this.onDispose_ = onDispose;

    /**
     * Font atlas generation the glyphs of this batch refer to.
     * @type {number}
     */
    this.fontAtlasGeneration = fontAtlasGeneration;

    /**
     * Image atlas generation the image entries of this batch refer to.
     * @type {number}
     */
    this.imageAtlasGeneration = imageAtlasGeneration;

    /**
     * Renderer map entries that refer to this batch.
     * @type {Array<{map: Map<string, TileBatch>, key: string}>}
     */
    this.references = [];

    /**
     * Font atlas pages that this batch's labels are drawn from.
     * @type {Array<number>}
     */
    this.atlasPages = atlasPages(buffers);

    /**
     * Bytes of this batch's GPU buffers, counted against the cache budget.
     * @type {number}
     */
    this.byteLength = getByteLength(buffers);

    /**
     * @type {string}
     */
    this.key = key;

    /**
     * @type {number}
     */
    this.worldOffset = worldOffset;

    /**
     * @type {import("../../render/webgpu/buffers.js").VectorBuffers}
     */
    this.buffers = buffers;

    /**
     * @private
     * @type {VectorGpuBuffers|null}
     */
    this.gpu_ = null;

    /**
     * @private
     * @type {LabelRenderer|null}
     */
    this.labels_ = null;

    /**
     * Declutter result for this tile's labels, kept so tiles that stay in view
     * across a tile-set change do not lose their placement.
     * @type {Array<boolean>|null}
     */
    this.labelVisibility = null;

    /**
     * Persistent identities from the last label view containing this batch.
     * @type {Array<number>|null}
     */
    this.labelIdentities = null;

    /**
     * Labels drawn, i.e. shown or fading out, when the label view last changed.
     * @type {Uint8Array|null}
     */
    this.labelDrawn = null;

    /**
     * Regions in this batch where fallback labels may be drawn. `null` means
     * that the batch itself is a current render tile.
     * @type {Array<import("../../extent.js").Extent>|null}
     */
    this.labelClipExtents = null;

    /**
     * Regions in which fallback geometry may be drawn. `null` means the whole
     * batch extent.
     * @type {Array<import("../../extent.js").Extent>|null}
     */
    this.geometryClipExtents = null;

    /**
     * Frame in which `geometryClipExtents` was assigned.
     * @type {number}
     */
    this.geometryClipFrame = -1;

    /**
     * Frame in which `labelClipExtents` was assigned.
     * @type {number}
     */
    this.labelClipFrame = -1;
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @return {VectorGpuBuffers} Persistent geometry, uploaded on first use.
   */
  getGpuBuffers(helper) {
    if (!this.gpu_) {
      // A disposed batch is no longer cached, so nothing would release these.
      assert(!this.disposed, 'Cannot upload the geometry of a disposed batch');
      const buffers = this.buffers;
      this.gpu_ = new VectorGpuBuffers(helper, buffers);
      if (this.warpGrid_) {
        this.gpu_.applyWarp(helper, this.warpGrid_);
        this.warpGrid_ = undefined;
      }
      // Only the GPU buffers are drawn from, so the CPU copy of the geometry
      // arrays is nullified (throws in case of unintentional subsequent access).
      const released = /** @type {*} */ (null);
      buffers.fillPositions = released;
      buffers.fillStyles = released;
      buffers.fillIndices = released;
      buffers.fillExtrusions = released;
      buffers.strokePositions = released;
      buffers.strokeAttributes = released;
      buffers.strokeOffsets = released;
      buffers.strokeStyles = released;
      buffers.strokeIndices = released;
      buffers.styles = released;
    }
    return this.gpu_;
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @return {LabelRenderer} This tile's labels, uploaded on first use.
   */
  getLabelRenderer(helper) {
    if (!this.labels_) {
      assert(!this.disposed, 'Cannot upload the labels of a disposed batch');
      this.labels_ = new LabelRenderer();
      this.labels_.setLabels(helper, this.buffers);
    }
    return this.labels_;
  }

  /**
   * Forget the symbols, icons, and labels, e.g. because the atlas they are
   * drawn from started over. The fills and strokes can still be drawn until a
   * rebuilt batch replaces this one.
   */
  dropLabels() {
    const buffers = this.buffers;
    buffers.commands = buffers.commands.filter(
      (command) => command.pipeline === 'fill' || command.pipeline === 'stroke',
    );
    buffers.labels = [];
    buffers.glyphs = [];
    buffers.symbolInstances = new Float32Array(0);
    buffers.iconInstances = new Float32Array(0);
    this.atlasPages = [];
    this.labelVisibility = null;
    this.labelIdentities = null;
    this.labelDrawn = null;
    this.labels_?.dispose();
    this.labels_ = null;
  }

  /**
   * @override
   */
  disposeInternal() {
    this.gpu_?.dispose();
    this.gpu_ = null;
    this.labels_?.dispose();
    this.labels_ = null;
    this.onDispose_(this);
  }

  /**
   * @return {boolean} The batch was disposed.
   */
  isDisposed() {
    return this.disposed;
  }
}

/**
 * @classdesc
 * WebGPU vector tile renderer. Labels from all tiles share one map-level declutter pass.
 * @extends {WebGPULayerRenderer<import("../../layer/Layer.js").default>}
 */
class WebGPUVectorTileLayerRenderer extends WebGPULayerRenderer {
  /**
   * @param {import("../../layer/Layer.js").default} layer Layer.
   * @param {Options} options Options.
   */
  constructor(layer, options) {
    super(layer);

    /**
     * @private
     * @type {Array<number>}
     */
    this.extentClip_ = [];

    /**
     * @private
     */
    this.styleFunction_ = compileStyle(options.style, options.variables);

    /**
     * @private
     * @type {import("../../style/flat.js").StyleVariables|undefined}
     */
    this.variables_ = options.variables;

    /**
     * @private
     * @type {number}
     */
    this.renderedLayerRevision_ = this.getLayer().getRevision();

    /**
     * @private
     */
    this.hitDetectionEnabled_ = !options.disableHitDetection;

    /**
     * @private
     * @type {string|undefined}
     */
    this.declutterGroup_ =
      options.declutter === true
        ? 'true'
        : options.declutter
          ? String(options.declutter)
          : undefined;

    /**
     * @private
     * @type {FontAtlas}
     */
    this.atlas_ = new FontAtlas();

    /**
     * @private
     * @type {ImageAtlas}
     */
    this.imageAtlas_ = new ImageAtlas();

    /**
     * Images and pattern fills that are still loading, by uid.
     * @private
     * @type {Object<string, true>}
     */
    this.loadingImages_ = {};

    const cacheSize = options.cacheSize !== undefined ? options.cacheSize : 512;

    /**
     * @protected
     * @type {import("../../structs/LRUCache.js").default<import("../../VectorRenderTile.js").default>}
     */
    this.renderTiles_ = new LRUCache(cacheSize);

    /**
     * @protected
     * @type {import("../../structs/LRUCache.js").default<TileBatch>}
     */
    this.tileCache_ = new LRUCache(cacheSize);

    /**
     * @private
     * @type {FrameUniformPool|null}
     */
    this.uniforms_ = null;

    /**
     * @private
     * @type {import("./vectorUtil.js").PaintCache}
     */
    this.paintCache_ = {};

    /**
     * The frame last painted, which is what a feature query looks at.
     * @private
     * @type {import("../../Map.js").FrameState|null}
     */
    this.paintedFrameState_ = null;

    /**
     * Scratch for per-batch uniform writes.
     * @private
     * @type {Float32Array}
     */
    this.uniformData_ = new Float32Array(VECTOR_FRAME_UNIFORM_SIZE / 4);

    /**
     * @private
     * @type {Float32Array}
     */
    this.projMat_ = new Float32Array(16);

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.cornerBuffer_ = null;

    /**
     * Batches for tiles that are still loading. They are rebuilt every frame,
     * so they are disposed at the start of the next one.
     * @private
     * @type {Array<TileBatch>}
     */
    this.uncachedBatches_ = [];

    /**
     * Cache keys handed to a worker, so the same tile is only sent once.
     * @private
     * @type {Set<string>}
     */
    this.pendingKeys_ = new Set();

    /**
     * Incremented when the layer revision changes. Part of every cache key, so
     * all tiles are rebuilt while the batches of the previous generation stay
     * cached and are drawn until their replacements are ready. Worker results
     * that were built before are not cached.
     * @private
     * @type {number}
     */
    this.batchGeneration_ = 0;

    /**
     * Main-thread feature preparations allowed in the current frame. Moving
     * frames admit one center-first miss within a short elapsed-time budget;
     * settled frames admit another so missing detail converges faster.
     * @private
     * @type {number}
     */
    this.batchBuildBudget_ = 1;

    /**
     * Batches of cacheable tiles that are being built in slices, by cache key.
     * @private
     * @type {Map<string, import("./vectorUtil.js").PendingBuild>}
     */
    this.pendingBuilds_ = new Map();

    /**
     * End of the current frame's main-thread batch preparation allowance.
     * @private
     * @type {number}
     */
    this.batchBuildDeadline_ = 0;

    /**
     * Already associated render tiles and batches, used to include cached
     * neighboring labels without reconstructing internal cache keys.
     * @private
     * @type {Map<string, TileBatch>}
     */
    this.renderBatchesByKey_ = new Map();

    /**
     * Resolved function styles shared by overlapping subdivisions at a render
     * zoom.
     * @private
     * @type {Map<string, StyleCache>}
     */
    this.styleCaches_ = new Map();

    /**
     * Sampled projections of render tiles. Null for tiles outside the source
     * projection.
     * @private
     * @type {Map<string, TileWarp|null>}
     */
    this.tileWarps_ = new Map();

    /**
     * View projection the tiles were built for.
     * @private
     * @type {import("../../proj/Projection.js").default|null}
     */
    this.renderedProjection_ = null;

    /**
     * Resolution and zoom each render tile's styles are evaluated at. Like the
     * Canvas renderer, a tile follows the view resolution once the view has
     * settled at its zoom level, and keeps its last value while the view moves.
     * Without this, tiles built at different points of a zoom gesture would
     * keep showing different zoom-dependent styles side by side.
     * @private
     * @type {WeakMap<import("../../VectorRenderTile.js").default, StyleState>}
     */
    this.styleStates_ = new WeakMap();

    /**
     * Last batch drawn for each render tile, by tile uid, drawn again while a
     * batch for the tile's new style resolution is being built.
     * @private
     * @type {Map<string, TileBatch>}
     */
    this.drawnBatches_ = new Map();

    /**
     * Removes a disposed batch from everything that refers to it.
     * @private
     * @type {function(TileBatch): void}
     */
    this.handleBatchDispose_ = this.handleBatchDispose_.bind(this);

    /**
     * Whether render tiles at `restyleZ_` follow the view resolution this frame.
     * @private
     * @type {boolean}
     */
    this.restyle_ = false;

    /**
     * Render tile zoom level for the current frame.
     * @private
     * @type {number}
     */
    this.restyleZ_ = NaN;

    /**
     * Worker completions are coalesced into one render request per animation
     * frame, avoiding repeated label placement for a burst of finished tiles.
     * @private
     * @type {boolean}
     */
    this.batchChangeScheduled_ = false;

    /**
     * A flat view over the visible tiles' labels, for the map-level declutter
     * pass. Each tile keeps its own GPU buffers.
     * @private
     * @type {LabelView}
     */
    this.labelView_ = new LabelView();

    /**
     * @private
     * @type {PlacementScheduler}
     */
    this.placement_ = new PlacementScheduler();

    /**
     * Identifies the set of tiles the label view covers.
     * @private
     * @type {string}
     */
    this.labelKey_ = '';

    /**
     * Identities and opacities of the labels, shared by every tile's label
     * renderer.
     * @private
     * @type {LabelFades}
     */
    this.fades_ = new LabelFades(true);

    /**
     * The dirty labels of `fades_` split into one list of local indices per
     * label-view source. Rebuilt on the first tile that asks.
     * @private
     * @type {Array<Array<number>>|null}
     */
    this.opacityBuckets_ = null;

    /**
     * @private
     * @type {number}
     */
    this.labelVersion_ = 0;

    /**
     * Batches of the label view.
     * @private
     * @type {Array<TileBatch>}
     */
    this.labelBatches_ = [];

    /**
     * @private
     * @type {Array<TileBatch>}
     */
    this.renderedBatches_ = [];

    /**
     * Rendered batches followed by cached neighboring label-only batches.
     * @private
     * @type {Array<TileBatch>}
     */
    this.declutterBatches_ = [];

    /**
     * Label-only batches retained long enough for unmatched symbols to fade.
     * @private
     * @type {Array<{batch: TileBatch, until: number, transitions?: Float32Array}>}
     */
    this.retiredBatches_ = [];

    /**
     * @private
     * @type {Array<boolean>|null}
     */
    this.visibility_ = null;

    /**
     * @private
     * @type {Set<number>}
     */
    this.declutterStickyIds_ = new Set();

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
     * Visibility of labels without declutter, reused between frames.
     * @private
     * @type {Array<boolean>}
     */
    this.altTileVisibility_ = [];

    /**
     * Label version `altTileVisibility_` was computed for.
     * @private
     * @type {number}
     */
    this.altTileVersion_ = -1;

    /**
     * @private
     * @type {import("../../extent.js").Extent}
     */
    this.labelExtent_ = createEmpty();

    /**
     * @private
     * @type {import("../../TileRange.js").default}
     */
    this.labelTileRange_ = new TileRange(0, 0, 0, 0);

    /**
     * Tile range reused when looking up parent/child fallbacks.
     * @private
     * @type {import("../../TileRange.js").default}
     */
    this.altTileRange_ = new TileRange(0, 0, 0, 0);

    /**
     * @private
     * @type {import("../../extent.js").Extent}
     */
    this.tempExtent_ = createEmpty();

    /**
     * @private
     * @type {import("../../extent.js").Extent}
     */
    this.tempWrappedExtent_ = createEmpty();
  }

  /**
   * @return {string|undefined} Declutter group.
   */
  getDeclutterGroup() {
    return this.declutterGroup_;
  }

  /**
   * @override
   */
  afterHelperCreated() {
    const helper = this.helper;
    if (!helper) {
      return;
    }
    // A new helper means a new device, so nothing built for the old one can be
    // reused.
    this.uniforms_?.dispose();
    this.uniforms_ = new FrameUniformPool(helper);
    this.paintCache_ = {};
    this.imageAtlas_.clear();
    this.atlas_.clear();
    this.tileCache_.clear();
    this.renderBatchesByKey_.clear();
    this.styleCaches_.clear();
    this.pendingBuilds_.clear();
    this.labelKey_ = '';
    this.placement_.reset();
    this.cornerBuffer_?.destroy();
    this.cornerBuffer_ = helper.createBuffer(
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    createVectorPipelines(helper);
  }

  /**
   * @return {boolean} Work is pending.
   * @override
   */
  hasPendingWork() {
    return (
      this.pendingKeys_.size > 0 || Object.keys(this.loadingImages_).length > 0
    );
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {boolean} Ready.
   * @override
   */
  prepareFrameInternal(frameState) {
    if (
      hasUnusedAtlasPages(this.atlas_, frameState, () =>
        this.declutterBatches_.map((batch) => batch.atlasPages),
      )
    ) {
      startFontAtlasOver(this.atlas_, this.getLayer());
    }
    if (
      shouldStartImageAtlasOver(this.imageAtlas_, frameState, () =>
        this.renderedBatches_
          .concat(this.declutterBatches_)
          .map((batch) => batch.buffers.imageEntries),
      )
    ) {
      startImageAtlasOver(this.imageAtlas_, this.getLayer());
    }
    this.releaseAtlases_();
    // TODO Cut tiles on the tile grid of the source, so they can be warped
    // again instead of being rebuilt when the view projection changes.
    const projection = frameState.viewState.projection;
    if (this.renderedProjection_ !== projection) {
      if (this.renderedProjection_) {
        this.clearCache();
      }
      this.renderedProjection_ = projection;
    }
    // `layer.changed()` rebuilds the tile batches, e.g. for a style function
    // that depends on external state.
    const revision = this.getLayer().getRevision();
    if (this.renderedLayerRevision_ !== revision) {
      this.renderedLayerRevision_ = revision;
      ++this.batchGeneration_;
      this.styleCaches_.clear();
      this.pendingBuilds_.clear();
    }
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    if (!source) {
      return false;
    }
    if (this.sourceRefreshed(source)) {
      // Releasing the render tiles lets the source load their tiles again.
      ++this.batchGeneration_;
      this.renderTiles_.clear();
      this.tileCache_.clear();
      this.renderBatchesByKey_.clear();
      this.tileWarps_.clear();
    }
    return source.getState() === 'ready';
  }

  /**
   * Drop atlas textures no cached batch still samples.
   * @private
   */
  releaseAtlases_() {
    const fonts = new Set([this.atlas_.getGeneration()]);
    const images = new Set([this.imageAtlas_.getGeneration()]);
    /**
     * @param {TileBatch} batch Batch.
     */
    const keep = (batch) => {
      fonts.add(batch.fontAtlasGeneration);
      images.add(batch.imageAtlasGeneration);
    };
    /** @type {Array<TileBatch>} */
    const cached = [];
    this.tileCache_.forEach((batch) => {
      cached.push(batch);
    });
    for (const batch of atlasPinningBatches(cached, this.batchGeneration_)) {
      keep(batch);
    }
    for (const batch of this.uncachedBatches_) {
      keep(batch);
    }
    for (const batch of this.renderedBatches_) {
      keep(batch);
    }
    for (const batch of this.declutterBatches_) {
      keep(batch);
    }
    for (const entry of this.retiredBatches_) {
      keep(entry.batch);
    }
    this.atlas_.releaseUnused(fonts);
    this.imageAtlas_.releaseUnused(images);
  }

  /**
   * Rebuild cached tile batches when an image style or pattern fill becomes
   * available.
   *
   * @param {Array<import("../../style/Image.js").default|import("../../style/Fill.js").default>} images Images and pattern fills.
   * @private
   */
  watchImages_(images) {
    for (const image of images) {
      const uid = getUid(image);
      if (this.loadingImages_[uid]) {
        continue;
      }
      this.loadingImages_[uid] = true;
      this.updateReady();
      image.ready().then(() => {
        delete this.loadingImages_[uid];
        this.updateReady();
        if (!this.disposed) {
          this.getLayer().changed();
        }
      });
    }
  }

  /**
   * Coalesce asynchronous batch progress into one redraw per animation frame.
   * @private
   */
  scheduleBatchChange_() {
    if (this.batchChangeScheduled_) {
      return;
    }
    this.batchChangeScheduled_ = true;
    requestAnimationFrame(() => {
      this.batchChangeScheduled_ = false;
      if (!this.disposed) {
        this.redraw_();
      }
    });
  }

  /**
   * @param {string} cacheKey Cache key of the batch.
   * @param {import("./vectorUtil.js").PendingBuild} pendingBuild Build in progress.
   * @private
   */
  setPendingBuild_(cacheKey, pendingBuild) {
    this.pendingBuilds_.set(cacheKey, pendingBuild);
    if (this.pendingBuilds_.size > MAX_PENDING_BUILDS) {
      this.pendingBuilds_.delete(
        /** @type {string} */ (this.pendingBuilds_.keys().next().value),
      );
    }
  }

  /**
   * Resolve function styles in short slices before constructing a batch.
   *
   * Features have already passed the buffered original-geometry test. Resolve
   * those candidates once per render zoom so overlapping subdivisions reuse
   * the result without styling unrelated source-tile features.
   *
   * @param {Array<import("../../Feature.js").FeatureLike>} features Candidate features.
   * @param {string} bucket Resolution/zoom bucket.
   * @param {number} resolution Style resolution.
   * @param {number} zoom Style zoom.
   * @return {WeakMap<import("../../Feature.js").FeatureLike, Array<import("../../render/webgpu/buffers.js").ResolvedStyleGeometry>>|null} Cache, or null while preparation continues.
   * @private
   */
  prepareStyleCache_(features, bucket, resolution, zoom) {
    let styleCache = this.styleCaches_.get(bucket);
    if (!styleCache) {
      styleCache = {resolved: new WeakMap(), snapshots: []};
      this.styleCaches_.set(bucket, styleCache);
      if (this.styleCaches_.size > MAX_STYLE_CACHES) {
        this.styleCaches_.delete(
          /** @type {string} */ (this.styleCaches_.keys().next().value),
        );
      }
    }
    const {resolved, snapshots} = styleCache;
    for (const feature of inUidOrder(features)) {
      if (resolved.has(feature)) {
        continue;
      }
      resolved.set(
        feature,
        resolveFeatureStyles(
          feature,
          this.styleFunction_,
          resolution,
          zoom,
          snapshots,
        ),
      );
      if (performance.now() >= this.batchBuildDeadline_) {
        this.scheduleBatchChange_();
        return null;
      }
    }
    return resolved;
  }

  /**
   * @param {import("../../VectorRenderTile.js").default} tile Render tile.
   * @param {number} z Render tile zoom level.
   * @param {import("../../View.js").State} viewState View state.
   * @return {StyleState} Resolution and zoom to evaluate the tile's styles at.
   * @private
   */
  getStyleState_(tile, z, viewState) {
    const stored = this.styleStates_.get(tile);
    if (stored && !(this.restyle_ && z === this.restyleZ_)) {
      return stored;
    }
    if (stored && stored.resolution === viewState.resolution) {
      return stored;
    }
    const state = {resolution: viewState.resolution, zoom: viewState.zoom};
    this.styleStates_.set(tile, state);
    return state;
  }

  /**
   * Get the GPU batch for a render tile that has at least one loaded source
   * tile. While the batch for the tile's current style state is not ready, the
   * batch last drawn for the tile is returned instead.
   * @param {import("../../VectorRenderTile.js").default} tile Render tile.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Tile coordinate.
   * @param {import("../../View.js").State} viewState View state.
   * @param {number} pixelRatio Device pixel ratio.
   * @return {TileBatch|null} Batch, or null if nothing is ready to draw.
   * @private
   */
  getBatch_(tile, tileCoord, viewState, pixelRatio) {
    const styleState = this.getStyleState_(tile, tileCoord[0], viewState);
    const batch = this.buildBatch_(
      tile,
      tileCoord,
      viewState,
      styleState,
      pixelRatio,
    );
    if (batch) {
      if (tile.getState() === TileState.LOADED) {
        this.setBatchReference_(this.drawnBatches_, getUid(tile), batch);
      }
      return batch;
    }
    const drawn = this.drawnBatches_.get(getUid(tile));
    if (drawn && this.tileCache_.containsKey(drawn.key)) {
      return this.reuseBatch_(this.tileCache_.get(drawn.key));
    }
    return null;
  }

  /**
   * Prepare a batch built for an earlier layer revision to stand in until its
   * replacement is built, so a rebuild does not blank the tile. An atlas that
   * started over keeps its previous texture, and this batch samples that
   * until it is rebuilt.
   * @param {TileBatch} batch Batch.
   * @return {TileBatch|null} The batch, or null if nothing of it can be drawn.
   * @private
   */
  reuseBatch_(batch) {
    const imagesGone =
      batch.buffers.imageEntries.length > 0 &&
      !this.imageAtlas_.hasGeneration(batch.imageAtlasGeneration);
    const fontsGone =
      batch.buffers.glyphs.length > 0 &&
      !this.atlas_.hasGeneration(batch.fontAtlasGeneration);
    if (imagesGone || fontsGone) {
      return null;
    }
    return batch;
  }

  /**
   * How to reproject the geometry of a render tile.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Wrapped tile coordinate.
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid of the view projection.
   * @param {import("../../proj/Projection.js").default} sourceProjection Source projection.
   * @param {import("../../proj/Projection.js").default} projection View projection.
   * @return {TileWarp|null} Tile warp, or null if the tile is outside the source projection.
   * @private
   */
  getTileWarp_(tileCoord, tileGrid, sourceProjection, projection) {
    const key = getTileCoordKey(tileCoord);
    const cached = this.tileWarps_.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const extent = tileGrid.getTileCoordExtent(tileCoord);
    const resolution = tileGrid.getResolution(tileCoord[0]);
    const plan = getWarpPlan(
      sourceProjection,
      projection,
      getCenter(extent),
      resolution,
      extent,
      extent,
    );
    /** @type {TileWarp|null} */
    let tileWarp = null;
    if (plan) {
      const {tessellate, warp} = plan;
      const grid = buildWarpGrid(
        warp.extent,
        warp.projectToTarget,
        warp.maxEdge,
        MAX_WARP_ERROR * resolution,
      );
      if (grid.usable) {
        tileWarp = {
          tessellate: {
            ...tessellate,
            projectAnchorsToTarget: warp.projectToTarget,
            warpGrid: grid,
            warpExtent: warp.extent,
          },
          grid,
          resolution: warp.resolution,
        };
      }
    }
    this.tileWarps_.set(key, tileWarp);
    if (this.tileWarps_.size > MAX_TILE_WARPS) {
      this.tileWarps_.delete(
        /** @type {string} */ (this.tileWarps_.keys().next().value),
      );
    }
    return tileWarp;
  }

  /**
   * Build a GPU batch for a render tile that has at least one loaded source tile.
   * @param {import("../../VectorRenderTile.js").default} tile Render tile.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Tile coordinate.
   * @param {import("../../View.js").State} viewState View state.
   * @param {StyleState} styleState Resolution and zoom to evaluate styles at.
   * @param {number} pixelRatio Device pixel ratio.
   * @return {TileBatch|null} Batch, or null if nothing is ready to draw.
   * @private
   */
  buildBatch_(tile, tileCoord, viewState, styleState, pixelRatio) {
    if (tile.getState() === TileState.IDLE) {
      // getSourceTiles() would load an idle tile past the tile queue.
      return null;
    }
    const sourceTiles =
      typeof tile.getSourceTiles === 'function' ? tile.getSourceTiles() : [];
    const loadedSourceTiles = [];
    let hasLoaded = false;
    for (const sourceTile of sourceTiles) {
      if (sourceTile.getState() !== TileState.LOADED) {
        continue;
      }
      hasLoaded = true;
      loadedSourceTiles.push(sourceTile);
    }
    if (!hasLoaded) {
      return null;
    }

    const dpr = pixelRatio > 0 ? pixelRatio : 1;
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    const sourceProjection = source.getProjection();
    const tileGrid = source.getTileGridForProjection(viewState.projection);
    const wrappedCoord = tile.wrappedTileCoord || tileCoord;
    let clipExtent = tileGrid
      ? tileGrid.getTileCoordExtent(wrappedCoord)
      : undefined;
    const worldOffset = tileGrid
      ? tileGrid.getTileCoordExtent(tileCoord, this.tempExtent_)[0] -
        tileGrid.getTileCoordExtent(wrappedCoord, this.tempWrappedExtent_)[0]
      : 0;
    // TODO Also share batches between overzoomed tiles that are reprojected.
    const sourceTile = loadedSourceTiles[0];
    const sourceTileCoord = sourceTile?.tileCoord;
    const reuseSourceBatch =
      sourceTiles.length === 1 &&
      loadedSourceTiles.length === 1 &&
      !!sourceProjection &&
      equivalent(sourceProjection, viewState.projection) &&
      !!sourceTileCoord &&
      tileCoord[0] > sourceTileCoord[0];
    const styleResolution = styleState.resolution;
    let lineLabelExtents = clipExtent && [clipExtent];
    let cacheKey =
      getTileCoordKey(tileCoord) +
      '/' +
      tile.key +
      '/' +
      dpr +
      '/' +
      styleResolution;
    if (reuseSourceBatch) {
      // Keep an overzoom batch no more than one zoom level coarser than its
      // render tiles. At deep overzoom this bounds synchronous style/label
      // work while four children can still share one cached batch.
      const batchZ = Math.min(
        tileCoord[0],
        Math.max(sourceTileCoord[0] + 1, tileCoord[0] - 1),
      );
      const scale = Math.pow(2, tileCoord[0] - batchZ);
      const batchCoord = [
        batchZ,
        Math.floor(wrappedCoord[1] / scale),
        Math.floor(wrappedCoord[2] / scale),
      ];
      clipExtent = tileGrid?.getTileCoordExtent(batchCoord);
      // Canvas labels lines in each render tile, so do the same in a batch.
      /** @type {Array<import("../../extent.js").Extent>} */
      const extents = [];
      tileGrid?.forEachTileCoord(clipExtent, tileCoord[0], (coord) => {
        extents.push(tileGrid.getTileCoordExtent(coord));
      });
      lineLabelExtents = extents;
      cacheKey =
        'source/' +
        getUid(sourceTile) +
        '/' +
        tileCoord[0] +
        '/' +
        batchCoord.join('/') +
        '/' +
        dpr +
        '/' +
        worldOffset +
        '/' +
        styleResolution;
    }
    cacheKey += '@' + this.batchGeneration_;
    if (!this.declutterGroup_) {
      cacheKey += '/own';
    }
    const cacheable = tile.getState() === TileState.LOADED;
    if (cacheable && this.tileCache_.containsKey(cacheKey)) {
      return this.tileCache_.get(cacheKey);
    }
    if (this.pendingKeys_.has(cacheKey)) {
      return null;
    }
    if (
      this.batchBuildBudget_ === 0 ||
      performance.now() >= this.batchBuildDeadline_
    ) {
      return null;
    }
    --this.batchBuildBudget_;
    const features = [];
    // Without declutter, a tile only labels anchors in its own extent.
    /** @type {Map<import("../../Feature.js").FeatureLike, import("../../extent.js").Extent>|undefined} */
    const anchorExtents = this.declutterGroup_ ? undefined : new Map();
    const sameProjection =
      !sourceProjection || equivalent(sourceProjection, viewState.projection);
    const tileWarp =
      sameProjection || !tileGrid
        ? undefined
        : this.getTileWarp_(
            wrappedCoord,
            tileGrid,
            sourceProjection,
            viewState.projection,
          );
    // TODO Clip the features of reprojected source tiles to the extent of their
    // tile, so nothing is drawn twice where the buffers of source tiles overlap.
    for (const loadedSourceTile of tileWarp === null ? [] : loadedSourceTiles) {
      const tileFeatures = loadedSourceTile.getFeatures() ?? [];
      let anchorExtent = loadedSourceTile.extent;
      if (!sameProjection) {
        anchorExtent = clipExtent ?? null;
      } else if (anchorExtent && clipExtent) {
        anchorExtent = getIntersection(anchorExtent, clipExtent);
      }
      for (const feature of tileFeatures) {
        features.push(feature);
        if (anchorExtents && anchorExtent) {
          anchorExtents.set(feature, anchorExtent);
        }
      }
    }
    let buildFeatures = features;
    const filterExtent =
      reuseSourceBatch && clipExtent
        ? bufferExtent(
            clipExtent,
            styleResolution * VIEWPORT_PADDING,
            clipExtent.slice(),
          )
        : undefined;
    if (filterExtent) {
      buildFeatures = features.filter((feature) => {
        const geometry = feature.getGeometry();
        return geometry && intersects(geometry.getExtent(), filterExtent);
      });
    }
    // Styles are resolved in slices that respect the frame's time budget, and
    // reused by overlapping overzoom subdivisions. Flat styles and style
    // functions alike return style instances they change for the next feature,
    // so the cache keeps snapshots.
    const styleCache = this.prepareStyleCache_(
      buildFeatures,
      tileCoord[0] + '/' + dpr + '/' + styleResolution,
      styleResolution,
      styleState.zoom,
    );
    if (!styleCache) {
      return null;
    }
    // The tile of a cacheable batch is built in slices, so the builder is kept
    // between frames. Glyphs and images it already added to the atlases belong
    // to the generations they had when it started.
    let pendingBuild = cacheable
      ? this.pendingBuilds_.get(cacheKey)
      : undefined;
    if (!pendingBuild) {
      /** @type {import("../../render/webgpu/buffers.js").VectorReprojOptions|undefined} */
      let options;
      if (tileWarp) {
        options = {
          ...tileWarp.tessellate,
          anchorExtents,
          maxTargetError: MAX_WARP_ERROR * styleResolution,
          squaredTolerance: getSquaredRenderTolerance(tileWarp.resolution, dpr),
        };
      } else if (clipExtent || anchorExtents) {
        options = {clipExtent, filterExtent, anchorExtents, lineLabelExtents};
      }
      pendingBuild = {
        builder: new VectorRequestBuilder(
          buildFeatures,
          this.styleFunction_,
          styleResolution,
          this.atlas_,
          options,
          dpr,
          styleState.zoom,
          undefined,
          this.imageAtlas_,
          styleCache,
        ),
        fontAtlasGeneration: this.atlas_.getGeneration(),
        imageAtlasGeneration: this.imageAtlas_.getGeneration(),
      };
      if (cacheable) {
        this.setPendingBuild_(cacheKey, pendingBuild);
      }
    }
    const complete = pendingBuild.builder.run(
      cacheable ? this.batchBuildDeadline_ : Infinity,
    );
    if (!complete) {
      this.scheduleBatchChange_();
      return null;
    }
    this.pendingBuilds_.delete(cacheKey);
    if (
      pendingBuild.fontAtlasGeneration !== this.atlas_.getGeneration() ||
      pendingBuild.imageAtlasGeneration !== this.imageAtlas_.getGeneration()
    ) {
      // An atlas started over while the tile was being built. Start again, so
      // the batch does not mix glyphs and images of two generations.
      this.scheduleBatchChange_();
      return null;
    }
    const {request, labelData} = pendingBuild.builder.finish();
    this.watchImages_(labelData.pendingImageStyles);
    const fontAtlasGeneration = pendingBuild.fontAtlasGeneration;
    const imageAtlasGeneration = pendingBuild.imageAtlasGeneration;

    // Tessellation is the expensive part, so hand it to a worker when the tile
    // will still be around to receive it. Until it comes back the renderer
    // falls back to parent or child tiles, exactly as for a loading tile.
    const pending = cacheable ? getWorkerPool().build(request) : null;
    if (pending) {
      const generation = this.batchGeneration_;
      this.pendingKeys_.add(cacheKey);
      this.updateReady();
      pending.then(
        (geometry) => {
          this.pendingKeys_.delete(cacheKey);
          this.updateReady();
          if (this.disposed) {
            return;
          }
          if (
            generation === this.batchGeneration_ &&
            !this.tileCache_.containsKey(cacheKey)
          ) {
            this.tileCache_.set(
              cacheKey,
              new TileBatch(
                cacheKey,
                worldOffset,
                combineVectorBuffers(geometry, labelData),
                fontAtlasGeneration,
                imageAtlasGeneration,
                this.handleBatchDispose_,
                tileWarp?.grid,
              ),
            );
          }
          this.scheduleBatchChange_();
        },
        () => {
          this.pendingKeys_.delete(cacheKey);
          this.updateReady();
          if (this.disposed) {
            return;
          }
          // Render again so the tile is requested anew, from a remaining
          // worker or on the main thread.
          this.scheduleBatchChange_();
        },
      );
      return null;
    }

    const geometry = buildGeometryBuffers(request);
    const batch = new TileBatch(
      cacheKey,
      worldOffset,
      combineVectorBuffers(geometry, labelData),
      fontAtlasGeneration,
      imageAtlasGeneration,
      this.handleBatchDispose_,
      tileWarp?.grid,
    );
    if (cacheable) {
      this.tileCache_.set(cacheKey, batch);
    } else {
      this.uncachedBatches_.push(batch);
    }
    return batch;
  }

  /**
   * Look up cached parent or child tiles covering `tileCoord` at `altZ`.
   * Does not enqueue or create tiles — only uses what is already in
   * `renderTiles_`.
   *
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Current-Z tile that is not ready.
   * @param {number} altZ Alternate zoom to search.
   * @param {import("../../source/Tile.js").default} source Tile source.
   * @param {string} sourceKey Source revision key.
   * @param {import("../../View.js").State} viewState View state.
   * @param {number} pixelRatio Device pixel ratio.
   * @return {{covered: boolean, items: Array<{renderKey: string, batch: TileBatch}>}}
   * Coverage and batches to draw if committed.
   * @private
   */
  findAltTiles_(
    tileGrid,
    tileCoord,
    altZ,
    source,
    sourceKey,
    viewState,
    pixelRatio,
  ) {
    const altRange = tileGrid.getTileRangeForTileCoordAndZ(
      tileCoord,
      altZ,
      this.altTileRange_,
    );
    if (!altRange) {
      return {covered: false, items: []};
    }
    /** @type {Array<{renderKey: string, batch: TileBatch}>} */
    const items = [];
    let covered = true;
    for (let x = altRange.minX; x <= altRange.maxX; ++x) {
      for (let y = altRange.minY; y <= altRange.maxY; ++y) {
        const renderKey = getCacheKey(source, sourceKey, altZ, x, y);
        if (!this.renderTiles_.containsKey(renderKey)) {
          covered = false;
          continue;
        }
        const tile = this.renderTiles_.get(renderKey);
        if (tile.getState() === TileState.EMPTY) {
          covered = false;
          continue;
        }
        const batch = this.getBatch_(
          tile,
          tile.tileCoord,
          viewState,
          pixelRatio,
        );
        if (!batch) {
          covered = false;
          continue;
        }
        items.push({renderKey, batch});
      }
    }
    return {covered, items};
  }

  /**
   * Look up cached tiles below `tileCoord`. Where a child is missing, its own
   * children stand in, down to `levels` zoom levels, as after zooming out
   * past a level whose tiles did not load in time.
   *
   * @param {import("../../tilegrid/TileGrid.js").default} tileGrid Tile grid.
   * @param {import("../../tilecoord.js").TileCoord} tileCoord Tile that is not ready.
   * @param {number} levels Zoom levels to search.
   * @param {import("../../source/Tile.js").default} source Tile source.
   * @param {string} sourceKey Source revision key.
   * @param {import("../../View.js").State} viewState View state.
   * @param {number} pixelRatio Device pixel ratio.
   * @param {Array<{renderKey: string, batch: TileBatch}>} items Batches to
   * draw, added to.
   * @private
   */
  findDescendantTiles_(
    tileGrid,
    tileCoord,
    levels,
    source,
    sourceKey,
    viewState,
    pixelRatio,
    items,
  ) {
    const z = tileCoord[0] + 1;
    const range = tileGrid.getTileRangeForTileCoordAndZ(tileCoord, z);
    if (!range) {
      return;
    }
    for (let x = range.minX; x <= range.maxX; ++x) {
      for (let y = range.minY; y <= range.maxY; ++y) {
        const renderKey = getCacheKey(source, sourceKey, z, x, y);
        const tile = this.renderTiles_.containsKey(renderKey)
          ? this.renderTiles_.get(renderKey)
          : null;
        const batch =
          tile && tile.getState() !== TileState.EMPTY
            ? this.getBatch_(tile, tile.tileCoord, viewState, pixelRatio)
            : null;
        if (batch) {
          items.push({renderKey, batch});
          continue;
        }
        if (levels > 1) {
          this.findDescendantTiles_(
            tileGrid,
            [z, x, y],
            levels - 1,
            source,
            sourceKey,
            viewState,
            pixelRatio,
            items,
          );
        }
      }
    }
  }

  /**
   * @param {Array<{renderKey: string, batch: TileBatch}>} items Alt batches.
   * @param {Set<string>} added Render keys already queued.
   * @param {Array<TileBatch>} batches Batches to draw.
   * @param {import("../../extent.js").Extent} labelExtent Missing region whose labels the fallback may supply.
   * @param {number} frameIndex Frame index.
   * @private
   */
  commitAltTiles_(items, added, batches, labelExtent, frameIndex) {
    for (const item of items) {
      const batch = item.batch;
      if (batch.labelClipFrame !== frameIndex) {
        batch.labelClipFrame = frameIndex;
        batch.labelClipExtents = [];
      }
      if (batch.labelClipExtents) {
        batch.labelClipExtents.push([
          labelExtent[0] - batch.worldOffset,
          labelExtent[1],
          labelExtent[2] - batch.worldOffset,
          labelExtent[3],
        ]);
      }
      if (batch.geometryClipFrame !== frameIndex) {
        batch.geometryClipFrame = frameIndex;
        batch.geometryClipExtents = [];
      }
      /** @type {Array<import("../../extent.js").Extent>} */ (
        batch.geometryClipExtents
      ).push(labelExtent.slice());
      if (added.has(item.renderKey)) {
        continue;
      }
      added.add(item.renderKey);
      batches.push(batch);
    }
  }

  /**
   * Get a render tile, and queue it for loading.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {string} renderKey Render tile key.
   * @param {number} z Z.
   * @param {number} x X.
   * @param {number} y Y.
   * @return {import("../../VectorRenderTile.js").default|null} Render tile, or
   *     null if there is none or it is empty.
   * @private
   */
  getRenderTile_(frameState, renderKey, z, x, y) {
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    const projection = frameState.viewState.projection;
    let tile;
    if (this.renderTiles_.containsKey(renderKey)) {
      tile = this.renderTiles_.get(renderKey);
    } else {
      tile = source.getTile(z, x, y, frameState.pixelRatio, projection);
      if (tile) {
        this.renderTiles_.set(renderKey, tile);
      }
    }
    if (!tile || tile.getState() === TileState.EMPTY) {
      return null;
    }
    const tileSourceKey = getUid(source);
    if (!(tileSourceKey in frameState.wantedTiles)) {
      frameState.wantedTiles[tileSourceKey] = {};
    }
    const tileQueueKey = tile.getKey();
    frameState.wantedTiles[tileSourceKey][tileQueueKey] = true;
    if (
      tile.getState() === TileState.IDLE &&
      !frameState.tileQueue.isKeyQueued(tileQueueKey)
    ) {
      const tileGrid = source.getTileGridForProjection(projection);
      const tileCoord = createTileCoord(z, x, y, this.tempTileCoord_);
      frameState.tileQueue.enqueue([
        tile,
        tileSourceKey,
        tileGrid.getTileCoordCenter(tileCoord),
        tileGrid.getResolution(z),
      ]);
    }
    return tile;
  }

  /**
   * Prepare the tiles of the view an animation is heading for, so they are
   * ready when they come into view. Their source tiles are queued for loading,
   * and their batches are built with what is left of the frame's build budget,
   * styled at the resolution the animation ends at.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {Array<TileBatch>} Batches of those tiles that are built.
   * @private
   */
  prefetchBatches_(frameState) {
    const viewState = frameState.viewState;
    const nextExtent = frameState.nextExtent;
    const nextResolution = viewState.nextResolution;
    if (!nextExtent || !nextResolution) {
      return [];
    }
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    const tileGrid = source.getTileGridForProjection(viewState.projection);
    const z = tileGrid.getZForResolution(nextResolution, source.zDirection);
    const tileRange = tileGrid.getTileRangeForExtentAndZ(
      nextExtent,
      z,
      this.tempTileRange_,
    );
    /** @type {StyleState} */
    const styleState = {
      resolution: nextResolution,
      zoom: viewState.zoom + Math.log2(viewState.resolution / nextResolution),
    };
    const sourceKey = source.getKey();
    const center = viewState.center;
    /** @type {Array<{tile: import("../../VectorRenderTile.js").default, distance: number}>} */
    const entries = [];
    for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
      for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
        const renderKey = getCacheKey(source, sourceKey, z, x, y);
        const tile = this.getRenderTile_(frameState, renderKey, z, x, y);
        // A tile that is still loading would not be cached.
        if (!tile || tile.getState() !== TileState.LOADED) {
          continue;
        }
        const tileCenter = tileGrid.getTileCoordCenter([z, x, y]);
        const dx = tileCenter[0] - center[0];
        const dy = tileCenter[1] - center[1];
        entries.push({tile, distance: dx * dx + dy * dy});
      }
    }
    // Those nearest the current view come into view first.
    entries.sort((a, b) => a.distance - b.distance);
    /** @type {Array<TileBatch>} */
    const batches = [];
    for (const {tile} of entries) {
      // Like the tiles of the view, a tile keeps the style state it was first
      // built with while the view moves.
      let state = this.styleStates_.get(tile);
      if (!state) {
        state = styleState;
        this.styleStates_.set(tile, state);
      }
      const batch = this.buildBatch_(
        tile,
        tile.tileCoord,
        viewState,
        state,
        frameState.pixelRatio,
      );
      if (batch) {
        batches.push(batch);
      }
    }
    return batches;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {Array<TileBatch>} Batches.
   * @private
   */
  collectBatches_(frameState) {
    const layer = this.getLayer();
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      layer.getRenderSource()
    );
    const viewState = frameState.viewState;
    const viewHints = frameState.viewHints || [];
    const moving =
      viewHints[ViewHint.ANIMATING] || viewHints[ViewHint.INTERACTING];
    this.batchBuildBudget_ = moving ? 1 : 2;
    this.batchBuildDeadline_ =
      performance.now() + (moving ? BUILD_BUDGET_MOVING : BUILD_BUDGET_STILL);
    const tileGrid = source.getTileGridForProjection(viewState.projection);
    const z = tileGrid.getZForResolution(
      viewState.resolution,
      source.zDirection,
    );
    this.restyle_ = !moving;
    this.restyleZ_ = z;
    const extent = frameState.extent;
    if (!extent) {
      return [];
    }
    const tileRange = tileGrid.getTileRangeForExtentAndZ(
      extent,
      z,
      this.tempTileRange_,
    );
    /** @type {Array<TileBatch>} */
    const batches = [];
    /** @type {Set<string>} */
    const added = new Set();
    /** @type {Array<import("../../tilecoord.js").TileCoord>} */
    const holes = [];

    const sourceKey = source.getKey();
    /** @type {Array<{tile: import("../../VectorRenderTile.js").default, renderKey: string, x: number, y: number}>} */
    const entries = [];
    for (let x = tileRange.minX; x <= tileRange.maxX; ++x) {
      for (let y = tileRange.minY; y <= tileRange.maxY; ++y) {
        const renderKey = getCacheKey(source, sourceKey, z, x, y);
        const tile = this.getRenderTile_(frameState, renderKey, z, x, y);
        if (tile) {
          entries.push({tile, renderKey, x, y});
        }
      }
    }

    // Cache misses nearest the center are admitted first. The original tile
    // order below is retained for painting and fallback selection.
    const center = viewState.center;
    const preparationEntries = entries.slice().sort((a, b) => {
      const aCenter = tileGrid.getTileCoordCenter([z, a.x, a.y]);
      const bCenter = tileGrid.getTileCoordCenter([z, b.x, b.y]);
      const adx = aCenter[0] - center[0];
      const ady = aCenter[1] - center[1];
      const bdx = bCenter[0] - center[0];
      const bdy = bCenter[1] - center[1];
      return adx * adx + ady * ady - (bdx * bdx + bdy * bdy);
    });
    /** @type {Map<string, TileBatch|null>} */
    const prepared = new Map();
    for (const entry of preparationEntries) {
      const tile = entry.tile;
      const batch = this.getBatch_(
        tile,
        tile.tileCoord,
        viewState,
        frameState.pixelRatio,
      );
      prepared.set(entry.renderKey, batch);
      if (batch) {
        this.setBatchReference_(
          this.renderBatchesByKey_,
          entry.renderKey,
          batch,
        );
      }
    }

    for (const entry of entries) {
      const batch = prepared.get(entry.renderKey);
      if (batch) {
        batch.labelClipFrame = frameState.index;
        batch.labelClipExtents = null;
        if (batch.geometryClipFrame !== frameState.index) {
          batch.geometryClipFrame = frameState.index;
          batch.geometryClipExtents = [];
        }
        /** @type {Array<import("../../extent.js").Extent>} */ (
          batch.geometryClipExtents
        ).push(tileGrid.getTileCoordExtent([z, entry.x, entry.y]));
        added.add(entry.renderKey);
        batches.push(batch);
        continue;
      }
      holes.push([z, entry.x, entry.y]);
    }

    const minZoom = tileGrid.getMinZoom();
    for (const hole of holes) {
      const labelExtent = tileGrid.getTileCoordExtent(hole);
      const children = this.findAltTiles_(
        tileGrid,
        hole,
        hole[0] + 1,
        source,
        sourceKey,
        viewState,
        frameState.pixelRatio,
      );
      if (children.covered) {
        this.commitAltTiles_(
          children.items,
          added,
          batches,
          labelExtent,
          frameState.index,
        );
        continue;
      }
      let usedParent = false;
      for (let parentZ = hole[0] - 1; parentZ >= minZoom; --parentZ) {
        const parents = this.findAltTiles_(
          tileGrid,
          hole,
          parentZ,
          source,
          sourceKey,
          viewState,
          frameState.pixelRatio,
        );
        if (parents.covered) {
          this.commitAltTiles_(
            parents.items,
            added,
            batches,
            labelExtent,
            frameState.index,
          );
          usedParent = true;
          break;
        }
      }
      if (!usedParent) {
        /** @type {Array<{renderKey: string, batch: TileBatch}>} */
        const descendants = [];
        this.findDescendantTiles_(
          tileGrid,
          hole,
          MAX_CHILD_LEVELS,
          source,
          sourceKey,
          viewState,
          frameState.pixelRatio,
          descendants,
        );
        this.commitAltTiles_(
          descendants,
          added,
          batches,
          labelExtent,
          frameState.index,
        );
      }
    }

    if (holes.length) {
      // Tiles of the current view come first.
      this.batchBuildBudget_ = 0;
    }
    const prefetched = this.prefetchBatches_(frameState);

    this.renderTiles_.highWaterMark = Math.max(
      this.renderTiles_.highWaterMark,
      Object.keys(frameState.wantedTiles[getUid(source)] || {}).length * 2,
    );
    this.renderTiles_.expireCache();
    this.expireTileCache_(batches, prefetched);
    const unique = [];
    const batchKeys = new Set();
    for (const batch of batches) {
      if (batchKeys.has(batch.key)) {
        continue;
      }
      batchKeys.add(batch.key);
      unique.push(batch);
    }
    return unique;
  }

  /**
   * Evict the least recently used batches beyond the cache size and beyond
   * the byte budget. Like the cache size of the Canvas 2D renderer, the byte
   * budget leaves room for at least twice the batches of this frame, and it
   * never evicts those. Prefetched batches are evicted after all others, but
   * not protected.
   * @param {Array<TileBatch>} batches Batches of this frame.
   * @param {Array<TileBatch>} [prefetched] Batches of the view an animation is
   *     heading for.
   * @private
   */
  expireTileCache_(batches, prefetched = []) {
    const cache = this.tileCache_;
    for (const batch of prefetched) {
      if (cache.peek(batch.key) === batch) {
        cache.get(batch.key);
      }
    }
    const current = new Set();
    let currentBytes = 0;
    for (const batch of batches) {
      if (cache.peek(batch.key) !== batch || current.has(batch)) {
        continue;
      }
      // Not every lookup marks a batch as used, so this frame's batches are
      // moved to the newest end here.
      cache.get(batch.key);
      current.add(batch);
      currentBytes += batch.byteLength;
    }
    cache.expireCache();
    let bytes = 0;
    cache.forEach((batch) => {
      bytes += batch.byteLength;
    });
    const budget = Math.max(MAX_CACHE_BYTES, 2 * currentBytes);
    while (bytes > budget && !current.has(cache.peekLast())) {
      bytes -= cache.peekLast().byteLength;
      cache.deleteOldest();
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {HTMLElement|null} target Target.
   * @return {HTMLElement} Canvas.
   * @override
   */
  renderFrame(frameState, target) {
    const helper = this.helper;
    const uniforms = this.uniforms_;
    if (!helper || !uniforms) {
      return /** @type {HTMLElement} */ (target);
    }
    this.preRender(frameState);
    this.disposeUncachedBatches_();
    const batches = this.collectBatches_(frameState);
    this.updateRetiredBatches_(batches, frameState.time || 0);
    this.renderedBatches_ = batches;
    this.declutterBatches_ = this.collectLabelBatches_(frameState, batches);
    if (this.declutterGroup_ && frameState.declutter) {
      joinDeclutterGroup(frameState, this.declutterGroup_, this);
    }
    if (!this.declutterGroup_) {
      // Without a declutter group nothing hides labels, so every one is drawn
      // at full opacity and only fades apply. Alt tiles only label the holes they fill.
      if (this.cornerBuffer_) {
        const view = this.updateLabelView_(batches, frameState);
        this.visibility_ = this.clipAltTileLabels_(view);
        this.updateFades_(frameState, null);
      }
    }
    // Every WebGPU layer on this canvas, including tile layers, paints in
    // renderDeferred when any layer declutters. Painting here would put this
    // layer under a decluttered layer below it, or over a tile layer above it.
    if (!frameState.declutter) {
      this.paintSorted_(frameState);
    }
    this.postRender(frameState);
    return helper.getElement();
  }

  /**
   * Draw the visible tiles, and fading labels from tiles that just left, in
   * one z-index order. Switching tiles rebinds that tile's grid and world offset.
   *
   * For a feature query, draw to the hit pass the helper has begun instead.
   * A hit pass draws what the last frame did, and tells the shaders to write
   * feature references. Each tile is a batch of its own, and its index travels
   * in the hit color, as feature references are only unique within a tile.
   * The pass leaves label opacities alone and skips fading labels. The first
   * pass can run the render bundle that frame recorded. A later one leaves out
   * the features already found, and text, which a query ignores, so it records
   * its commands afresh.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {{excluded: Set<number>|null}} [hit] Set for a hit pass: the keys,
   * see `hitKey`, of the features to leave out.
   * @private
   */
  paintSorted_(frameState, hit) {
    const helper = this.helper;
    const uniforms = this.uniforms_;
    if (!helper || !uniforms) {
      return;
    }
    const excluded = hit?.excluded;
    if (!hit) {
      this.paintedFrameState_ = frameState;
      helper.prepareDraw(frameState, false, this.getClearColor(frameState));
    }
    const extentClip = layerExtentClip(
      frameState,
      this.getLayer().getExtent(),
      this.extentClip_,
    );
    uniforms.begin(extentClip);
    /** @type {Array<import("./vectorUtil.js").PaintBatch>} */
    const entries = [];
    const view = this.labelView_;
    for (let i = 0; i < this.renderedBatches_.length; ++i) {
      const batch = this.renderedBatches_[i];
      const hitDetection = hit ? hitModeForTile(batch.buffers, i) : 0;
      if (hit && !hitDetection) {
        continue;
      }
      const gpu = batch.getGpuBuffers(helper);
      const labels = this.cornerBuffer_ ? batch.getLabelRenderer(helper) : null;
      if (labels && !hit) {
        this.applyOpacities_(labels, i);
      }
      const worldOffset = batch.worldOffset;
      entries.push({
        commands: commandsToHit(batch.buffers.commands || [], i, excluded),
        tileOrder: i,
        gpu,
        labels,
        fontGeneration: batch.fontAtlasGeneration,
        imageGeneration: batch.imageAtlasGeneration,
        slot: this.cornerBuffer_
          ? labelUniforms(
              uniforms,
              frameState,
              batch.buffers,
              worldOffset,
              hitDetection,
            )
          : null,
        prepare: () => {
          gpu.writeUniforms(
            helper,
            this.uniformData_,
            this.projMat_,
            frameState,
            hitDetection,
            worldOffset,
            batch.geometryClipExtents,
            extentClip,
          );
        },
      });
    }
    if (this.cornerBuffer_) {
      // Tiles just outside the viewport still contribute labels. A polygon
      // label can sit on screen while its tile no longer intersects the view,
      // and that label wins declutter against the copy that would have been
      // drawn. Paint those labels without their geometry.
      const stillLabeling = new Set(this.declutterBatches_);
      for (
        let i = this.renderedBatches_.length;
        i < this.declutterBatches_.length;
        ++i
      ) {
        const batch = this.declutterBatches_[i];
        const hitDetection = hit ? hitModeForTile(batch.buffers, i) : 0;
        if (hit && !hitDetection) {
          continue;
        }
        const labels = batch.getLabelRenderer(helper);
        if (!hit) {
          this.applyOpacities_(labels, i);
        }
        entries.push({
          commands: commandsToHit(batch.buffers.commands || [], i, excluded),
          tileOrder: i,
          gpu: null,
          labels,
          labelsOnly: true,
          fontGeneration: batch.fontAtlasGeneration,
          imageGeneration: batch.imageAtlasGeneration,
          slot: labelUniforms(
            uniforms,
            frameState,
            batch.buffers,
            batch.worldOffset,
            hitDetection,
          ),
          prepare: () => {},
        });
      }
      const currentIds = new Set(view.identities);
      let tileOrder = this.declutterBatches_.length;
      const retiredCount = hit ? 0 : this.retiredBatches_.length;
      for (let r = 0; r < retiredCount; ++r) {
        const batch = this.retiredBatches_[r].batch;
        // This tile is still a label source. Fading it out would clear the
        // opacities just written above, and its replacement is itself.
        if (stillLabeling.has(batch)) {
          continue;
        }
        const identities = batch.labelIdentities;
        const drawn = batch.labelDrawn;
        if (!identities || !drawn) {
          continue;
        }
        const entry = this.retiredBatches_[r];
        let transitions = entry.transitions;
        if (!transitions || transitions.length !== identities.length * 3) {
          transitions = new Float32Array(identities.length * 3);
          entry.transitions = transitions;
        }
        /** @type {Array<number>} */
        const changed = [];
        for (let i = 0; i < identities.length; ++i) {
          const offset = i * 3;
          const before0 = transitions[offset];
          const before1 = transitions[offset + 1];
          const before2 = transitions[offset + 2];
          const id = identities[i];
          writeGpuTransition(
            transitions,
            offset,
            drawn[i] && this.fades_.isFadingOut(id) && !currentIds.has(id)
              ? this.fades_.transition(id)
              : [0, 0, 0],
          );
          if (
            transitions[offset] !== before0 ||
            transitions[offset + 1] !== before1 ||
            transitions[offset + 2] !== before2
          ) {
            changed.push(i);
          }
        }
        const labels = batch.getLabelRenderer(helper);
        if (changed.length) {
          labels.setOpacities(transitions, 0, changed);
        }
        const order = tileOrder++;
        entries.push({
          commands: batch.buffers.commands || [],
          tileOrder: order,
          gpu: null,
          labels,
          labelsOnly: true,
          fontGeneration: batch.fontAtlasGeneration,
          imageGeneration: batch.imageAtlasGeneration,
          slot: labelUniforms(
            uniforms,
            frameState,
            batch.buffers,
            batch.worldOffset,
          ),
          prepare: () => {},
        });
      }
    }
    paintBatches(
      helper,
      entries,
      this.atlas_,
      this.imageAtlas_,
      this.cornerBuffer_,
      excluded ? undefined : this.paintCache_,
    );
    if (!hit) {
      helper.finalizeDraw(frameState);
    }
  }

  /**
   * Features of this layer at a pixel, found with a hit pass on the GPU.
   *
   * @param {import("../../pixel.js").Pixel} pixel Pixel relative to the map viewport.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {boolean} [includeOccluded] Whether to also look for features
   * that other features cover at the pixel, which takes another pass for
   * every layer of them.
   * @param {Array<import("../../geom/SimpleGeometry.js").default>} [geometries]
   * Filled with the geometries the features were drawn with, in their order.
   * @return {Promise<Array<import("../../Feature.js").FeatureLike>>} Features.
   * @override
   */
  async queryFeatures(
    pixel,
    hitTolerance,
    includeOccluded = true,
    geometries = undefined,
  ) {
    /** @type {Array<import("../../Feature.js").FeatureLike>} */
    const features = [];
    await this.forEachFeatureAtPixel(
      pixel,
      hitTolerance,
      (feature, geometry) => {
        features.push(feature);
        geometries?.push(geometry);
      },
      includeOccluded,
    );
    return features;
  }

  /**
   * @return {boolean} Hit detection is asynchronous.
   * @override
   */
  hasAsyncHitDetection() {
    return true;
  }

  /**
   * Calls back with the features of this layer at a pixel, found with hit
   * passes on the GPU. A pass draws the tiles as the last frame did, so the
   * answer is what the user is looking at, in every world it repeats in. Labels
   * and symbols of tiles kept only for decluttering count, as they are drawn.
   * Nothing is found before the layer has painted, while it is
   * not visible, and when `disableHitDetection` is set. A tile with more than
   * 65535 features cannot be told apart from others by a query, and is skipped.
   *
   * @param {import("../../pixel.js").Pixel} pixel Pixel relative to the map viewport.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {function(import("../../Feature.js").FeatureLike, import("../../geom/SimpleGeometry.js").default): T} callback
   * Called with each feature and the geometry it was drawn with, topmost
   * first. A truthy return value ends the query.
   * @param {boolean} [includeOccluded] Whether to also look for features
   * that other features cover at the pixel.
   * @return {Promise<T|undefined>} The first truthy callback result.
   * @template T
   * @override
   */
  forEachFeatureAtPixel(pixel, hitTolerance, callback, includeOccluded = true) {
    const helper = this.helper;
    const frameState = this.paintedFrameState_;
    if (
      !helper ||
      !this.uniforms_ ||
      !frameState ||
      !this.hitDetectionEnabled_ ||
      !this.getLayer().isVisible()
    ) {
      return Promise.resolve(undefined);
    }
    const rendered = this.renderedBatches_;
    const declutter = this.declutterBatches_;
    return queryHits(
      helper,
      frameState,
      pixel,
      {
        hitTolerance,
        includeOccluded,
        batched: true,
        draw: (excluded) => this.paintSorted_(frameState, {excluded}),
        buffers: (batch) =>
          (batch < rendered.length ? rendered[batch] : declutter[batch])
            ?.buffers,
        isStale: () =>
          this.renderedBatches_ !== rendered ||
          this.declutterBatches_ !== declutter,
      },
      callback,
    );
  }

  /**
   * @override
   */
  releaseQueryResources() {
    this.helper?.releaseHitResources();
  }

  /**
   * Paint this layer after placement, in ascending layer order.
   *
   * Layers without their own declutter group share this canvas. Drawing them
   * here keeps their geometry in map order, with symbols and labels above
   * that geometry and below any higher layer.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @override
   */
  renderDeferred(frameState) {
    if (!frameState.declutter) {
      return;
    }
    this.paintSorted_(frameState);
  }

  /**
   * Labels of alt tiles are only shown in the hole they fill.
   * @param {LabelView} view Label view.
   * @return {Array<boolean>} Whether each label is drawn.
   * @private
   */
  clipAltTileLabels_(view) {
    const visibility = this.altTileVisibility_;
    if (this.altTileVersion_ === this.labelVersion_) {
      return visibility;
    }
    this.altTileVersion_ = this.labelVersion_;
    const count = view.getCount();
    visibility.length = count;
    for (let i = 0; i < count; ++i) {
      const regions = view.clipExtents[i];
      const anchor = /** @type {any} */ (view.labels[i]).anchor;
      visibility[i] =
        !regions || !anchor || inRegions(anchor[0], anchor[1], regions);
    }
    return visibility;
  }

  /**
   * Point the label view at the currently drawn tiles. The flat arrays only
   * hold references, so a tile coming or going costs one pass over the labels
   * rather than a rebuild of their geometry.
   *
   * @param {Array<TileBatch>} batches Batches.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {LabelView} View.
   * @private
   */
  updateLabelView_(batches, frameState) {
    let key = '';
    for (const batch of batches) {
      key += batch.key + '@' + batch.worldOffset + ';';
      if (batch.labelClipExtents) {
        for (const extent of batch.labelClipExtents) {
          key += extent.join(',') + ';';
        }
      }
    }
    if (key === this.labelKey_) {
      return this.labelView_;
    }
    const now = frameState.time || 0;
    const view = this.labelView_;
    const fades = this.fades_;
    const survivors = fades.collectSurvivors(view, this.visibility_, now);
    // Which labels of each batch are drawn, for fading out the ones of
    // batches that leave, and continuing the fades of the ones that stay.
    if (fades.drawn.length === view.getCount()) {
      for (let b = 0; b < this.labelBatches_.length; ++b) {
        this.labelBatches_[b].labelDrawn = fades.drawn.slice(
          view.starts[b],
          view.starts[b + 1] ?? fades.drawn.length,
        );
      }
    }
    view.update(
      batches.map((batch) => ({
        buffers: batch.buffers,
        worldOffset: batch.worldOffset,
        labelClipExtents: batch.labelClipExtents,
      })),
    );
    this.labelKey_ = key;
    this.labelBatches_ = batches;
    ++this.labelVersion_;
    this.opacityBuckets_ = null;
    // Tiles that were already on screen keep their identities, placement and
    // fades. New labels stay hidden until a complete pass accepts them,
    // unless they took the identity of a shown label.
    const count = view.getCount();
    /** @type {import("./LabelFades.js").Carried} */
    const carried = {
      identities: new Array(count),
      visibility: new Array(count).fill(false),
      drawn: new Uint8Array(count),
    };
    for (let b = 0; b < batches.length; ++b) {
      const batch = batches[b];
      const start = view.starts[b];
      const length = batch.buffers.labels.length;
      const {labelIdentities, labelVisibility, labelDrawn} = batch;
      for (let j = 0; j < length; ++j) {
        carried.identities[start + j] =
          labelIdentities?.length === length ? labelIdentities[j] : undefined;
        carried.visibility[start + j] = labelVisibility?.[j] === true;
        carried.drawn[start + j] =
          labelDrawn?.length === length ? labelDrawn[j] : 0;
      }
    }
    const resolution = frameState.viewState.resolution;
    const extent = frameState.viewState.projection.getExtent();
    this.visibility_ = fades.assign(
      view,
      survivors,
      carried,
      resolution,
      resolution * SYMBOL_IDENTITY_MERGE_PIXELS,
      extent ? getWidth(extent) : undefined,
      now,
    );
    for (let b = 0; b < batches.length; ++b) {
      const start = view.starts[b];
      batches[b].labelIdentities = view.identities.slice(
        start,
        start + batches[b].buffers.labels.length,
      );
    }
    return view;
  }

  /**
   * Add already-built neighboring tiles as label candidates without drawing
   * their geometry or initiating additional tile work. Their labels are drawn
   * with the rendered tiles.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {Array<TileBatch>} rendered Rendered batches.
   * @return {Array<TileBatch>} Rendered and neighboring label batches.
   * @private
   */
  collectLabelBatches_(frameState, rendered) {
    const extent = frameState.extent;
    if (!extent) {
      return rendered;
    }
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    const tileGrid = source.getTileGridForProjection(
      frameState.viewState.projection,
    );
    const z = tileGrid.getZForResolution(
      frameState.viewState.resolution,
      source.zDirection,
    );
    bufferExtent(
      extent,
      frameState.viewState.resolution * VIEWPORT_PADDING,
      this.labelExtent_,
    );
    const range = tileGrid.getTileRangeForExtentAndZ(
      this.labelExtent_,
      z,
      this.labelTileRange_,
    );
    const batches = rendered.slice();
    const added = new Set(rendered);
    const sourceKey = source.getKey();
    for (let x = range.minX; x <= range.maxX; ++x) {
      for (let y = range.minY; y <= range.maxY; ++y) {
        const renderKey = getCacheKey(source, sourceKey, z, x, y);
        if (!this.renderTiles_.containsKey(renderKey)) {
          continue;
        }
        const cached = this.renderBatchesByKey_.get(renderKey);
        // Batches of loading tiles are rebuilt every frame and not cached.
        if (!cached || !this.tileCache_.containsKey(cached.key)) {
          continue;
        }
        const batch = this.reuseBatch_(cached);
        if (batch && !added.has(batch)) {
          batch.labelClipExtents = null;
          batch.labelClipFrame = frameState.index;
          added.add(batch);
          batches.push(batch);
        }
      }
    }
    return batches;
  }

  /**
   * Remember each tile's share of the declutter result.
   * @private
   */
  storeVisibility_() {
    const starts = this.labelView_.starts;
    const visibility = this.visibility_;
    if (!visibility) {
      return;
    }
    for (let source = 0; source < this.declutterBatches_.length; ++source) {
      const start = starts[source] ?? 0;
      const count = this.declutterBatches_[source].buffers.labels.length;
      this.declutterBatches_[source].labelVisibility = visibility.slice(
        start,
        start + count,
      );
    }
  }

  /**
   * Turn visibility changes into fades, and tell the tiles which opacities to
   * upload again.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {Array<boolean>|null} previousVisibility Visibility of the last
   * frame, if it may have changed.
   * @private
   */
  updateFades_(frameState, previousVisibility) {
    const now = frameState.time || 0;
    this.fades_.update(
      this.labelView_,
      /** @type {Array<boolean>} */ (this.visibility_),
      previousVisibility,
      now,
    );
    this.opacityBuckets_ = null;
    if (now < this.fades_.fadeUntil) {
      frameState.animate = true;
    }
  }

  /**
   * Give one tile the opacity indices that belong to it.
   * @param {LabelRenderer} labels Label renderer.
   * @param {number} batchIndex Index in the label view.
   * @private
   */
  applyOpacities_(labels, batchIndex) {
    const offset = this.labelView_.starts[batchIndex] ?? 0;
    const dirty = this.fades_.dirty;
    // A batch past the end of the view is not in the shared opacity array.
    // Reading the whole set preserves the previous upload for that batch.
    if (!dirty || batchIndex >= this.labelView_.starts.length) {
      labels.setOpacities(this.fades_.opacities, offset);
      return;
    }
    const local = this.opacityBucket_(batchIndex);
    if (local.length) {
      labels.setOpacities(this.fades_.opacities, offset, local);
    }
  }

  /**
   * Local indices of the dirty labels that fall in one tile.
   * @param {number} batchIndex Index in the label view.
   * @return {Array<number>} Indices.
   * @private
   */
  opacityBucket_(batchIndex) {
    if (!this.opacityBuckets_) {
      const sources = this.labelView_.sources;
      const starts = this.labelView_.starts;
      /** @type {Array<Array<number>>} */
      const buckets = new Array(sources.length);
      for (let i = 0; i < sources.length; ++i) {
        buckets[i] = [];
      }
      const dirty = this.fades_.dirty || [];
      for (let n = 0; n < dirty.length; ++n) {
        const index = dirty[n];
        let lo = 0;
        let hi = starts.length - 1;
        let batch = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if ((starts[mid] ?? 0) <= index) {
            batch = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (batch < 0 || batch >= sources.length) {
          continue;
        }
        const start = starts[batch] ?? 0;
        if (index < start + sources[batch].buffers.labels.length) {
          buckets[batch].push(index - start);
        }
      }
      this.opacityBuckets_ = buckets;
    }
    return this.opacityBuckets_[batchIndex] || [];
  }

  /**
   * Keep outgoing label buffers for one fade interval without drawing their
   * geometry buffers.
   * @param {Array<TileBatch>} batches Current batches.
   * @param {number} now Frame time.
   * @private
   */
  updateRetiredBatches_(batches, now) {
    const current = new Set(batches);
    for (const batch of this.renderedBatches_) {
      // The last frame's batches stay in order for hit detection, so batches
      // disposed since then are skipped here instead of being removed.
      if (
        batch.isDisposed() ||
        current.has(batch) ||
        !batch.labelIdentities ||
        this.retiredBatches_.some((entry) => entry.batch === batch)
      ) {
        continue;
      }
      this.retiredBatches_.push({
        batch,
        until: now + LABEL_FADE_DURATION,
      });
    }
    this.retiredBatches_ = this.retiredBatches_.filter(
      (entry) => !current.has(entry.batch) && entry.until > now,
    );
  }

  /**
   * @param {Map<string, TileBatch>} map Map that refers to batches.
   * @param {string} key Key.
   * @param {TileBatch} batch Batch.
   * @private
   */
  setBatchReference_(map, key, batch) {
    if (map.get(key) === batch) {
      return;
    }
    map.set(key, batch);
    batch.references.push({map, key});
  }

  /**
   * A disposed batch must not stay reachable, or it would keep its features,
   * and fading its labels would upload them again without releasing them.
   * @param {TileBatch} batch Disposed batch.
   * @private
   */
  handleBatchDispose_(batch) {
    for (const {map, key} of batch.references) {
      // The key may refer to a newer batch by now.
      if (map.get(key) === batch) {
        map.delete(key);
      }
    }
    batch.references.length = 0;
    this.retiredBatches_ = this.retiredBatches_.filter(
      (entry) => entry.batch !== batch,
    );
  }

  /**
   * @private
   */
  disposeUncachedBatches_() {
    for (const batch of this.uncachedBatches_) {
      batch.dispose();
    }
    this.uncachedBatches_.length = 0;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {boolean} The labels have to be placed again this frame.
   */
  wantsPlacement(frameState) {
    if (!this.helper || !this.uniforms_ || !this.cornerBuffer_) {
      return false;
    }
    this.updateLabelView_(this.declutterBatches_, frameState);
    const key = placementKey(this.labelVersion_, frameState);
    return this.placement_.shouldRun(key, frameState.time || 0, frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {import("../../layer/Layer.js").State} layerState Layer state.
   */
  renderDeclutter(frameState, layerState) {
    const helper = this.helper;
    const uniforms = this.uniforms_;
    if (!helper || !uniforms || !this.declutterGroup_ || !this.cornerBuffer_) {
      return;
    }
    const view = this.updateLabelView_(this.declutterBatches_, frameState);
    const previousVisibility = this.visibility_;
    const count = view.getCount();
    const now = frameState.time || 0;
    const key = placementKey(this.labelVersion_, frameState);
    const runPlacement = groupPlaces(frameState, this.declutterGroup_);
    if (runPlacement) {
      const start = performance.now();
      const screenLabels = view.toScreen(frameState);
      this.visibility_ = resolveDeclutter(
        screenLabels,
        frameState.size[0],
        frameState.size[1],
        getDeclutterOccupancy(frameState, this.declutterGroup_),
        this.declutterStickyIds_,
      );
      this.declutterStickyIds_ = collectStickyIds(
        screenLabels,
        this.visibility_,
      );
      this.storeVisibility_();
      const duration = performance.now() - start;
      this.placement_.commit(key, now, duration, frameState);
    } else if (this.placement_.isDeferred(key, now, frameState)) {
      // Keep rendering so the deferred pass happens once the budget allows.
      frameState.animate = true;
    }
    if (!runPlacement && this.visibility_ && this.declutterStickyIds_.size) {
      // A copy, so the fades see what changed.
      this.visibility_ = this.visibility_.slice();
      retainVisibleIdentities(
        this.visibility_,
        this.labelView_.identities,
        this.declutterStickyIds_,
        this.labelView_.worldOffsets,
      );
    }
    const previous = this.visibility_;
    if (!previous || previous.length !== count) {
      const visibility = new Array(count).fill(false);
      if (previous) {
        const carried = Math.min(count, previous.length);
        for (let i = 0; i < carried; ++i) {
          visibility[i] = previous[i];
        }
      }
      this.visibility_ = visibility;
    }
    this.updateFades_(frameState, previousVisibility);
  }

  /**
   * @param {import("../../extent.js").Extent} extent Extent.
   * @return {Array<import('../../Feature.js').FeatureLike>} Features.
   */
  getFeaturesInExtent(extent) {
    /** @type {Array<import('../../Feature.js').FeatureLike>} */
    const features = [];
    const source = /** @type {import("../../source/VectorTile.js").default} */ (
      this.getLayer().getRenderSource()
    );
    const tileGrid = source?.getTileGrid();
    if (!tileGrid) {
      return features;
    }
    const sourceProjection = source.getProjection();
    const projection = this.renderedProjection_;
    const reproject =
      sourceProjection &&
      projection &&
      !equivalent(sourceProjection, projection);
    /**
     * @param {import("../../extent.js").Extent} sourceExtent Extent in the source projection.
     * @return {boolean} The extents intersect in the view projection.
     */
    const inExtent = (sourceExtent) => {
      if (!reproject) {
        return intersects(extent, sourceExtent);
      }
      const clipped = clipExtentToProjection(
        sourceExtent,
        sourceProjection,
        true,
      );
      return (
        !!clipped &&
        intersects(
          extent,
          transformExtent(clipped, sourceProjection, projection, 8),
        )
      );
    };
    /** @type {Object<string, true>} */
    const visitedSourceTiles = {};
    this.renderTiles_.forEach((tile) => {
      if (
        tile.tileCoord[0] !== this.restyleZ_ ||
        tile.getState() !== TileState.LOADED
      ) {
        return;
      }
      for (const sourceTile of tile.getSourceTiles()) {
        const key = sourceTile.getKey();
        if (key in visitedSourceTiles) {
          continue;
        }
        visitedSourceTiles[key] = true;
        if (!inExtent(tileGrid.getTileCoordExtent(sourceTile.tileCoord))) {
          continue;
        }
        for (const candidate of sourceTile.getFeatures() ?? []) {
          const geometry = candidate.getGeometry();
          if (geometry && inExtent(geometry.getExtent())) {
            features.push(candidate);
          }
        }
      }
    });
    return features;
  }

  /**
   * Requests a frame for a finished batch. Unlike other `layer.changed()`
   * calls, this one does not discard the batches.
   * @private
   */
  redraw_() {
    const layer = this.getLayer();
    const upToDate = this.renderedLayerRevision_ === layer.getRevision();
    layer.changed();
    if (upToDate) {
      this.renderedLayerRevision_ = layer.getRevision();
    }
  }

  /**
   * @override
   */
  removeHelper() {
    this.uniforms_?.dispose();
    this.uniforms_ = null;
    this.cornerBuffer_?.destroy();
    this.cornerBuffer_ = null;
    this.imageAtlas_.clear();
    this.atlas_.clear();
    super.removeHelper();
  }

  /**
   * Releases the tiles, batches and labels. The atlases are kept for the
   * rebuilt batches, and released with the helper.
   * @override
   */
  clearCache() {
    // Builds still running on a worker are dropped when they finish.
    ++this.batchGeneration_;
    this.disposeUncachedBatches_();
    this.declutterBatches_ = [];
    this.renderTiles_.clear();
    this.tileCache_.clear();
    this.renderBatchesByKey_.clear();
    this.styleCaches_.clear();
    this.pendingBuilds_.clear();
    this.tileWarps_.clear();
    this.paintCache_ = {};
    this.renderedBatches_ = [];
    this.labelKey_ = '';
    this.placement_.reset();
    this.updateReady();
  }

  /**
   * Compiles the layer's new style. The layer revision changes with it, so the
   * next frame rebuilds the buffers.
   * @override
   */
  handleStyleChange() {
    const layer =
      /** @type {import("../../layer/BaseVector.js").default<*, *, *>} */ (
        this.getLayer()
      );
    this.styleFunction_ = compileStyle(
      layer.getStyle() ?? undefined,
      this.variables_,
    );
    const declutterGroup = layer.getDeclutter();
    if (declutterGroup !== this.declutterGroup_) {
      this.declutterGroup_ = declutterGroup;
      this.placement_.reset();
      this.labelKey_ = '';
    }
  }

  /**
   * Rebuild labels after a font has loaded, so they no longer use glyphs and
   * metrics of a fallback font. A layer that has not drawn the font keeps its
   * batches.
   * @param {string} [fontKey] Key of the font that has loaded.
   * @override
   */
  handleFontsChanged(fontKey) {
    if (fontKey && !this.atlas_.usesFont(fontKey)) {
      // Other layers may have measured text with a fallback font.
      clearWidthCaches();
      return;
    }
    startFontAtlasOver(this.atlas_, this.getLayer());
  }

  /**
   * @override
   */
}

export default WebGPUVectorTileLayerRenderer;
