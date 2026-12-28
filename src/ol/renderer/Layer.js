/**
 * @module ol/renderer/Layer
 */
import ImageState from '../ImageState.js';
import Observable from '../Observable.js';
import EventType from '../events/EventType.js';
import {abstract} from '../util.js';

const maxStaleKeys = 5;

/**
 * @template {import("../layer/Layer.js").default} LayerType
 */
class LayerRenderer extends Observable {
  /**
   * @param {LayerType} layer Layer.
   */
  constructor(layer) {
    super();

    /**
     * The renderer is initialized and ready to render.
     * @type {boolean}
     */
    this.ready = true;

    /** @private */
    this.boundHandleImageChange_ = this.handleImageChange_.bind(this);

    /**
     * @private
     * @type {LayerType|undefined}
     */
    this.layer_ = layer;

    /**
     * @type {Array<string>}
     * @private
     */
    this.staleKeys_ = new Array();

    /**
     * @type {number}
     * @protected
     */
    this.maxStaleKeys = maxStaleKeys;

    /**
     * @type {string|undefined}
     * @protected
     */
    this.renderedSourceKey_;
  }

  /**
   * @return {Array<string>} Get the list of stale keys.
   */
  getStaleKeys() {
    return this.staleKeys_;
  }

  /**
   * @param {string} key The new stale key.
   */
  prependStaleKey(key) {
    this.staleKeys_.unshift(key);
    if (this.staleKeys_.length > this.maxStaleKeys) {
      this.staleKeys_.length = this.maxStaleKeys;
    }
  }

  /**
   * Remember the previous source key as stale when the key changes.
   * @param {string} sourceKey The current source key.
   * @protected
   */
  updateStaleKeys(sourceKey) {
    if (!this.renderedSourceKey_) {
      this.renderedSourceKey_ = sourceKey;
    } else if (this.renderedSourceKey_ !== sourceKey) {
      this.prependStaleKey(this.renderedSourceKey_);
      this.renderedSourceKey_ = sourceKey;
    }
  }

  /**
   * Features of this layer at a pixel, topmost first. This is what the layer's
   * feature events report.
   *
   * The default implementation answers synchronously with the map's
   * `forEachFeatureAtPixel`. A renderer that has to ask the GPU overrides
   * this and returns a promise instead; the layer then dispatches its feature
   * events when the promise resolves.
   * @param {import("../pixel.js").Pixel} pixel Pixel relative to the map viewport.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {boolean} [includeOccluded] Whether features that other
   * features cover at the pixel are wanted too. A renderer that has to ask the
   * GPU can answer faster without them. The default implementation always
   * includes them.
   * @param {Array<import("../geom/SimpleGeometry.js").default>} [geometries]
   * Filled with the geometries the features were drawn with, in their order.
   * @return {Array<import("../Feature.js").FeatureLike>|Promise<Array<import("../Feature.js").FeatureLike>>} Features.
   */
  queryFeatures(pixel, hitTolerance, includeOccluded, geometries) {
    const layer = this.getLayer();
    const map = layer.getMapInternal();
    /** @type {Array<import("../Feature.js").FeatureLike>} */
    const features = [];
    if (!map) {
      return features;
    }
    map.forEachFeatureAtPixel(
      pixel,
      (feature, layer, geometry) => {
        features.push(feature);
        geometries?.push(geometry);
      },
      {layerFilter: (candidate) => candidate === layer, hitTolerance},
    );
    return features;
  }

  /**
   * Whether this renderer can only find features asynchronously, with
   * {@link module:ol/renderer/Layer~LayerRenderer#forEachFeatureAtPixel}
   * instead of `forEachFeatureAtCoordinate`.
   * @return {boolean} Hit detection is asynchronous.
   */
  hasAsyncHitDetection() {
    return false;
  }

  /**
   * Calls back with the features of this layer at a pixel, topmost first. Only
   * used when {@link module:ol/renderer/Layer~LayerRenderer#hasAsyncHitDetection}
   * is `true`.
   * @param {import("../pixel.js").Pixel} pixel Pixel relative to the map viewport.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {function(import("../Feature.js").FeatureLike, import("../geom/SimpleGeometry.js").default): T} callback
   * Called with each feature and the geometry it was drawn with. A truthy
   * return value ends the query.
   * @return {Promise<T|undefined>} The first truthy callback result.
   * @template T
   */
  forEachFeatureAtPixel(pixel, hitTolerance, callback) {
    return Promise.resolve(undefined);
  }

