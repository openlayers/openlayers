import {assert} from 'chai';
import VectorLayer from '../../../../src/ol/layer/Vector.js';
import RasterSource from '../../../../src/ol/source/Raster.js';
import VectorSource from '../../../../src/ol/source/Vector.js';

describe('ol/source/Raster.js', function () {
  describe('dispose()', function () {
    it('removes the change listener it registered on an input layer', function () {
      const layer = new VectorLayer({
        source: new VectorSource(),
      });
      const before = layer.getListeners('change');
      const beforeCount = before ? before.length : 0;

      const raster = new RasterSource({
        threads: 0,
        sources: [layer],
        operation: function (pixels) {
          return pixels[0];
        },
      });

      assert.strictEqual(layer.getListeners('change').length, beforeCount + 1);

      raster.dispose();

      const after = layer.getListeners('change');
      assert.strictEqual(after ? after.length : 0, beforeCount);
    });
  });
});
