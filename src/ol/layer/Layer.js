/**
 * @module ol/layer/Layer
 */
import View from '../View.js';
import {assert} from '../asserts.js';
import {listen, unlistenByKey} from '../events.js';
import EventType from '../events/EventType.js';
import {intersects} from '../extent.js';
import RenderEventType from '../render/EventType.js';
import {getResolvedRenderer, resolveRenderer} from '../renderer.js';
import BaseLayer from './Base.js';
import {isFeatureEventType} from './FeatureEvent.js';
import FeatureEventController from './FeatureEventController.js';
import LayerProperty from './Property.js';

/**
 * @typedef {function(import("../Map.js").FrameState):HTMLElement} RenderFunction
 */

/**
 * @typedef {'sourceready'|'change:source'} LayerEventType
 */

/***
 * @template Return
 * @typedef {import("../Observable.js").OnSignature<import("../Observable.js").EventTypes, import("../events/Event.js").default, Return> &
 *   import("../Observable.js").OnSignature<import("./Base.js").BaseLayerObjectEventTypes|
 *     LayerEventType, import("../Object.js").ObjectEvent, Return> &
 *   import("../Observable.js").OnSignature<import("../render/EventType.js").LayerRenderEventTypes, import("../render/Event.js").default, Return> &
 *   import("../Observable.js").OnSignature<import("./FeatureEvent.js").FeatureEventTypes, import("./FeatureEvent.js").default, Return> &
 *   import("../Observable.js").CombinedOnSignature<import("../Observable.js").EventTypes|import("./Base.js").BaseLayerObjectEventTypes|LayerEventType|
 *     import("../render/EventType.js").LayerRenderEventTypes|import("./FeatureEvent.js").FeatureEventTypes, Return>} LayerOnSignature
 */

/**
 * @template {import("../source/Source.js").default} [SourceType=import("../source/Source.js").default]
 * @template {Object<string, *>} [Properties=Object<string, *>]
 * @typedef {Object} Options
 * @property {string} [className='ol-layer'] A CSS class name to set to the layer element.
 * @property {number} [opacity=1] Opacity (0, 1).
 * @property {boolean} [visible=true] Visibility.
 * @property {import("../extent.js").Extent} [extent] The bounding extent for layer rendering.  The layer will not be
 * rendered outside of this extent.
 * @property {number} [zIndex] The z-index for layer rendering.  At rendering time, the layers
 * will be ordered, first by Z-index and then by position. When `undefined`, a `zIndex` of 0 is assumed
 * for layers that are added to the map's `layers` collection, or `Infinity` when the layer's `setMap()`
 * method was used.
 * @property {number} [minResolution] The minimum resolution (inclusive) at which this layer will be
 * visible.
 * @property {number} [maxResolution] The maximum resolution (exclusive) below which this layer will
 * be visible.
 * @property {number} [minZoom] The minimum view zoom level (exclusive) above which this layer will be
 * visible.
 * @property {number} [maxZoom] The maximum view zoom level (inclusive) at which this layer will
 * be visible.
 * @property {SourceType} [source] Source for this layer.  If not provided to the constructor,
 * the source can be set by calling {@link module:ol/layer/Layer~Layer#setSource layer.setSource(source)} after
 * construction.
 * @property {import("../Map.js").default|null} [map] Map.
 * @property {RenderFunction} [render] Render function. Takes the frame state as input and is expected to return an
 * HTML element. Will overwrite the default rendering for the layer.
 * @property {import("./Base.js").BackgroundColor} [background] Background color for the layer. If not specified, no background
 * will be rendered.
 * @property {number} [hitTolerance=0] Hit-detection tolerance in pixels for the
 * feature events (`featurehover`, `featureclick` and `featuresingleclick`).
 * Pixels inside the radius around the pointer are checked for features.
 * @property {Properties} [properties] Arbitrary observable properties. Can be accessed with `#get()` and `#set()`.
 * @property {import("../renderer.js").RendererName} [renderer] Renderer, for layers that can choose one.
 * Defaults to the one set with {@link module:ol/renderer.preferRenderer}.
 */

