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
  getWorldsAway,
  squaredDistance as squaredCoordinateDistance,
  wrapXNearest,
} from '../coordinate.js';
import Event from '../events/Event.js';
import {
  altKeyOnly,
  always,
  never,
  primaryAction,
  singleClick,
} from '../events/condition.js';
import {boundingExtent, containsXY, getWidth, intersects} from '../extent.js';
import Circle from '../geom/Circle.js';
import Point from '../geom/Point.js';
import VectorLayer from '../layer/Vector.js';
import {
  fromUserCoordinate,
  fromUserExtent,
  fromUserGeometry,
  toUserCoordinate,
  toUserExtent,
  toUserGeometry,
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
 * @property {Array<Array<number>>} segment Segment in the view projection.
 * @property {Circle} [circle] Circle in the view projection. Only set for the circumference.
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
 * at the same 2D position. The coordinates are in the view projection.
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
     * Coordinate of the editing vertex in the view projection.
     * @type {import("../coordinate.js").Coordinate}
     * @private
     */
    this.vertex_ = [0, 0];

    /**
     * Segments intersecting {@link this.vertexFeature_} by segment uid.
     * @type {Object<string, boolean>|null}
     * @private
     */
    this.vertexSegments_ = null;

    /**
     * Coordinate of the current pointer event in the view projection.
     * @type {import("../coordinate.js").Coordinate}
     * @private
     */
    this.pointerCoordinate_ = [0, 0];

    /**
     * Distance in the view projection from the edited geometry to its rendered
     * world copy. Keep it fixed during a drag, even across the antimeridian.
     * @private
     */
    this.worldOffset_ = 0;

    /**
     * Coordinate of the last pointer move in the view projection.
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
     * Delta (x, y in the view projection) between matched vertex and pointer vertex.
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
   * @return {import("../proj/Projection.js").default} View projection.
   * @private
   */
  getViewProjection_() {
    return /** @type {import("../Map.js").default} */ (this.getMap())
      .getView()
      .getProjection();
  }

  /**
   * @param {import('../coordinate.js').Coordinate} coordinate Coordinate in the user projection.
   * @param {number} offset Horizontal translation in the view projection.
   * @return {import('../coordinate.js').Coordinate} Translated user coordinate.
   * @private
   */
  shiftUserCoordinate_(coordinate, offset) {
    if (!offset) {
      return coordinate;
    }
    const projection = this.getViewProjection_();
    const shifted = fromUserCoordinate(coordinate, projection).slice();
    shifted[0] += offset;
    return toUserCoordinate(shifted, projection);
  }

  /**
   * The features that may be modified and whose extent intersects the extent.
   * @param {import("../extent.js").Extent} extent Extent.
   * @return {Array<Feature>} Features.
   * @private
   */
  getFeaturesInExtent_(extent) {
    const features = this.source_
      ? this.source_.getFeaturesInExtent(extent)
      : /** @type {Collection<Feature>} */ (this.featuresCollection_)
          .getArray()
          .filter((feature) => {
            const geometry = feature.getGeometry();
            return (
              !!geometry &&
              (geometry.getType() === 'Circle' ||
                intersects(extent, geometry.getExtent()))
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
   * The segments of modifiable features close to a coordinate.
   * @param {import("../coordinate.js").Coordinate} coordinate Coordinate in the view projection.
   * @return {Array<SegmentData>} Segments.
   * @private
   */
  getSegmentsAtCoordinate_(coordinate) {
    const view = /** @type {import("../Map.js").default} */ (
      this.getMap()
    ).getView();
    const projection = view.getProjection();
    const tolerance =
      /** @type {number} */ (view.getResolution()) *
      Math.max(this.pixelTolerance_, 1);
    const [x, y] = coordinate;
    const viewExtent = [
      x - tolerance,
      y - tolerance,
      x + tolerance,
      y + tolerance,
    ];
    const extent = toUserExtent(viewExtent, projection);
    /** @type {Array<SegmentData>} */
    const segments = [];
    for (const feature of this.getFeaturesInExtent_(extent)) {
      addSegments(
        segments,
        feature,
        feature.getGeometry(),
        extent,
        viewExtent,
        projection,
      );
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
   * @param {import("../coordinate.js").Coordinate} vertex Vertex in the view projection.
   * @param {Array<Feature>} features The features being modified.
   * @param {Array<import("../geom/SimpleGeometry.js").default>} geometries The geometries being modified.
   * @param {boolean} existing The vertex represents an existing vertex.
   * @param {import("../coordinate.js").Coordinate} [coordinates] Pointer coordinate of the vertex.
   * @return {Feature} Vertex feature.
   * @private
   */
  createOrUpdateVertexFeature_(
    vertex,
    features,
    geometries,
    existing,
    coordinates = toUserCoordinate(vertex, this.getViewProjection_()),
  ) {
    this.vertex_ = vertex;
    if (!this.overlay_.getSource()?.getWrapX()) {
      coordinates = this.shiftUserCoordinate_(coordinates, this.worldOffset_);
    }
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
    // key events have no coordinate
    if (mapBrowserEvent.type.startsWith('pointer')) {
      this.pointerCoordinate_ = fromUserCoordinate(
        mapBrowserEvent.coordinate,
        this.getViewProjection_(),
      );
    }

    let handled;
    if (
      !mapBrowserEvent.map.getView().getInteracting() &&
      mapBrowserEvent.type == MapBrowserEventType.POINTERMOVE &&
      !this.handlingDownUpSequence
    ) {
      this.lastCoordinate_ = this.pointerCoordinate_;
      this.handlePointerAtPixel_(this.lastCoordinate_);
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
   * @param {import("../coordinate.js").Coordinate} pixelCoordinate Pixel coordinate in the view projection.
   * @return {Array<SegmentData>|undefined} Insert vertices and update drag segments.
   * @private
   */
  findInsertVerticesAndUpdateDragSegments_(pixelCoordinate) {
    this.handlePointerAtPixel_(pixelCoordinate);
    if (this.worldOffset_) {
      pixelCoordinate = pixelCoordinate.slice();
      pixelCoordinate[0] -= this.worldOffset_;
    }
    this.dragSegments_.length = 0;
    this.featuresBeingModified_ = null;
    if (!this.vertexFeature_) {
      return;
    }

    /** @type {Array<SegmentData>} */
    const insertVertices = [];
    const vertex = this.vertex_;
    const segmentDataMatches = this.getSegmentsAtCoordinate_(vertex);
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

      if (segmentDataMatch.circle) {
        const closestVertex = closestOnSegmentData(
          pixelCoordinate,
          segmentDataMatch,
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

    const coordinate = this.shiftUserCoordinate_(
      event.coordinate,
      -this.worldOffset_,
    );
    if (traceState.targetIndex === -1) {
      // check if we are ready to pick a target
      const startPx = event.map.getPixelFromCoordinate(
        /** @type {import("../coordinate.js").Coordinate} */ (
          traceState.startCoord
        ),
      );
      const pixel = this.worldOffset_
        ? event.map.getPixelFromCoordinate(coordinate)
        : event.pixel;
      if (coordinateDistance(startPx, pixel) < this.pixelTolerance_) {
        return;
      }
    }

    const updatedTraceTarget = getTraceTargetUpdate(
      coordinate,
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
      this.updateGeometry_(snappedVertex, dragSegment);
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
    const extent = boundingExtent([
      this.shiftUserCoordinate_(lowerLeft, -this.worldOffset_),
      this.shiftUserCoordinate_(upperRight, -this.worldOffset_),
    ]);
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

    const coordinate = this.shiftUserCoordinate_(
      event.coordinate,
      -this.worldOffset_,
    );
    const targets = getTraceTargets(coordinate, features);
    if (targets.length) {
      this.traceState_ = {
        active: true,
        startCoord: coordinate.slice(),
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
   * @param {import('../coordinate.js').Coordinate} coordinate Pointer coordinate.
   * @param {DragSegment} dragSegment Drag segment.
   * @private
   */
  updateGeometry_(coordinate, dragSegment) {
    const [segmentData, index] = dragSegment;
    const geometry = segmentData.geometry;
    const stride = geometry.getStride();
    const vertex = withDimensions(
      coordinate,
      stride,
      segmentData.segment[index],
    );

    if (geometry.getType() === 'Circle') {
      this.updateCircle_(
        /** @type {Circle} */ (geometry),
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
   * @param {Circle} circle Circle.
   * @param {number} index Center or circumference.
   * @param {import('../coordinate.js').Coordinate} vertex Vertex.
   * @private
   */
  updateCircle_(circle, index, vertex) {
    if (index === CIRCLE_CENTER_INDEX) {
      circle.setCenter(vertex);
      return;
    }
    const projection = this.getViewProjection_();
    const center = fromUserCoordinate(circle.getCenter(), projection);
    const viewCircle = new Circle(
      center,
      coordinateDistance(center, fromUserCoordinate(vertex, projection)),
    );
    circle.setRadius(toUserGeometry(viewCircle, projection).getRadius());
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

    let coordinate = evt.coordinate;
    let vertex = this.pointerCoordinate_;
    if (this.worldOffset_) {
      vertex = vertex.slice();
      vertex[0] -= this.worldOffset_;
      coordinate = toUserCoordinate(vertex, this.getViewProjection_());
    }
    if (!this.snapToPointer_) {
      vertex = [vertex[0] + this.delta_[0], vertex[1] + this.delta_[1]];
      coordinate = toUserCoordinate(vertex, this.getViewProjection_());
    }
    /** @type {Array<Feature>} */
    const features = [];
    /** @type {Array<import("../geom/SimpleGeometry.js").default>} */
    const geometries = [];
    const startTraceCoord =
      this.traceState_.active && !this.traceSegments_
        ? this.traceState_.startCoord
        : null;
    if (startTraceCoord) {
      const traceStart = fromUserCoordinate(
        startTraceCoord,
        this.getViewProjection_(),
      );
      this.traceSegments_ = [];
      for (const dragSegment of this.dragSegments_) {
        const segmentData = dragSegment[0];
        const eligibleForTracing =
          coordinateDistance(
            closestOnSegment(traceStart, segmentData.segment),
            traceStart,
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

      this.updateGeometry_(coordinate, dragSegment);
    }
    // when tracing snaps the dragged vertex onto a target edge, show the vertex
    // marker at the snapped location rather than at the raw pointer
    const tracedCoordinate = this.updateTrace_(evt);
    this.createOrUpdateVertexFeature_(
      tracedCoordinate
        ? fromUserCoordinate(tracedCoordinate, this.getViewProjection_())
        : vertex,
      features,
      geometries,
      true,
      tracedCoordinate || coordinate,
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
    const insertVertices = this.findInsertVerticesAndUpdateDragSegments_(
      this.pointerCoordinate_,
    );

    if (insertVertices?.length && this.insertVertexCondition_(evt)) {
      this.willModifyFeatures_(evt, insertVertices);

      if (this.vertexFeature_) {
        const vertex = toUserCoordinate(
          this.vertex_,
          this.getViewProjection_(),
        );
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
   * @param {import("../coordinate.js").Coordinate} pixelCoordinate The pixel coordinate in the view projection.
   * @private
   */
  handlePointerAtPixel_(pixelCoordinate) {
    const map = /** @type {import("../Map.js").default} */ (this.getMap());
    this.worldOffset_ = 0;
    let pixel = /** @type {import("../pixel.js").Pixel} */ (
      map.getPixelFromCoordinateInternal(pixelCoordinate)
    );
    const sortByDistance = (
      /** @type {SegmentData} */ a,
      /** @type {SegmentData} */ b,
    ) =>
      squaredCoordinateDistance(
        pixelCoordinate,
        closestOnSegmentData(pixelCoordinate, a),
      ) -
      squaredCoordinateDistance(
        pixelCoordinate,
        closestOnSegmentData(pixelCoordinate, b),
      );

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
      const projection = this.getViewProjection_();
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
            const coordinate = fromUserCoordinate(
              /** @type {Point} */ (feature.getGeometry()).getCoordinates(),
              projection,
            );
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
    const projection = this.getViewProjection_();
    const wrapping =
      (this.source_ || this.overlay_.getSource())?.getWrapX() &&
      projection.canWrapX();
    if (nodes && wrapping) {
      // Rendered point hits already identify the feature in its stored world.
      const stored = wrapXNearest(
        pixelCoordinate.slice(),
        projection,
        nodes[0].segment[0][0],
      );
      this.worldOffset_ = pixelCoordinate[0] - stored[0];
      pixelCoordinate = stored;
    } else if (!nodes) {
      nodes = this.getSegmentsAtCoordinate_(pixelCoordinate);
      if (wrapping) {
        const tolerance =
          /** @type {number} */ (map.getView().getResolution()) *
          this.pixelTolerance_;
        const width = getWidth(projection.getExtent());
        const x =
          pixelCoordinate[0] -
          getWorldsAway(pixelCoordinate, projection, width) * width;
        const sourceExtent = this.source_?.getExtent();
        const extent = sourceExtent && fromUserExtent(sourceExtent, projection);
        if (
          x !== pixelCoordinate[0] ||
          !extent ||
          x - width >= extent[0] - tolerance ||
          x + width <= extent[2] + tolerance
        ) {
          const near = (
            /** @type {SegmentData} */ node,
            /** @type {import('../coordinate.js').Coordinate} */ at,
          ) =>
            squaredCoordinateDistance(at, closestOnSegmentData(at, node)) <=
            tolerance * tolerance;
          // The renderer also checks adjacent stored worlds: a segment may
          // cross the antimeridian or have been drawn outside the first world.
          for (const world of [0, -1, 1]) {
            const storedX = x + world * width;
            if (
              storedX === pixelCoordinate[0] ||
              (extent &&
                (storedX < extent[0] - tolerance ||
                  storedX > extent[2] + tolerance))
            ) {
              continue;
            }
            if (nodes.some((node) => near(node, pixelCoordinate))) {
              break;
            }
            const local = [storedX, pixelCoordinate[1]];
            const candidates = this.getSegmentsAtCoordinate_(local);
            if (candidates.some((node) => near(node, local))) {
              this.worldOffset_ = pixelCoordinate[0] - storedX;
              pixelCoordinate = local;
              nodes = candidates;
              break;
            }
          }
        }
      }
    }
    if (this.worldOffset_) {
      pixel = /** @type {import("../pixel.js").Pixel} */ (
        map.getPixelFromCoordinateInternal(pixelCoordinate)
      );
    }

    if (nodes && nodes.length > 0) {
      const node = nodes.sort(sortByDistance)[0];
      const closestSegment = node.segment;
      let vertex = closestOnSegmentData(pixelCoordinate, node);
      const vertexPixel = /** @type {import("../pixel.js").Pixel} */ (
        map.getPixelFromCoordinateInternal(vertex)
      );
      let dist = coordinateDistance(pixel, vertexPixel);
      if (hitPointGeometry || dist <= this.pixelTolerance_) {
        /** @type {Object<string, boolean>} */
        const vertexSegments = {};
        vertexSegments[segmentKey(node)] = true;

        if (!this.snapToPointer_) {
          this.delta_[0] = vertex[0] - pixelCoordinate[0];
          this.delta_[1] = vertex[1] - pixelCoordinate[1];
        }
        if (node.circle) {
          this.snappedToVertex_ = true;
          this.createOrUpdateVertexFeature_(
            vertex,
            [node.feature],
            [node.geometry],
            this.snappedToVertex_,
          );
        } else {
          const [squaredDist1, squaredDist2] = closestSegment.map(
            (coordinate) =>
              squaredCoordinateDistance(
                vertexPixel,
                /** @type {import("../pixel.js").Pixel} */ (
                  map.getPixelFromCoordinateInternal(coordinate)
                ),
              ),
          );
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
          let coordinate;
          if (this.snappedToVertex_) {
            const index = squaredDist1 > squaredDist2 ? 1 : 0;
            vertex = closestSegment[index];
            if (!hitPointGeometry) {
              coordinate = getStoredCoordinate(node, index);
            }
          }
          this.createOrUpdateVertexFeature_(
            vertex,
            [node.feature],
            [node.geometry],
            this.snappedToVertex_,
            coordinate,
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
   * @param {import("../coordinate.js").Coordinate} coordinate Pointer coordinate.
   * @return {boolean} A vertex was inserted.
   * @private
   */
  insertVertex_(segmentData, coordinate) {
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
    const inserted = coordinate.slice(0, stride);
    while (inserted.length < stride) {
      inserted.push(0);
    }
    const vertex = fromUserCoordinate(inserted, this.getViewProjection_());

    geometry.spliceVertices(end, 0, inserted);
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
   * @private
   */
  updatePointer_(coordinate) {
    this.findInsertVerticesAndUpdateDragSegments_(
      fromUserCoordinate(coordinate, this.getViewProjection_()),
    );
  }

  /**
   * Get the current pointer position.
   * @return {import("../coordinate.js").Coordinate | null} The current pointer coordinate.
   */
  getPoint() {
    return this.vertexFeature_
      ? /** @type {Point} */ (
          this.vertexFeature_.getGeometry()
        ).getCoordinates()
      : null;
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
    const vertex = this.vertex_;
    const segments = this.getSegmentsAtCoordinate_(vertex);
    return segments.some(
      ({segment}) =>
        this.coordinatesEqual_(segment[0], vertex) ||
        this.coordinatesEqual_(segment[1], vertex),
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
    const vertex = this.vertex_;
    const segments = this.getSegmentsAtCoordinate_(vertex);
    return segments.some(
      (segmentData) =>
        segmentKey(segmentData) in
          /** @type {Object<string, boolean>} */ (this.vertexSegments_) &&
        !this.coordinatesEqual_(segmentData.segment[0], vertex) &&
        !this.coordinatesEqual_(segmentData.segment[1], vertex),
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
    const vertex = coordinate || this.getPoint();
    if (!vertex) {
      return false;
    }
    const insertVertices = this.findInsertVerticesAndUpdateDragSegments_(
      fromUserCoordinate(vertex, this.getViewProjection_()),
    );
    const stored = this.shiftUserCoordinate_(vertex, -this.worldOffset_);
    return /** @type {Array<SegmentData>} */ (insertVertices).reduce(
      (prev, segmentData) => prev || this.insertVertex_(segmentData, stored),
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
 * @param {number} index Index of the vertex in the segment.
 * @return {import("../coordinate.js").Coordinate} Coordinate as stored in the geometry.
 */
function getStoredCoordinate({geometry, start, end}, index) {
  const offset = index === 1 ? end : start;
  return geometry
    .getFlatCoordinates()
    .slice(offset, offset + geometry.getStride());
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
  return coordinates.flatMap((coordinate) =>
    withDimensions(coordinate, stride, template),
  );
}

/**
 * @param {import("../coordinate.js").Coordinate} coordinate Coordinate.
 * @param {number} stride Stride.
 * @param {import("../coordinate.js").Coordinate} template Values for missing dimensions.
 * @return {import("../coordinate.js").Coordinate} Coordinate with `stride` dimensions.
 */
function withDimensions(coordinate, stride, template) {
  return coordinate.slice(0, 2).concat(template.slice(2, stride));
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
 * @param {Array<SegmentData>} segments Segments to add to.
 * @param {Feature} feature Feature.
 * @param {import("../geom/Geometry.js").default|undefined} geometry Geometry.
 * @param {import("../extent.js").Extent} extent Extent.
 * @param {import("../extent.js").Extent} viewExtent The extent in the view projection.
 * @param {import("../proj/Projection.js").default} projection View projection.
 */
function addSegments(
  segments,
  feature,
  geometry,
  extent,
  viewExtent,
  projection,
) {
  if (!geometry) {
    return;
  }
  const type = geometry.getType();
  if (type === 'GeometryCollection') {
    for (const child of /** @type {import("../geom/GeometryCollection.js").default} */ (
      geometry
    ).getGeometriesArray()) {
      addSegments(segments, feature, child, extent, viewExtent, projection);
    }
    return;
  }
  const simpleGeometry =
    /** @type {import("../geom/SimpleGeometry.js").default} */ (geometry);
  if (type === 'Circle') {
    const circle = fromUserGeometry(
      /** @type {Circle} */ (geometry),
      projection,
    );
    const center = circle.getCenter();
    /** @type {SegmentData} */
    const centerSegment = {
      feature,
      geometry: simpleGeometry,
      start: CIRCLE_CENTER_INDEX,
      end: CIRCLE_CENTER_INDEX,
      partStart: 0,
      partEnd: 0,
      segment: [center, center],
    };
    if (containsXY(viewExtent, center[0], center[1])) {
      segments.push(centerSegment);
    }
    if (intersects(viewExtent, circle.getExtent())) {
      segments.push({
        ...centerSegment,
        start: CIRCLE_CIRCUMFERENCE_INDEX,
        end: CIRCLE_CIRCUMFERENCE_INDEX,
        circle,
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
      segment: [start, end].map((offset) =>
        fromUserCoordinate(
          flatCoordinates.slice(offset, offset + stride),
          projection,
        ),
      ),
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
 * @param {import("../coordinate.js").Coordinate} coordinate Coordinate in the view projection.
 * @param {SegmentData} segmentData Segment data.
 * @return {import("../coordinate.js").Coordinate} The closest point on the segment or circle, in the view projection.
 */
function closestOnSegmentData(coordinate, {circle, segment}) {
  return circle
    ? circle.getClosestPoint(coordinate)
    : closestOnSegment(coordinate, segment);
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
