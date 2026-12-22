/**
 * @module ol/interaction/Translate
 */
import Collection from '../Collection.js';
import Feature from '../Feature.js';
import Event from '../events/Event.js';
import {always} from '../events/condition.js';
import {TRUE} from '../functions.js';
import {FeatureEventType} from '../layer/FeatureEvent.js';
import {equivalent, fromUserCoordinate} from '../proj.js';
import VectorSource from '../source/Vector.js';
import {getFeatureProjection} from '../source/featureprojection.js';
import AsyncFeatureListener from './AsyncFeatureListener.js';
import PointerInteraction from './Pointer.js';
import InteractionProperty from './Property.js';

/**
 * @enum {string}
 */
const TranslateEventType = {
  /**
   * Triggered upon feature translation start.
   * @event TranslateEvent#translatestart
   * @api
   */
  TRANSLATESTART: 'translatestart',
  /**
   * Triggered upon feature translation.
   * @event TranslateEvent#translating
   * @api
   */
  TRANSLATING: 'translating',
  /**
   * Triggered upon feature translation end.
   * @event TranslateEvent#translateend
   * @api
   */
  TRANSLATEEND: 'translateend',
};

/**
 * A function that takes a {@link module:ol/Feature~Feature} or
 * {@link module:ol/render/Feature~RenderFeature} and a
 * {@link module:ol/layer/Layer~Layer} and returns `true` if the feature may be
 * translated or `false` otherwise.
 * @typedef {function(Feature, import("../layer/Layer.js").default<import("../source/Source.js").default>):boolean} FilterFunction
 */

/**
 * @typedef {Object} Options
 * @property {import("../events/condition.js").Condition} [condition] A function that
 * takes a {@link module:ol/MapBrowserEvent~MapBrowserEvent} and returns a
 * boolean to indicate whether that event should be handled.
 * Default is {@link module:ol/events/condition.always}.
 * @property {Collection<Feature>} [features] Features contained in this collection will be able to be translated together.
 * @property {Array<import("../layer/Layer.js").default>|function(import("../layer/Layer.js").default<import("../source/Source.js").default>): boolean} [layers] A list of layers from which features should be
 * translated. Alternatively, a filter function can be provided. The
 * function will be called for each layer in the map and should return
 * `true` for layers that you want to be translatable. If the option is
 * absent, all visible layers will be considered translatable.
 * Not used if `features` is provided.
 * @property {FilterFunction} [filter] A function
 * that takes a {@link module:ol/Feature~Feature} and an
 * {@link module:ol/layer/Layer~Layer} and returns `true` if the feature may be
 * translated or `false` otherwise. Not used if `features` is provided.
 * @property {number} [hitTolerance=0] Hit-detection tolerance. Pixels inside the radius around the given position
 * will be checked for features.
 */

/**
 * @classdesc
 * Events emitted by {@link module:ol/interaction/Translate~Translate} instances
 * are instances of this type.
 */
export class TranslateEvent extends Event {
  /**
   * @param {TranslateEventType} type Type.
   * @param {Collection<Feature>} features The features translated.
   * @param {import("../coordinate.js").Coordinate} coordinate The event coordinate.
   * @param {import("../coordinate.js").Coordinate} startCoordinate The original coordinates before.translation started
   * @param {import("../MapBrowserEvent.js").default} mapBrowserEvent Map browser event.
   */
  constructor(type, features, coordinate, startCoordinate, mapBrowserEvent) {
    super(type);

    /**
     * The features being translated.
     * @type {Collection<Feature>}
     * @api
     */
    this.features = features;

    /**
     * The coordinate of the drag event.
     * @const
     * @type {import("../coordinate.js").Coordinate}
     * @api
     */
    this.coordinate = coordinate;

    /**
     * The coordinate of the start position before translation started.
     * @const
     * @type {import("../coordinate.js").Coordinate}
     * @api
     */
    this.startCoordinate = startCoordinate;

    /**
     * Associated {@link module:ol/MapBrowserEvent~MapBrowserEvent}.
     * @type {import("../MapBrowserEvent.js").default}
     * @api
     */
    this.mapBrowserEvent = mapBrowserEvent;
  }
}