/**
 * @typedef {Object} State
 * @property {import("./Layer.js").default} layer Layer.
 * @property {number} opacity Opacity, the value is rounded to two digits to appear after the decimal point.
 * @property {boolean} visible Visible.
 * @property {boolean} managed Managed.
 * @property {import("../extent.js").Extent} [extent] Extent.
 * @property {number|undefined} zIndex ZIndex.
 * @property {number} maxResolution Maximum resolution.
 * @property {number} minResolution Minimum resolution.
 * @property {number} minZoom Minimum zoom.
 * @property {number} maxZoom Maximum zoom.
 */

/**
 * @classdesc
 * Base class from which all layer types are derived. This should only be instantiated
 * in the case where a custom layer is added to the map with a custom `render` function.
 * Such a function can be specified in the `options` object, and is expected to return an HTML element.
 *
 * A visual representation of raster or vector map data.
 * Layers group together those properties that pertain to how the data is to be
 * displayed, irrespective of the source of that data.
 *
 * Layers are usually added to a map with [map.addLayer()]{@link import("../Map.js").default#addLayer}.
 * Components like {@link module:ol/interaction/Draw~Draw} use unmanaged layers
 * internally. These unmanaged layers are associated with the map using
 * [layer.setMap()]{@link module:ol/layer/Layer~Layer#setMap} instead.
 *
 * A generic `change` event is fired when the state of the source changes.
 * A `sourceready` event is fired when the layer's source is ready.
 *
 * The `featurehover`, `featureclick` and `featuresingleclick` events report the
 * features of this layer under the pointer. The layer listens to the map, and
 * queries its features, only while at least one of these events has a listener.
 * The events can be asynchronous, see {@link module:ol/layer/FeatureEvent~FeatureEvent}.
 *
 * @fires import("../render/Event.js").RenderEvent#prerender
 * @fires import("../render/Event.js").RenderEvent#postrender
 * @fires import("../events/Event.js").BaseEvent#sourceready
 * @fires import("./FeatureEvent.js").default#featurehover
 * @fires import("./FeatureEvent.js").default#featureclick
 * @fires import("./FeatureEvent.js").default#featuresingleclick
 *
 * @template {import("../source/Source.js").default} [SourceType=import("../source/Source.js").default]
 * @template {import("../renderer/Layer.js").default<*>} [RendererType=import("../renderer/Layer.js").default<*>]
 * @template {Object<string, *>} [Properties=Object<string, *>]
 * @extends {BaseLayer<NoInfer<Properties>>}
 * @api
 */
class Layer extends BaseLayer {
  /**
   * @param {Options<SourceType, NoInfer<Properties>>} options Layer options.
   */
  constructor(options) {
    const baseOptions = Object.assign({}, options);
    delete baseOptions.source;
    delete baseOptions.renderer;

    super(baseOptions);

    /***
     * @type {LayerOnSignature<import("../events.js").EventsKey>}
     */
    this.on;

    /***
     * @type {LayerOnSignature<import("../events.js").EventsKey>}
     */
    this.once;

    /***
     * @type {LayerOnSignature<void>}
     */
    this.un;

    /**
     * @private
     * @type {?import("../events.js").EventsKey}
     */
    this.mapPrecomposeKey_ = null;

    /**
     * @private
     * @type {?import("../events.js").EventsKey}
     */
    this.mapRenderKey_ = null;

    /**
     * @private
     * @type {?import("../events.js").EventsKey}
     */
    this.sourceChangeKey_ = null;

    /**
     * @private
     * @type {RendererType|null}
     */
    this.renderer_ = null;

    const defaultRendererName = this.getDefaultRendererName();

    /**
     * The `renderer` option of a layer that can choose its renderer.
     * @private
     * @type {import("../renderer.js").RendererName|undefined}
     */
    this.rendererOption_ = defaultRendererName && options.renderer;

    /**
     * Renderer of a layer that can choose one.
     * @protected
     * @type {import("../renderer.js").RendererName|undefined}
     */
    this.rendererName = this.rendererOption_ ?? defaultRendererName;
    if (this.rendererName === 'webgpu') {
      // warns if WebGPU is not available
      resolveRenderer(this.rendererName);
    }

    /**
     * Set while a renderer returned as a promise by `createRenderer()` loads.
     * @private
     * @type {Promise<RendererType>|null}
     */
    this.rendererLoading_ = null;

    /**
     * @private
     * @type {boolean}
     */
    this.sourceReady_ = false;

    /**
     * @protected
     * @type {boolean}
     */
    this.rendered = false;

    /**
     * @private
     * @type {number}
     */
    this.hitTolerance_ = options.hitTolerance || 0;

    /**
     * Created when the first feature event listener is registered.
     * @private
     * @type {FeatureEventController|null}
     */
    this.featureEvents_ = null;

    // Overwrite default render method with a custom one
    if (options.render) {
      this.render = options.render;
    }

    if (options.map) {
      this.setMap(options.map);
    }

    this.addChangeListener(
      LayerProperty.SOURCE,
      this.handleSourcePropertyChange_,
    );

    const source = options.source
      ? /** @type {SourceType} */ (options.source)
      : null;
    this.setSource(source);
  }

