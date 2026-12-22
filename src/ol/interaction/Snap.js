/**
 * @module ol/interaction/Snap
 */
import MapBrowserEventType from '../MapBrowserEventType.js';
import {warn} from '../console.js';
import {
  closestOnCircle,
  closestOnSegment,
  squaredDistance,
} from '../coordinate.js';
import {SnapEvent, SnapEventType} from '../events/SnapEvent.js';
import {
  boundingExtent,
  buffer,
  containsXY,
  intersects as intersectsExtent,
} from '../extent.js';
import {FALSE, TRUE} from '../functions.js';
import {fromCircle} from '../geom/Polygon.js';
import {getIntersectionPoint} from '../geom/flat/segments.js';
import {
  fromUserCoordinate,
  fromUserGeometry,
  getUserProjection,
  toUserCoordinate,
  toUserGeometry,
} from '../proj.js';
import {
  fromFeatureCoordinate,
  fromFeatureGeometry,
  toFeatureExtent,
} from '../source/featureprojection.js';
import {getUid} from '../util.js';
import PointerInteraction from './Pointer.js';

/**
 * @typedef {Array<import("../coordinate.js").Coordinate>} Segment
 * An array of two coordinates representing a line segment, or an array of one
 * coordinate representing a point.
 */

/**
 * @typedef {Object} SegmentData
 * @property {import("../Feature.js").default} feature Feature.
 * @property {import("../Feature.js").default} [intersectionFeature] Feature which intersects.
 * @property {Segment} segment Segment in the user or view projection.
 * @property {Segment} viewSegment Segment in the view projection.
 * @property {import("../geom/Circle.js").default|null} [viewCircle] Circle in the view projection, if the geometry is one.
 */

/**
 * @template {import("../geom/Geometry.js").default} [GeometryType=import("../geom/Geometry.js").default]
 * @typedef {(geometry: GeometryType, projection?: import("../proj/Projection.js").default, extent?: import("../extent.js").Extent) => Array<Segment>} Segmenter
 * A function taking a {@link module:ol/geom/Geometry~Geometry}, the view projection and the extent around the pointer
 * as arguments and returning an array of {@link Segment}s. Segments outside the extent are ignored.
 */

/**
 * Each segmenter specified here will override the default segmenter for the
 * corresponding geometry type. To exclude all geometries of a specific geometry type from being snapped to,
 * set the segmenter to `null`.
 * @typedef {Object} Segmenters
 * @property {Segmenter<import("../geom/Point.js").default>|null} [Point] Point segmenter.
 * @property {Segmenter<import("../geom/LineString.js").default>|null} [LineString] LineString segmenter.
 * @property {Segmenter<import("../geom/Polygon.js").default>|null} [Polygon] Polygon segmenter.
 * @property {Segmenter<import("../geom/Circle.js").default>|null} [Circle] Circle segmenter.
 * @property {Segmenter<import("../geom/GeometryCollection.js").default>|null} [GeometryCollection] GeometryCollection segmenter.
 * @property {Segmenter<import("../geom/MultiPoint.js").default>|null} [MultiPoint] MultiPoint segmenter.
 * @property {Segmenter<import("../geom/MultiLineString.js").default>|null} [MultiLineString] MultiLineString segmenter.
 * @property {Segmenter<import("../geom/MultiPolygon.js").default>|null} [MultiPolygon] MultiPolygon segmenter.
 */