/***
 * @template Return
 * @typedef {import("../Observable.js").OnSignature<import("../Observable.js").EventTypes, import("../events/Event.js").default, Return> &
 *   import("../Observable.js").OnSignature<import("../ObjectEventType.js").Types|
 *     'change:active', import("../Object.js").ObjectEvent, Return> &
 *   import("../Observable.js").OnSignature<'translateend'|'translatestart'|'translating', TranslateEvent, Return> &
 *   import("../Observable.js").CombinedOnSignature<import("../Observable.js").EventTypes|import("../ObjectEventType.js").Types|
 *     'change:active'|'translateend'|'translatestart'|'translating', Return>} TranslateOnSignature
 */

/**
 * @classdesc
 * Interaction for translating (moving) features.
 * If you want to translate multiple features in a single action (for example,
 * the collection used by a select interaction), construct the interaction with
 * the `features` option.
 *
 * @fires TranslateEvent
 * @api
 */
class Translate extends PointerInteraction {
  /**
   * @param {Options} [options] Options.
   */
  constructor(options) {
    options = options ? options : {};

    super(/** @type {import("./Pointer.js").Options} */ (options));

    /***
     * @type {TranslateOnSignature<import("../events.js").EventsKey>}
     */
    this.on;

    /***
     * @type {TranslateOnSignature<import("../events.js").EventsKey>}
     */
    this.once;

    /***
     * @type {TranslateOnSignature<void>}
     */
    this.un;

    /**
     * The last position we translated to.
     * @type {import("../coordinate.js").Coordinate|null}
     * @private
     */
    this.lastCoordinate_ = null;

    /**
     * The start position before translation started.
     * @type {import("../coordinate.js").Coordinate|null}
     * @private
     */
    this.startCoordinate_ = null;

    /**
     * @type {Collection<Feature>|null}
     * @private
     */
    this.features_ = options.features !== undefined ? options.features : null;

    /** @type {function(import("../layer/Layer.js").default<import("../source/Source.js").default>): boolean} */
    let layerFilter;
    if (options.layers && !this.features_) {
      if (typeof options.layers === 'function') {
        layerFilter = options.layers;
      } else {
        const layers = options.layers;
        layerFilter = function (layer) {
          return layers.includes(layer);
        };
      }
    } else {
      layerFilter = TRUE;
    }

    /**
     * @private
     * @type {function(import("../layer/Layer.js").default<import("../source/Source.js").default>): boolean}
     */
    this.layerFilter_ = layerFilter;

    /**
     * Layers that report features asynchronously are followed through their
     * `featurehover` events instead of the map's synchronous methods.
     * @private
     * @type {function(import("../layer/Layer.js").default<import("../source/Source.js").default>): boolean}
     */
    this.syncLayerFilter_ = (layer) =>
      !(layer && layer.hasAsyncFeatureQuery()) && layerFilter(layer);

    /**
     * @private
     */
    this.asyncFeatures_ = new AsyncFeatureListener(
      this.handleFeatureEvent_.bind(this),
    );

    /**
     * The features under the pointer, as last reported by each layer that
     * reports features asynchronously.
     * @private
     * @type {Map<import("../layer/Layer.js").default, Array<import("../Feature.js").FeatureLike>>}
     */
    this.hoveredFeatures_ = new Map();

    /**
     * The feature being dragged was found through an asynchronous layer.
     * @private
     * @type {boolean}
     */
    this.lastFeatureAsync_ = false;

    /**
     * @private
     * @type {FilterFunction}
     */
    this.filter_ = options.filter && !this.features_ ? options.filter : TRUE;

    /**
     * @private
     * @type {number}
     */
    this.hitTolerance_ = options.hitTolerance ? options.hitTolerance : 0;

    /**
     * @private
     * @type {import("../events/condition.js").Condition}
     */
    this.condition_ = options.condition ? options.condition : always;

    /**
     * @type {Feature}
     * @private
     */
    this.lastFeature_ = /** @type {Feature} */ (/** @type {unknown} */ (null));

    this.addChangeListener(
      InteractionProperty.ACTIVE,
      this.handleActiveChanged_,
    );
  }