  /**
   * @param {Array<import("./Layer.js").default>} [array] Array of layers (to be modified in place).
   * @return {Array<import("./Layer.js").default>} Array of layers.
   * @override
   */
  getLayersArray(array) {
    array = array ? array : [];
    array.push(this);
    return array;
  }

  /**
   * @param {Array<import("./Layer.js").State>} [states] Optional list of layer states (to be modified in place).
   * @return {Array<import("./Layer.js").State>} List of layer states.
   * @override
   */
  getLayerStatesArray(states) {
    states = states ? states : [];
    states.push(this.getLayerState());
    return states;
  }

  /**
   * Get the layer source.
   * @return {SourceType|null} The layer source (or `null` if not yet set).
   * @observable
   * @api
   */
  getSource() {
    return /** @type {SourceType} */ (this.get(LayerProperty.SOURCE)) || null;
  }

  /**
   * @return {SourceType|null} The source being rendered.
   */
  getRenderSource() {
    return this.getSource();
  }

  /**
   * @return {import("../source/Source.js").State} Source state.
   * @override
   */
  getSourceState() {
    const source = this.getSource();
    return !source ? 'undefined' : source.getState();
  }

  /**
   * @private
   */
  handleSourceChange_() {
    this.changed();
    const source = this.getSource();
    if (!source || this.sourceReady_ || source.getState() !== 'ready') {
      return;
    }
    this.sourceReady_ = true;
    this.dispatchEvent('sourceready');
  }

  /**
   * @private
   */
  handleSourcePropertyChange_() {
    if (this.sourceChangeKey_) {
      unlistenByKey(this.sourceChangeKey_);
      this.sourceChangeKey_ = null;
    }
    this.sourceReady_ = false;
    const source = this.getSource();
    if (source) {
      this.sourceChangeKey_ = listen(
        source,
        EventType.CHANGE,
        this.handleSourceChange_,
        this,
      );
      if (source.getState() === 'ready') {
        this.sourceReady_ = true;
        setTimeout(() => {
          this.dispatchEvent('sourceready');
        }, 0);
      }
    }
    this.changed();
  }

  /**
   * @param {import("../pixel.js").Pixel} pixel Pixel.
   * @return {Promise<Array<import("../Feature.js").FeatureLike>>} Promise that resolves with
   * an array of features.
   */
  getFeatures(pixel) {
    const map = this.getMapInternal();
    if (!map) {
      return Promise.resolve([]);
    }
    return map
      .forEachFeatureAtPixel(pixel, (feature) => feature, {
        layerFilter: (layer) => layer === this,
        promise: true,
      })
      .then((feature) => (feature ? [feature] : []));
  }

  /**
   * @param {string} type Type.
   * @param {import("../events.js").Listener} listener Listener.
   * @override
   */
  addEventListener(type, listener) {
    super.addEventListener(type, listener);
    if (isFeatureEventType(type)) {
      this.updateFeatureEvents_();
    }
  }

