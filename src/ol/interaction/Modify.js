/**
 * @module ol/interaction/Modify
 */
import Collection from '../Collection.js';
import CollectionEventType from '../CollectionEventType.js';
import Feature from '../Feature.js';
import MapBrowserEventType from '../MapBrowserEventType.js';
import {
  closestOnSegment,
  distance as coordinateDistance,
  equals as coordinatesEqual,
  squaredDistance as squaredCoordinateDistance,
  squaredDistanceToSegment,
} from '../coordinate.js';
import Event from '../events/Event.js';
import {
  altKeyOnly,
  always,
  never,
  primaryAction,
  singleClick,
} from '../events/condition.js';
import {
  boundingExtent,
  buffer as bufferExtent,
  containsXY,
  createOrUpdateFromCoordinate as createExtent,
  intersects,
} from '../extent.js';
import Point from '../geom/Point.js';
import {fromCircle} from '../geom/Polygon.js';
import VectorLayer from '../layer/Vector.js';
import {
  fromUserCoordinate,
  fromUserExtent,
  getUserProjection,
  toUserCoordinate,
  toUserExtent,
} from '../proj.js';
import VectorSource from '../source/Vector.js';
import VectorEventType from '../source/VectorEventType.js';
import {createEditingStyle} from '../style/Style.js';
import {getUid} from '../util.js';
import PointerInteraction from './Pointer.js';
import {
  getCoordinate,
  getTraceTargetUpdate,
  getTraceTargets,
  interpolateCoordinate,
} from './tracing.js';

/**
 * The segment index assigned to a circle's center when
 * breaking up a circle into ModifySegmentDataType segments.
 * @type {number}
 */
const CIRCLE_CENTER_INDEX = 0;

/**
 * The segment index assigned to a circle's circumference when
 * breaking up a circle into ModifySegmentDataType segments.
 * @type {number}
 */
const CIRCLE_CIRCUMFERENCE_INDEX = 1;

const tempExtent = [0, 0, 0, 0];
/** @type {Array<import("../coordinate.js").Coordinate>} */
const tempSegment = [];

/**
 * @enum {string}
 */
const ModifyEventType = {
  /**
   * Triggered upon feature modification start
   * @event ModifyEvent#modifystart
   * @api
   */
  MODIFYSTART: 'modifystart',
  /**
   * Triggered upon feature modification end
   * @event ModifyEvent#modifyend
   * @api
   */
  MODIFYEND: 'modifyend',
};

/**
 * A segment of a geometry, found when it is needed. For a circle, `start` is
 * {@link CIRCLE_CENTER_INDEX} or {@link CIRCLE_CIRCUMFERENCE_INDEX}.
 * @typedef {Object} SegmentData
 * @property {Feature} feature Feature.
 * @property {import("../geom/SimpleGeometry.js").default} geometry Geometry.
 * @property {number} start Flat offset of the first vertex.
 * @property {number} end Flat offset of the second vertex.
 * @property {number} partStart Flat offset where the line or ring starts.
 * @property {number} partEnd Flat offset where the line or ring ends.
 * @property {Array<Array<number>>} segment Segment.
 */

/**
 * A function that takes a {@link module:ol/Feature~Feature} and  returns `true` if
 * the feature may be modified or `false` otherwise.
 * @typedef {function(Feature):boolean} FilterFunction
 */

/**
 * @typedef {[SegmentData, number]} DragSegment
 */

/**
 * @typedef {Object} SegmentsByFeature
 * @property {SegmentData} [right] Right segment.
 * @property {SegmentData} [left] Left segment.
 */

/**
 * @typedef {Object} Options
 * @property {import("../events/condition.js").Condition} [condition] A function that
 * takes a {@link module:ol/MapBrowserEvent~MapBrowserEvent} and returns a
 * boolean to indicate whether that event will be considered to add or move a
 * vertex to the sketch. Default is
 * {@link module:ol/events/condition.primaryAction}.
 * @property {import("../events/condition.js").Condition} [deleteCondition] A function
 * that takes a {@link module:ol/MapBrowserEvent~MapBrowserEvent} and returns a
 * boolean to indicate whether that event should be handled. By default,
 * {@link module:ol/events/condition.singleClick} with
 * {@link module:ol/events/condition.altKeyOnly} results in a vertex deletion.
 * This combination is handled by wrapping the two condition checks in a single function:
 * ```js
 * import { altKeyOnly, singleClick } from 'ol/events/condition.js';
 *
 * function (event) {
 *   return altKeyOnly(event) && singleClick(event)
 * }
 * ```
 * @property {import("../events/condition.js").Condition} [insertVertexCondition] A
 * function that takes a {@link module:ol/MapBrowserEvent~MapBrowserEvent} and
 * returns a boolean to indicate whether a new vertex should be added to the sketch
 * features. Default is {@link module:ol/events/condition.always}.
 * @property {number} [pixelTolerance=10] Pixel tolerance for considering the
 * pointer close enough to a segment or vertex for editing.
 * @property {import("../style/Style.js").StyleLike|import("../style/flat.js").FlatStyleLike} [style]
 * Style used for the modification point or vertex. For linestrings and polygons, this will
 * be the affected vertex, for circles a point along the circle, and for points the actual
 * point. If not configured, the default edit style is used (see {@link module:ol/style/Style~Style}).
 * When using a style function, the point feature passed to the function will have an `existing` property -
 * indicating whether there is an existing vertex underneath or not, a `features`
 * property - an array whose entries are the features that are being modified, and a `geometries`
 * property - an array whose entries are the geometries that are being modified. Both arrays are
 * in the same order. The `geometries` are only useful when modifying geometry collections, where
 * the geometry will be the particular geometry from the collection that is being modified.
 * @property {VectorSource} [source] The vector source with
 * features to modify.  If a vector source is not provided, a feature collection
 * must be provided with the `features` option.
 * @property {boolean|import("../layer/BaseVector.js").default<any, any, any>} [hitDetection] When configured, point
 * features will be considered for modification based on their visual appearance, instead of being within
 * the `pixelTolerance` from the pointer location. When a {@link module:ol/layer/BaseVector~BaseVectorLayer} is
 * provided, only the rendered representation of the features on that layer will be considered.
 * @property {Collection<Feature>} [features]
 * The features the interaction works on.  If a feature collection is not
 * provided, a vector source must be provided with the `source` option.
 * @property {FilterFunction} [filter] A function that takes a {@link module:ol/Feature~Feature}
 * and returns `true` if the feature may be modified or `false` otherwise.
 * @property {boolean|import("../events/condition.js").Condition} [trace=false] Trace a portion of another geometry.
 * Tracing starts when two neighboring vertices are dragged onto a trace target, without any other modification in between..
 * @property {VectorSource} [traceSource] Source for features to trace.  If tracing is active and a `traceSource` is
 * not provided, the interaction's `source` will be used.  Tracing requires that the interaction is configured with
 * either a `traceSource` or a `source`.
 * @property {boolean} [wrapX=false] Wrap the world horizontally on the sketch
 * overlay.
 * @property {boolean} [snapToPointer=!hitDetection] The vertex, point or segment being modified snaps to the
 * pointer coordinate when clicked within the `pixelTolerance`.
 * @property {function(import("../coordinate.js").Coordinate, import("../coordinate.js").Coordinate): boolean} [sharedVerticesEqual]
 * A function that takes two coordinates and returns whether they should be
 * considered equal for vertex matching purposes. By default, all coordinate
 * dimensions are compared. This is useful when features have mixed coordinate
 * dimensions (e.g., XY and XYZ) but should still be treated as sharing vertices
 * at the same 2D position.
 */

/**
 * @classdesc
 * Events emitted by {@link module:ol/interaction/Modify~Modify} instances are
 * instances of this type.
 */
