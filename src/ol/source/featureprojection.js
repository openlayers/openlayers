/**
 * @module ol/source/featureprojection
 */
import {
  equivalent,
  getUserProjection,
  transform,
  transformExtent,
} from '../proj.js';

/**
 * @typedef {import("../proj/Projection.js").default} Projection
 */

/**
 * @typedef {import("./Vector.js").default<*>|null} Source
 */

/**
 * The projection of a source's feature coordinates: the user projection, else
 * the source projection, else the view projection.
 *
 * @param {Source} source Source.
 * @param {Projection} viewProjection View projection.
 * @return {Projection} Projection.
 */
export function getFeatureProjection(source, viewProjection) {
  return getUserProjection() || source?.getProjection() || viewProjection;
}

/**
 * @param {import("../coordinate.js").Coordinate} coordinate Coordinate of a feature.
 * @param {Source} source Source of the feature.
 * @param {Projection} viewProjection View projection.
 * @return {import("../coordinate.js").Coordinate} Coordinate in the view projection.
 */
export function fromFeatureCoordinate(coordinate, source, viewProjection) {
  return transform(
    coordinate,
    getFeatureProjection(source, viewProjection),
    viewProjection,
  );
}

/**
 * @param {import("../coordinate.js").Coordinate} coordinate Coordinate in the user or view projection.
 * @param {Source} source Source of the feature.
 * @param {Projection} viewProjection View projection.
 * @return {import("../coordinate.js").Coordinate} Coordinate for a feature.
 */
export function toFeatureCoordinate(coordinate, source, viewProjection) {
  return transform(
    coordinate,
    getUserProjection() || viewProjection,
    getFeatureProjection(source, viewProjection),
  );
}

/**
 * @param {import("../extent.js").Extent} extent Extent in the view projection.
 * @param {Source} source Source to query.
 * @param {Projection} viewProjection View projection.
 * @return {import("../extent.js").Extent} Extent in the projection of the features.
 */
export function toFeatureExtent(extent, source, viewProjection) {
  return transformExtent(
    extent,
    viewProjection,
    getFeatureProjection(source, viewProjection),
  );
}

/**
 * @param {number} resolution Resolution in the view projection.
 * @param {Source} source Source to query.
 * @param {Projection} viewProjection View projection.
 * @return {number} Resolution in the projection of the features.
 */
export function toFeatureResolution(resolution, source, viewProjection) {
  const viewUnit = viewProjection.getMetersPerUnit();
  const featureUnit = getFeatureProjection(
    source,
    viewProjection,
  ).getMetersPerUnit();
  return viewUnit && featureUnit
    ? (resolution * viewUnit) / featureUnit
    : resolution;
}

/**
 * @template {import("../geom/Geometry.js").default} T
 * @param {T} geometry Geometry of a feature.
 * @param {Source} source Source of the feature.
 * @param {Projection} viewProjection View projection.
 * @param {Projection} [destination] Destination projection, the view projection by default.
 * @return {T} Geometry in the destination projection. A copy if the projection differs.
 */
export function fromFeatureGeometry(
  geometry,
  source,
  viewProjection,
  destination = viewProjection,
) {
  const projection = getFeatureProjection(source, viewProjection);
  return equivalent(projection, destination)
    ? geometry
    : /** @type {T} */ (geometry.clone().transform(projection, destination));
}

/**
 * @template {import("../geom/Geometry.js").default} T
 * @param {T} geometry Geometry in the user or view projection.
 * @param {Source} source Source of the feature.
 * @param {Projection} viewProjection View projection.
 * @return {T} Geometry for a feature. A copy if the projection differs.
 */
export function toFeatureGeometry(geometry, source, viewProjection) {
  const origin = getUserProjection() || viewProjection;
  const projection = getFeatureProjection(source, viewProjection);
  return equivalent(origin, projection)
    ? geometry
    : /** @type {T} */ (geometry.clone().transform(origin, projection));
}
