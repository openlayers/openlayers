import {assert} from 'chai';
import LineString from '../../../../../src/ol/geom/LineString.js';
import MultiPolygon from '../../../../../src/ol/geom/MultiPolygon.js';
import Polygon from '../../../../../src/ol/geom/Polygon.js';

/**
 * @param {import('../../../../../src/ol/geom/SimpleGeometry.js').default} geometry Geometry.
 * @param {import('../../../../../src/ol/extent.js').Extent} extent Extent.
 * @return {Array<Array<number>>} Callback arguments.
 */
function segmentsIn(geometry, extent) {
  const found = [];
  geometry.forEachSegmentInExtent(extent, (...args) => {
    found.push(args);
  });
  return found;
}

describe('ol/geom/flat/segmentindex', () => {
  it('finds the segments of a long line that cross an extent', () => {
    const coordinates = [];
    for (let i = 0; i < 200; ++i) {
      coordinates.push([i, i % 2]);
    }
    const line = new LineString(coordinates);

    assert.deepEqual(segmentsIn(line, [99.5, 0, 100.5, 1]), [
      [198, 200, 0, 400],
      [200, 202, 0, 400],
    ]);
  });

  it('keeps segments within their ring', () => {
    const polygon = new Polygon([
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
      [
        [2, 2],
        [8, 2],
        [8, 8],
        [2, 8],
        [2, 2],
      ],
    ]);

    assert.deepEqual(segmentsIn(polygon, [7.5, 4, 8.5, 5]), [[12, 14, 10, 20]]);
  });

  it('follows changes of the geometry', () => {
    const line = new LineString([
      [0, 0],
      [10, 0],
    ]);
    assert.lengthOf(segmentsIn(line, [4, 4, 6, 6]), 0);

    line.spliceVertices(2, 0, [5, 5]);
    assert.lengthOf(segmentsIn(line, [4, 4, 6, 6]), 2);
  });
});

describe('spliceVertices()', () => {
  it('inserts and removes vertices and moves the ends', () => {
    const polygon = new MultiPolygon([
      [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
      [
        [
          [5, 5],
          [6, 5],
          [6, 6],
          [5, 5],
        ],
      ],
    ]);

    polygon.spliceVertices(2, 0, [0.5, -1]);
    assert.deepEqual(polygon.getEndss(), [[10], [18]]);
    assert.deepEqual(polygon.getCoordinates()[0][0][1], [0.5, -1]);

    polygon.spliceVertices(12, 1);
    assert.deepEqual(polygon.getEndss(), [[10], [16]]);
    assert.deepEqual(polygon.getCoordinates()[1][0][1], [6, 6]);
  });

  it('appends to the part that ends at the offset', () => {
    const polygon = new Polygon([
      [
        [0, 0],
        [1, 0],
        [0, 0],
      ],
      [
        [5, 5],
        [6, 5],
        [5, 5],
      ],
    ]);

    polygon.spliceVertices(6, 0, [9, 9]);
    assert.deepEqual(polygon.getEnds(), [8, 14]);
  });
});
