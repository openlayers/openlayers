import {assert} from 'chai';
import Collection from '../../../../src/ol/Collection.js';
import Feature from '../../../../src/ol/Feature.js';
import Point from '../../../../src/ol/geom/Point.js';
import VectorSource from '../../../../src/ol/source/Vector.js';

describe('ol/source/Vector.js', function () {
  describe('dispose()', function () {
    it('removes the listeners it registered on a shared feature collection', function () {
      const features = new Collection();
      const source = new VectorSource({features: features});

      assert.isAbove(features.getListeners('add').length, 0);
      assert.isAbove(features.getListeners('remove').length, 0);

      source.dispose();

      assert.isUndefined(features.getListeners('add'));
      assert.isUndefined(features.getListeners('remove'));

      features.push(new Feature(new Point([0, 0])));
      assert.strictEqual(features.getLength(), 1);
    });

    it('does not leave listeners behind when several sources share one collection', function () {
      const features = new Collection();
      for (let i = 0; i < 5; i++) {
        const source = new VectorSource({features: features});
        source.dispose();
      }
      assert.isUndefined(features.getListeners('add'));
      assert.isUndefined(features.getListeners('remove'));
    });
  });
});