  /**
   * @param {string} type Type.
   * @param {import("../events.js").Listener} listener Listener.
   * @override
   */
  removeEventListener(type, listener) {
    super.removeEventListener(type, listener);
    if (isFeatureEventType(type)) {
      this.updateFeatureEvents_();
    }
  }

  /**
   * Starts or stops listening to the map, depending on the feature event
   * listeners that are registered.
   * @private
   */
  updateFeatureEvents_() {
    if (!this.featureEvents_) {
      if (this.disposed) {
        return;
      }
      this.featureEvents_ = new FeatureEventController(this);
    }
    this.featureEvents_.update();
  }

  /**
   * Get the hit-detection tolerance used for feature events.
   * @return {number} Hit tolerance in pixels.
   * @api
   */
  getHitTolerance() {
    return this.hitTolerance_;
  }

  /**
   * Set the hit-detection tolerance used for feature events. Pixels inside the
   * radius around the pointer are checked for features.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @api
   */
  setHitTolerance(hitTolerance) {
    this.hitTolerance_ = hitTolerance;
  }

  /**
   * Whether this layer reports features asynchronously, so that feature events
   * arrive after the pointer event that triggered them. Interactions use the
   * synchronous map methods for the other layers.
   * @return {boolean} The layer's feature events are asynchronous.
   */
  hasAsyncFeatureQuery() {
    return false;
  }

  /**
   * @param {import("../pixel.js").Pixel} pixel Pixel.
   * @return {Uint8ClampedArray|Uint8Array|Float32Array|DataView|null} Pixel data.
   */
  getData(pixel) {
    if (!this.renderer_ || !this.rendered) {
      return null;
    }
    return this.renderer_.getData(pixel);
  }

  /**
   * The layer is visible on the map view, i.e. within its min/max resolution or zoom and
   * extent, not set to `visible: false`, and not inside a layer group that is set
   * to `visible: false`.
   * @param {View|import("../View.js").ViewStateLayerStateExtent} [view] View or {@link import("../Map.js").FrameState}.
   * Only required when the layer is not added to a map.
   * @return {boolean} The layer is visible in the map view.
   * @api
   */
  isVisible(view) {
    let frameState;
    const map = this.getMapInternal();
    if (!view && map) {
      view = map.getView();
    }
    if (view instanceof View) {
      frameState = {
        viewState: view.getState(),
        extent: view.calculateExtent(),
      };
    } else {
      frameState = view;
    }
    const state =
      /** @type {import("../View.js").ViewStateLayerStateExtent} */ (
        frameState
      );
    if (!state.layerStatesArray && map) {
      state.layerStatesArray = map.getLayerGroup().getLayerStatesArray();
    }
    let layerState;
    if (state.layerStatesArray) {
      layerState = state.layerStatesArray.find(
        (layerState) => layerState.layer === this,
      );
      if (!layerState) {
        return false;
      }
    } else {
      layerState = this.getLayerState();
    }

    const layerExtent = this.getExtent();

    return (
      inView(layerState, state.viewState) &&
      (!layerExtent || intersects(layerExtent, state.extent))
    );
  }

  /**
   * Get the attributions of the source of this layer for the given view.
   * @param {View|import("../View.js").ViewStateLayerStateExtent} [view] View or {@link import("../Map.js").FrameState}.
   * Only required when the layer is not added to a map.
   * @return {Array<string>} Attributions for this layer at the given view.
   * @api
   */
  getAttributions(view) {
    if (!this.isVisible(view)) {
      return [];
    }
    const getAttributions = this.getSource()?.getAttributions();
    if (!getAttributions) {
      return [];
    }
    const frameState =
      view instanceof View ? view.getViewStateAndExtent() : view;
    let attributions = getAttributions(
      /** @type {import("../View.js").ViewStateLayerStateExtent} */ (
        frameState
      ),
    );
    if (!Array.isArray(attributions)) {
      attributions = [attributions];
    }
    return attributions;
  }

