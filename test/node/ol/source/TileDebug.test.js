import {assert} from 'chai';
import Source from '../../../../src/ol/source/Source.js';
import TileDebug from '../../../../src/ol/source/TileDebug.js';

function listenerCount(target) {
  const listeners = target.getListeners('change');
  return listeners ? listeners.length : 0;
}

describe('ol/source/TileDebug.js', function () {
  describe('dispose()', function () {
    it('removes the change listener it registered on a source that is not ready', function () {
      const source = new Source({state: 'loading'});
      const before = listenerCount(source);

      const debugSource = new TileDebug({source});

      assert.strictEqual(listenerCount(source), before + 1);

      debugSource.dispose();

      assert.strictEqual(listenerCount(source), before);
    });
  });
});