/**
 * @typedef {Object} Options
 * @property {import("../Collection.js").default<import("../Feature.js").default>} [features] Snap to these features. Either this option or source should be provided.
 * @property {import("../source/Vector.js").default} [source] Snap to features from this source. Either this option or features should be provided
 * @property {function(import("../Feature.js").default):boolean} [filter] A function that takes a {@link module:ol/Feature~Feature}
 * and returns `true` if the feature may be snapped to or `false` otherwise. It is called each time a snap is computed.
 * @property {boolean} [edge=true] Snap to edges.
 * @property {boolean} [vertex=true] Snap to vertices.
 * @property {boolean} [intersection=false] Snap to intersections between segments.
 * @property {number} [pixelTolerance=10] Pixel tolerance for considering the pointer close enough to a segment or
 * vertex for snapping.
 * @property {Segmenters} [segmenters] Custom segmenters by {@link module:ol/geom/Geometry~Type}. By default, the
 * following segmenters are used:
 *   - `Point`: A one-dimensional segment (e.g. `[[10, 20]]`) representing the point.
 *   - `LineString`: One two-dimensional segment (e.g. `[[10, 20], [30, 40]]`) for each segment of the linestring.
 *   - `Polygon`: One two-dimensional segment for each segment of the exterior ring and the interior rings.
 *   - `Circle`: One two-dimensional segment for each segment of a regular polygon with 32 points representing the circle circumference.
 *   - `GeometryCollection`: All segments of the contained geometries.
 *   - `MultiPoint`: One one-dimensional segment for each point.
 *   - `MultiLineString`: One two-dimensional segment for each segment of the linestrings.
 *   - `MultiPolygon`: One two-dimensional segment for each segment of the polygons.
 */

/**
 * Information about the last snapped state.
 * @typedef {Object} SnappedInfo
 * @property {import("../coordinate.js").Coordinate|null} vertex - The snapped vertex.
 * @property {import("../pixel.js").Pixel|null} vertexPixel - The pixel of the snapped vertex.
 * @property {import("../Feature.js").default|null} feature - The feature being snapped.
 * @property {Segment|null} segment - Segment, or `null` if snapped to a vertex.
 */

/**
 * @param {import("../geom/SimpleGeometry.js").default} geometry Geometry.
 * @param {import("../proj/Projection.js").default} [projection] Projection.
 * @param {import("../extent.js").Extent} [extent] Extent.
 * @return {Array<Segment>} Segments
 */
function segmentsInExtent(geometry, projection, extent) {
  /** @type {Array<Segment>} */
  const segments = [];
  const flat = geometry.getFlatCoordinates();
  geometry.forEachSegmentInExtent(
    extent || geometry.getExtent(),
    (start, end) => {
      segments.push([flat.slice(start, start + 2), flat.slice(end, end + 2)]);
    },
  );
  return segments;
}

/**
 * @param {import("../geom/SimpleGeometry.js").default} geometry Geometry.
 * @param {import("../proj/Projection.js").default} projection Projection.
 * @param {import("../extent.js").Extent} extent Extent.
 * @return {Array<Segment>} One segment with a single coordinate per point.
 */
function pointsInExtent(geometry, projection, extent) {
  /** @type {Array<Segment>} */
  const segments = [];
  const flat = geometry.getFlatCoordinates();
  const stride = geometry.getStride();
  for (let i = 0, ii = flat.length; i < ii; i += stride) {
    if (containsXY(extent, flat[i], flat[i + 1])) {
      segments.push([flat.slice(i, i + 2)]);
    }
  }
  return segments;
}

/***
 * @type {Object<string, Segmenter>}
 */
const GEOMETRY_SEGMENTERS = /** @type {Object<string, Segmenter>} */ (
  /** @type {unknown} */ ({
    /**
     * @param {import("../geom/Circle.js").default} geometry Geometry.
     * @param {import("../proj/Projection.js").default} projection Projection.
     * @return {Array<Segment>} Segments
     */
    Circle(geometry, projection) {
      const polygon = fromCircle(fromUserGeometry(geometry, projection));
      return segmentsInExtent(toUserGeometry(polygon, projection));
    },

    /**
     * @param {import("../geom/GeometryCollection.js").default} geometry Geometry.
     * @param {import("../proj/Projection.js").default} projection Projection.
     * @param {import("../extent.js").Extent} extent Extent.
     * @return {Array<Segment>} Segments
     */
    GeometryCollection(geometry, projection, extent) {
      /** @type {Array<Array<Segment>>} */
      const segments = [];
      const geometries = geometry.getGeometriesArray();
      const segmenters = /** @type {Object<string, Segmenter>} */ (this);
      for (let i = 0; i < geometries.length; ++i) {
        const segmenter = segmenters[geometries[i].getType()];
        if (segmenter) {
          segments.push(segmenter(geometries[i], projection, extent));
        }
      }
      return segments.flat();
    },

    LineString: segmentsInExtent,
    MultiLineString: segmentsInExtent,
    MultiPoint: pointsInExtent,
    MultiPolygon: segmentsInExtent,
    Point: pointsInExtent,
    Polygon: segmentsInExtent,
  })
);