export class ModifyEvent extends Event {
  /**
   * @param {ModifyEventType} type Type.
   * @param {Collection<Feature>} features
   * The features modified.
   * @param {import("../MapBrowserEvent.js").default|null} mapBrowserEvent
   * Associated {@link module:ol/MapBrowserEvent~MapBrowserEvent}.
   */
  constructor(type, features, mapBrowserEvent) {
    super(type);

    /**
     * The features being modified.
     * @type {Collection<Feature>}
     * @api
     */
    this.features = features;

    /**
     * Associated {@link module:ol/MapBrowserEvent~MapBrowserEvent}.
     * @type {import("../MapBrowserEvent.js").default|null}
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
 *   import("../Observable.js").OnSignature<'modifyend'|'modifystart', ModifyEvent, Return> &
 *   import("../Observable.js").CombinedOnSignature<import("../Observable.js").EventTypes|import("../ObjectEventType.js").Types|
 *     'change:active'|'modifyend'|'modifystart', Return>} ModifyOnSignature
 */

/**
 * @classdesc
 * Interaction for modifying feature geometries.  To modify features that have
 * been added to an existing source, construct the modify interaction with the
 * `source` option.  If you want to modify features in a collection (for example,
 * the collection used by a select interaction), construct the interaction with
 * the `features` option.  The interaction must be constructed with either a
 * `source` or `features` option.
 *
 * Cartesian distance from the pointer is used to determine the features that
 * will be modified. This means that geometries will only be considered for
 * modification when they are within the configured `pixelTolerance`. For point
 * geometries, the `hitDetection` option can be used to match their visual
 * appearance.
 *
 * By default, the interaction will allow deletion of vertices when the `alt`
 * key is pressed.  To configure the interaction with a different condition
 * for deletion, use the `deleteCondition` option.
 * @fires ModifyEvent
 * @api
 */
class Modify extends PointerInteraction {
  /**
   * @param {Options} options Options.
   */
  constructor(options) {
    super(/** @type {import("./Pointer.js").Options} */ (options));

    //Maintain a ref to event handlers for later unregistering
    /** @private */
    this.handleSourceAdd_ = this.handleSourceAdd_.bind(this);

    /** @private */
    this.handleSourceRemove_ = this.handleSourceRemove_.bind(this);

    /** @private */
    this.handleExternalCollectionAdd_ =
      this.handleExternalCollectionAdd_.bind(this);

    /** @private */
    this.handleExternalCollectionRemove_ =
      this.handleExternalCollectionRemove_.bind(this);

    /***
     * @type {ModifyOnSignature<import("../events.js").EventsKey>}
     */
    this.on;

    /***
     * @type {ModifyOnSignature<import("../events.js").EventsKey>}
     */
    this.once;

    /***
     * @type {ModifyOnSignature<void>}
     */
    this.un;

    /**
     * @private
     * @type {import("../events/condition.js").Condition}
     */
    this.condition_ = options.condition ? options.condition : primaryAction;

    /**
     * @private
     * @param {import("../MapBrowserEvent.js").default} mapBrowserEvent Browser event.
     * @return {boolean} Combined condition result.
     */
    this.defaultDeleteCondition_ = function (mapBrowserEvent) {
      return altKeyOnly(mapBrowserEvent) && singleClick(mapBrowserEvent);
    };

    /**
     * @type {import("../events/condition.js").Condition}
     * @private
     */
    this.deleteCondition_ = options.deleteCondition
      ? options.deleteCondition
      : this.defaultDeleteCondition_;

    /**
     * @type {import("../events/condition.js").Condition}
     * @private
     */
    this.insertVertexCondition_ = options.insertVertexCondition
      ? options.insertVertexCondition
      : always;

    /**
     * Editing vertex.
     * @type {Feature<Point>|null}
     * @private
     */
    this.vertexFeature_ = null;

    /**
     * Segments intersecting {@link this.vertexFeature_} by segment uid.
     * @type {Object<string, boolean>|null}
     * @private
     */
    this.vertexSegments_ = null;

    /**
     * @type {import("../coordinate.js").Coordinate}
     * @private
     */
    this.lastCoordinate_ = [0, 0];

    /**
     * Tracks if the next `singleclick` event should be ignored to prevent
     * accidental deletion right after vertex creation.
     * @type {boolean}
     * @private
     */
    this.ignoreNextSingleClick_ = false;

    /**
     * @type {Collection<Feature>|null}
     * @private
     */
    this.featuresBeingModified_ = null;

    /**
     * @type {number}
     * @private
     */
    this.pixelTolerance_ =
      options.pixelTolerance !== undefined ? options.pixelTolerance : 10;

    /**
     * @type {boolean}
     * @private
     */
    this.snappedToVertex_ = false;

    /**
     * @type {Array<DragSegment>}
     * @private
     */
    this.dragSegments_ = [];

    /**
     * Draw overlay where sketch features are drawn.
     * @type {VectorLayer}
     * @private
     */
    this.overlay_ = new VectorLayer({
      source: new VectorSource({
        useSpatialIndex: false,
        wrapX: !!options.wrapX,
      }),
      style: options.style ? options.style : getDefaultStyleFunction(),
      updateWhileAnimating: true,
      updateWhileInteracting: true,
    });

    /**
     * @type {VectorSource|null}
     * @private
     */
    this.source_ = null;

    /**
     * @type {VectorSource|null}
     * @private
     */
    this.traceSource_ = options.traceSource || options.source || null;

    /**
     * @type {import("../events/condition.js").Condition}
     * @private
     */
    this.traceCondition_;
    this.setTrace(options.trace || false);

    /**
     * @type {import('./tracing.js').TraceState}
     * @private
     */
    this.traceState_ = {active: false};

    /**
     * @type {Array<DragSegment>|null}
     * @private
     */
    this.traceSegments_ = null;

    /**
     * @type {boolean|import("../layer/BaseVector.js").default<any, any, any>|null}
     * @private
     */
    this.hitDetection_ = null;

    /**
     * @private
     * @type {FilterFunction}
     */
    this.filter_ = options.filter ? options.filter : () => true;

    /**
     * @private
     * @type {function(import("../coordinate.js").Coordinate, import("../coordinate.js").Coordinate): boolean}
     */
    this.coordinatesEqual_ = options.sharedVerticesEqual
      ? options.sharedVerticesEqual
      : coordinatesEqual;

    if (!(options.features || options.source)) {
      throw new Error(
        'The modify interaction requires features collection or a source',
      );
    }
    /**
     * @type {Collection<Feature>|null}
     * @private
     */
    this.featuresCollection_ = options.features || null;
    if (options.features) {
      options.features.addEventListener(
        CollectionEventType.ADD,
        /** @type {import("../events.js").Listener} */ (
          this.handleExternalCollectionAdd_
        ),
      );
      options.features.addEventListener(
        CollectionEventType.REMOVE,
        /** @type {import("../events.js").Listener} */ (
          this.handleExternalCollectionRemove_
        ),
      );
    } else {
      const source = /** @type {VectorSource} */ (options.source);
      source.addEventListener(
        VectorEventType.ADDFEATURE,
        /** @type {import("../events.js").Listener} */ (this.handleSourceAdd_),
      );
      source.addEventListener(
        VectorEventType.REMOVEFEATURE,
        /** @type {import("../events.js").Listener} */ (
          this.handleSourceRemove_
        ),
      );
      this.source_ = source;
    }

    if (options.hitDetection) {
      this.hitDetection_ = options.hitDetection;
    }

    /**
     * @type {import("../MapBrowserEvent.js").default|null}
     * @private
     */
    this.lastPointerEvent_ = null;

    /**
     * Delta (x, y in map units) between matched vertex and pointer vertex.
     * @type {Array<number>}
     * @private
     */
    this.delta_ = [0, 0];

    /**
     * @private
     */
    this.snapToPointer_ =
      options.snapToPointer === undefined
        ? !this.hitDetection_
        : options.snapToPointer;
  }

  /**
   * Toggle tracing mode or set a tracing condition.
   *
   * @param {boolean|import("../events/condition.js").Condition} trace A boolean to toggle tracing mode or an event
   *     condition that will be checked when a feature is clicked to determine if tracing should be active.
   */
  setTrace(trace) {
    let condition;
    if (!trace) {
      condition = never;
    } else if (trace === true) {
      condition = always;
    } else {
      condition = trace;
    }
    this.traceCondition_ = condition;
  }

  /**
   * The features that may be modified and whose extent intersects the extent.
   * @param {import("../extent.js").Extent} extent Extent.
   * @return {Array<Feature>} Features.
   * @private
   */
  getFeaturesInExtent_(extent) {
    const projection = /** @type {import("../Map.js").default} */ (
      this.getMap()
    )
      .getView()
      .getProjection();
    const features = this.source_
      ? this.source_.getFeaturesInExtent(extent)
      : /** @type {Collection<Feature>} */ (this.featuresCollection_)
          .getArray()
          .filter((feature) => {
            const geometry = feature.getGeometry();
            return (
              !!geometry &&
              intersects(extent, getModifyExtent(geometry, projection))
            );
          });
    return features.filter(this.filter_);
  }

  /**
   * @param {import("../Feature.js").FeatureLike} feature Feature.
   * @return {boolean} The feature may be modified.
   * @private
   */
  isModifiable_(feature) {
    if (!(feature instanceof Feature) || !this.filter_(feature)) {
      return false;
    }
    return this.source_
      ? this.source_.hasFeature(feature)
      : /** @type {Collection<Feature>} */ (this.featuresCollection_)
          .getArray()
          .includes(feature);
  }

  /**
   * The segments of modifiable features whose extent intersects the extent.
   * @param {import("../extent.js").Extent} extent Extent.
   * @return {Array<SegmentData>} Segments.
   * @private
   */
  getSegmentsInExtent_(extent) {
    /** @type {Array<SegmentData>} */
    const segments = [];
    const projection = /** @type {import("../Map.js").default} */ (
      this.getMap()
    )
      .getView()
      .getProjection();
    for (const feature of this.getFeaturesInExtent_(extent)) {
      addSegments(segments, feature, feature.getGeometry(), extent, projection);
    }
    return segments;
  }

  /**
   * Updates the vertex after features were added or removed.
   * @private
   */
  handleFeaturesChange_() {
    const map = this.getMap();
    if (
      map &&
      map.isRendered() &&
      this.getActive() &&
      !this.handlingDownUpSequence
    ) {
      this.handlePointerAtPixel_(this.lastCoordinate_);
    }
  }

  /**
   * @param {Feature} feature Feature.
   * @private
   */
  handleFeatureRemove_(feature) {
    this.dragSegments_ = this.dragSegments_.filter(
      ([segmentData]) => segmentData.feature !== feature,
    );
    this.handleFeaturesChange_();
  }

  /**
   * @param {import("../MapBrowserEvent.js").default} evt Map browser event.
   * @param {Array<SegmentData>} segments The segments subject to modification.
   * @private
   */
  willModifyFeatures_(evt, segments) {
    if (!this.featuresBeingModified_) {
      this.featuresBeingModified_ = new Collection();
      const features = this.featuresBeingModified_.getArray();
      for (let i = 0, ii = segments.length; i < ii; ++i) {
        const feature = segments[i].feature;
        if (feature && !features.includes(feature)) {
          this.featuresBeingModified_.push(feature);
        }
      }
      if (this.featuresBeingModified_.getLength() === 0) {
        this.featuresBeingModified_ = null;
      } else {
        this.dispatchEvent(
          new ModifyEvent(
            ModifyEventType.MODIFYSTART,
            this.featuresBeingModified_,
            evt,
          ),
        );
      }
    }
  }

  /**
   * Activate or deactivate the interaction.
   * @param {boolean} active Active.
   * @observable
   * @api
   * @override
   */
  setActive(active) {
    if (this.vertexFeature_ && !active) {
      /** @type {VectorSource} */ (this.overlay_.getSource()).removeFeature(
        this.vertexFeature_,
      );
      this.vertexFeature_ = null;
    }
    super.setActive(active);
  }

  /**
   * Remove the interaction from its current map and attach it to the new map.
   * Subclasses may set up event handlers to get notified about changes to
   * the map here.
   * @param {import("../Map.js").default} map Map.
   * @override
   */
  setMap(map) {
    this.overlay_.setMap(map);
    super.setMap(map);
  }

  /**
   * Get the overlay layer that this interaction renders the modification point or vertex to.
   * @return {VectorLayer} Overlay layer.
   * @api
   */
  getOverlay() {
    return this.overlay_;
  }

  /**
   * @param {import("../source/Vector.js").VectorSourceEvent} event Event.
   * @private
   */
  handleSourceAdd_(event) {
    if (event.feature) {
      this.handleFeaturesChange_();
    }
  }

  /**
   * @param {import("../source/Vector.js").VectorSourceEvent} event Event.
   * @private
   */
  handleSourceRemove_(event) {
    const feature = event.feature;
    if (feature) {
      this.handleFeatureRemove_(feature);
    }
  }

  /**
   * @param {import("../Collection.js").CollectionEvent<Feature>} event Event.
   * @private
   */
  handleExternalCollectionAdd_(event) {
    if (event.element) {
      this.handleFeaturesChange_();
    }
  }

  /**
   * @param {import("../Collection.js").CollectionEvent<Feature>} event Event.
   * @private
   */
  handleExternalCollectionRemove_(event) {
    const feature = event.element;
    if (feature) {
      this.handleFeatureRemove_(feature);
    }
  }

  /**
   * @param {import("../coordinate.js").Coordinate} coordinates Coordinates.
   * @param {Array<Feature>} features The features being modified.
   * @param {Array<import("../geom/SimpleGeometry.js").default>} geometries The geometries being modified.
   * @param {boolean} existing The vertex represents an existing vertex.
   * @return {Feature} Vertex feature.
   * @private
   */
  createOrUpdateVertexFeature_(coordinates, features, geometries, existing) {
    let vertexFeature = this.vertexFeature_;
    if (!vertexFeature) {
      vertexFeature = new Feature(new Point(coordinates));
      this.vertexFeature_ = vertexFeature;
      /** @type {VectorSource} */ (this.overlay_.getSource()).addFeature(
        vertexFeature,
      );
    } else {
      const geometry = /** @type {Point} */ (vertexFeature.getGeometry());
      geometry.setCoordinates(coordinates);
    }
    vertexFeature.set('features', features);
    vertexFeature.set('geometries', geometries);
    vertexFeature.set('existing', existing);
    return vertexFeature;
  }

  /**
   * Handles the {@link module:ol/MapBrowserEvent~MapBrowserEvent map browser event} and may modify the geometry.
   * @param {import("../MapBrowserEvent.js").default} mapBrowserEvent Map browser event.
   * @return {boolean} `false` to stop event propagation.
   * @override
   */
  handleEvent(mapBrowserEvent) {
    if (!mapBrowserEvent.originalEvent) {
      return true;
    }
    this.lastPointerEvent_ = mapBrowserEvent;

    let handled;
    if (
      !mapBrowserEvent.map.getView().getInteracting() &&
      mapBrowserEvent.type == MapBrowserEventType.POINTERMOVE &&
      !this.handlingDownUpSequence
    ) {
      this.handlePointerMove_(mapBrowserEvent);
    }
    if (this.vertexFeature_ && this.deleteCondition_(mapBrowserEvent)) {
      if (
        mapBrowserEvent.type != MapBrowserEventType.SINGLECLICK ||
        !this.ignoreNextSingleClick_
      ) {
        handled = this.removePoint();
      } else {
        handled = true;
      }
    }

    if (mapBrowserEvent.type == MapBrowserEventType.SINGLECLICK) {
      this.ignoreNextSingleClick_ = false;
    }

    return super.handleEvent(mapBrowserEvent) && !handled;
  }

  /**
   * @param {import("../coordinate.js").Coordinate} pixelCoordinate Pixel coordinate.
   * @return {Array<SegmentData>|undefined} Insert vertices and update drag segments.
   * @private
   */
  findInsertVerticesAndUpdateDragSegments_(pixelCoordinate) {
    this.handlePointerAtPixel_(pixelCoordinate);
    this.dragSegments_.length = 0;
    this.featuresBeingModified_ = null;
    const vertexFeature = this.vertexFeature_;
    if (!vertexFeature) {
      return;
    }

    const projection = /** @type {import("../Map.js").default} */ (
      this.getMap()
    )
      .getView()
      .getProjection();
    /** @type {Array<SegmentData>} */
    const insertVertices = [];
    const vertex = /** @type {Point} */ (
      vertexFeature.getGeometry()
    ).getCoordinates();
    const segmentDataMatches = this.getSegmentsInExtent_(
      boundingExtent([vertex]),
    );
    /** @type {Object<string, Array<SegmentData|null>>} */
    const componentSegments = {};
    segmentDataMatches.sort(compareStarts);
    for (let i = 0, ii = segmentDataMatches.length; i < ii; ++i) {
      const segmentDataMatch = segmentDataMatches[i];
      const segment = segmentDataMatch.segment;
      const geometry = segmentDataMatch.geometry;
      const type = geometry.getType();
      const uid = componentKey(segmentDataMatch);
      if (!componentSegments[uid]) {
        componentSegments[uid] = new Array(2);
      }

      if (type === 'Circle') {
        if (segmentDataMatch.start === CIRCLE_CIRCUMFERENCE_INDEX) {
          const closestVertex = closestOnSegmentData(
            pixelCoordinate,
            segmentDataMatch,
            projection,
          );
          if (
            this.coordinatesEqual_(closestVertex, vertex) &&
            !componentSegments[uid][0]
          ) {
            this.dragSegments_.push([segmentDataMatch, 0]);
            componentSegments[uid][0] = segmentDataMatch;
          }
          continue;
        }
      }

      if (
        this.coordinatesEqual_(segment[0], vertex) &&
        !componentSegments[uid][0]
      ) {
        this.dragSegments_.push([segmentDataMatch, 0]);
        componentSegments[uid][0] = segmentDataMatch;
        continue;
      }

      if (
        this.coordinatesEqual_(segment[1], vertex) &&
        !componentSegments[uid][1]
      ) {
        const leftSegment = componentSegments[uid][0];
        if (leftSegment && leftSegment.start === leftSegment.partStart) {
          // a closed line is not dragged by its connecting vertex
          if (type === 'LineString' || type === 'MultiLineString') {
            continue;
          }
          // the other segment of a ring's first vertex is its closing segment
          if (
            (type === 'Polygon' || type === 'MultiPolygon') &&
            segmentDataMatch.end !==
              segmentDataMatch.partEnd - geometry.getStride()
          ) {
            continue;
          }
        }

        this.dragSegments_.push([segmentDataMatch, 1]);
        componentSegments[uid][1] = segmentDataMatch;
        continue;
      }

      if (
        segmentKey(segmentDataMatch) in
          /** @type {Object<string, boolean>} */ (this.vertexSegments_) &&
        !componentSegments[uid][0] &&
        !componentSegments[uid][1]
      ) {
        insertVertices.push(segmentDataMatch);
      }
    }

    return insertVertices;
  }

  /**
   * @private
   */
  deactivateTrace_() {
    this.traceState_ = {active: false};
  }

  /**
   * Determine whether a trace from `fromIndex` to `toIndex` passes at least one
   * vertex of the target (i.e. whether it would add any traced coordinates).
   * The index math mirrors {@link addTracedCoordinates_}.
   * @param {number} fromIndex The start index.
   * @param {number} toIndex The end index.
   * @return {boolean} At least one target vertex lies between the indices.
   * @private
   */
  tracePassesVertex_(fromIndex, toIndex) {
    if (fromIndex === toIndex) {
      return false;
    }
    if (fromIndex < toIndex) {
      const start = Math.ceil(fromIndex);
      let end = Math.floor(toIndex);
      if (end === toIndex) {
        end -= 1;
      }
      return start <= end;
    }
    const start = Math.floor(fromIndex);
    let end = Math.ceil(toIndex);
    if (end === toIndex) {
      end += 1;
    }
    return start >= end;
  }

  /**
   * Update the trace.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @return {import('../coordinate.js').Coordinate|undefined} The coordinate the
   * dragged vertex was snapped onto a target edge, if any.
   * @private
   */
  updateTrace_(event) {
    const traceState = this.traceState_;
    if (!traceState.active) {
      return;
    }

    if (traceState.targetIndex === -1) {
      // check if we are ready to pick a target
      const startPx = event.map.getPixelFromCoordinate(
        /** @type {import("../coordinate.js").Coordinate} */ (
          traceState.startCoord
        ),
      );
      if (coordinateDistance(startPx, event.pixel) < this.pixelTolerance_) {
        return;
      }
    }

    const updatedTraceTarget = getTraceTargetUpdate(
      event.coordinate,
      traceState,
      event.map,
      this.pixelTolerance_,
    );

    if (
      traceState.targetIndex === -1 &&
      Math.sqrt(updatedTraceTarget.closestTargetDistance) /
        /** @type {number} */ (event.map.getView().getResolution()) >
        this.pixelTolerance_
    ) {
      return;
    }

    // Only commit to tracing a target once the drag has passed one of its
    // vertices.  Before that we still snap the dragged vertex onto the target
    // edge (below), but we keep `targetIndex` at -1 so that pulling the pointer
    // beyond the tolerance releases the vertex instead of getting stuck on the
    // target.
    let commit = true;
    if (traceState.targetIndex === -1) {
      const candidateTarget =
        /** @type {Array<import('./tracing.js').TraceTarget>} */ (
          traceState.targets
        )[updatedTraceTarget.index];
      commit = this.tracePassesVertex_(
        candidateTarget.startIndex,
        updatedTraceTarget.endIndex,
      );
    }

    if (commit) {
      if (traceState.targetIndex !== updatedTraceTarget.index) {
        // target changed
        if (traceState.targetIndex !== -1) {
          // remove points added during previous trace
          const oldTarget =
            /** @type {Array<import('./tracing.js').TraceTarget>} */ (
              traceState.targets
            )[/** @type {number} */ (traceState.targetIndex)];
          this.removeTracedCoordinates_(
            oldTarget.startIndex,
            oldTarget.endIndex,
          );
        }
        // add points for the new target
        const newTarget =
          /** @type {Array<import('./tracing.js').TraceTarget>} */ (
            traceState.targets
          )[updatedTraceTarget.index];
        this.addTracedCoordinates_(
          newTarget,
          newTarget.startIndex,
          updatedTraceTarget.endIndex,
        );
      } else {
        // target stayed the same
        const target =
          /** @type {Array<import('./tracing.js').TraceTarget>} */ (
            traceState.targets
          )[/** @type {number} */ (traceState.targetIndex)];
        this.addOrRemoveTracedCoordinates_(target, updatedTraceTarget.endIndex);
      }

      // modify the state with updated info
      traceState.targetIndex = updatedTraceTarget.index;
      /** @type {Array<import('./tracing.js').TraceTarget>} */ (
        traceState.targets
      )[traceState.targetIndex].endIndex = updatedTraceTarget.endIndex;
    }

    // Snap the dragged vertex (the moving end of the trace) onto the target
    // edge so that the trace follows edges, not only vertices, and the geometry
    // stays consistent with the vertex marker.  Moving all of the dragged
    // vertex' segments keeps polygon rings closed.
    const snapTarget =
      /** @type {Array<import('./tracing.js').TraceTarget>} */ (
        traceState.targets
      )[updatedTraceTarget.index];
    const snappedVertex = interpolateCoordinate(
      snapTarget.coordinates,
      updatedTraceTarget.endIndex,
    );
    for (const dragSegment of this.dragSegments_) {
      this.updateGeometry_(snappedVertex.slice(), dragSegment);
    }
    return snappedVertex;
  }

  /**
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @return {Array<import("../Feature.js").default>} Features.
   * @private
   */
  getTraceCandidates_(event) {
    const map = /** @type {import("../Map.js").default} */ (this.getMap());
    const tolerance = this.pixelTolerance_;
    const lowerLeft = map.getCoordinateFromPixel([
      event.pixel[0] - tolerance,
      event.pixel[1] + tolerance,
    ]);
    const upperRight = map.getCoordinateFromPixel([
      event.pixel[0] + tolerance,
      event.pixel[1] - tolerance,
    ]);
    const extent = boundingExtent([lowerLeft, upperRight]);
    const features = /** @type {VectorSource} */ (
      this.traceSource_
    ).getFeaturesInExtent(extent);
    return features;
  }

  /**
   * Activate or deactivate trace state based on a browser event.
   * @param {import("../MapBrowserEvent.js").default} event Event.
   * @private
   */
  toggleTraceState_(event) {
    if (!this.traceSource_ || !this.traceCondition_(event)) {
      return;
    }

    if (this.traceState_.active) {
      this.deactivateTrace_();
      this.traceSegments_ = null;
      return;
    }

    const features = this.getTraceCandidates_(event);
    if (features.length === 0) {
      return;
    }

    const targets = getTraceTargets(event.coordinate, features);
    if (targets.length) {
      this.traceState_ = {
        active: true,
        startCoord: event.coordinate.slice(),
        targets: targets,
        targetIndex: -1,
      };
    }
  }

  /**
   * @param {import('./tracing.js').TraceTarget} target The trace target.
   * @param {number} endIndex The new end index of the trace.
   * @private
   */
  addOrRemoveTracedCoordinates_(target, endIndex) {
    // three cases to handle:
    //  1. traced in the same direction and points need adding
    //  2. traced in the same direction and points need removing
    //  3. traced in a new direction
    const previouslyForward = target.startIndex <= target.endIndex;
    const currentlyForward = target.startIndex <= endIndex;
    if (previouslyForward === currentlyForward) {
      // same direction
      if (
        (previouslyForward && endIndex > target.endIndex) ||
        (!previouslyForward && endIndex < target.endIndex)
      ) {
        // case 1 - add new points
        this.addTracedCoordinates_(target, target.endIndex, endIndex);
      } else if (
        (previouslyForward && endIndex < target.endIndex) ||
        (!previouslyForward && endIndex > target.endIndex)
      ) {
        // case 2 - remove old points
        this.removeTracedCoordinates_(endIndex, target.endIndex);
      }
    } else {
      // case 3 - remove old points, add new points
      this.removeTracedCoordinates_(target.startIndex, target.endIndex);
      this.addTracedCoordinates_(target, target.startIndex, endIndex);
    }
  }

  /**
   * Moves the offsets of the drag segments of a geometry at or after an offset,
   * after vertices were inserted or removed.
   * @param {import("../geom/SimpleGeometry.js").default} geometry Geometry.
   * @param {number} from Offsets at or after this one move.
   * @param {number} delta Delta.
   * @private
   */
  shiftDragSegments_(geometry, from, delta) {
    for (const [segmentData] of this.dragSegments_) {
      if (segmentData.geometry !== geometry) {
        continue;
      }
      if (segmentData.start >= from) {
        segmentData.start += delta;
      }
      if (segmentData.end >= from) {
        segmentData.end += delta;
      }
      if (segmentData.partStart >= from) {
        segmentData.partStart += delta;
      }
      if (segmentData.partEnd >= from) {
        segmentData.partEnd += delta;
      }
    }
  }

  /**
   * @param {number} fromIndex The start index.
   * @param {number} toIndex The end index.
   * @private
   */
  removeTracedCoordinates_(fromIndex, toIndex) {
    if (fromIndex === toIndex) {
      return;
    }

    let remove = 0;
    if (fromIndex < toIndex) {
      const start = Math.ceil(fromIndex);
      let end = Math.floor(toIndex);
      if (end === toIndex) {
        end -= 1;
      }
      remove = end - start + 1;
    } else {
      const start = Math.floor(fromIndex);
      let end = Math.ceil(toIndex);
      if (end === toIndex) {
        end += 1;
      }
      remove = start - end + 1;
    }

    if (remove > 0) {
      for (const [segmentData, index] of /** @type {Array<DragSegment>} */ (
        this.traceSegments_
      )) {
        const geometry = segmentData.geometry;
        const stride = geometry.getStride();
        const removed = remove * stride;
        const offset = segmentData.end - (index === 1 ? removed : 0);
        geometry.spliceVertices(offset, remove);
        this.shiftDragSegments_(geometry, offset + removed, -removed);
        if (index === 1) {
          segmentData.start -= removed;
        }
        segmentData.end = segmentData.start + stride;
      }
    }
  }

  /**
   * @param {import('./tracing.js').TraceTarget} target The trace target.
   * @param {number} fromIndex The start index.
   * @param {number} toIndex The end index.
   * @private
   */
  addTracedCoordinates_(target, fromIndex, toIndex) {
    if (fromIndex === toIndex) {
      return;
    }

    const newCoordinates = [];
    if (fromIndex < toIndex) {
      // forward trace
      const start = Math.ceil(fromIndex);
      let end = Math.floor(toIndex);
      if (end === toIndex) {
        // if end is snapped to a vertex, it will be added later
        end -= 1;
      }
      for (let i = start; i <= end; ++i) {
        newCoordinates.push(getCoordinate(target.coordinates, i));
      }
    } else {
      // reverse trace
      const start = Math.floor(fromIndex);
      let end = Math.ceil(toIndex);
      if (end === toIndex) {
        end += 1;
      }
      for (let i = start; i >= end; --i) {
        newCoordinates.push(getCoordinate(target.coordinates, i));
      }
    }

    if (newCoordinates.length) {
      for (const [segmentData, index] of /** @type {Array<DragSegment>} */ (
        this.traceSegments_
      )) {
        const geometry = segmentData.geometry;
        const stride = geometry.getStride();
        if (index === 0) {
          newCoordinates.reverse();
        }
        const offset = segmentData.end;
        const inserted = newCoordinates.length * stride;
        geometry.spliceVertices(
          offset,
          0,
          flatten(newCoordinates, stride, segmentData.segment[index]),
        );
        this.shiftDragSegments_(geometry, offset, inserted);
        if (index === 1) {
          segmentData.start += inserted;
        } else {
          segmentData.start = offset - stride;
        }
        segmentData.end = segmentData.start + stride;
      }
    }
  }

  /**
   * @param {import('../coordinate.js').Coordinate} vertex Vertex.
   * @param {DragSegment} dragSegment Drag segment.
   * @private
   */
  updateGeometry_(vertex, dragSegment) {
    const [segmentData, index] = dragSegment;
    const segment = segmentData.segment;
    const geometry = segmentData.geometry;

    const stride = geometry.getStride();
    for (let i = 2; i < stride; ++i) {
      vertex[i] = segment[index][i];
    }
    vertex.length = stride;
    segment[index] = vertex;
    if (segmentData.start === segmentData.end) {
      segment[1 - index] = vertex;
    }

    if (geometry.getType() === 'Circle') {
      this.updateCircle_(
        /** @type {import("../geom/Circle.js").default} */ (geometry),
        segmentData.start,
        vertex,
      );
      return;
    }

    const offset = index === 1 ? segmentData.end : segmentData.start;
    const flatCoordinates = geometry.getFlatCoordinates();
    if (
      flatCoordinates[offset] === vertex[0] &&
      flatCoordinates[offset + 1] === vertex[1]
    ) {
      return;
    }
    const last = segmentData.partEnd - stride;
    const closed = isClosedRing(segmentData);
    setVertex(flatCoordinates, offset, vertex);
    if (closed && offset === segmentData.partStart) {
      setVertex(flatCoordinates, last, vertex);
    } else if (closed && offset === last) {
      setVertex(flatCoordinates, segmentData.partStart, vertex);
    }
    geometry.changed();
  }

  /**
   * @param {import("../geom/Circle.js").default} circle Circle.
   * @param {number} index Center or circumference.
   * @param {import('../coordinate.js').Coordinate} vertex Vertex.
   * @private
   */
  updateCircle_(circle, index, vertex) {
    if (index === CIRCLE_CENTER_INDEX) {
      circle.setCenter(vertex);
      return;
    }
    const projection = /** @type {import("../Map.js").default} */ (
      this.getMap()
    )
      .getView()
      .getProjection();
    let radius = coordinateDistance(
      fromUserCoordinate(circle.getCenter(), projection),
      fromUserCoordinate(vertex, projection),
    );
    const userProjection = getUserProjection();
    if (userProjection) {
      const circleGeometry = circle
        .clone()
        .transform(userProjection, projection);
      circleGeometry.setRadius(radius);
      radius = circleGeometry.transform(projection, userProjection).getRadius();
    }
    circle.setRadius(radius);
  }

  /**
   * Handle pointer drag events.
   * @param {import("../MapBrowserEvent.js").default} evt Event.
   * @override
   */
  handleDragEvent(evt) {
    this.ignoreNextSingleClick_ = false;
    this.willModifyFeatures_(
      evt,
      this.dragSegments_.map(([segment]) => segment),
    );

    const vertex = [
      evt.coordinate[0] + this.delta_[0],
      evt.coordinate[1] + this.delta_[1],
    ];
    /** @type {Array<Feature>} */
    const features = [];
    /** @type {Array<import("../geom/SimpleGeometry.js").default>} */
    const geometries = [];
    const startTraceCoord =
      this.traceState_.active && !this.traceSegments_
        ? this.traceState_.startCoord
        : null;
    if (startTraceCoord) {
      this.traceSegments_ = [];
      for (const dragSegment of this.dragSegments_) {
        const segmentData = dragSegment[0];
        const eligibleForTracing =
          coordinateDistance(
            closestOnSegment(startTraceCoord, segmentData.segment),
            startTraceCoord,
          ) /
            /** @type {number} */ (evt.map.getView().getResolution()) <
          1;
        if (eligibleForTracing) {
          this.traceSegments_.push(dragSegment);
        }
      }
      if (this.traceSegments_.length > 1) {
        // Both segments of the dragged vertex are anchored at the trace start,
        // i.e. the grabbed vertex is the anchor itself.  Tracing needs a fixed
        // anchor distinct from the moving vertex, so cancel tracing and let this
        // drag move the vertex freely.
        this.deactivateTrace_();
        this.traceSegments_ = null;
      }
    }
    for (let i = 0, ii = this.dragSegments_.length; i < ii; ++i) {
      const dragSegment = this.dragSegments_[i];
      const segmentData = dragSegment[0];
      const feature = segmentData.feature;
      if (!features.includes(feature)) {
        features.push(feature);
      }
      const geometry = segmentData.geometry;
      if (!geometries.includes(geometry)) {
        geometries.push(geometry);
      }

      this.updateGeometry_(vertex, dragSegment);
    }
    // when tracing snaps the dragged vertex onto a target edge, show the vertex
    // marker at the snapped location rather than at the raw pointer
    const snappedVertex = this.updateTrace_(evt);
    this.createOrUpdateVertexFeature_(
      snappedVertex || vertex,
      features,
      geometries,
      true,
    );
  }

  /**
   * Handle pointer down events.
   * @param {import("../MapBrowserEvent.js").default} evt Event.
   * @return {boolean} If the event was consumed.
   * @override
   */
  handleDownEvent(evt) {
    if (!this.condition_(evt)) {
      return false;
    }
    const pixelCoordinate = evt.coordinate;
    const insertVertices =
      this.findInsertVerticesAndUpdateDragSegments_(pixelCoordinate);

    if (insertVertices?.length && this.insertVertexCondition_(evt)) {
      this.willModifyFeatures_(evt, insertVertices);

      if (this.vertexFeature_) {
        const vertex = /** @type {Point} */ (
          this.vertexFeature_.getGeometry()
        ).getCoordinates();
        for (let j = insertVertices.length - 1; j >= 0; --j) {
          this.insertVertex_(insertVertices[j], vertex);
        }
        this.ignoreNextSingleClick_ = true;
      }
    }

    return !!this.vertexFeature_;
  }

  /**
   * Handle pointer up events.
   * @param {import("../MapBrowserEvent.js").default} evt Event.
   * @return {boolean} If the event was consumed.
   * @override
   */
  handleUpEvent(evt) {
    if (this.featuresBeingModified_) {
      this.toggleTraceState_(evt);
      this.dispatchEvent(
        new ModifyEvent(
          ModifyEventType.MODIFYEND,
          this.featuresBeingModified_,
          evt,
        ),
      );
      this.featuresBeingModified_ = null;
    }
    return false;
  }

  /**
   * @param {import("../MapBrowserEvent.js").default} evt Event.
   * @private
   */
  handlePointerMove_(evt) {
    this.lastCoordinate_ = evt.coordinate;
    this.handlePointerAtPixel_(this.lastCoordinate_);
  }

  /**
   * @param {import("../coordinate.js").Coordinate} pixelCoordinate The pixel Coordinate.
   * @private
   */
  handlePointerAtPixel_(pixelCoordinate) {
    const map = /** @type {import("../Map.js").default} */ (this.getMap());
    const pixel = map.getPixelFromCoordinate(pixelCoordinate);
    const projection = map.getView().getProjection();
    const sortByDistance = (
      /** @type {SegmentData} */ a,
      /** @type {SegmentData} */ b,
    ) => {
      return (
        projectedDistanceToSegmentDataSquared(pixelCoordinate, a, projection) -
        projectedDistanceToSegmentDataSquared(pixelCoordinate, b, projection)
      );
    };

    /** @type {Array<SegmentData>|undefined} */
    let nodes;
    /** @type {Point|undefined} */
    let hitPointGeometry;
    if (this.hitDetection_) {
      const layerFilter =
        typeof this.hitDetection_ === 'object'
          ? (/** @type {import("../layer/Layer.js").default} */ layer) =>
              layer === this.hitDetection_
          : undefined;
      map.forEachFeatureAtPixel(
        pixel,
        (feature, layer, geometry) => {
          if (geometry && geometry.getType() === 'Point') {
            geometry = new Point(
              toUserCoordinate(
                /** @type {import("../coordinate.js").Coordinate} */ (
                  geometry.getCoordinates()
                ),
                projection,
              ),
            );
          }
          const geom = geometry || feature.getGeometry();

          if (
            geom &&
            geom.getType() === 'Point' &&
            this.isModifiable_(feature)
          ) {
            hitPointGeometry = /** @type {Point} */ (geom);
            const coordinate = /** @type {Point} */ (feature.getGeometry())
              .getFlatCoordinates()
              .slice(0, 2);
            nodes = [
              {
                feature: /** @type {Feature} */ (feature),
                geometry: hitPointGeometry,
                start: 0,
                end: 0,
                partStart: 0,
                partEnd: 2,
                segment: [coordinate, coordinate],
              },
            ];
          }
          return true;
        },
        {layerFilter},
      );
    }
    if (!nodes) {
      const viewExtent = fromUserExtent(
        createExtent(pixelCoordinate, tempExtent),
        projection,
      );
      const buffer =
        /** @type {number} */ (map.getView().getResolution()) *
        this.pixelTolerance_;
      const box = toUserExtent(
        bufferExtent(viewExtent, buffer, tempExtent),
        projection,
      );
      nodes = this.getSegmentsInExtent_(box);
    }

    if (nodes && nodes.length > 0) {
      const node = nodes.sort(sortByDistance)[0];
      const closestSegment = node.segment;
      let vertex = closestOnSegmentData(pixelCoordinate, node, projection);
      const vertexPixel = map.getPixelFromCoordinate(vertex);
      let dist = coordinateDistance(pixel, vertexPixel);
      if (hitPointGeometry || dist <= this.pixelTolerance_) {
        /** @type {Object<string, boolean>} */
        const vertexSegments = {};
        vertexSegments[segmentKey(node)] = true;

        if (!this.snapToPointer_) {
          this.delta_[0] = vertex[0] - pixelCoordinate[0];
          this.delta_[1] = vertex[1] - pixelCoordinate[1];
        }
        if (
          node.geometry.getType() === 'Circle' &&
          node.start === CIRCLE_CIRCUMFERENCE_INDEX
        ) {
          this.snappedToVertex_ = true;
          this.createOrUpdateVertexFeature_(
            vertex,
            [node.feature],
            [node.geometry],
            this.snappedToVertex_,
          );
        } else {
          const pixel1 = map.getPixelFromCoordinate(closestSegment[0]);
          const pixel2 = map.getPixelFromCoordinate(closestSegment[1]);
          const squaredDist1 = squaredCoordinateDistance(vertexPixel, pixel1);
          const squaredDist2 = squaredCoordinateDistance(vertexPixel, pixel2);
          dist = Math.sqrt(Math.min(squaredDist1, squaredDist2));
          this.snappedToVertex_ = dist <= this.pixelTolerance_;
          // Stop and cleanup overlay vertex feature if a segment was hit and new vertex creation is not allowed by the insertVertexCondition
          if (
            !this.snappedToVertex_ &&
            !this.insertVertexCondition_(
              /** @type {import("../MapBrowserEvent.js").default} */ (
                this.lastPointerEvent_
              ),
            )
          ) {
            if (this.vertexFeature_) {
              /** @type {VectorSource} */ (
                this.overlay_.getSource()
              ).removeFeature(this.vertexFeature_);
              this.vertexFeature_ = null;
            }
            return;
          }
          if (this.snappedToVertex_) {
            vertex =
              squaredDist1 > squaredDist2
                ? closestSegment[1]
                : closestSegment[0];
          }
          this.createOrUpdateVertexFeature_(
            vertex,
            [node.feature],
            [node.geometry],
            this.snappedToVertex_,
          );
          /** @type {Object<string, boolean>} */
          const geometries = {};
          geometries[getUid(node.geometry)] = true;
          for (let i = 1, ii = nodes.length; i < ii; ++i) {
            const segment = nodes[i].segment;
            if (
              (this.coordinatesEqual_(closestSegment[0], segment[0]) &&
                this.coordinatesEqual_(closestSegment[1], segment[1])) ||
              (this.coordinatesEqual_(closestSegment[0], segment[1]) &&
                this.coordinatesEqual_(closestSegment[1], segment[0]))
            ) {
              const geometryUid = getUid(nodes[i].geometry);
              if (!(geometryUid in geometries)) {
                geometries[geometryUid] = true;
                vertexSegments[segmentKey(nodes[i])] = true;
              }
            } else {
              break;
            }
          }
        }

        this.vertexSegments_ = vertexSegments;
        return;
      }
    }
    if (this.vertexFeature_) {
      /** @type {VectorSource} */ (this.overlay_.getSource()).removeFeature(
        this.vertexFeature_,
      );
      this.vertexFeature_ = null;
    }
  }

  /**
   * @param {SegmentData} segmentData Segment data.
   * @param {import("../coordinate.js").Coordinate} vertex Vertex.
   * @return {boolean} A vertex was inserted.
   * @private
   */
  insertVertex_(segmentData, vertex) {
    const {segment, geometry, start, end} = segmentData;
    const type = geometry.getType();
    if (
      type !== 'LineString' &&
      type !== 'MultiLineString' &&
      type !== 'Polygon' &&
      type !== 'MultiPolygon'
    ) {
      return false;
    }
    const stride = geometry.getStride();
    while (vertex.length < stride) {
      vertex.push(0);
    }

    geometry.spliceVertices(end, 0, vertex.slice(0, stride));
    this.shiftDragSegments_(geometry, end, stride);

    const partEnd = segmentData.partEnd + stride;
    this.dragSegments_.push([
      {
        ...segmentData,
        start,
        end,
        partEnd,
        segment: [segment[0], vertex],
      },
      1,
    ]);
    this.dragSegments_.push([
      {
        ...segmentData,
        start: end,
        end: end + stride,
        partEnd,
        segment: [vertex, segment[1]],
      },
      0,
    ]);
    return true;
  }

  /**
   * @param {import("../coordinate.js").Coordinate} coordinate The coordinate.
   * @return {import("../coordinate.js").Coordinate} The updated pointer coordinate.
   * @private
   */
  updatePointer_(coordinate) {
    if (coordinate) {
      this.findInsertVerticesAndUpdateDragSegments_(coordinate);
    }
    return /** @type {import("../coordinate.js").Coordinate} */ (
      /** @type {Point} */ (this.vertexFeature_?.getGeometry()).getCoordinates()
    );
  }

  /**
   * Get the current pointer position.
   * @return {import("../coordinate.js").Coordinate | null} The current pointer coordinate.
   */
  getPoint() {
    const coordinate =
      /** @type {import("../coordinate.js").Coordinate|undefined} */ (
        /** @type {{getGeometry: () => Point}} */ (this.vertexFeature_)
          ?.getGeometry()
          .getCoordinates()
      );
    if (!coordinate) {
      return null;
    }
    return toUserCoordinate(
      coordinate,
      /** @type {import("../Map.js").default} */ (this.getMap())
        .getView()
        .getProjection(),
    );
  }

  /**
   * Check if a point can be removed from the current linestring or polygon at the current
   * pointer position.
   * @return {boolean} A point can be deleted at the current pointer position.
   * @api
   */
  canRemovePoint() {
    if (!this.vertexFeature_) {
      return false;
    }
    if (
      this.vertexFeature_
        .get('geometries')
        .every(
          (/** @type {import("../geom/Geometry.js").default} */ geometry) =>
            geometry.getType() === 'Circle' ||
            geometry.getType().endsWith('Point'),
        )
    ) {
      return false;
    }
    const coordinate = /** @type {Point} */ (
      this.vertexFeature_.getGeometry()
    ).getCoordinates();
    const segments = this.getSegmentsInExtent_(boundingExtent([coordinate]));
    return segments.some(
      ({segment}) =>
        this.coordinatesEqual_(segment[0], coordinate) ||
        this.coordinatesEqual_(segment[1], coordinate),
    );
  }

  /**
   * Removes the vertex currently being pointed from the current linestring or polygon.
   * @param {import('../coordinate.js').Coordinate} [coordinate] If provided, the pointer
   * will be set to the provided coordinate. If not, the current pointer coordinate will be used.
   * @return {boolean} True when a vertex was removed.
   * @api
   */
  removePoint(coordinate) {
    if (coordinate) {
      coordinate = fromUserCoordinate(
        coordinate,
        /** @type {import("../Map.js").default} */ (this.getMap())
          .getView()
          .getProjection(),
      );
      this.updatePointer_(coordinate);
    }
    if (
      !this.lastPointerEvent_ ||
      (this.lastPointerEvent_ &&
        this.lastPointerEvent_.type != MapBrowserEventType.POINTERDRAG)
    ) {
      const evt = this.lastPointerEvent_;
      this.willModifyFeatures_(
        /** @type {import("../MapBrowserEvent.js").default} */ (evt),
        this.dragSegments_.map(([segment]) => segment),
      );
      const removed = this.removeVertex_();
      if (this.featuresBeingModified_) {
        this.dispatchEvent(
          new ModifyEvent(
            ModifyEventType.MODIFYEND,
            this.featuresBeingModified_,
            evt,
          ),
        );
      }

      this.featuresBeingModified_ = null;
      return removed;
    }
    return false;
  }

  /**
   * Removes a vertex from all matching features.
   * @return {boolean} True when a vertex was removed.
   * @private
   */
  removeVertex_() {
    /** @type {Object<string, SegmentsByFeature>} */
    const segmentsByFeature = {};
    for (const [segmentData, index] of this.dragSegments_) {
      const uid = componentKey(segmentData);
      if (!(uid in segmentsByFeature)) {
        segmentsByFeature[uid] = {};
      }
      if (index === 0) {
        segmentsByFeature[uid].right = segmentData;
      } else {
        segmentsByFeature[uid].left = segmentData;
      }
    }
    let deleted = false;
    for (const uid in segmentsByFeature) {
      const {left, right} = segmentsByFeature[uid];
      const segmentData = /** @type {SegmentData} */ (left || right);
      const offset = right ? right.start : segmentData.end;
      if (!removeFromPart(segmentData, offset)) {
        continue;
      }
      deleted = true;
      if (this.vertexFeature_) {
        /** @type {VectorSource} */ (this.overlay_.getSource()).removeFeature(
          this.vertexFeature_,
        );
        this.vertexFeature_ = null;
      }
    }
    if (deleted) {
      this.dragSegments_.length = 0;
    }
    return deleted;
  }

  /**
   * Check if a point can be inserted to the current linestring or polygon at the current
   * pointer position.
   * @return {boolean} A point can be inserted at the current pointer position.
   * @api
   */
  canInsertPoint() {
    if (!this.vertexFeature_) {
      return false;
    }
    if (
      this.vertexFeature_
        .get('geometries')
        .every(
          (/** @type {import("../geom/Geometry.js").default} */ geometry) =>
            geometry.getType() === 'Circle' ||
            geometry.getType().endsWith('Point'),
        )
    ) {
      return false;
    }
    const coordinate = /** @type {Point} */ (
      this.vertexFeature_.getGeometry()
    ).getCoordinates();
    const segments = this.getSegmentsInExtent_(boundingExtent([coordinate]));
    return segments.some(
      ({segment}) =>
        !(
          this.coordinatesEqual_(segment[0], coordinate) ||
          this.coordinatesEqual_(segment[1], coordinate)
        ),
    );
  }

  /**
   * Inserts the vertex currently being pointed to the current linestring or polygon.
   * @param {import('../coordinate.js').Coordinate} [coordinate] If provided, the pointer
   * will be set to the provided coordinate. If not, the current pointer coordinate will be used.
   * @return {boolean} A vertex was inserted.
   * @api
   */
  insertPoint(coordinate) {
    const pixelCoordinate = coordinate
      ? fromUserCoordinate(
          coordinate,
          /** @type {import("../Map.js").default} */ (this.getMap())
            .getView()
            .getProjection(),
        )
      : /** @type {import("../coordinate.js").Coordinate} */ (
          /** @type {Point} */ (
            this.vertexFeature_?.getGeometry()
          ).getCoordinates()
        );
    if (!pixelCoordinate) {
      return false;
    }
    const insertVertices =
      this.findInsertVerticesAndUpdateDragSegments_(pixelCoordinate);
    return /** @type {Array<SegmentData>} */ (insertVertices).reduce(
      (prev, segmentData) =>
        prev || this.insertVertex_(segmentData, pixelCoordinate),
      false,
    );
  }

  /**
   * @override
   */
  disposeInternal() {
    super.disposeInternal();
    if (this.featuresCollection_) {
      this.featuresCollection_.removeEventListener(
        CollectionEventType.ADD,
        /** @type {import("../events.js").Listener} */ (
          this.handleExternalCollectionAdd_
        ),
      );
      this.featuresCollection_.removeEventListener(
        CollectionEventType.REMOVE,
        /** @type {import("../events.js").Listener} */ (
          this.handleExternalCollectionRemove_
        ),
      );
    } else if (this.source_) {
      this.source_.removeEventListener(
        VectorEventType.ADDFEATURE,
        /** @type {import("../events.js").Listener} */ (this.handleSourceAdd_),
      );
      this.source_.removeEventListener(
        VectorEventType.REMOVEFEATURE,
        /** @type {import("../events.js").Listener} */ (
          this.handleSourceRemove_
        ),
      );
    }
  }
}

/**
 * @param {SegmentData} a The first segment data.
 * @param {SegmentData} b The second segment data.
 * @return {number} The difference in starts.
 */
function compareStarts(a, b) {
  return a.start - b.start;
}

/**
 * @param {SegmentData} segmentData Segment data.
 * @return {string} Key of the segment.
 */
function segmentKey(segmentData) {
  return getUid(segmentData.geometry) + '-' + segmentData.start;
}

/**
 * @param {SegmentData} segmentData Segment data.
 * @return {string} Key of the line, ring, point or circle the segment is part of.
 */
function componentKey(segmentData) {
  const geometry = segmentData.geometry;
  if (geometry.getType() === 'Circle') {
    return getUid(geometry);
  }
  const part =
    segmentData.start === segmentData.end
      ? segmentData.start
      : segmentData.partStart;
  return getUid(geometry) + '-' + part;
}

/**
 * @param {SegmentData} segmentData A segment of the ring.
 * @return {boolean} The segment is part of a polygon ring whose last vertex
 * repeats the first.
 */
function isClosedRing(segmentData) {
  const {geometry, partStart, partEnd} = segmentData;
  const type = geometry.getType();
  if (type !== 'Polygon' && type !== 'MultiPolygon') {
    return false;
  }
  const flatCoordinates = geometry.getFlatCoordinates();
  const last = partEnd - geometry.getStride();
  return (
    last > partStart &&
    flatCoordinates[partStart] === flatCoordinates[last] &&
    flatCoordinates[partStart + 1] === flatCoordinates[last + 1]
  );
}

/**
 * @param {Array<number>} flatCoordinates Flat coordinates.
 * @param {number} offset Offset.
 * @param {import("../coordinate.js").Coordinate} vertex Vertex.
 */
function setVertex(flatCoordinates, offset, vertex) {
  for (let i = 0, ii = vertex.length; i < ii; ++i) {
    flatCoordinates[offset + i] = vertex[i];
  }
}

/**
 * @param {Array<import("../coordinate.js").Coordinate>} coordinates Coordinates.
 * @param {number} stride Stride.
 * @param {import("../coordinate.js").Coordinate} template Values for missing dimensions.
 * @return {Array<number>} Flat coordinates.
 */
function flatten(coordinates, stride, template) {
  const flatCoordinates = [];
  for (const coordinate of coordinates) {
    for (let i = 0; i < stride; ++i) {
      flatCoordinates.push(i < coordinate.length ? coordinate[i] : template[i]);
    }
  }
  return flatCoordinates;
}

/**
 * Removes the vertex at the offset, if its line keeps 2 vertices or its ring 4.
 * @param {SegmentData} segmentData A segment of the vertex.
 * @param {number} offset Offset of the vertex.
 * @return {boolean} The vertex was removed.
 */
function removeFromPart(segmentData, offset) {
  const {geometry, partStart, partEnd} = segmentData;
  const stride = geometry.getStride();
  const count = (partEnd - partStart) / stride;
  switch (geometry.getType()) {
    case 'LineString':
    case 'MultiLineString':
      if (count <= 2) {
        return false;
      }
      break;
    case 'Polygon':
    case 'MultiPolygon': {
      if (count <= 4) {
        return false;
      }
      const last = partEnd - stride;
      if (!isClosedRing(segmentData)) {
        break;
      }
      if (offset === last) {
        offset = partStart;
      }
      if (offset === partStart) {
        // close the ring again
        const flatCoordinates = geometry.getFlatCoordinates();
        for (let i = 0; i < stride; ++i) {
          flatCoordinates[last + i] = flatCoordinates[partStart + stride + i];
        }
      }
      break;
    }
    default:
      return false;
  }
  geometry.spliceVertices(offset, 1);
  return true;
}

/**
 * The extent of a geometry, with a circle as drawn in the view.
 * @param {import("../geom/Geometry.js").default} geometry Geometry.
 * @param {import("../proj/Projection.js").default} projection View projection.
 * @return {import("../extent.js").Extent} Extent.
 */
function getModifyExtent(geometry, projection) {
  const userProjection = getUserProjection();
  if (geometry.getType() !== 'Circle' || !userProjection) {
    return geometry.getExtent();
  }
  const circle = /** @type {import("../geom/Circle.js").default} */ (
    geometry.clone().transform(userProjection, projection)
  );
  return fromCircle(circle).transform(projection, userProjection).getExtent();
}

/**
 * @param {Array<SegmentData>} segments Segments to add to.
 * @param {Feature} feature Feature.
 * @param {import("../geom/Geometry.js").default|undefined} geometry Geometry.
 * @param {import("../extent.js").Extent} extent Extent.
 * @param {import("../proj/Projection.js").default} projection View projection.
 */
function addSegments(segments, feature, geometry, extent, projection) {
  if (!geometry) {
    return;
  }
  const type = geometry.getType();
  if (type === 'GeometryCollection') {
    for (const child of /** @type {import("../geom/GeometryCollection.js").default} */ (
      geometry
    ).getGeometriesArray()) {
      addSegments(segments, feature, child, extent, projection);
    }
    return;
  }
  const simpleGeometry =
    /** @type {import("../geom/SimpleGeometry.js").default} */ (geometry);
  if (type === 'Circle') {
    const circle = /** @type {import("../geom/Circle.js").default} */ (
      geometry
    );
    const center = circle.getCenter();
    /** @type {SegmentData} */
    const centerSegment = {
      feature,
      geometry: circle,
      start: CIRCLE_CENTER_INDEX,
      end: CIRCLE_CENTER_INDEX,
      partStart: 0,
      partEnd: 0,
      segment: [center, center],
    };
    if (containsXY(extent, center[0], center[1])) {
      segments.push(centerSegment);
    }
    if (intersects(extent, getModifyExtent(circle, projection))) {
      segments.push({
        ...centerSegment,
        start: CIRCLE_CIRCUMFERENCE_INDEX,
        end: CIRCLE_CIRCUMFERENCE_INDEX,
        segment: [center, center],
      });
    }
    return;
  }
  const flatCoordinates = simpleGeometry.getFlatCoordinates();
  const stride = simpleGeometry.getStride();
  /**
   * @param {number} start Start.
   * @param {number} end End.
   * @param {number} partStart Part start.
   * @param {number} partEnd Part end.
   */
  const add = (start, end, partStart, partEnd) => {
    segments.push({
      feature,
      geometry: simpleGeometry,
      start,
      end,
      partStart,
      partEnd,
      segment: [
        flatCoordinates.slice(start, start + stride),
        flatCoordinates.slice(end, end + stride),
      ],
    });
  };
  if (type === 'Point' || type === 'MultiPoint') {
    for (let i = 0, ii = flatCoordinates.length; i < ii; i += stride) {
      if (containsXY(extent, flatCoordinates[i], flatCoordinates[i + 1])) {
        add(i, i, 0, ii);
      }
    }
    return;
  }
  simpleGeometry.forEachSegmentInExtent(
    extent,
    (start, end, partStart, partEnd) => {
      add(start, end, partStart, partEnd);
    },
  );
}

/**
 * Returns the distance from a point to a line segment.
 *
 * @param {import("../coordinate.js").Coordinate} pointCoordinates The coordinates of the point from
 *        which to calculate the distance.
 * @param {SegmentData} segmentData The object describing the line
 *        segment we are calculating the distance to.
 * @param {import("../proj/Projection.js").default} projection The view projection.
 * @return {number} The square of the distance between a point and a line segment.
 */
function projectedDistanceToSegmentDataSquared(
  pointCoordinates,
  segmentData,
  projection,
) {
  const geometry = segmentData.geometry;

  if (geometry.getType() === 'Circle') {
    let circleGeometry = /** @type {import("../geom/Circle.js").default} */ (
      geometry
    );

    if (segmentData.start === CIRCLE_CIRCUMFERENCE_INDEX) {
      const userProjection = getUserProjection();
      if (userProjection) {
        circleGeometry = circleGeometry
          .clone()
          .transform(userProjection, projection);
      }
      const distanceToCenterSquared = squaredCoordinateDistance(
        circleGeometry.getCenter(),
        fromUserCoordinate(pointCoordinates, projection),
      );
      const distanceToCircumference =
        Math.sqrt(distanceToCenterSquared) - circleGeometry.getRadius();
      return distanceToCircumference * distanceToCircumference;
    }
  }

  const coordinate = fromUserCoordinate(pointCoordinates, projection);
  tempSegment[0] = fromUserCoordinate(segmentData.segment[0], projection);
  tempSegment[1] = fromUserCoordinate(segmentData.segment[1], projection);
  return squaredDistanceToSegment(coordinate, tempSegment);
}

/**
 * Returns the point closest to a given line segment.
 *
 * @param {import("../coordinate.js").Coordinate} pointCoordinates The point to which a closest point
 *        should be found.
 * @param {SegmentData} segmentData The object describing the line
 *        segment which should contain the closest point.
 * @param {import("../proj/Projection.js").default} projection The view projection.
 * @return {import("../coordinate.js").Coordinate} The point closest to the specified line segment.
 */
function closestOnSegmentData(pointCoordinates, segmentData, projection) {
  const geometry = segmentData.geometry;

  if (
    geometry.getType() === 'Circle' &&
    segmentData.start === CIRCLE_CIRCUMFERENCE_INDEX
  ) {
    let circleGeometry = /** @type {import("../geom/Circle.js").default} */ (
      geometry
    );
    const userProjection = getUserProjection();
    if (userProjection) {
      circleGeometry = circleGeometry
        .clone()
        .transform(userProjection, projection);
    }
    return toUserCoordinate(
      circleGeometry.getClosestPoint(
        fromUserCoordinate(pointCoordinates, projection),
      ),
      projection,
    );
  }
  const coordinate = fromUserCoordinate(pointCoordinates, projection);
  tempSegment[0] = fromUserCoordinate(segmentData.segment[0], projection);
  tempSegment[1] = fromUserCoordinate(segmentData.segment[1], projection);
  return toUserCoordinate(
    closestOnSegment(coordinate, tempSegment),
    projection,
  );
}

/**
 * @return {import("../style/Style.js").StyleFunction} Styles.
 */
function getDefaultStyleFunction() {
  const style = createEditingStyle();
  return function (feature, resolution) {
    return style['Point'];
  };
}

export default Modify;
