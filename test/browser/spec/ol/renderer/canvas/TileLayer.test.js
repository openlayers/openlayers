import {assert} from 'chai';
import Map from '../../../../../../src/ol/Map.js';
import View from '../../../../../../src/ol/View.js';
import TileLayer from '../../../../../../src/ol/layer/Tile.js';
import {fromLonLat} from '../../../../../../src/ol/proj.js';
import ImageTile from '../../../../../../src/ol/source/ImageTile.js';
import TileDebug from '../../../../../../src/ol/source/TileDebug.js';
import XYZ from '../../../../../../src/ol/source/XYZ.js';

describe('ol/renderer/canvas/TileLayer', function () {
  describe('#renderFrame', function () {
    let map, layer;
    beforeEach(function () {
      layer = new TileLayer({
        source: new XYZ({
          cacheSize: 1,
          url: 'bogus-url/{z}/{x}/{y}.png',
        }),
      });
      map = new Map({
        target: createMapDiv(100, 100),
        layers: [layer],
        view: new View({
          center: fromLonLat([-122.416667, 37.783333]),
          zoom: 5,
        }),
      });
    });
    afterEach(function () {
      disposeMap(map);
    });

    it("respects the source's zDirection setting", () =>
      new Promise((resolve) => {
        layer.getSource().zDirection = 1;
        map.getView().setZoom(5.8); // would lead to z6 tile request with the default zDirection
        map.once('rendercomplete', function () {
          const tileCache = layer.getRenderer().tileCache_;
          const keys = tileCache.getKeys();
          assert.strictEqual(
            keys.some((key) => key.startsWith('6/')),
            false,
          );
          resolve();
        });
      }));

    it('image smoothing is re-enabled after rendering', () =>
      new Promise((resolve) => {
        let context;
        layer.on('postrender', function (e) {
          context = e.context;
          context.imageSmoothingEnabled = false;
        });
        map.on('postrender', function () {
          assert.strictEqual(context.imageSmoothingEnabled, true);
          resolve();
        });
      }));

    describe('caching', () => {
      it('updates the size of the tile cache ', () =>
        new Promise((resolve) => {
          const source = new TileDebug();
          const layer = new TileLayer({source: source});
          const spy = vi.spyOn(layer.getRenderer(), 'updateCacheSize');
          map.addLayer(layer);
          map.once('rendercomplete', () => {
            // rendercomplete triggers before the postrender functions with the cleanup are run,
            // so wait another cycle
            setTimeout(() => {
              assert.isAbove(spy.mock.calls.length, 0);
              resolve();
            }, 0);
          });
        }));
      it('expires the tile cache, which disposes unused tiles', async () => {
        const source = new TileDebug();
        const layer = new TileLayer({source: source, cacheSize: 0});
        const tiles = [];
        layer.getSource().on('tileloadend', (event) => {
          tiles.push(event.tile);
        });
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(layer.getRenderer().tileCache_.highWaterMark, 4);
        for (let i = 0; i < 4; ++i) {
          map.getView().setZoom(map.getView().getZoom() + 1);
          await new Promise((resolve) => map.once('rendercomplete', resolve));
        }
        assert.strictEqual(tiles.length, 12);
        for (let i = 0; i < 4; ++i) {
          assert.strictEqual(tiles[i].disposed, true);
        }
      });

      it('caches tiles and clears the cache when the source is refreshed', async () => {
        const source = new TileDebug();
        const layer = new TileLayer({source: source});
        const tiles = [];
        source.on('tileloadend', (event) => {
          tiles.push(event.tile);
        });
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(tiles.length, 2);
        map.render();
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(tiles.length, 2);
        source.refresh();
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(tiles.length, 4);
      });

      it('clears the cache when the layer has a new source with the same key', async () => {
        const tiles = [];
        let source = new TileDebug();
        source.on('tileloadend', (event) => {
          tiles.push(event.tile);
        });
        source.setKey('foo');
        const layer = new TileLayer({source: source});
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(tiles.length, 2);
        source.dispose();
        source = new TileDebug();
        source.on('tileloadend', (event) => {
          tiles.push(event.tile);
        });
        source.setKey('foo');
        layer.setSource(source);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(tiles.length, 4);
      });

      it('does not mark alt/stale error tiles as newer', async () => {
        const source = new ImageTile({
          url: '#/{z}/{x}/{y}.png',
        });
        const layer = new TileLayer({source: source, cacheSize: 0});
        const tiles = [];
        layer.getSource().on('tileloadend', (event) => {
          tiles.push(event.tile);
        });
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(layer.getRenderer().tileCache_.highWaterMark, 4);
        for (let i = 0; i < 4; ++i) {
          map.getView().setZoom(map.getView().getZoom() + 1);
          await new Promise((resolve) => map.once('rendercomplete', resolve));
        }
        assert.strictEqual(
          layer.getRenderer().tileCache_.newest_.value_.tileCoord[0],
          9,
        );
      });

      it('completes rendering when tiles for a new key fail to load', async () => {
        const source = new TileDebug();
        const layer = new TileLayer({source: source});
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        source.setLoader(() => Promise.reject(new Error('unavailable')));
        source.setKey('broken');
        await new Promise((resolve) => map.once('rendercomplete', resolve));
      });

      it('caches source tiles when reprojecting', async () => {
        const source = new TileDebug();
        const layer = new TileLayer({
          source: source,
        });
        map.addLayer(layer);
        map.setView(
          new View({
            projection: 'EPSG:4326',
            center: [-122.416667, 37.783333],
            zoom: 5,
          }),
        );
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.isAbove(
          layer.getRenderer().sourceTileCache_.getKeys().length,
          0,
        );
      });

      it('does not cache source tiles when not reprojecting', async () => {
        const source = new TileDebug();
        const layer = new TileLayer({
          source: source,
        });
        map.addLayer(layer);
        await new Promise((resolve) => map.once('rendercomplete', resolve));
        assert.strictEqual(layer.getRenderer().sourceTileCache_, null);
      });
    });
  });
});