  /**
   * Handle pointer down events.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @return {boolean} If the event was consumed.
   * @override
   */
  handleDownEvent(event) {
    if (!event.originalEvent || !this.condition_(event)) {
      return false;
    }
    const syncFeature = this.syncFeatureAtPixel_(event.pixel, event.map);
    this.lastFeature_ = /** @type {Feature} */ (
      syncFeature || this.hoveredFeature_()
    );
    this.lastFeatureAsync_ = !syncFeature && !!this.lastFeature_;
    if (!this.lastCoordinate_ && this.lastFeature_) {
      this.startCoordinate_ = event.coordinate;
      this.lastCoordinate_ = event.coordinate;
      this.handleMoveEvent(event);

      const features = this.features_ || new Collection([this.lastFeature_]);

      this.dispatchEvent(
        new TranslateEvent(
          TranslateEventType.TRANSLATESTART,
          features,
          event.coordinate,
          /** @type {import("../coordinate.js").Coordinate} */ (
            this.startCoordinate_
          ),
          event,
        ),
      );
      return true;
    }
    return false;
  }

  /**
   * Handle pointer up events.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @return {boolean} If the event was consumed.
   * @override
   */
  handleUpEvent(event) {
    if (this.lastCoordinate_) {
      this.lastCoordinate_ = null;
      this.handleMoveEvent(event);

      const features = this.features_ || new Collection([this.lastFeature_]);

      this.dispatchEvent(
        new TranslateEvent(
          TranslateEventType.TRANSLATEEND,
          features,
          event.coordinate,
          /** @type {import("../coordinate.js").Coordinate} */ (
            this.startCoordinate_
          ),
          event,
        ),
      );
      // cleanup
      this.startCoordinate_ = null;
      this.lastFeatureAsync_ = false;
      return true;
    }
    return false;
  }

  /**
   * Handle pointer drag events.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @override
   */
  handleDragEvent(event) {
    if (this.lastCoordinate_) {
      const newCoordinate = event.coordinate;
      const projection = event.map.getView().getProjection();

      const newViewCoordinate = fromUserCoordinate(newCoordinate, projection);
      const lastViewCoordinate = fromUserCoordinate(
        this.lastCoordinate_,
        projection,
      );
      const deltaX = newViewCoordinate[0] - lastViewCoordinate[0];
      const deltaY = newViewCoordinate[1] - lastViewCoordinate[1];

      const features = this.features_ || new Collection([this.lastFeature_]);

      features.forEach(function (feature) {
        const geom =
          /** @type {import("../geom/SimpleGeometry.js").default} */ (
            feature.getGeometry()
          );
        const featureProjection = getFeatureProjection(
          findSource(feature, event.map),
          projection,
        );
        if (equivalent(featureProjection, projection)) {
          geom.translate(deltaX, deltaY);
        } else {
          geom.transform(featureProjection, projection);
          geom.translate(deltaX, deltaY);
          geom.transform(projection, featureProjection);
        }
        feature.setGeometry(geom);
      });

      this.lastCoordinate_ = newCoordinate;

      this.dispatchEvent(
        new TranslateEvent(
          TranslateEventType.TRANSLATING,
          features,
          newCoordinate,
          /** @type {import("../coordinate.js").Coordinate} */ (
            this.startCoordinate_
          ),
          event,
        ),
      );
    }
  }

  /**
   * Handle pointer move events.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @override
   */
  handleMoveEvent(event) {
    this.updateCursor_(
      event.map,
      (!!this.lastCoordinate_ && this.lastFeatureAsync_) ||
        !!this.featuresAtPixel_(event.pixel, event.map),
    );
  }

  /**
   * Change the cursor to grab/grabbing if hovering any of the features managed
   * by the interaction.
   * @param {import("../Map.js").default} map Map.
   * @param {boolean} over The pointer is over a feature managed by the interaction.
   * @private
   */
  updateCursor_(map, over) {
    const elem = /** @type {HTMLElement} */ (map.getViewport());
    if (over) {
      elem.classList.remove(this.lastCoordinate_ ? 'ol-grab' : 'ol-grabbing');
      elem.classList.add(this.lastCoordinate_ ? 'ol-grabbing' : 'ol-grab');
    } else {
      elem.classList.remove('ol-grab', 'ol-grabbing');
    }
  }

