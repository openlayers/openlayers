import {assert} from 'chai';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import MapBrowserEvent from '../../../../../src/ol/MapBrowserEvent.js';
import View from '../../../../../src/ol/View.js';
import Point from '../../../../../src/ol/geom/Point.js';
import Polygon, {fromExtent} from '../../../../../src/ol/geom/Polygon.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import VectorTileLayer from '../../../../../src/ol/layer/VectorTile.js';
import {preferRenderer} from '../../../../../src/ol/renderer.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';
import VectorTileSource from '../../../../../src/ol/source/VectorTile.js';
import Fill from '../../../../../src/ol/style/Fill.js';
import Style from '../../../../../src/ol/style/Style.js';
import {createXYZ} from '../../../../../src/ol/tilegrid.js';

beforeAll(() => {
  preferRenderer('webgpu');
  return loadRenderers('webgpu');
});
afterAll(() => preferRenderer('canvas'));

/**
 * @param {Map} map Map.
 * @return {Promise<void>} Resolves on the next `rendercomplete`.
 */
function renderComplete(map) {
  return new Promise((resolve) => map.once('rendercomplete', () => resolve()));
}

/**
 * @param {number} minX Left.
 * @param {number} minY Bottom.
 * @param {number} maxX Right.
 * @param {number} maxY Top.
 * @return {Polygon} Rectangle.
 */
function rectangle(minX, minY, maxX, maxY) {
  return new Polygon([
    [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
      [minX, minY],
    ],
  ]);
}

