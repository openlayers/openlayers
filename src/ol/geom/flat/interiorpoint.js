/**
 * @module ol/geom/flat/interiorpoint
 */
import {ascending} from '../../array.js';
import {createEmpty, extendXY, getCenter} from '../../extent.js';
import {linearRingsContainsXY} from './contains.js';

/**
 * Calculates a point that is likely to lie in the interior of the linear rings.
 * Inspired by JTS's com.vividsolutions.jts.geom.Geometry#getInteriorPoint.
 * @param {Array<number>} flatCoordinates Flat coordinates.
 * @param {number} offset Offset.
 * @param {Array<number>} ends Ends.
 * @param {number} stride Stride.
 * @param {Array<number>} flatCenters Flat centers.
 * @param {number} flatCentersOffset Flat center offset.
 * @param {Array<number>} [dest] Destination.
 * @param {number} [rotation] Clockwise rotation of the intersection line in
 * radians. Default is `0`, i.e. a horizontal line.
 * @return {Array<number>} Destination point as XYM coordinate, where M is the
 * length of the intersection that the point belongs to.
 */
export function getInteriorPointOfArray(
  flatCoordinates,
  offset,
  ends,
  stride,
  flatCenters,
  flatCentersOffset,
  dest,
  rotation = 0,
) {
  let i, ii, x, y, x1, x2, y1, y2;
  // Work in a coordinate system where the intersection line is horizontal.
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  let centerX = flatCenters[flatCentersOffset];
  let centerY = flatCenters[flatCentersOffset + 1];
  if (rotation) {
    const extent = createEmpty();
    for (i = offset, ii = ends[0]; i < ii; i += stride) {
      x = flatCoordinates[i];
      y = flatCoordinates[i + 1];
      extendXY(extent, x * cos - y * sin, x * sin + y * cos);
    }
    [centerX, centerY] = getCenter(extent);
  }
  /** @type {Array<number>} */
  const intersections = [];
  // Calculate intersections with the line
  for (let r = 0, rr = ends.length; r < rr; ++r) {
    const end = ends[r];
    x = flatCoordinates[end - stride];
    y = flatCoordinates[end - stride + 1];
    x1 = x * cos - y * sin;
    y1 = x * sin + y * cos;
    for (i = offset; i < end; i += stride) {
      x = flatCoordinates[i];
      y = flatCoordinates[i + 1];
      x2 = x * cos - y * sin;
      y2 = x * sin + y * cos;
      if (
        (centerY <= y1 && y2 <= centerY) ||
        (y1 <= centerY && centerY <= y2)
      ) {
        intersections.push(((centerY - y1) / (y2 - y1)) * (x2 - x1) + x1);
      }
      x1 = x2;
      y1 = y2;
    }
  }
  // Find the longest segment of the line that has its center point inside the
  // linear ring. Without one, use the center of the linear ring's extent.
  let pointX = centerX * cos + centerY * sin;
  let pointY = centerY * cos - centerX * sin;
  let maxSegmentLength = -Infinity;
  intersections.sort(ascending);
  x1 = intersections[0];
  for (i = 1, ii = intersections.length; i < ii; ++i) {
    x2 = intersections[i];
    const segmentLength = Math.abs(x2 - x1);
    if (segmentLength > maxSegmentLength) {
      const segmentCenterX = (x1 + x2) / 2;
      x = segmentCenterX * cos + centerY * sin;
      y = centerY * cos - segmentCenterX * sin;
      if (linearRingsContainsXY(flatCoordinates, offset, ends, stride, x, y)) {
        pointX = x;
        pointY = y;
        maxSegmentLength = segmentLength;
      }
    }
    x1 = x2;
  }
  if (dest) {
    dest.push(pointX, pointY, maxSegmentLength);
    return dest;
  }
  return [pointX, pointY, maxSegmentLength];
}

/**
 * @param {Array<number>} flatCoordinates Flat coordinates.
 * @param {number} offset Offset.
 * @param {Array<Array<number>>} endss Endss.
 * @param {number} stride Stride.
 * @param {Array<number>} flatCenters Flat centers.
 * @param {number} [rotation] Clockwise rotation of the intersection lines in
 * radians. Default is `0`, i.e. horizontal lines.
 * @return {Array<number>} Interior points as XYM coordinates, where M is the
 * length of the intersection that the point belongs to.
 */
export function getInteriorPointsOfMultiArray(
  flatCoordinates,
  offset,
  endss,
  stride,
  flatCenters,
  rotation,
) {
  /** @type {Array<number>} */
  let interiorPoints = [];
  for (let i = 0, ii = endss.length; i < ii; ++i) {
    const ends = endss[i];
    interiorPoints = getInteriorPointOfArray(
      flatCoordinates,
      offset,
      ends,
      stride,
      flatCenters,
      2 * i,
      interiorPoints,
      rotation,
    );
    offset = ends[ends.length - 1];
  }
  return interiorPoints;
}