  /**
   * Tests to see if the given coordinates intersects any of our selected
   * features. Features of layers that report asynchronously are the ones last
   * reported under the pointer, which is where the pointer was when it last
   * moved over a feature or off it.
   * @param {import("../pixel.js").Pixel} pixel Pixel coordinate to test for intersection.
   * @param {import("../Map.js").default} map Map to test the intersection on.
   * @return {Feature|undefined} Returns the feature found at the specified pixel
   * coordinates.
   * @private
   */
  featuresAtPixel_(pixel, map) {
    return this.syncFeatureAtPixel_(pixel, map) || this.hoveredFeature_();
  }

  /**
   * @param {import("../pixel.js").Pixel} pixel Pixel coordinate to test for intersection.
   * @param {import("../Map.js").default} map Map to test the intersection on.
   * @return {Feature|undefined} Returns the feature found at the specified pixel
   * coordinates, on layers that report synchronously.
   * @private
   */
  syncFeatureAtPixel_(pixel, map) {
    return map.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        if (!(feature instanceof Feature) || !this.filter_(feature, layer)) {
          return undefined;
        }
        if (this.features_ && !this.features_.getArray().includes(feature)) {
          return undefined;
        }
        return feature;
      },
      {
        layerFilter: this.syncLayerFilter_,
        hitTolerance: this.hitTolerance_,
      },
    );
  }

  /**
   * @return {Feature|undefined} The feature under the pointer on the topmost
   *     layer that reports one, among the layers that report asynchronously.
   * @private
   */
  hoveredFeature_() {
    for (const layer of this.asyncFeatures_.getLayers()) {
      const feature = this.hoveredFeatures_
        .get(layer)
        ?.find(
          (candidate) =>
            candidate instanceof Feature &&
            this.filter_(candidate, layer) &&
            (!this.features_ || this.features_.getArray().includes(candidate)),
        );
      if (feature) {
        return /** @type {Feature} */ (feature);
      }
    }
    return undefined;
  }

  /**
   * @param {import("../layer/FeatureEvent.js").default} event Feature event.
   * @private
   */
  handleFeatureEvent_(event) {
    this.hoveredFeatures_.set(event.layer, event.features);
    const map = this.getMap();
    if (map && !this.lastCoordinate_) {
      this.updateCursor_(map, !!this.hoveredFeature_());
    }
  }

  /**
   * Returns the Hit-detection tolerance.
   * @return {number} Hit tolerance in pixels.
   * @api
   */
  getHitTolerance() {
    return this.hitTolerance_;
  }

  /**
   * Hit-detection tolerance. Pixels inside the radius around the given position
   * will be checked for features.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @api
   */
  setHitTolerance(hitTolerance) {
    this.hitTolerance_ = hitTolerance;
  }

  /**
   * Remove the interaction from its current map and attach it to the new map.
   * Subclasses may set up event handlers to get notified about changes to
   * the map here.
   * @param {import("../Map.js").default} map Map.
   * @override
   */
  setMap(map) {
    const oldMap = this.getMap();
    super.setMap(map);
    this.updateState_(oldMap);
  }

  /**
   * @private
   */
  handleActiveChanged_() {
    this.updateState_(null);
  }

  /**
   * @param {import("../Map.js").default|null} oldMap Old map.
   * @private
   */
  updateState_(oldMap) {
    let map = this.getMap();
    const active = this.getActive();
    this.hoveredFeatures_.clear();
    this.asyncFeatures_.configure(
      map && active ? map : null,
      this.layerFilter_,
      [FeatureEventType.HOVER],
    );
    if (!map || !active) {
      map = map || oldMap;
      if (map) {
        const elem = /** @type {HTMLElement} */ (map.getViewport());
        elem.classList.remove('ol-grab', 'ol-grabbing');
      }
    }
  }
}

/**
 * @param {Feature} feature Feature.
 * @param {import("../Map.js").default} map Map.
 * @return {VectorSource|null} The source of the map that has the feature.
 */
function findSource(feature, map) {
  for (const layer of map.getAllLayers()) {
    const source = layer.getSource();
    if (source instanceof VectorSource && source.hasFeature(feature)) {
      return source;
    }
  }
  return null;
}

export default Translate;