where('WebGPU').describe('WebGPU layer feature queries', function () {
  /** @type {Map} */
  let map;
  /** @type {VectorLayer} */
  let layer;
  /** @type {Feature} */
  let below;
  /** @type {Feature} */
  let above;
  /** @type {Feature} */
  let alone;

  beforeEach(async function () {
    below = new Feature({geometry: rectangle(-30, -30, 10, 10), name: 'below'});
    above = new Feature({geometry: rectangle(-10, -10, 30, 30), name: 'above'});
    alone = new Feature({geometry: rectangle(-45, 35, -35, 45), name: 'alone'});
    layer = new VectorLayer({
      source: new VectorSource({features: [below, above, alone]}),
      style: {'fill-color': 'red'},
    });
    const target = document.createElement('div');
    target.style.width = '100px';
    target.style.height = '100px';
    document.body.appendChild(target);
    map = new Map({
      target,
      layers: [layer],
      view: new View({center: [0, 0], resolution: 1}),
    });
    await renderComplete(map);
  });

  afterEach(function () {
    disposeMap(map);
  });

  describe('feature events', function () {
    /**
     * @param {string} type Event type.
     * @param {number} x Pixel x.
     * @param {number} y Pixel y.
     */
    function simulateEvent(type, x, y) {
      const viewport = map.getViewport();
      const position = viewport.getBoundingClientRect();
      const event = {
        type,
        target: viewport.firstChild,
        clientX: position.left + x,
        clientY: position.top + y,
        preventDefault: () => {},
      };
      map.handleMapBrowserEvent(new MapBrowserEvent(type, map, event));
    }

    it('dispatches featureclick with the features the GPU found', async function () {
      const events = [];
      layer.on('featureclick', (event) => events.push(event));
      simulateEvent('click', 50, 50);
      await new Promise((resolve) => layer.once('featureclick', resolve));
      assert.lengthOf(events, 1);
      assert.deepEqual(events[0].features, [above, below]);
      assert.deepEqual(events[0].pixel, [50, 50]);
    });

    it('reports the geometry the topmost feature was drawn with', async function () {
      const drawn = rectangle(35, -45, 45, -35);
      alone.setStyle(
        new Style({geometry: drawn, fill: new Fill({color: 'blue'})}),
      );
      await renderComplete(map);
      const clicked = new Promise((resolve) =>
        layer.once('featureclick', resolve),
      );
      simulateEvent('click', 90, 90);
      const event = await clicked;
      assert.strictEqual(event.feature, alone);
      assert.strictEqual(event.geometry, drawn);
    });

    it('dispatches featurehover when the topmost feature changes', async function () {
      const events = [];
      layer.on('featurehover', (event) => events.push(event));
      simulateEvent('pointermove', 50, 50);
      await new Promise((resolve) => layer.once('featurehover', resolve));
      assert.strictEqual(events[0].feature, above);
      simulateEvent('pointermove', 95, 5);
      await new Promise((resolve) => layer.once('featurehover', resolve));
      assert.isUndefined(events[1].feature);
      assert.strictEqual(events[1].previousFeature, above);
    });

    it('does no GPU work without listeners', async function () {
      const helper = layer.getRenderer().helper;
      const beginHitPass = vi.spyOn(helper, 'beginHitPass');
      simulateEvent('click', 50, 50);
      simulateEvent('pointermove', 50, 50);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.lengthOf(beginHitPass.mock.calls, 0);
    });

    it('does not draw hit passes to the canvas, nor leave work for the next frame', async function () {
      const renderer = layer.getRenderer();
      const helper = renderer.helper;
      const prepareDraw = vi.spyOn(helper, 'prepareDraw');
      await renderer.queryFeatures([50, 50], 0, true);
      assert.lengthOf(prepareDraw.mock.calls, 0);
    });

    it('rejects a query when the device has been lost', async function () {
      const renderer = layer.getRenderer();
      vi.spyOn(renderer.helper, 'needsToBeRecreated').mockReturnValue(true);
      let rejected = false;
      try {
        await renderer.queryFeatures([50, 50], 0, true);
      } catch {
        rejected = true;
      }
      assert.isTrue(rejected);
    });
  });

  describe('map queries with the promise option', function () {
    it('finds the topmost feature first, then those it covers', async function () {
      const features = await map.getFeaturesAtPixel([50, 50], {promise: true});
      assert.deepEqual(features, [above, below]);
    });

    it('stops drawing hit passes when the callback returns a truthy value', async function () {
      const beginHitPass = vi.spyOn(layer.getRenderer().helper, 'beginHitPass');
      const result = await map.forEachFeatureAtPixel([50, 50], (f) => f, {
        promise: true,
      });
      assert.strictEqual(result, above);
      assert.lengthOf(beginHitPass.mock.calls, 1);
    });

    it('passes the geometry that was drawn', async function () {
      const drawn = rectangle(35, -45, 45, -35);
      alone.setStyle([
        new Style({fill: new Fill({color: 'red'})}),
        new Style({geometry: drawn, fill: new Fill({color: 'blue'})}),
      ]);
      await renderComplete(map);
      const options = {promise: true};
      const geometryAt = (pixel) =>
        map.forEachFeatureAtPixel(pixel, (f, l, geometry) => geometry, options);
      assert.strictEqual(await geometryAt([10, 10]), alone.getGeometry());
      assert.strictEqual(await geometryAt([90, 90]), drawn);
    });

    it('asks layers from top to bottom across renderers', async function () {
      const canvasFeature = new Feature(rectangle(-5, -5, 5, 5));
      const canvasLayer = new VectorLayer({
        renderer: 'canvas',
        source: new VectorSource({features: [canvasFeature]}),
        style: {'fill-color': 'blue'},
      });
      map.addLayer(canvasLayer);
      await renderComplete(map);
      const options = {promise: true};
      assert.deepEqual(await map.getFeaturesAtPixel([50, 50], options), [
        canvasFeature,
        above,
        below,
      ]);
      assert.isTrue(await map.hasFeatureAtPixel([10, 10], options));
      assert.isFalse(await map.hasFeatureAtPixel([95, 5], options));
    });
  });

  describe('layer.getFeatures()', function () {
    it('resolves with the topmost feature', async function () {
      assert.deepEqual(await layer.getFeatures([50, 50]), [above]);
      assert.deepEqual(await layer.getFeatures([95, 5]), []);
    });
  });

  describe('queryFeatures()', function () {
    it('lists the topmost feature first, then those it covers', async function () {
      const renderer = layer.getRenderer();
      const features = await renderer.queryFeatures([50, 50], 0, true);
      assert.deepEqual(features, [above, below]);
    });

    it('leaves out covered features when not asked for them', async function () {
      const renderer = layer.getRenderer();
      const features = await renderer.queryFeatures([50, 50], 0, false);
      assert.deepEqual(features, [above]);
    });

    it('is empty where nothing is drawn', async function () {
      const renderer = layer.getRenderer();
      assert.deepEqual(await renderer.queryFeatures([95, 5], 0, true), []);
    });

    it('reaches features within the hit tolerance, nearest first', async function () {
      const renderer = layer.getRenderer();
      assert.deepEqual(await renderer.queryFeatures([20, 10], 0, true), []);
      const features = await renderer.queryFeatures([20, 10], 25, true);
      assert.deepEqual(features, [alone, above]);
    });

    it('is empty outside the map', async function () {
      const renderer = layer.getRenderer();
      assert.deepEqual(await renderer.queryFeatures([-20, 50], 0, true), []);
    });

    it('does not change what the next frame draws', async function () {
      const renderer = layer.getRenderer();
      const canvas = map.getViewport().querySelector('canvas');
      const before = canvas.toDataURL();
      await renderer.queryFeatures([50, 50], 0, true);
      layer.changed();
      await renderComplete(map);
      assert.strictEqual(canvas.toDataURL(), before);
    });

    it('hits text', async function () {
      const labelled = new Feature(new Point([0, 0]));
      layer.setSource(new VectorSource({features: [labelled]}));
      layer.setStyle({
        'text-value': 'WWWW',
        'text-font': 'bold 40px sans-serif',
      });
      await renderComplete(map);
      const renderer = layer.getRenderer();
      assert.deepEqual(await renderer.queryFeatures([50, 50], 6, true), [
        labelled,
      ]);
      assert.deepEqual(await renderer.queryFeatures([5, 95], 0, true), []);
    });
  });
});

