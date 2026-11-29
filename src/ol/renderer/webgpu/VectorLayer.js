/**
 * @module ol/renderer/webgpu/VectorLayer
 */
import {
  buffer,
  containsExtent,
  createEmpty,
  getHeight,
  getWidth,
} from '../../extent.js';
import {
  get as getProjection,
  getTransform,
  getUserProjection,
  toUserExtent,
  toUserResolution,
} from '../../proj.js';
import {
  combineVectorBuffers,
  VectorRequestBuilder,
} from '../../render/webgpu/buffers.js';
import {
  collectStickyIds,
  getDeclutterOccupancy,
  groupPlaces,
  joinDeclutterGroup,
  resolveDeclutter,
} from '../../render/webgpu/declutter.js';
import {buildGeometryBuffers} from '../../render/webgpu/geometryBuffers.js';
import {clearWidthCaches} from '../../render/webgpu/glyphLayout.js';
import {LabelFade, writeGpuTransition} from '../../render/webgpu/labelFade.js';
import {LOCAL_EXTENT} from '../../render/webgpu/localGrid.js';
import {PlacementScheduler} from '../../render/webgpu/placement.js';
import {compileStyle} from '../../render/webgpu/style.js';
import {SYMBOL_IDENTITY_MATCH_PIXELS} from '../../render/webgpu/symbolIdentity.js';
import {buildWarpGrid, warpGridKey} from '../../render/webgpu/warpGrid.js';
import {getWorkerPool} from '../../render/webgpu/workerPool.js';
import {getUid} from '../../util.js';
import ViewHint from '../../ViewHint.js';
import FontAtlas from '../../webgpu/FontAtlas.js';
import ImageAtlas from '../../webgpu/ImageAtlas.js';
import {
  clipExtentToProjection,
  estimateSourceExtent,
  needsReprojection,
  poleInView,
  sourceResolutionForView,
  viewCoordinateToSource,
} from '../../webgpu/reproj.js';
import {getSquaredTolerance as getSquaredRenderTolerance} from '../vector.js';
import {commandsToHit, HIT_MODE_FEATURE, queryHits} from './hitQuery.js';
import {hitFeatures} from './hitTest.js';
import LabelRenderer from './LabelRenderer.js';
import LabelView from './LabelView.js';
import WebGPULayerRenderer from './Layer.js';
import {
  atlasPages,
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

/**
 * @typedef {Object} Options
 * @property {import("../../style/flat.js").FlatStyleLike|import("../../style/Style.js").StyleLike} [style] Style.
 * @property {import("../../style/flat.js").StyleVariables} [variables] Variables.
 * @property {boolean} [disableHitDetection=false] Disable hit detection.
 * @property {boolean|string|number} [declutter=false] Declutter group.
 */

/**
 * What a rebuild is for.
 * @typedef {Object} RebuildTarget
 * @property {import("../../source/Vector.js").default} source Source.
 * @property {number} sourceRevision Source revision.
 * @property {number} layerRevision Layer revision.
 * @property {import("../../proj/Projection.js").default} projection View projection.
 * @property {number} pixelRatio Pixel ratio.
 * @property {import("../../render.js").OrderFunction|null|undefined} renderOrder Render order.
 * @property {string} variablesKey Style variables key.
 * @property {import("../../extent.js").Extent} buildExtent Build extent.
 * @property {string} poles Poles in view, as `polesInView()` reports them.
 * @property {number} resolution Resolution.
 * @property {WarpSetup|null} warp Warp setup.
 */

/**
 * A rebuild whose features are processed over several frames, and what it is
 * built for.
 * @typedef {import("./vectorUtil.js").PendingBuild & RebuildTarget} PendingRebuild
 */

/**
 * @param {import("../../style/flat.js").StyleVariables} variables Variables.
 * @return {string} Cache key.
 */
function variablesKey(variables) {
  let key = '';
  for (const name in variables) {
    key += name + ':' + String(variables[name]) + ';';
  }
  return key;
}

/**
 * Pixel buffer around the view used when loading and querying features.
 * Matches {@link module:ol/layer/BaseVector} default `renderBuffer`.
 */
const RENDER_BUFFER = 100;

/**
 * Extra headroom around the view, as a fraction of the larger view dimension,
 * included when buffers are built. Panning and zooming within the result needs
 * no rebuild.
 */
const BUILD_HEADROOM = 0.25;

/**
 * The extent that buffers are built for: the view plus headroom, so small view
 * changes stay inside it.
 *
 * @param {import("../../extent.js").Extent} viewExtent View extent.
 * @param {number} resolution View resolution.
 * @return {import("../../extent.js").Extent} Build extent.
 */
function getBuildExtent(viewExtent, resolution) {
  const size = Math.max(getWidth(viewExtent), getHeight(viewExtent));
  return buffer(viewExtent, RENDER_BUFFER * resolution + size * BUILD_HEADROOM);
}

/**
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @return {boolean} The view is neither animating nor being interacted with.
 */
function viewNotMoving(frameState) {
  return (
    !frameState.viewHints[ViewHint.ANIMATING] &&
    !frameState.viewHints[ViewHint.INTERACTING]
  );
}

/**
 * Whether a rebuild may start in this frame. While the view moves, only when
 * the layer asks for it with `updateWhileAnimating` or `updateWhileInteracting`.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {import("../../layer/BaseVector.js").default<*, *, *>} layer Layer.
 * @return {boolean} A rebuild may start.
 */
function mayStartBuild(frameState, layer) {
  const hints = frameState.viewHints;
  return (
    (!hints[ViewHint.ANIMATING] || layer.getUpdateWhileAnimating()) &&
    (!hints[ViewHint.INTERACTING] || layer.getUpdateWhileInteracting())
  );
}

/**
 * Keep geometries in a fixed feature CRS so a view CRS change does not mutate
 * coordinates. Matches the webgl-reproj VectorLayer approach.
 *
 * @param {import("../../source/Vector.js").default} source Source.
 * @param {import("../../Map.js").FrameState} frameState Frame.
 */
function ensureFeatureProjection(source, frameState) {
  if (source.getProjection()) {
    return;
  }
  const format = /** @type {any} */ (source).getFormat?.();
  const dataProjection = format?.dataProjection
    ? getProjection(format.dataProjection)
    : null;
  if (dataProjection) {
    source.setProjection(dataProjection);
  }
}

/**
 * Ask the vector source to load features for the current view (URL / bbox
 * strategies). When the view CRS differs from the source, the query is in the
 * source CRS.
 *
 * @param {import("../../source/Vector.js").default} source Source.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {import("../../extent.js").Extent} buffered Extent to load for.
 * @return {import("../../extent.js").Extent|null} Query extent in the source's projection.
 */
function loadSourceFeatures(source, frameState, buffered) {
  if (typeof source.loadFeatures !== 'function') {
    return null;
  }
  const viewState = frameState.viewState;
  const sourceProj = source.getProjection();
  const viewProj = viewState.projection;
  let queryExtent = buffered;
  let queryResolution = viewState.resolution;
  let queryProj = viewProj;
  if (needsReprojection(source, viewProj) && sourceProj) {
    const sourceExtent = estimateSourceExtent(buffered, sourceProj, viewProj);
    if (sourceExtent) {
      queryExtent = sourceExtent;
      queryResolution = sourceResolutionForView(
        sourceProj,
        viewProj,
        viewState.center,
        viewState.resolution,
        buffered,
      );
      queryProj = sourceProj;
    }
  }
  const userProjection = getUserProjection();
  if (userProjection) {
    const userExtent = toUserExtent(queryExtent, queryProj);
    source.loadFeatures(
      userExtent,
      toUserResolution(queryResolution, queryProj),
      userProjection,
    );
    return userExtent;
  }
  source.loadFeatures(queryExtent, queryResolution, queryProj);
  return queryExtent;
}

/**
 * How much wider than the view's own the source extent may grow before the
 * padding is dropped.
 * @type {number}
 */
const SOURCE_GROWTH_LIMIT = 2;

/**
 * The extent to build geometry for.
 *
 * Building for more than the view shows lets panning reuse the geometry, but
 * the padding is measured on screen and paid for in the source projection.
 * Near a pole those are wildly different: a quarter of a view further south
 * reaches the latitudes where every meridian converges, and the source extent
 * grows from a fraction of the world to most of it. Geometry is quantised
 * across whatever that extent turns out to be, so paying for the padding costs
 * the precision the fill is drawn with. Where it does, the view alone is built
 * for and panning rebuilds.
 *
 * @param {import("../../source/Vector.js").default} source Source.
 * @param {import("../../Map.js").FrameState} frameState Frame.
 * @param {import("../../extent.js").Extent} onScreen Extent the view shows.
 * @return {import("../../extent.js").Extent} Extent to build for.
 */
function chooseBuildExtent(source, frameState, onScreen) {
  const padded = getBuildExtent(onScreen, frameState.viewState.resolution);
  const sourceProj = source.getProjection();
  const viewProj = frameState.viewState.projection;
  if (!needsReprojection(source, viewProj) || !sourceProj) {
    return padded;
  }
  const forPadded = estimateSourceExtent(
    padded,
    sourceProj,
    viewProj,
    undefined,
    onScreen,
  );
  const forScreen = estimateSourceExtent(
    onScreen,
    sourceProj,
    viewProj,
    undefined,
    onScreen,
  );
  if (!forPadded || !forScreen) {
    return padded;
  }
  return getWidth(forPadded) > getWidth(forScreen) * SOURCE_GROWTH_LIMIT
    ? onScreen
    : padded;
}

/**
 * Which poles a view shows, as a key to compare frames by.
 *
 * @param {import("../../extent.js").Extent} extent View extent.
 * @param {import("../../proj/Projection.js").default} viewProj View projection.
 * @return {string} Empty when neither pole is on screen.
 */
function polesInView(extent, viewProj) {
  return [90, -90]
    .filter((latitude) => poleInView(latitude, extent, viewProj))
    .join(',');
}

/**
 * The features to build for an extent, each one once.
 *
 * A source that wraps answers an extent reaching past the edge of the world by
 * querying its index once per world the extent covers, so a feature wide enough
 * to appear in two of them comes back twice. Building it twice draws it twice,
 * which is invisible under an opaque style and doubles the alpha under a
 * translucent one.
 *
 * @param {import("../../source/Vector.js").default} source Source.
 * @param {import("../../extent.js").Extent} extent Extent to query.
 * @param {import("../../proj/Projection.js").default} projection Feature projection.
 * @return {Array<import("../../Feature.js").default>} Features.
 */
export function featuresForExtent(source, extent, projection) {
  if (!source.getFeaturesInExtent) {
    return source.getFeatures();
  }
  // slice(), because a source with wrapX shifts the extent in place.
  const features = source.getFeaturesInExtent(extent.slice(), projection);
  return features.length > 1 ? Array.from(new Set(features)) : features;
}

/**
 * How geometry should be tessellated, and how it will be warped afterwards.
 *
 * Geometry is built in the source projection and subdivided finely enough that
 * the GPU warp can bend it; the projection itself never runs per vertex here.
 *
 * @param {import("../../source/Vector.js").default} source Source.
 * @param {import("../../Map.js").FrameState} frameState Frame.
 * @param {import("../../extent.js").Extent} viewExtent Extent geometry is built for.
 * @param {import("../../extent.js").Extent} onScreen Extent the view actually shows.
 * @return {{tessellate: import("../../render/webgpu/tessellate.js").TessellateOptions, warp: WarpSetup|null}|null} Plan.
 */
function getBuildPlan(source, frameState, viewExtent, onScreen) {
  const viewState = frameState.viewState;
  const viewProj = viewState.projection;
  const sourceProj = source.getProjection();
  const transformFn =
    needsReprojection(source, viewProj) && sourceProj
      ? getTransform(sourceProj, viewProj)
      : null;

  if (!transformFn || !sourceProj) {
    // Source and view agree, so the clip extent doubles as the local grid.
    const viewWorld = viewProj.getExtent();
    const worldWidth =
      source.getWrapX() && viewProj.canWrapX() && viewWorld
        ? getWidth(viewWorld)
        : 0;
    return {tessellate: {clipExtent: viewExtent, worldWidth}, warp: null};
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
    viewState.center,
    viewState.resolution,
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

/**
 * @typedef {Object} WarpSetup
 * @property {import("../../extent.js").Extent} extent Source extent the grid covers.
 * @property {import("../../proj/Projection.js").default} sourceProj Source projection.
 * @property {import("../../proj/Projection.js").default} targetProj Target projection.
 * @property {number} maxEdge Target distance treated as a projection cut.
 * @property {function(import("../../coordinate.js").Coordinate): (import("../../coordinate.js").Coordinate|null)} projectToTarget Source to target.
 */

/**
 * A label that was shown or still fades out when a new label set arrives.
 * @typedef {Object} Survivor
 * @property {number} id Identity.
 * @property {string|undefined} key Content key.
 * @property {number} x World x, including the world offset.
 * @property {number} y World y.
 * @property {number} priority Priority.
 * @property {number} sequence Render sequence.
 */

/**
 * @typedef {Object} DeclutterCandidates
 * @property {Uint8Array} mask Set for the candidates, by label index.
 * @property {Array<number>} indices Label indices of the candidates.
 * @property {Array<import("../../render/webgpu/declutter.js").Label>|null} boxes
 * Their screen boxes, once projected.
 */

/**
 * @classdesc
 * WebGPU vector renderer with decluttering for text and symbols.
 * @extends {WebGPULayerRenderer<import("../../layer/Layer.js").default>}
 */
class WebGPUVectorLayerRenderer extends WebGPULayerRenderer {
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
     * @type {import("../../style/flat.js").StyleVariables}
     */
    this.variables_ = options.variables || {};

    /**
     * @private
     * @type {string}
     */
    this.renderedVariablesKey_ = '';

    /**
     * Layer revision the buffers were built for, so `layer.changed()` rebuilds
     * them, e.g. for a style function that depends on external state.
     * @private
     * @type {number}
     */
    this.renderedLayerRevision_ = -1;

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

    /**
     * @private
     * @type {boolean}
     */
    this.imageChangeScheduled_ = false;

    /**
     * @private
     * @type {import("../../render/webgpu/buffers.js").VectorBuffers|null}
     */
    this.buffers_ = null;

    /**
     * @private
     * @type {VectorGpuBuffers|null}
     */
    this.gpu_ = null;

    /**
     * Resolution the styles were evaluated at.
     * @private
     * @type {number}
     */
    this.renderedResolution_ = NaN;

    /**
     * Image atlas generation the icons and pattern fills of `buffers_` refer to.
     * @private
     * @type {number}
     */
    this.imageAtlasGeneration_ = -1;

    /**
     * Font atlas generation the glyphs of `buffers_` refer to.
     * @private
     * @type {number}
     */
    this.fontAtlasGeneration_ = -1;

    /**
     * Incremented per rebuild so a worker result that arrives after a newer
     * rebuild started can be dropped.
     * @private
     * @type {number}
     */
    this.buildGeneration_ = 0;

    /**
     * Incremented when a new label set is installed, not when a rebuild is
     * merely scheduled. `buildGeneration_` moves first, while the previous
     * labels are still on screen; keying placement off that makes the pass
     * look up to date once the worker result arrives and the view has stopped.
     * @private
     * @type {number}
     */
    this.labelVersion_ = 0;

    /**
     * The next new identity.
     * @private
     * @type {number}
     */
    this.nextIdentity_ = 1;

    /**
     * Identities fading out, with the time their fade ends.
     * @private
     * @type {Map<number, number>}
     */
    this.fadingOut_ = new Map();

    /**
     * Without a declutter group, the label version written at full opacity.
     * @private
     * @type {number}
     */
    this.opaqueLabelVersion_ = -1;

    /**
     * With a declutter group, the label version whose fades are set up. Later
     * placements of the same labels only update the labels that changed.
     * @private
     * @type {number}
     */
    this.fadeLabelVersion_ = -1;

    /**
     * Time the last fade started ends.
     * @private
     * @type {number}
     */
    this.fadeUntil_ = 0;

    /**
     * Label indices by identity, for the label version whose fades are set up.
     * @private
     * @type {Map<number, Array<number>>}
     */
    this.indicesByIdentity_ = new Map();

    /**
     * @private
     * @type {boolean}
     */
    this.buildPending_ = false;

    /**
     * A rebuild that has not processed all its features yet. The buffers on
     * hand stay on screen until it is done.
     * @private
     * @type {PendingRebuild|null}
     */
    this.pendingBuild_ = null;

    /**
     * Resolution the buffers on screen were built for. While a worker
     * tessellates a rebuild, `renderedResolution_` is already that rebuild's.
     * @private
     * @type {number}
     */
    this.buffersResolution_ = NaN;

    /**
     * How the next batch should be warped, if at all.
     * @private
     * @type {WarpSetup|null}
     */
    this.pendingWarp_ = null;

    /**
     * @private
     * @type {import("../../render/webgpu/warpGrid.js").WarpGrid|null}
     */
    this.warpGrid_ = null;

    /**
     * @private
     * @type {string}
     */
    this.warpKey_ = '';

    /**
     * @private
     * @type {string}
     */
    this.renderedPoles_ = '';

    /**
     * Source the buffers were built from, so `layer.setSource()` rebuilds them.
     * @private
     * @type {import("../../source/Vector.js").default|null}
     */
    this.renderedSource_ = null;

    /**
     * @private
     * @type {number}
     */
    this.sourceRevision_ = -1;

    /**
     * @private
     * @type {import("../../extent.js").Extent}
     */
    this.renderedExtent_ = createEmpty();

    /**
     * @private
     * @type {import("../../proj/Projection.js").default|null}
     */
    this.renderedProjection_ = null;

    /**
     * @private
     * @type {number}
     */
    this.renderedPixelRatio_ = 0;

    /**
     * @private
     * @type {import("../../render.js").OrderFunction|null|undefined}
     */
    this.renderedRenderOrder_ = undefined;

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
     * Queries made after the buffers were replaced and before the frame that
     * uploads them. Each one runs once that frame has painted.
     * @private
     * @type {Array<{run: function(): void, cancel: function(): void}>}
     */
    this.queriesAwaitingPaint_ = [];

    /**
     * Scratch for the batch uniform write.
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
     * @type {LabelFade}
     */
    this.labelFade_ = new LabelFade();

    /**
     * @private
     * @type {LabelRenderer}
     */
    this.labels_ = new LabelRenderer();

    /**
     * @private
     * @type {LabelView}
     */
    this.labelView_ = new LabelView();

    /**
     * Projects the labels for the declutter pass at the candidates resolution.
     * @private
     * @type {LabelView}
     */
    this.candidateView_ = new LabelView();

    /**
     * Label version and resolution level of the declutter candidates.
     * @private
     * @type {string}
     */
    this.candidatesKey_ = '';

    /**
     * Labels that survive decluttering at the next power of two resolution.
     * @private
     * @type {DeclutterCandidates|null}
     */
    this.candidates_ = null;

    /**
     * @private
     * @type {import("../../render/webgpu/buffers.js").VectorBuffers|null}
     */
    this.labelBuffers_ = null;

    /**
     * Buffers whose label install a rebuild already waited for.
     * @private
     * @type {import("../../render/webgpu/buffers.js").VectorBuffers|null}
     */
    this.deferredForBuffers_ = null;

    /**
     * @private
     * @type {Float32Array}
     */
    this.opacities_ = new Float32Array(0);

    /**
     * Labels whose transition was rewritten by the last opacity update.
     * Null means that update rewrote every label.
     * @private
     * @type {Array<number>|null}
     */
    this.dirtyOpacityIndices_ = null;

    /**
     * @private
     * @type {PlacementScheduler}
     */
    this.placement_ = new PlacementScheduler();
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
    this.gpu_?.dispose();
    this.gpu_ = null;
    this.labels_.clear();
    this.labelBuffers_ = null;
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
      this.buildPending_ ||
      !!this.pendingBuild_ ||
      this.imageChangeScheduled_ ||
      Object.keys(this.loadingImages_).length > 0
    );
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Ready.
   * @override
   */
  prepareFrameInternal(frameState) {
    if (
      hasUnusedAtlasPages(this.atlas_, frameState, () =>
        this.buffers_ ? [atlasPages(this.buffers_.glyphs)] : [],
      )
    ) {
      startFontAtlasOver(this.atlas_, this.getLayer());
    }
    if (
      shouldStartImageAtlasOver(this.imageAtlas_, frameState, () =>
        this.buffers_ ? [this.buffers_.imageEntries] : [],
      )
    ) {
      startImageAtlasOver(this.imageAtlas_, this.getLayer());
    }
    this.releaseAtlases_();
    const source =
      /** @type {import("../../source/Vector.js").default|null} */ (
        this.getLayer().getSource()
      );
    if (!source) {
      return false;
    }
    ensureFeatureProjection(source, frameState);
    const extent = frameState.extent;
    if (extent) {
      loadSourceFeatures(
        source,
        frameState,
        getBuildExtent(extent, frameState.viewState.resolution),
      );
    }
    return true;
  }

  /**
   * @private
   */
  releaseBuffers_() {
    this.buffers_ = null;
    this.deferredForBuffers_ = null;
    this.gpu_?.dispose();
    this.gpu_ = null;
  }

  /**
   * Whether the geometry on hand no longer matches what should be drawn. The
   * view extent only counts when it leaves the extent buffers were built for,
   * so panning reuses the same buffers. Any resolution change counts, because
   * styles are evaluated at a resolution; the caller only rebuilds for it once
   * the view has settled.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {boolean} Buffers should be rebuilt.
   * @private
   */
  needsRebuild_(frameState) {
    if (!this.buffers_ || this.sourceChanged_()) {
      return true;
    }
    const viewState = frameState.viewState;
    if (
      this.renderedProjection_ !== viewState.projection ||
      this.renderedPixelRatio_ !== frameState.pixelRatio ||
      this.renderedRenderOrder_ !== this.renderOrder_() ||
      this.renderedVariablesKey_ !== variablesKey(this.variables_) ||
      this.renderedLayerRevision_ !== this.getLayer().getRevision() ||
      this.renderedResolution_ !== viewState.resolution
    ) {
      return true;
    }
    const extent = frameState.extent;
    if (!extent || !containsExtent(this.renderedExtent_, extent)) {
      return true;
    }
    return this.renderedPoles_ !== polesInView(extent, viewState.projection);
  }

  /**
   * Whether the source, or its features, differ from those the buffers were
   * built from. Unlike other changes, this rebuilds while the view moves, so
   * edits show up without waiting for the interaction to end.
   * @return {boolean} The source changed.
   * @private
   */
  sourceChanged_() {
    const source = this.getLayer().getSource();
    return (
      source !== this.renderedSource_ ||
      (!!source && source.getRevision() !== this.sourceRevision_)
    );
  }

  /**
   * Whether the buffers sample an atlas whose texture is gone. A restart keeps
   * the previous texture, and those buffers stay on screen while a worker
   * builds the replacement. A new device destroys the texture, so the buffers
   * have to be built again before anything is drawn.
   * @return {boolean} The buffers refer to texels that no longer exist.
   * @private
   */
  atlasesStale_() {
    const buffers = this.buffers_;
    if (!buffers) {
      return false;
    }
    return (
      (buffers.imageEntries.length > 0 &&
        this.imageAtlasGeneration_ !== this.imageAtlas_.getGeneration() &&
        !this.imageAtlas_.hasGeneration(this.imageAtlasGeneration_)) ||
      (buffers.glyphs.length > 0 &&
        this.fontAtlasGeneration_ !== this.atlas_.getGeneration() &&
        !this.atlas_.hasGeneration(this.fontAtlasGeneration_))
    );
  }

  /**
   * Drop atlas textures no current buffers sample.
   * @private
   */
  releaseAtlases_() {
    this.atlas_.releaseUnused(
      new Set([this.atlas_.getGeneration(), this.fontAtlasGeneration_]),
    );
    this.imageAtlas_.releaseUnused(
      new Set([this.imageAtlas_.getGeneration(), this.imageAtlasGeneration_]),
    );
  }

  /**
   * The sampled projection for a warp setup, built once and reused. Sampling
   * is the only proj4 work left in the vector path, and it happens per grid
   * rather than per vertex.
   *
   * @param {WarpSetup} setup Warp setup.
   * @return {import("../../render/webgpu/warpGrid.js").WarpGrid} Grid.
   * @private
   */
  warpGridFor_(setup) {
    const key = warpGridKey(
      null,
      setup.extent,
      setup.sourceProj,
      setup.targetProj,
    );
    if (key !== this.warpKey_ || !this.warpGrid_) {
      this.warpGrid_ = buildWarpGrid(
        setup.extent,
        setup.projectToTarget,
        setup.maxEdge,
      );
      this.warpKey_ = key;
    }
    return this.warpGrid_;
  }

  /**
   * Rebuild when an image style or pattern fill becomes available.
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
        if (this.disposed || this.imageChangeScheduled_) {
          return;
        }
        // Still pending until the frame that rebuilds with the image.
        this.imageChangeScheduled_ = true;
        requestAnimationFrame(() => {
          this.imageChangeScheduled_ = false;
          this.updateReady();
          if (!this.disposed) {
            this.getLayer().changed();
          }
        });
      });
    }
  }

  /**
   * Start a rebuild for the current frame, or continue the one in progress,
   * and install its buffers once all features are processed.
   *
   * A rebuild that replaces buffers on screen processes its features within a
   * per-frame allowance and continues in the following frames, while the
   * previous buffers are drawn. It keeps going while only the view changes, so
   * a view that changes every frame still gets new buffers; the next rebuild
   * then catches up with the view.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {boolean} [sync] Build on this thread, so the result is drawn in
   * this frame, and drop a build that is still on a worker.
   * @private
   */
  rebuildBuffers_(frameState, sync = false) {
    if (
      this.pendingBuild_ &&
      (sync || !this.pendingBuildCurrent_(frameState))
    ) {
      this.setPendingBuild_(null);
    }
    const buffers = this.buffers_;
    if (
      !sync &&
      this.declutterGroup_ &&
      buffers &&
      buffers !== this.labelBuffers_ &&
      buffers !== this.deferredForBuffers_
    ) {
      // Matching the identities of the new labels takes this frame.
      this.deferredForBuffers_ = buffers;
      frameState.animate = true;
      return;
    }
    const pendingBuild = this.pendingBuild_ || this.startBuild_(frameState);
    if (!pendingBuild) {
      return;
    }
    const deadline =
      sync || !this.buffers_
        ? Infinity
        : performance.now() +
          (viewNotMoving(frameState)
            ? BUILD_BUDGET_STILL
            : BUILD_BUDGET_MOVING);
    if (!pendingBuild.builder.run(deadline)) {
      this.setPendingBuild_(pendingBuild);
      frameState.animate = true;
      return;
    }
    this.setPendingBuild_(null);
    if (
      pendingBuild.fontAtlasGeneration !== this.atlas_.getGeneration() ||
      pendingBuild.imageAtlasGeneration !== this.imageAtlas_.getGeneration()
    ) {
      // An atlas started over while the features were processed. Start again,
      // so the buffers do not mix glyphs and images of two generations.
      frameState.animate = true;
      return;
    }
    this.finishBuild_(pendingBuild, sync);
  }

  /**
   * @param {PendingRebuild|null} pendingBuild Rebuild in progress, or null.
   * @private
   */
  setPendingBuild_(pendingBuild) {
    if (this.pendingBuild_ === pendingBuild) {
      return;
    }
    this.pendingBuild_ = pendingBuild;
    this.updateReady();
  }

  /**
   * Whether the view jumped back closer to the resolution of the buffers on
   * screen than to the one a rebuild is for. Such a rebuild is not worth
   * finishing: installing its labels would cost a frame for a result that is
   * replaced right away.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {number} resolution Resolution of the rebuild.
   * @return {boolean} The view left the rebuild behind.
   * @private
   */
  viewLeftBuild_(frameState, resolution) {
    const current = frameState.viewState.resolution;
    return (
      Math.abs(Math.log(current / resolution)) >
      Math.abs(Math.log(current / this.buffersResolution_))
    );
  }

  /**
   * Whether the rebuild in progress is still worth finishing. It is not when
   * anything but the view changed, or when the view left it behind.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {boolean} The rebuild can continue.
   * @private
   */
  pendingBuildCurrent_(frameState) {
    const pendingBuild = /** @type {PendingRebuild} */ (this.pendingBuild_);
    const source = pendingBuild.source;
    return (
      !this.viewLeftBuild_(frameState, pendingBuild.resolution) &&
      source === this.getLayer().getSource() &&
      pendingBuild.sourceRevision === source.getRevision() &&
      pendingBuild.layerRevision === this.getLayer().getRevision() &&
      pendingBuild.projection === frameState.viewState.projection &&
      pendingBuild.pixelRatio === frameState.pixelRatio &&
      pendingBuild.renderOrder === this.renderOrder_() &&
      pendingBuild.variablesKey === variablesKey(this.variables_)
    );
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {PendingRebuild|null} New rebuild, or null if there is nothing to build.
   * @private
   */
  startBuild_(frameState) {
    const layer = this.getLayer();
    const source = /** @type {import("../../source/Vector.js").default} */ (
      layer.getSource()
    );
    if (!source) {
      return null;
    }
    const extent = frameState.extent;
    if (!extent) {
      return null;
    }
    const resolution = frameState.viewState.resolution;
    const buildExtent = chooseBuildExtent(source, frameState, extent);
    ensureFeatureProjection(source, frameState);
    const queryExtent = loadSourceFeatures(source, frameState, buildExtent);
    const features = featuresForExtent(
      source,
      queryExtent || buildExtent,
      source.getProjection() || frameState.viewState.projection,
    );
    const plan = getBuildPlan(source, frameState, buildExtent, extent);
    if (!plan) {
      return null;
    }
    return {
      builder: new VectorRequestBuilder(
        features,
        this.styleFunction_,
        resolution,
        this.atlas_,
        // Anchors still need real coordinates, so labels are projected here; it
        // is a handful of points, not a vertex-by-vertex cost.
        plan.warp
          ? {
              ...plan.tessellate,
              projectAnchorsToTarget: plan.warp.projectToTarget,
              warpGrid: this.warpGridFor_(plan.warp),
              warpExtent: plan.warp.extent,
              maxTargetError: frameState.viewState.resolution,
            }
          : {
              ...plan.tessellate,
              squaredTolerance: getSquaredRenderTolerance(
                resolution,
                frameState.pixelRatio,
              ),
            },
        frameState.pixelRatio,
        frameState.viewState.zoom,
        this.renderOrder_(),
        this.imageAtlas_,
      ),
      fontAtlasGeneration: this.atlas_.getGeneration(),
      imageAtlasGeneration: this.imageAtlas_.getGeneration(),
      source,
      // Loading features can change the revision, so read it afterwards.
      sourceRevision: source.getRevision(),
      layerRevision: layer.getRevision(),
      projection: frameState.viewState.projection,
      pixelRatio: frameState.pixelRatio,
      renderOrder: this.renderOrder_(),
      variablesKey: variablesKey(this.variables_),
      buildExtent,
      poles: polesInView(extent, frameState.viewState.projection),
      resolution,
      warp: plan.warp,
    };
  }

  /**
   * Tessellate a rebuild whose features are processed, on a worker unless
   * `sync`, and install its buffers.
   * @param {PendingRebuild} pendingBuild Rebuild.
   * @param {boolean} sync Build on this thread.
   * @private
   */
  finishBuild_(pendingBuild, sync) {
    const {request, labelData} = pendingBuild.builder.finish();
    const {fontAtlasGeneration, imageAtlasGeneration} = pendingBuild;
    this.watchImages_(labelData.pendingImageStyles);
    this.pendingWarp_ = pendingBuild.warp;

    const pending = sync ? null : getWorkerPool().build(request);
    if (pending) {
      // Keep drawing what is on hand until the worker answers.
      const generation = ++this.buildGeneration_;
      this.buildPending_ = true;
      this.updateReady();
      pending.then(
        (geometry) => {
          if (generation !== this.buildGeneration_) {
            return;
          }
          this.buildPending_ = false;
          this.updateReady();
          if (this.disposed) {
            return;
          }
          this.releaseBuffers_();
          this.buffers_ = combineVectorBuffers(geometry, labelData);
          this.buffersResolution_ = pendingBuild.resolution;
          this.imageAtlasGeneration_ = imageAtlasGeneration;
          this.fontAtlasGeneration_ = fontAtlasGeneration;
          // Request a frame without counting it as a style change, which
          // would rebuild the buffers again.
          const layer = this.getLayer();
          const upToDate = this.renderedLayerRevision_ === layer.getRevision();
          layer.changed();
          if (upToDate) {
            this.renderedLayerRevision_ = layer.getRevision();
          }
        },
        () => {
          if (generation !== this.buildGeneration_) {
            return;
          }
          this.buildPending_ = false;
          this.updateReady();
          if (this.disposed) {
            return;
          }
          // The request's arrays went to the failed worker. Changing the
          // layer revision makes the next frame build everything again.
          this.getLayer().changed();
        },
      );
    } else {
      ++this.buildGeneration_;
      if (this.buildPending_) {
        this.buildPending_ = false;
        this.updateReady();
      }
      this.releaseBuffers_();
      this.buffers_ = combineVectorBuffers(
        buildGeometryBuffers(request),
        labelData,
      );
      this.buffersResolution_ = pendingBuild.resolution;
      this.imageAtlasGeneration_ = imageAtlasGeneration;
      this.fontAtlasGeneration_ = fontAtlasGeneration;
    }
    this.renderedSource_ = pendingBuild.source;
    this.sourceRevision_ = pendingBuild.sourceRevision;
    this.renderedExtent_ = pendingBuild.buildExtent;
    this.renderedPoles_ = pendingBuild.poles;
    this.renderedResolution_ = pendingBuild.resolution;
    this.renderedProjection_ = pendingBuild.projection;
    this.renderedPixelRatio_ = pendingBuild.pixelRatio;
    this.renderedRenderOrder_ = pendingBuild.renderOrder;
    this.renderedVariablesKey_ = pendingBuild.variablesKey;
    this.renderedLayerRevision_ = pendingBuild.layerRevision;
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
    // Rebuilding is O(features): tessellation, and a proj4 call per vertex when
    // reprojecting. Unless the layer updates while animating or interacting,
    // only start it once the view settles, and reuse what is on hand in the
    // meantime.
    if (
      this.buildPending_ &&
      this.viewLeftBuild_(frameState, this.renderedResolution_)
    ) {
      // Drop the result a worker is tessellating, so the build for this view
      // starts now instead of after it.
      ++this.buildGeneration_;
      this.buildPending_ = false;
      this.updateReady();
    }
    if (this.atlasesStale_()) {
      this.rebuildBuffers_(frameState, true);
      if (this.atlasesStale_()) {
        this.releaseBuffers_();
      }
    } else if (
      !this.buildPending_ &&
      this.needsRebuild_(frameState) &&
      (!this.buffers_ ||
        this.pendingBuild_ ||
        mayStartBuild(
          frameState,
          /** @type {import("../../layer/BaseVector.js").default<any, any, any>} */ (
            this.getLayer()
          ),
        ) ||
        this.sourceChanged_())
    ) {
      this.rebuildBuffers_(frameState);
    } else if (this.pendingBuild_) {
      // The view is back to what the buffers on hand were built for.
      this.setPendingBuild_(null);
    }
    const buffers = this.buffers_;
    if (buffers && !this.gpu_) {
      this.gpu_ = new VectorGpuBuffers(helper, buffers);
      const setup = this.pendingWarp_;
      if (setup) {
        this.gpu_.applyWarp(helper, this.warpGridFor_(setup));
      }
    }
    if (!this.declutterGroup_ && buffers && this.cornerBuffer_) {
      // Without a declutter group nothing hides labels, so like their
      // geometries they are drawn at full opacity, without fades.
      this.updateLabelView_(buffers);
      this.labels_.setLabels(helper, buffers);
      if (this.opaqueLabelVersion_ === this.labelVersion_) {
        this.dirtyOpacityIndices_ = [];
      } else {
        this.visibility_ = new Array(buffers.labels.length).fill(true);
        // A transition from 1 to 1.
        this.opacities_.fill(1);
        this.dirtyOpacityIndices_ = null;
        this.opaqueLabelVersion_ = this.labelVersion_;
      }
    }
    // Every WebGPU layer on this canvas, including tile layers, paints in
    // renderDeferred when any layer declutters. Painting now would cover a
    // decluttered layer below, or land under a tile layer above. The layer
    // stays together in that pass: its fills and strokes, then its symbols
    // and labels. The hover outline in the vector layer example is a higher
    // layer, so it covers the labels underneath.
    if (this.declutterGroup_ && frameState.declutter) {
      joinDeclutterGroup(frameState, this.declutterGroup_, this);
    }
    if (frameState.declutter) {
      this.postRender(frameState);
      return helper.getCanvas();
    }
    this.paintSorted_(frameState);
    this.postRender(frameState);
    return helper.getCanvas();
  }

  /**
   * @return {import("../../render.js").OrderFunction|null|undefined} Render order.
   * @private
   */
  renderOrder_() {
    const layer = /** @type {import("../../layer/Vector.js").default} */ (
      this.getLayer()
    );
    return layer.getRenderOrder();
  }

  /**
   * Draw the layer, to the canvas or, for a feature query, to the hit pass the
   * helper has begun.
   *
   * A hit pass draws what the last frame did, with the frame uniforms telling
   * the shaders to write feature references in place of colors. It leaves the
   * label buffers alone, so the labels that were hidden then stay hidden.
   * The first pass can run the render bundle that frame recorded. A later one
   * skips the features already found, and text, which a query ignores, so it
   * records its commands afresh.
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
    const buffers = this.buffers_;
    const gpu = this.gpu_;
    const hitDetection = hit ? HIT_MODE_FEATURE : 0;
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
    if (gpu && buffers) {
      if (this.cornerBuffer_ && !hit) {
        this.labels_.setLabels(helper, buffers);
        if (this.opacities_) {
          const dirty = this.dirtyOpacityIndices_;
          if (!dirty || dirty.length) {
            this.labels_.setOpacities(this.opacities_, 0, dirty || undefined);
          }
        }
      }
      const excluded = hit?.excluded;
      const commands = buffers.commands || [];
      paintBatches(
        helper,
        [
          {
            commands: commandsToHit(commands, 0, excluded),
            tileOrder: 0,
            gpu,
            labels: this.cornerBuffer_ ? this.labels_ : null,
            fontGeneration: this.fontAtlasGeneration_,
            imageGeneration: this.imageAtlasGeneration_,
            slot: labelUniforms(uniforms, frameState, buffers, 0, hitDetection),
            prepare: () => {
              gpu.writeUniforms(
                helper,
                this.uniformData_,
                this.projMat_,
                frameState,
                hitDetection,
                0,
                null,
                extentClip,
              );
            },
          },
        ],
        this.atlas_,
        this.imageAtlas_,
        this.cornerBuffer_,
        excluded ? undefined : this.paintCache_,
      );
    }
    if (!hit) {
      helper.finalizeDraw(frameState);
      this.queriesAwaitingPaint_.splice(0).forEach((query) => query.run());
    }
  }

  /**
   * Features of this layer at a pixel, found with a hit pass on the GPU. The
   * pass draws the layer as the last frame did, so the answer is what the user
   * is looking at. Text is not hit. The result is empty before the layer has
   * painted, while it is not visible, and when `disableHitDetection` is set.
   * Right after the layer's features changed, the query waits for the frame that
   * shows them.
   *
   * @param {import("../../pixel.js").Pixel} pixel Pixel relative to the map viewport.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {boolean} [includeOccluded] Whether to also look for features
   * that other features cover at the pixel, which takes another pass for
   * every layer of them.
   * @return {Promise<Array<import("../../Feature.js").FeatureLike>>} Features.
   * @override
   */
  queryFeatures(pixel, hitTolerance, includeOccluded = true) {
    const helper = this.helper;
    const uniforms = this.uniforms_;
    const buffers = this.buffers_;
    const gpu = this.gpu_;
    const frameState = this.paintedFrameState_;
    if (
      !helper ||
      !uniforms ||
      !buffers ||
      !frameState ||
      !this.hitDetectionEnabled_ ||
      !this.getLayer().isVisible()
    ) {
      return Promise.resolve([]);
    }
    if (!gpu) {
      return new Promise((resolve, reject) => {
        this.queriesAwaitingPaint_.push({
          run: () =>
            this.queryFeatures(pixel, hitTolerance, includeOccluded).then(
              resolve,
              reject,
            ),
          cancel: () => resolve([]),
        });
        this.getLayer().getMapInternal()?.render();
      });
    }
    return queryHits(helper, frameState, pixel, {
      hitTolerance,
      includeOccluded,
      batched: false,
      draw: (excluded) => this.paintSorted_(frameState, {excluded}),
      resolve: (batch, ref) => buffers.featuresByRef[ref],
      isStale: () => this.buffers_ !== buffers || this.gpu_ !== gpu,
    });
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
   * here, after every lower layer and before every higher one, keeps their
   * fills and strokes in map order and their symbols and labels above their
   * own geometry.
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
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {boolean} The labels have to be placed again this frame.
   */
  wantsPlacement(frameState) {
    const buffers = this.buffers_;
    if (!this.helper || !buffers || !this.uniforms_ || !this.cornerBuffer_) {
      return false;
    }
    this.updateLabelView_(buffers);
    const key = this.labelPlacementKey_(frameState);
    return this.placement_.shouldRun(key, frameState.time || 0, frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {import("../../layer/Layer.js").State} layerState Layer state.
   */
  renderDeclutter(frameState, layerState) {
    const helper = this.helper;
    const buffers = this.buffers_;
    const uniforms = this.uniforms_;
    if (
      !helper ||
      !buffers ||
      !uniforms ||
      !this.declutterGroup_ ||
      !this.cornerBuffer_
    ) {
      return;
    }
    const now = frameState.time || 0;
    const survivors =
      this.labelBuffers_ !== buffers ? this.collectSurvivors_(now) : null;
    const view = this.updateLabelView_(buffers);
    if (survivors) {
      this.matchIdentities_(frameState, survivors);
    }
    this.labels_.setLabels(helper, buffers);
    const previousVisibility = this.visibility_;
    const key = this.labelPlacementKey_(frameState);
    if (groupPlaces(frameState, this.declutterGroup_)) {
      const start = performance.now();
      const candidates = this.declutterCandidates_(frameState, buffers);
      const screenLabels = view.toScreen(frameState, candidates.mask);
      const indices = candidates.indices;
      if (!candidates.boxes) {
        candidates.boxes = Array.from(indices, (i) => screenLabels[i]);
      }
      const shown = resolveDeclutter(
        candidates.boxes,
        frameState.size[0],
        frameState.size[1],
        getDeclutterOccupancy(frameState, this.declutterGroup_),
        this.declutterStickyIds_,
      );
      this.visibility_ = new Array(screenLabels.length).fill(false);
      for (let k = 0; k < indices.length; ++k) {
        this.visibility_[indices[k]] = shown[k];
      }
      this.declutterStickyIds_ = collectStickyIds(
        screenLabels,
        this.visibility_,
      );
      const duration = performance.now() - start;
      this.placement_.commit(key, now, duration, frameState);
    } else if (this.placement_.isDeferred(key, now, frameState)) {
      // Keep rendering so the deferred pass happens once the budget allows.
      frameState.animate = true;
    }
    if (
      !this.visibility_ ||
      this.visibility_.length !== buffers.labels.length
    ) {
      this.visibility_ = new Array(buffers.labels.length).fill(false);
    }

    if (
      this.fadeLabelVersion_ !== this.labelVersion_ ||
      !previousVisibility ||
      previousVisibility.length !== this.visibility_.length
    ) {
      this.installFades_(now);
    } else {
      this.updateChangedOpacities_(now, previousVisibility);
    }
    if (now < this.fadeUntil_) {
      frameState.animate = true;
    }
  }

  /**
   * Set up the fades of a new label set. Its transitions start out empty, so
   * the visible labels and the identities still fading out get theirs here.
   * @param {number} now Frame time.
   * @private
   */
  installFades_(now) {
    this.fadeLabelVersion_ = this.labelVersion_;
    this.indexIdentities_();
    const byIdentity = this.indicesByIdentity_;
    this.labelFade_.prune(byIdentity);
    const opacities = this.opacities_;
    for (const [id, end] of this.fadingOut_) {
      const indices = byIdentity.get(id);
      if (!indices || end <= now) {
        this.fadingOut_.delete(id);
        continue;
      }
      const transition = this.labelFade_.transition(id);
      for (const i of indices) {
        writeGpuTransition(opacities, i * 3, transition);
      }
    }
    this.updateChangedOpacities_(
      now,
      new Array(this.visibility_.length).fill(false),
    );
    this.dirtyOpacityIndices_ = null;
  }

  /**
   * @private
   */
  indexIdentities_() {
    const byIdentity = this.indicesByIdentity_;
    byIdentity.clear();
    const labels = this.labelView_.labels;
    const identities = this.labelView_.identities;
    for (let i = 0; i < labels.length; ++i) {
      const id = identities[i] ?? labels[i].id;
      if (id === undefined) {
        continue;
      }
      const indices = byIdentity.get(id);
      if (indices) {
        indices.push(i);
      } else {
        byIdentity.set(id, [i]);
      }
    }
  }

  /**
   * Fade the labels of the identities whose visibility changed. As in a full
   * update, the visible copy of an identity gets its transition and the other
   * copies stay transparent, and without a visible copy the one shown before
   * fades out.
   * @param {number} now Frame time.
   * @param {Array<boolean>} previousVisibility Previous placement.
   * @private
   */
  updateChangedOpacities_(now, previousVisibility) {
    const labels = this.labelView_.labels;
    const identities = this.labelView_.identities;
    const visibility = this.visibility_;
    const opacities = this.opacities_;
    /** @type {Array<number>} */
    const dirty = [];
    /** @type {Set<number>} */
    const changed = new Set();
    for (let i = 0; i < labels.length; ++i) {
      if (!visibility[i] === !previousVisibility[i]) {
        continue;
      }
      const id = identities[i] ?? labels[i].id;
      if (id === undefined) {
        writeGpuTransition(
          opacities,
          i * 3,
          visibility[i] ? [1, 1, 0] : [0, 0, 0],
        );
        dirty.push(i);
        continue;
      }
      changed.add(id);
    }
    for (const id of changed) {
      const indices = /** @type {Array<number>} */ (
        this.indicesByIdentity_.get(id)
      );
      let shown = false;
      for (const i of indices) {
        if (visibility[i]) {
          shown = true;
          break;
        }
      }
      // The visible labels, e.g. both halves of a pair, or else the ones
      // shown before, while they fade out.
      const activeVisibility = shown ? visibility : previousVisibility;
      let first = indices[0];
      for (const i of indices) {
        if (activeVisibility[i]) {
          first = i;
          break;
        }
      }
      this.labelFade_.setTarget(id, labels[first], shown ? 1 : 0, now);
      if (shown) {
        this.fadingOut_.delete(id);
      } else {
        this.fadingOut_.set(id, now + this.labelFade_.getDuration());
      }
      const transition = this.labelFade_.transition(id);
      for (const i of indices) {
        writeGpuTransition(
          opacities,
          i * 3,
          activeVisibility[i] ? transition : [0, 0, 0],
        );
        dirty.push(i);
      }
    }
    if (changed.size) {
      this.fadeUntil_ = now + this.labelFade_.getDuration();
    }
    this.dirtyOpacityIndices_ = dirty;
  }

  /**
   * The labels that survive decluttering at the next power of two resolution,
   * at most twice as far zoomed in. Zooming in only moves labels apart, so
   * nearly every label shown at this resolution is among them, and only they
   * need placing each frame.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
   * @return {DeclutterCandidates} Candidates.
   * @private
   */
  declutterCandidates_(frameState, buffers) {
    const level = Math.floor(Math.log2(frameState.viewState.resolution) + 1e-9);
    const key = this.labelVersion_ + '/' + level;
    if (this.candidates_ && this.candidatesKey_ === key) {
      return this.candidates_;
    }
    const resolution = Math.pow(2, level);
    const view = this.candidateView_;
    view.update([{buffers, worldOffset: 0}]);
    // A copy: the next update() clears the view's identities in place.
    view.setIdentities(this.labelView_.identities.slice());
    const boxes = view.toScreen(
      /** @type {import("../../Map.js").FrameState} */ (
        /** @type {unknown} */ ({
          // Far from the origin, so no label is left of or above the
          // viewport the pass would otherwise cull.
          coordinateToPixelTransform: [
            1 / resolution,
            0,
            0,
            -1 / resolution,
            2 ** 40,
            2 ** 40,
          ],
          viewState: {rotation: 0},
        })
      ),
    );
    const shown = resolveDeclutter(boxes, Infinity, Infinity);
    const mask = new Uint8Array(shown.length);
    /** @type {Array<number>} */
    const indices = [];
    for (let i = 0; i < shown.length; ++i) {
      if (shown[i]) {
        mask[i] = 1;
        indices.push(i);
      }
    }
    this.candidates_ = {mask, indices, boxes: null};
    this.candidatesKey_ = key;
    return this.candidates_;
  }

  /**
   * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
   * @return {LabelView} View over this layer's labels.
   * @private
   */
  updateLabelView_(buffers) {
    if (this.labelBuffers_ !== buffers) {
      this.labelView_.update([{buffers, worldOffset: 0}]);
      this.labelBuffers_ = buffers;
      this.opacities_ = new Float32Array(buffers.labels.length * 3);
      this.visibility_ = new Array(buffers.labels.length).fill(false);
      this.labels_.setOpacityDirty();
      ++this.labelVersion_;
      // The pass that already ran was for the previous labels. A zoom that
      // ends on a settled view will not move again, so the new set has to be
      // placed even if a frame budget is still pending.
      this.placement_.reset();
    }
    return this.labelView_;
  }

  /**
   * Placement key for the labels currently installed. Translation is left out;
   * the scheduler accounts for it.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @return {string} Key.
   * @private
   */
  labelPlacementKey_(frameState) {
    return placementKey(this.labelVersion_, frameState);
  }

  /**
   * The labels of the installed set that are shown or still fading out, with
   * their identities and world positions.
   * @param {number} now Frame time.
   * @return {Array<Survivor>} Survivors, in priority order.
   * @private
   */
  collectSurvivors_(now) {
    const labels = this.labelView_.labels;
    const identities = this.labelView_.identities;
    const worldOffsets = this.labelView_.worldOffsets;
    const visibility = this.visibility_;
    /** @type {Array<Survivor>} */
    const survivors = [];
    if (!visibility || visibility.length !== labels.length) {
      return survivors;
    }
    for (let i = 0; i < labels.length; ++i) {
      const id = identities[i];
      const label = labels[i];
      const anchor = label.anchor;
      if (
        id === undefined ||
        !anchor ||
        !(visibility[i] || (this.fadingOut_.get(id) ?? 0) > now)
      ) {
        continue;
      }
      survivors.push({
        id,
        key: label.identityKey,
        x: anchor[0] + (worldOffsets[i] || 0),
        y: anchor[1],
        priority: label.priority,
        sequence: label.sequence ?? i,
      });
    }
    return survivors.sort(
      (a, b) => a.priority - b.priority || a.sequence - b.sequence,
    );
  }

  /**
   * Give the labels of a new set the identities of the survivors of the
   * previous one. Labels have fixed world anchors, so a survivor's label is at
   * its old position, or near it where the build placed it anew, like a line
   * label. The nearest unclaimed label with the same content key takes the
   * identity. The other labels get new identities, shared by the halves of
   * a pair.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {Array<Survivor>} survivors Survivors of the previous set.
   * @private
   */
  matchIdentities_(frameState, survivors) {
    const labels = this.labelView_.labels;
    const worldOffsets = this.labelView_.worldOffsets;
    /** @type {Array<number>} */
    const identities = new Array(labels.length);
    if (survivors.length) {
      const tolerance =
        frameState.viewState.resolution * SYMBOL_IDENTITY_MATCH_PIXELS;
      const toleranceSq = tolerance * tolerance;
      // Cells of the tolerance size, so a survivor only looks at the 3x3
      // cells around its position.
      /** @type {Map<number, Array<number>>} */
      const grid = new Map();
      const cellKey = (/** @type {number} */ cx, /** @type {number} */ cy) =>
        cx * 0x4000000 + cy;
      for (let i = 0; i < labels.length; ++i) {
        const anchor = labels[i].anchor;
        if (!anchor) {
          continue;
        }
        const key = cellKey(
          Math.floor((anchor[0] + (worldOffsets[i] || 0)) / tolerance),
          Math.floor(anchor[1] / tolerance),
        );
        const cell = grid.get(key);
        if (cell) {
          cell.push(i);
        } else {
          grid.set(key, [i]);
        }
      }
      for (const survivor of survivors) {
        const cx = Math.floor(survivor.x / tolerance);
        const cy = Math.floor(survivor.y / tolerance);
        let best = -1;
        let bestDistance = toleranceSq;
        for (let x = cx - 1; x <= cx + 1; ++x) {
          for (let y = cy - 1; y <= cy + 1; ++y) {
            const cell = grid.get(cellKey(x, y));
            if (!cell) {
              continue;
            }
            for (const i of cell) {
              const label = labels[i];
              if (
                identities[i] !== undefined ||
                label.identityKey !== survivor.key
              ) {
                continue;
              }
              const anchor = /** @type {Array<number>} */ (label.anchor);
              const dx = anchor[0] + (worldOffsets[i] || 0) - survivor.x;
              const dy = anchor[1] - survivor.y;
              const distance = dx * dx + dy * dy;
              if (
                distance < bestDistance ||
                (distance === bestDistance && (best < 0 || i < best))
              ) {
                best = i;
                bestDistance = distance;
              }
            }
          }
        }
        if (best >= 0) {
          identities[best] = survivor.id;
        }
      }
    }
    /** @type {Map<number, number>} */
    const pairIdentities = new Map();
    for (let i = 0; i < labels.length; ++i) {
      const pairId = labels[i].pairId;
      if (pairId !== undefined && identities[i] !== undefined) {
        pairIdentities.set(pairId, identities[i]);
      }
    }
    for (let i = 0; i < labels.length; ++i) {
      if (identities[i] !== undefined) {
        continue;
      }
      const pairId = labels[i].pairId;
      let id = pairId === undefined ? undefined : pairIdentities.get(pairId);
      if (id === undefined) {
        id = this.nextIdentity_++;
        if (pairId !== undefined) {
          pairIdentities.set(pairId, id);
        }
      }
      identities[i] = id;
    }
    this.labelView_.setIdentities(identities);
  }

  /**
   * Walk the paint order from the top. Geometry uses containment. Icons and
   * text use their label boxes, so a click on text returns that feature.
   *
   * @param {import("../../coordinate.js").Coordinate} coordinate Coordinate.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {number} hitTolerance Hit tolerance.
   * @param {import("../vector.js").FeatureCallback<T>} callback Callback.
   * @param {Array<import("../Map.js").HitMatch<T>>} matches Matches.
   * @return {T|undefined} Result.
   * @template T
   * @override
   */
  forEachFeatureAtCoordinate(
    coordinate,
    frameState,
    hitTolerance,
    callback,
    matches,
  ) {
    const buffers = this.buffers_;
    if (!this.hitDetectionEnabled_ || !buffers) {
      return undefined;
    }
    const source =
      /** @type {import("../../source/Vector.js").default|null} */ (
        this.getLayer().getSource()
      );
    const featureCoord = viewCoordinateToSource(
      coordinate,
      source?.getProjection() || null,
      frameState.viewState.projection,
    );
    /** @type {Array<import("./hitTest.js").HitItem>} */
    const items = [];
    const commands = buffers.commands || [];
    for (let i = 0; i < commands.length; ++i) {
      items.push({
        command: commands[i],
        buffers,
        worldOffset: 0,
        labelOffset: 0,
        tileOrder: 0,
      });
    }
    const features = hitFeatures(
      items,
      coordinate,
      frameState,
      hitTolerance,
      this.visibility_,
      featureCoord,
      (viewCoordinate) =>
        viewCoordinateToSource(
          viewCoordinate,
          source?.getProjection() || null,
          frameState.viewState.projection,
        ),
    );
    for (let i = 0; i < features.length; ++i) {
      const feature = features[i];
      const result = callback(
        feature,
        this.getLayer(),
        /** @type {import("../../geom/SimpleGeometry.js").default} */ (
          feature.getGeometry()
        ),
      );
      if (result) {
        return result;
      }
    }
    return undefined;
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
  removeHelper() {
    this.uniforms_?.dispose();
    this.uniforms_ = null;
    this.cornerBuffer_?.destroy();
    this.cornerBuffer_ = null;
    super.removeHelper();
  }

  /**
   * Releases the buffers, atlases and labels. A build still running on a
   * worker is dropped when it finishes, and the next frame builds everything
   * again.
   * @override
   */
  clearCache() {
    this.queriesAwaitingPaint_.splice(0).forEach((query) => query.cancel());
    ++this.buildGeneration_;
    this.buildPending_ = false;
    this.pendingBuild_ = null;
    this.releaseBuffers_();
    this.renderedSource_ = null;
    this.paintCache_ = {};
    this.imageAtlas_.clear();
    this.atlas_.clear();
    this.labels_.clear();
    this.labelBuffers_ = null;
    this.placement_.reset();
    this.updateReady();
  }

  /**
   * @override
   */
  disposeInternal() {
    super.disposeInternal();
    this.labels_.dispose();
  }
}

export default WebGPUVectorLayerRenderer;