  /**
   * Free what {@link module:ol/renderer/Layer~LayerRenderer#queryFeatures} holds
   * on to between queries. It is called when the layer has no feature event
   * listener left, and anything freed is made again by the next query.
   */
  releaseQueryResources() {}

  /**
   * @param {import("../pixel.js").Pixel} pixel Pixel.
   * @return {Uint8ClampedArray|Uint8Array|Float32Array|DataView|null} Pixel data.
   */
  getData(pixel) {
    return null;
  }

  /**
   * Determine whether render should be called.
   * @abstract
   * @param {import("../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Layer is ready to be rendered.
   */
  prepareFrame(frameState) {
    return abstract();
  }

  /**
   * Render the layer.
   * @abstract
   * @param {import("../Map.js").FrameState} frameState Frame state.
   * @param {HTMLElement|null} target Target that may be used to render content to.
   * @return {HTMLElement} The rendered element.
   */
  renderFrame(frameState, target) {
    return abstract();
  }

  /**
   * @abstract
   * @param {import("../coordinate.js").Coordinate} coordinate Coordinate.
   * @param {import("../Map.js").FrameState} frameState Frame state.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {import("./vector.js").FeatureCallback<T>} callback Feature callback.
   * @param {Array<import("./Map.js").HitMatch<T>>} matches The hit detected matches with tolerance.
   * @return {T|undefined} Callback result.
   * @template T
   */
  forEachFeatureAtCoordinate(
    coordinate,
    frameState,
    hitTolerance,
    callback,
    matches,
  ) {
    return undefined;
  }

  /**
   * @return {LayerType} Layer.
   */
  getLayer() {
    return /** @type {LayerType} */ (this.layer_);
  }

  /**
   * Perform action necessary to get the layer rendered after new fonts have loaded
   * @param {string} [fontKey] Key of the font that has loaded, as in
   * {@link module:ol/render/canvas.checkedFonts}.
   * @abstract
   */
  handleFontsChanged(fontKey) {}

  /**
   * Called when the layer's style or declutter setting changes. Renderers that
   * read them from the layer on every frame have nothing to do.
   */
  handleStyleChange() {}

  /**
   * Called when the layer is removed from its map. Renderers that hold
   * resources the garbage collector cannot free, like GPU memory, release
   * them here and recreate them when the layer is rendered again.
   */
  releaseResources() {}

  /**
   * Handle changes in image state.
   * @param {import("../events/Event.js").default} event Image change event.
   * @private
   */
  handleImageChange_(event) {
    const image = /** @type {import("../Image.js").default} */ (event.target);
    if (
      image.getState() === ImageState.LOADED ||
      image.getState() === ImageState.ERROR
    ) {
      this.renderIfReadyAndVisible();
    }
  }

  /**
   * Load the image if not already loaded, and register the image change
   * listener if needed.
   * @param {import("../Image.js").default} image Image.
   * @return {boolean} `true` if the image is already loaded, `false` otherwise.
   * @protected
   */
  loadImage(image) {
    let imageState = image.getState();
    if (imageState != ImageState.LOADED && imageState != ImageState.ERROR) {
      image.addEventListener(
        EventType.CHANGE,
        /** @type {import("../events.js").ListenerFunction} */ (
          this.boundHandleImageChange_
        ),
      );
    }
    if (imageState == ImageState.IDLE) {
      image.load();
      imageState = image.getState();
    }
    return imageState == ImageState.LOADED;
  }

  /**
   * @protected
   */
  renderIfReadyAndVisible() {
    const layer = this.getLayer();
    if (layer && layer.getVisible() && layer.getSourceState() === 'ready') {
      layer.changed();
    }
  }

  /**
   * @param {import("../Map.js").FrameState} frameState Frame state.
   */
  renderDeferred(frameState) {}

  /**
   * Called when all layers of the map are rendered.
   * @param {import("../Map.js").FrameState} frameState Frame state.
   */
  finishFrame(frameState) {}

  /**
   * Clean up.
   * @override
   */
  disposeInternal() {
    this.layer_ = undefined;
    super.disposeInternal();
  }
}

export default LayerRenderer;