where('WebGPU').describe(
  'WebGPU vector tile layer feature queries',
  function () {
    /** @type {Map} */
    let map;
    /** @type {VectorTileLayer} */
    let layer;

    beforeEach(async function () {
      const tileGrid = createXYZ({tileSize: 64});
      layer = new VectorTileLayer({
        source: new VectorTileSource({
          tileSize: 64,
          tileUrlFunction: (tileCoord) => tileCoord.join('/'),
          tileLoadFunction(tile) {
            const tileCoord = tile.getTileCoord();
            const extent = tileGrid.getTileCoordExtent(tileCoord);
            tile.setFeatures([
              new Feature({
                geometry: fromExtent(extent),
                tile: tileCoord.join('/'),
              }),
            ]);
          },
        }),
        style: {'fill-color': 'red'},
      });
      const target = document.createElement('div');
      target.style.width = '100px';
      target.style.height = '100px';
      document.body.appendChild(target);
      map = new Map({
        target,
        layers: [layer],
        view: new View({center: [0, 0], resolution: 1}),
      });
      await renderComplete(map);
    });

    afterEach(function () {
      disposeMap(map);
    });

    it('tells apart features of different tiles that share a reference', async function () {
      const renderer = layer.getRenderer();
      const first = await renderer.queryFeatures([10, 10], 0, true);
      const second = await renderer.queryFeatures([90, 90], 0, true);
      assert.lengthOf(first, 1);
      assert.lengthOf(second, 1);
      assert.notStrictEqual(first[0].get('tile'), second[0].get('tile'));
      const tileGrid = layer.getSource().getTileGrid();
      const coordinate = map.getCoordinateFromPixel([10, 10]);
      const tileCoord = tileGrid.getTileCoordForCoordAndResolution(
        coordinate,
        tileGrid.getResolution(Number(first[0].get('tile').split('/')[0])),
      );
      assert.strictEqual(first[0].get('tile'), tileCoord.join('/'));
    });

    it('finds features in a repeated world', async function () {
      map.getView().setCenter([2 * 20037508.342789244, 0]);
      await renderComplete(map);
      const renderer = layer.getRenderer();
      const features = await renderer.queryFeatures([50, 50], 0, true);
      assert.lengthOf(features, 1);
    });

    it('is empty outside the map', async function () {
      const renderer = layer.getRenderer();
      assert.deepEqual(await renderer.queryFeatures([150, 50], 0, true), []);
    });
  },
);
