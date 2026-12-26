import {assert} from 'chai';
import LineString from '../../../../../src/ol/geom/LineString.js';
import MultiLineString from '../../../../../src/ol/geom/MultiLineString.js';
import MultiPolygon from '../../../../../src/ol/geom/MultiPolygon.js';
import Polygon from '../../../../../src/ol/geom/Polygon.js';
import RenderFeature from '../../../../../src/ol/render/Feature.js';

describe('ol.render.Feature', function () {
  const type = 'Point';
  const flatCoordinates = [0, 0];
  const ends = null;
  const properties = {foo: 'bar'};

  describe('Constructor', function () {
    it('creates an instance', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.instanceOf(feature, RenderFeature);
    });
  });

  describe('#get()', function () {
    it('returns a single property', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.strictEqual(feature.get('foo'), 'bar');
    });
  });

  describe('#getEnds()', function () {
    it('returns the ends it was created with', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getEnds(), ends);
    });
  });

  describe('#getExtent()', function () {
    it('returns the correct extent for a point', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.deepEqual(feature.getExtent(), [0, 0, 0, 0]);
    });

    it('caches the extent', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getExtent(), feature.extent_);
    });

    it('returns the correct extent for a linestring', function () {
      const feature = new RenderFeature(
        'LineString',
        [-1, -2, 2, 1],
        null,
        2,
        {},
      );
      assert.deepEqual(feature.getExtent(), [-1, -2, 2, 1]);
    });

    it('returns the correct extent for an XYZ linestring', function () {
      const feature = new RenderFeature(
        'LineString',
        [-1, -2, 0, 2, 1, 1],
        null,
        3,
        {},
      );
      assert.deepEqual(feature.getExtent(), [-1, -2, 2, 1]);
    });
  });

  describe('#getFlatCoordinates()', function () {
    it('returns the flat coordinates it was created with', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getFlatCoordinates(), flatCoordinates);
    });
  });

  describe('#getFlatInteriorPoint()', function () {
    it('returns correct point and caches it', function () {
      const polygon = new Polygon([
        [
          [0, 0],
          [0, 10],
          [10, 10],
          [10, 0],
          [0, 0],
        ],
      ]);
      const feature = new RenderFeature(
        'Polygon',
        polygon.getOrientedFlatCoordinates(),
        polygon.getEnds(),
        2,
      );
      assert.deepEqual(feature.getFlatInteriorPoint(), [5, 5, 10]);
      assert.strictEqual(
        feature.getFlatInteriorPoint(),
        feature.flatInteriorPoints_,
      );
    });

    it('updates the cached point when the rotation changes', function () {
      const polygon = new Polygon([
        [
          [0, 0],
          [0, 10],
          [20, 10],
          [20, 0],
          [0, 0],
        ],
      ]);
      const feature = new RenderFeature(
        'Polygon',
        polygon.getOrientedFlatCoordinates(),
        polygon.getEnds(),
        2,
      );
      assert.deepEqual(feature.getFlatInteriorPoint(), [10, 5, 20]);
      assert.approximately(
        feature.getFlatInteriorPoint(Math.PI / 2)[2],
        10,
        1e-9,
      );
    });
  });

  describe('#getFlatInteriorPoints()', function () {
    it('returns correct points and caches them', function () {
      const polygon = new MultiPolygon([
        [
          [
            [0, 0],
            [0, 10],
            [10, 10],
            [10, 0],
            [0, 0],
          ],
        ],
        [
          [
            [10, 0],
            [10, 10],
            [20, 10],
            [20, 0],
            [10, 0],
          ],
        ],
      ]);
      const feature = new RenderFeature(
        'Polygon',
        polygon.getOrientedFlatCoordinates(),
        polygon.getEndss().flat(),
        2,
      );
      assert.deepEqual(feature.getFlatInteriorPoints(), [5, 5, 10, 15, 5, 10]);
      assert.strictEqual(
        feature.getFlatInteriorPoints(),
        feature.flatInteriorPoints_,
      );
    });
  });

  describe('#getFlatMidpoint()', function () {
    it('returns correct point', function () {
      const line = new LineString([
        [0, 0],
        [0, 10],
        [10, 10],
        [10, 0],
        [0, 0],
      ]);
      const feature = new RenderFeature(
        'LineString',
        line.getFlatCoordinates(),
        [10],
        2,
      );
      assert.deepEqual(feature.getFlatMidpoint(), [10, 10]);
      assert.deepEqual(feature.getFlatMidpoint(), feature.flatMidpoints_);
    });
  });

  describe('#getFlatMidpoints()', function () {
    it('returns correct points and caches them', function () {
      const line = new MultiLineString([
        [
          [0, 0],
          [0, 10],
          [10, 10],
          [10, 0],
          [0, 0],
        ],
        [
          [10, 0],
          [10, 10],
          [20, 10],
          [20, 0],
          [10, 0],
        ],
      ]);
      const feature = new RenderFeature(
        'MultiLineString',
        line.getFlatCoordinates(),
        line.getEnds(),
        2,
      );
      assert.deepEqual(feature.getFlatMidpoints(), [10, 10, 20, 10]);
      assert.strictEqual(feature.getFlatMidpoints(), feature.flatMidpoints_);
    });
  });

  describe('#getGeometry()', function () {
    it('returns itself as geometry', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getGeometry(), feature);
    });
  });

  describe('#getId()', function () {
    it('returns the feature id', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.strictEqual(feature.getId(), 'foo');
    });
  });

  describe('#getProperties()', function () {
    it('returns the properties it was created with', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getProperties(), properties);
    });
  });

  describe('#getSimplifiedGeometry()', function () {
    it('returns itself as simplified geometry', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getSimplifiedGeometry(), feature);
    });
  });

  describe('#getStride()', function () {
    it('returns 2', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.strictEqual(feature.getStride(), 2);
    });
  });

  describe('#getStyleFunction()', function () {
    it('returns undefined', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.strictEqual(feature.getStyleFunction(), undefined);
    });
  });

  describe('#getType()', function () {
    it('returns the type it was created with', function () {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );
      assert.equal(feature.getType(), type);
    });
  });

  describe('#clone()', () => {
    it('returns a clone of the feature', () => {
      const feature = new RenderFeature(
        type,
        flatCoordinates,
        ends,
        2,
        properties,
        'foo',
      );

      const clone = feature.clone();
      assert.instanceOf(clone, RenderFeature);
      assert.equal(clone.getType(), feature.getType());
      assert.deepEqual(
        clone.getFlatCoordinates(),
        feature.getFlatCoordinates(),
      );
      assert.deepEqual(clone.getEnds(), feature.getEnds());
      assert.equal(clone.getStride(), feature.getStride());
      assert.deepEqual(clone.getProperties(), feature.getProperties());
      assert.equal(clone.getId(), feature.getId());
    });

    it('works with point geometries', () => {
      const feature = new RenderFeature('Point', [1, 2], null, 2, {}, 'foo');
      const clone = feature.clone();
      assert.instanceOf(clone, RenderFeature);
      assert.equal(clone.getType(), feature.getType());
      assert.deepEqual(
        clone.getFlatCoordinates(),
        feature.getFlatCoordinates(),
      );
      assert.deepEqual(clone.getEnds(), feature.getEnds());
      assert.equal(clone.getStride(), feature.getStride());
      assert.deepEqual(clone.getProperties(), feature.getProperties());
      assert.equal(clone.getId(), feature.getId());
    });
  });
});
