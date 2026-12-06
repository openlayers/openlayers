import {assert} from 'chai';
import {
  linearRingContainsXY,
  linearRingsContainsXY,
} from '../../../../../src/ol/geom/flat/contains.js';

describe('ol/geom/flat/contains.js', function () {
  describe('with simple data', function () {
    const flatCoordinatesSimple = [0, 0, 1, 0, 1, 1, 0, 1];
    const flatCoordinatesNonSimple = [
      0, 0, 4, 0, 4, 3, 1, 3, 1, 2, 3, 2, 3, 1, 2, 1, 2, 4, 0, 4,
    ];

    describe('linearRingContainsXY', function () {
      it('excludes vertices and edges of a closed ring', function () {
        const ring = [0, 0, 2, 0, 2, 2, 0, 0];
        assert.isFalse(linearRingContainsXY(ring, 0, ring.length, 2, 0, 0));
        assert.isFalse(linearRingContainsXY(ring, 0, ring.length, 2, 1, 0));
        assert.isFalse(linearRingContainsXY(ring, 0, ring.length, 2, 1, 1));
      });

      it('includes points immediately beside a concave vertex', function () {
        const ring = [-2, 0, -2, 2, 1, 1, 2, 2, 2, 0, -2, 0];
        for (const x of [1 - Number.EPSILON, 1 + Number.EPSILON]) {
          assert.isTrue(linearRingContainsXY(ring, 0, ring.length, 2, x, 1));
        }
      });

      it('returns true for point inside a simple polygon', function () {
        assert.strictEqual(
          linearRingContainsXY(
            flatCoordinatesSimple,
            0,
            flatCoordinatesSimple.length,
            2,
            0.5,
            0.5,
          ),
          true,
        );
      });

      it('returns false for point outside a simple polygon', function () {
        assert.strictEqual(
          linearRingContainsXY(
            flatCoordinatesSimple,
            0,
            flatCoordinatesSimple.length,
            2,
            1.5,
            1.5,
          ),
          false,
        );
      });

      it('returns true for point inside a non-simple polygon', function () {
        assert.strictEqual(
          linearRingContainsXY(
            flatCoordinatesNonSimple,
            0,
            flatCoordinatesNonSimple.length,
            2,
            1,
            1,
          ),
          true,
        );
      });

      it('returns true for point inside an overlap of a non-simple polygon', function () {
        assert.strictEqual(
          linearRingContainsXY(
            flatCoordinatesNonSimple,
            0,
            flatCoordinatesNonSimple.length,
            2,
            1.5,
            2.5,
          ),
          true,
        );
      });

      it('returns false for a point inside a hole of a non-simple polygon', function () {
        assert.strictEqual(
          linearRingContainsXY(
            flatCoordinatesNonSimple,
            0,
            flatCoordinatesNonSimple.length,
            2,
            2.5,
            1.5,
          ),
          false,
        );
      });
    });

    it('excludes points on the boundary of a hole', function () {
      const rings = [
        0, 0, 4, 0, 4, 4, 0, 4, 0, 0, 1, 1, 1, 3, 3, 3, 3, 1, 1, 1,
      ];
      assert.isFalse(linearRingsContainsXY(rings, 0, [10, 20], 2, 3, 2));
    });
  });
});