/**
 * @param {Segment|null} segment1 Segment.
 * @param {Segment|null} segment2 Segment.
 * @return {boolean} The segments have the same coordinates.
 */
function segmentsEqual(segment1, segment2) {
  if (!segment1 || !segment2) {
    return segment1 === segment2;
  }
  if (segment1.length !== segment2.length) {
    return false;
  }
  for (let i = 0; i < segment1.length; ++i) {
    if (
      segment1[i][0] !== segment2[i][0] ||
      segment1[i][1] !== segment2[i][1]
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {Segment} segment1 Segment.
 * @param {Segment} segment2 Segment.
 * @return {boolean} The segments share an end point.
 */
function shareEndPoint(segment1, segment2) {
  for (const a of segment1) {
    for (const b of segment2) {
      if (a[0] === b[0] && a[1] === b[1]) {
        return true;
      }
    }
  }
  return false;
}

/***
 * @template Return
 * @typedef {import("../Observable.js").OnSignature<import("../Observable.js").EventTypes, import("../events/Event.js").default, Return> &
 *   import("../Observable.js").OnSignature<import("../ObjectEventType.js").Types|
 *     'change:active', import("../Object.js").ObjectEvent, Return> &
 *   import("../Observable.js").OnSignature<'snap'|'unsnap', SnapEvent, Return> &
 *   import("../Observable.js").CombinedOnSignature<import("../Observable.js").EventTypes|import("../ObjectEventType.js").Types|
 *     'change:active'|'snap'|'unsnap', Return>} SnapOnSignature
 */

/**
 * @classdesc
 * Handles snapping of vector features while modifying or drawing them.  The
 * features can come from a {@link module:ol/source/Vector~VectorSource} or {@link module:ol/Collection~Collection}
 * Any interaction object that allows the user to interact
 * with the features using the mouse can benefit from the snapping, as long
 * as it is added before.
 *
 * The snap interaction modifies map browser event `coordinate` and `pixel`
 * properties to force the snap to occur to any interaction that uses them.
 *
 * Example:
 *
 *     import Snap from 'ol/interaction/Snap.js';
 *
 *     const snap = new Snap({
 *       source: source
 *     });
 *
 *     map.addInteraction(snap);
 *
 * @fires SnapEvent
 * @api
 */
class Snap extends PointerInteraction {
  /**
   * @param {Options} [options] Options.
   */
  constructor(options) {
    options = options ? options : {};

    super({
      handleDownEvent: TRUE,
      stopDown: FALSE,
    });

    /***
     * @type {SnapOnSignature<import("../events.js").EventsKey>}
     */
    this.on;

    /***
     * @type {SnapOnSignature<import("../events.js").EventsKey>}
     */
    this.once;

    /***
     * @type {SnapOnSignature<void>}
     */
    this.un;

    /**
     * @type {import("../source/Vector.js").default|null}
     * @private
     */
    this.source_ = (!options.features && options.source) || null;

    /**
     * @private
     * @type {function(import("../Feature.js").default):boolean}
     */
    this.filter_ = options.filter ? options.filter : TRUE;

    /**
     * @private
     * @type {boolean}
     */
    this.vertex_ = options.vertex !== undefined ? options.vertex : true;

    /**
     * @private
     * @type {boolean}
     */
    this.edge_ = options.edge !== undefined ? options.edge : true;

    /**
     * @private
     * @type {boolean}
     */
    this.intersection_ =
      options.intersection !== undefined ? options.intersection : false;

    /**
     * @type {import("../Collection.js").default<import("../Feature.js").default>|null}
     * @private
     */
    this.features_ = options.features ? options.features : null;

    /**
     * @type {number}
     * @private
     */
    this.pixelTolerance_ =
      options.pixelTolerance !== undefined ? options.pixelTolerance : 10;

    /**
     * Geometries as they were at pointer down, during a down/up sequence.
     * @type {Object<string, import("../geom/Geometry.js").default>|null}
     * @private
     */
    this.snapshots_ = null;

    /**
     * @type {boolean}
     * @private
     */
    this.snapshotting_ = false;

    /**
     * Holds information about the last snapped state.
     * @type {SnappedInfo|null}
     * @private
     */
    this.snapped_ = null;

    /**
     * @type {Object<string, Segmenter>}
     * @private
     */
    this.segmenters_ = Object.assign(
      {},
      GEOMETRY_SEGMENTERS,
      options.segmenters,
    );
  }

  /**
   * Does nothing. Snap uses the features of its `source` or `features` option.
   * @param {import("../Feature.js").default} feature Feature.
   * @api
   * @deprecated Add the feature to the `features` collection or `source` instead.
   */
  addFeature(feature) {
    warn(
      `Snap#addFeature() is deprecated and does nothing. Add features to or remove them from the \`features\` collection or \`source\` instead.`,
    );
  }

  /**
   * Does nothing. Snap uses the features of its `source` or `features` option.
   * @param {import("../Feature.js").default} feature Feature
   * @api
   * @deprecated Remove the feature from the `features` collection or `source` instead.
   */
  removeFeature(feature) {
    warn(
      `Snap#removeFeature() is deprecated and does nothing. Add features to or remove them from the \`features\` collection or \`source\` instead.`,
    );
  }

  /**
   * @param {import("../extent.js").Extent} extent Extent.
   * @return {Array<import("../Feature.js").default>} Features.
   * @private
   */
  getFeaturesInExtent_(extent) {
    const features = this.features_
      ? this.features_.getArray().filter((feature) => {
          const geometry = feature.getGeometry();
          return !!geometry && intersectsExtent(extent, geometry.getExtent());
        })
      : this.source_
        ? this.source_.getFeaturesInExtent(extent)
        : [];
    return features.filter(this.filter_);
  }

  /**
   * @param {import("../extent.js").Extent} viewExtent Extent in the view projection.
   * @param {import("../proj/Projection.js").default} projection View projection.
   * @return {Array<SegmentData>} Segments.
   * @private
   */
  getSegments_(viewExtent, projection) {
    const source = this.source_;
    const extent = toFeatureExtent(viewExtent, source, projection);
    const userProjection = getUserProjection();
    /** @type {Array<SegmentData>} */
    const segments = [];
    const snapshots = this.snapshots_;
    for (const feature of this.getFeaturesInExtent_(extent)) {
      let geometry = /** @type {import("../geom/Geometry.js").default} */ (
        feature.getGeometry()
      );
      const segmenter = this.segmenters_[geometry.getType()];
      if (!segmenter) {
        continue;
      }
      if (snapshots) {
        const uid = getUid(geometry);
        if (this.snapshotting_) {
          snapshots[uid] = geometry.clone();
        }
        geometry = snapshots[uid] || geometry;
      }
      const viewCircle =
        geometry.getType() === 'Circle'
          ? fromFeatureGeometry(
              /** @type {import("../geom/Circle.js").default} */ (geometry),
              source,
              projection,
            )
          : null;
      // circles are segmented as they are drawn in the view
      const segmentView = !!viewCircle && !userProjection;
      const segmentExtent = segmentView ? viewExtent : extent;
      for (const segment of segmenter.call(
        this.segmenters_,
        segmentView ? viewCircle : geometry,
        projection,
        segmentExtent,
      )) {
        if (intersectsExtent(segmentExtent, boundingExtent(segment))) {
          const viewSegment = segmentView
            ? segment
            : segment.map((coordinate) =>
                fromFeatureCoordinate(coordinate, source, projection),
              );
          segments.push({
            feature,
            segment: userProjection ? segment : viewSegment,
            viewSegment,
            viewCircle,
          });
        }
      }
    }
    if (!this.intersection_) {
      return segments;
    }
    for (let i = 0, ii = segments.length; i < ii; ++i) {
      const segment = segments[i];
      if (segment.segment.length === 1) {
        continue;
      }
      for (let j = i + 1; j < ii; ++j) {
        const other = segments[j];
        if (
          other.segment.length === 1 ||
          (segment.feature === other.feature &&
            shareEndPoint(segment.segment, other.segment))
        ) {
          continue;
        }
        const intersection = getIntersectionPoint(
          segment.viewSegment,
          other.viewSegment,
        );
        if (intersection) {
          segments.push({
            feature: segment.feature,
            intersectionFeature: other.feature,
            segment: [toUserCoordinate(intersection, projection)],
            viewSegment: [intersection],
          });
        }
      }
    }
    return segments;
  }

  /**
   * Checks if two snap data sets are equal.
   * Compares the segment and the feature.
   *
   * @param {SnappedInfo} data1 The first snap data set.
   * @param {SnappedInfo} data2 The second snap data set.
   * @return {boolean} `true` if the data sets are equal, otherwise `false`.
   * @private
   */
  areSnapDataEqual_(data1, data2) {
    return (
      data1.feature === data2.feature &&
      segmentsEqual(data1.segment, data2.segment)
    );
  }

  /**
   * @param {import("../MapBrowserEvent.js").default} evt Map browser event.
   * @return {boolean} `false` to stop event propagation.
   * @api
   * @override
   */
  handleEvent(evt) {
    if (evt.type === MapBrowserEventType.POINTERDOWN) {
      this.snapshots_ = {};
      this.snapshotting_ = true;
    }
    const result = this.snapTo(evt.pixel, evt.coordinate, evt.map);
    this.snapshotting_ = false;

    if (result && result.vertex && result.vertexPixel && result.feature) {
      evt.coordinate = result.vertex.slice(0, 2);
      evt.pixel = result.vertexPixel;

      /** @type {SnappedInfo} */
      const snapInfo = {
        vertex: evt.coordinate,
        vertexPixel: evt.pixel,
        feature: result.feature,
        segment: result.segment,
      };

      // Dispatch UNSNAP event if already snapped
      if (this.snapped_ && !this.areSnapDataEqual_(this.snapped_, snapInfo)) {
        this.dispatchEvent(
          new SnapEvent(
            SnapEventType.UNSNAP,
            /** @type {{vertex: import("../coordinate.js").Coordinate, vertexPixel: import("../coordinate.js").Coordinate, feature: import("../Feature.js").default, segment: Segment|null}} */ (
              this.snapped_
            ),
          ),
        );
      }

      this.snapped_ = snapInfo;
      this.dispatchEvent(
        new SnapEvent(
          SnapEventType.SNAP,
          /** @type {{vertex: import("../coordinate.js").Coordinate, vertexPixel: import("../coordinate.js").Coordinate, feature: import("../Feature.js").default, segment: Segment|null}} */ (
            snapInfo
          ),
        ),
      );
    } else if (this.snapped_) {
      // Dispatch UNSNAP event if no longer snapped
      this.dispatchEvent(
        new SnapEvent(
          SnapEventType.UNSNAP,
          /** @type {{vertex: import("../coordinate.js").Coordinate, vertexPixel: import("../coordinate.js").Coordinate, feature: import("../Feature.js").default, segment: Segment|null}} */ (
            this.snapped_
          ),
        ),
      );
      this.snapped_ = null;
    }

    return super.handleEvent(evt);
  }

  /**
   * Handle pointer up events.
   * @param {import("../MapBrowserEvent.js").default} evt Event.
   * @return {boolean} If the event was consumed.
   * @override
   */
  handleUpEvent(evt) {
    this.snapshots_ = null;
    return false;
  }

  /**
   * @param {import("../Map.js").default|null} map Map.
   * @override
   */
  setMap(map) {
    this.snapshots_ = null;
    super.setMap(map);
  }

  /**
   * @param {import("../pixel.js").Pixel} pixel Pixel
   * @param {import("../coordinate.js").Coordinate} pixelCoordinate Coordinate
   * @param {import("../Map.js").default} map Map.
   * @return {SnappedInfo|null} Snap result
   */
  snapTo(pixel, pixelCoordinate, map) {
    const projection = map.getView().getProjection();
    const projectedCoordinate = fromUserCoordinate(pixelCoordinate, projection);
    const resolution = map.getView().getResolution();
    if (resolution === undefined) {
      return null;
    }

    const box = buffer(
      boundingExtent([projectedCoordinate]),
      resolution * this.pixelTolerance_,
    );

    const segments = this.getSegments_(box, projection);
    const segmentsLength = segments.length;
    if (segmentsLength === 0) {
      return null;
    }

    /** @type {import("../coordinate.js").Coordinate|undefined} */
    let closestVertex;
    let minSquaredDistance = Infinity;
    /** @type {import("../Feature.js").default|undefined} */
    let closestFeature;
    /** @type {Segment|null} */
    let closestSegment = null;

    const squaredPixelTolerance = this.pixelTolerance_ * this.pixelTolerance_;
    const getResult = () => {
      if (!closestVertex) {
        return null;
      }
      const vertexPixel = map.getPixelFromCoordinate(closestVertex);
      const squaredPixelDistance = squaredDistance(pixel, vertexPixel);
      if (squaredPixelDistance > squaredPixelTolerance) {
        return null;
      }
      return /** @type {SnappedInfo} */ ({
        vertex: closestVertex,
        vertexPixel: /** @type {import("../pixel.js").Pixel} */ ([
          Math.round(vertexPixel[0]),
          Math.round(vertexPixel[1]),
        ]),
        feature: closestFeature,
        segment: closestSegment,
      });
    };

    if (this.vertex_ || this.intersection_) {
      for (let i = 0; i < segmentsLength; ++i) {
        const segmentData = segments[i];
        if (!segmentData.viewCircle) {
          for (let j = 0; j < segmentData.segment.length; ++j) {
            const delta = squaredDistance(
              projectedCoordinate,
              segmentData.viewSegment[j],
            );
            if (
              delta < minSquaredDistance &&
              ((this.intersection_ && segmentData.intersectionFeature) ||
                (this.vertex_ && !segmentData.intersectionFeature))
            ) {
              closestVertex = segmentData.segment[j];
              minSquaredDistance = delta;
              closestFeature = segmentData.feature;
            }
          }
        }
      }
      const result = getResult();
      if (result) {
        return result;
      }
    }

    if (this.edge_) {
      for (let i = 0; i < segmentsLength; ++i) {
        let vertex = null;
        const segmentData = segments[i];
        const {viewCircle, viewSegment} = segmentData;
        if (viewCircle) {
          vertex = closestOnCircle(projectedCoordinate, viewCircle);
        } else if (viewSegment.length > 1) {
          vertex = closestOnSegment(projectedCoordinate, viewSegment);
        }
        if (vertex) {
          const delta = squaredDistance(projectedCoordinate, vertex);
          if (delta < minSquaredDistance) {
            closestVertex = toUserCoordinate(vertex, projection);
            closestSegment = viewCircle ? null : segmentData.segment;
            minSquaredDistance = delta;
            closestFeature = segmentData.feature;
          }
        }
      }

      const result = getResult();
      if (result) {
        return result;
      }
    }

    return null;
  }
}

export default Snap;