  /**
   * In charge to manage the rendering of the layer. One layer type is
   * bounded with one layer renderer.
   * @param {?import("../Map.js").FrameState} frameState Frame state.
   * @param {HTMLElement} target Target which the renderer may (but need not) use
   * for rendering its content.
   * @return {HTMLElement|null} The rendered element.
   */
  render(frameState, target) {
    const layerRenderer = this.getRenderer();
    if (!layerRenderer) {
      return null;
    }
    if (
      layerRenderer.prepareFrame(
        /** @type {import("../Map.js").FrameState} */ (frameState),
      )
    ) {
      this.rendered = true;
      return layerRenderer.renderFrame(
        /** @type {import("../Map.js").FrameState} */ (frameState),
        target,
      );
    }
    return null;
  }

  /**
   * Called when a layer is not visible during a map render.
   */
  unrender() {
    this.rendered = false;
  }

  /** @return {string|undefined} Declutter */
  getDeclutter() {
    return undefined;
  }

  /**
   * @param {import("../Map.js").FrameState} frameState Frame state.
   * @param {import("../layer/Layer.js").State} layerState Layer state.
   */
  renderDeclutter(frameState, layerState) {}

  /**
   * When the renderer follows a layout -> render approach, do the final rendering here.
   * @param {import('../Map.js').FrameState} frameState Frame state
   */
  renderDeferred(frameState) {
    const layerRenderer = this.getRenderer();
    if (!layerRenderer) {
      return;
    }
    layerRenderer.renderDeferred(frameState);
  }

  /**
   * For use inside the library only.
   * @param {import("../Map.js").default|null} map Map.
   */
  setMapInternal(map) {
    if (!map) {
      this.unrender();
      this.renderer_?.releaseResources();
    }
    this.set(LayerProperty.MAP, map);
  }

  /**
   * For use inside the library only.
   * @return {import("../Map.js").default|null} Map.
   */
  getMapInternal() {
    return this.get(LayerProperty.MAP);
  }

  /**
   * Sets the layer to be rendered on top of other layers on a map. The map will
   * not manage this layer in its layers collection. This
   * is useful for temporary layers. To remove an unmanaged layer from the map,
   * use `#setMap(null)`.
   *
   * To add the layer to a map and have it managed by the map, use
   * {@link module:ol/Map~Map#addLayer} instead.
   * @param {import("../Map.js").default|null} map Map.
   * @api
   */
  setMap(map) {
    if (this.mapPrecomposeKey_) {
      unlistenByKey(this.mapPrecomposeKey_);
      this.mapPrecomposeKey_ = null;
    }
    if (!map) {
      this.renderer_?.releaseResources();
      this.changed();
    }
    if (this.mapRenderKey_) {
      unlistenByKey(this.mapRenderKey_);
      this.mapRenderKey_ = null;
    }
    if (map) {
      this.mapPrecomposeKey_ = listen(
        map,
        RenderEventType.PRECOMPOSE,
        /** @type {import("../events.js").ListenerFunction} */ (
          this.handlePrecompose_
        ),
        this,
      );
      this.mapRenderKey_ = listen(this, EventType.CHANGE, map.render, map);
      this.changed();
    }
  }

  /**
   * @param {import("../events/Event.js").default} renderEvent Render event
   * @private
   */
  handlePrecompose_(renderEvent) {
    const layerStatesArray =
      /** @type {import("../render/Event.js").default} */ (renderEvent)
        .frameState?.layerStatesArray;
    if (!layerStatesArray) {
      return;
    }
    const layerState = this.getLayerState(false);
    assert(
      !layerStatesArray.some(
        (arrayLayerState) => arrayLayerState.layer === layerState.layer,
      ),
      'A layer can only be added to the map once. Use either `layer.setMap()` or `map.addLayer()`, not both.',
    );
    layerStatesArray.push(layerState);
  }

  /**
   * Set the layer source.
   * @param {SourceType|null} source The layer source.
   * @observable
   * @api
   */
  setSource(source) {
    this.set(LayerProperty.SOURCE, source);
  }

  /**
   * Get the renderer for this layer.
   * @return {RendererType|null} The layer renderer.
   */
  getRenderer() {
    if (this.renderer_ || this.rendererLoading_) {
      return this.renderer_;
    }
    const resolved =
      this.rendererName && !this.rendererOption_
        ? getResolvedRenderer(this.rendererName)
        : this.rendererName;
    if (resolved) {
      this.rendererName = resolved;
    }
    const renderer =
      this.rendererName && !resolved
        ? this.createResolvedRenderer_(this.rendererName)
        : this.createRenderer();
    if (!(renderer instanceof Promise)) {
      this.renderer_ = renderer;
      return renderer;
    }
    this.rendererLoading_ = renderer;
    renderer.then((loaded) => {
      if (this.rendererLoading_ !== renderer) {
        // cleared or disposed while loading
        loaded.dispose();
        return;
      }
      this.rendererLoading_ = null;
      this.renderer_ = loaded;
      this.changed();
    });
    return null;
  }

  /**
   * The renderer when there is no `renderer` option.
   * @return {import("../renderer.js").RendererName|undefined} Renderer, or
   * `undefined` for layers that cannot choose their renderer.
   * @protected
   */
  getDefaultRendererName() {
    return undefined;
  }

  /**
   * Creates the renderer once it is known which one can render.
   * @param {import("../renderer.js").RendererName} rendererName Requested renderer.
   * @return {Promise<RendererType>} The layer renderer.
   * @private
   */
  async createResolvedRenderer_(rendererName) {
    this.rendererName = await resolveRenderer(rendererName);
    return this.createRenderer();
  }

  /**
   * @return {boolean} The layer has a renderer.
   */
  hasRenderer() {
    return !!this.renderer_;
  }

  /**
   * Get the renderer this layer renders with. It is known by the layer's first
   * `prerender` event:
   *
   * ```js
   * layer.once('prerender', () => {
   *   const renderer = layer.getRendererName(); // 'canvas' or 'webgpu'
   * });
   * ```
   * @return {import("../renderer.js").RendererName|undefined} Renderer, or
   * `undefined` for layers that cannot choose their renderer.
   * @api
   */
  getRendererName() {
    return this.rendererName;
  }

  /**
   * @return {boolean} The layer's renderer is still loading.
   */
  isRendererLoading() {
    return !!this.rendererLoading_;
  }

  /**
   * Create a renderer for this layer. Layers whose renderer is loaded on demand
   * return a promise for it, and `getRenderer()` returns `null` until it is loaded.
   * @return {RendererType|Promise<RendererType>} A layer renderer.
   * @protected
   */
  createRenderer() {
    return /** @type {RendererType} */ (/** @type {unknown} */ (null));
  }

  /**
   * Lets an existing renderer know that the layer's style or declutter setting
   * changed, and triggers a re-render.
   * @protected
   */
  styleChanged() {
    this.renderer_?.handleStyleChange();
    this.changed();
  }

  /**
   * This will clear the renderer so that a new one can be created next time it is needed
   */
  clearRenderer() {
    this.rendererLoading_ = null;
    if (this.renderer_) {
      this.renderer_.dispose();
      this.renderer_ = null;
    }
  }

  /**
   * Clean up.
   * @override
   */
  disposeInternal() {
    if (this.featureEvents_) {
      this.featureEvents_.dispose();
      this.featureEvents_ = null;
    }
    this.clearRenderer();
    this.setSource(null);
    super.disposeInternal();
  }
}

/**
 * Return `true` if the layer is visible and if the provided view state
 * has resolution and zoom levels that are in range of the layer's min/max.
 * @param {State} layerState Layer state.
 * @param {import("../View.js").State} viewState View state.
 * @return {boolean} The layer is visible at the given view state.
 */
export function inView(layerState, viewState) {
  if (!layerState.visible) {
    return false;
  }
  const resolution = viewState.resolution;
  if (
    resolution < layerState.minResolution ||
    resolution >= layerState.maxResolution
  ) {
    return false;
  }
  const zoom = viewState.zoom;
  return zoom > layerState.minZoom && zoom <= layerState.maxZoom;
}

export default Layer;
