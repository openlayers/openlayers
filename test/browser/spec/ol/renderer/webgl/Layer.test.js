import {assert} from 'chai';
import Map from '../../../../../../src/ol/Map.js';
import View from '../../../../../../src/ol/View.js';
import {setLevel} from '../../../../../../src/ol/console.js';
import Layer from '../../../../../../src/ol/layer/Layer.js';
import VectorLayer from '../../../../../../src/ol/layer/Vector.js';
import TileLayer from '../../../../../../src/ol/layer/WebGLTile.js';
import WebGLLayerRenderer from '../../../../../../src/ol/renderer/webgl/Layer.js';
import DataTileSource from '../../../../../../src/ol/source/DataTile.js';
import VectorSource from '../../../../../../src/ol/source/Vector.js';
import {getUid} from '../../../../../../src/ol/util.js';
import WebGLHelper from '../../../../../../src/ol/webgl/Helper.js';

describe('ol/renderer/webgl/Layer', function () {
  describe('constructor', function () {
    let target;

    beforeEach(function () {
      target = document.createElement('div');
      target.style.width = '256px';
      target.style.height = '256px';
      document.body.appendChild(target);
    });

    afterEach(function () {
      target.remove();
    });

    it('creates a new instance', function () {
      const layer = new Layer({});
      const renderer = new WebGLLayerRenderer(layer);
      assert.instanceOf(renderer, WebGLLayerRenderer);
    });
  });

  describe('context sharing', () => {
    let target;
    beforeEach(() => {
      target = document.createElement('div');
      target.style.width = '256px';
      target.style.height = '256px';
      document.body.appendChild(target);
    });

    afterEach(() => {
      target.remove();
    });

    function getWebGLLayer(className) {
      const tileSize = 256;
      return new TileLayer({
        className: className,
        source: new DataTileSource({
          tileSize: tileSize,
          loader(z, x, y) {
            return new ImageData(tileSize, tileSize).data;
          },
        }),
      });
    }

    function getCanvasLayer(className) {
      return new VectorLayer({
        className: className,
        source: new VectorSource(),
      });
    }

    function expectCacheKeyMatches(layer, key) {
      assert.strictEqual(
        layer.getRenderer().helper.canvasCacheKeyMatches(key),
        true,
      );
    }

    function dispose(map) {
      disposeMap(map);
      map.getAllLayers().forEach((l) => l.dispose());
    }

    it('allows sequences of WebGL layers to share a canvas', () => {
      const layer1 = getWebGLLayer();
      const layer2 = getWebGLLayer();
      const layer3 = getWebGLLayer();
      const layer4 = getCanvasLayer();
      const layer5 = getCanvasLayer();
      const layer6 = getWebGLLayer();

      const map = new Map({
        target: target,
        layers: [layer1, layer2, layer3, layer4, layer5, layer6],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      map.renderSync();

      const mapId = getUid(map);

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/0`);
      // layer4 and layer5 cannot be grouped
      expectCacheKeyMatches(layer6, `map/${mapId}/group/1`);

      dispose(map);
    });

    it('does not group layers with different className', () => {
      const layer1 = getWebGLLayer();
      const layer2 = getWebGLLayer();
      const layer3 = getWebGLLayer('foo');
      const layer4 = getWebGLLayer('foo');
      const layer5 = getWebGLLayer();

      const map = new Map({
        target: target,
        layers: [layer1, layer2, layer3, layer4, layer5],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      map.renderSync();

      const mapId = getUid(map);

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer4, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer5, `map/${mapId}/group/2`);

      dispose(map);
    });

    it('collapses groups when a layer is removed', () => {
      const layer1 = getWebGLLayer();
      const layer2 = getWebGLLayer('foo');
      const layer3 = getWebGLLayer();

      const map = new Map({
        target: target,
        layers: [layer1, layer2, layer3],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      map.renderSync();

      const mapId = getUid(map);

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/2`);

      map.removeLayer(layer2);
      map.renderSync();

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      assert.strictEqual(layer2.getRenderer().helper, undefined);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/0`);

      dispose(map);
    });

    it('regroups when layer order changes', () => {
      const layer1 = getWebGLLayer();
      const layer2 = getWebGLLayer();
      const layer3 = getCanvasLayer();
      const layer4 = getWebGLLayer();

      const map = new Map({
        target: target,
        layers: [layer1, layer2, layer3, layer4],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      map.renderSync();

      const mapId = getUid(map);

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/0`);
      // layer3 cannot be grouped
      expectCacheKeyMatches(layer4, `map/${mapId}/group/1`);

      map.removeLayer(layer2);
      map.addLayer(layer2);
      map.renderSync();

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      // layer3 cannot be grouped
      expectCacheKeyMatches(layer4, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/1`);

      dispose(map);
    });

    it('changes groups based on z-index', () => {
      const layer1 = getWebGLLayer();
      const layer2 = getWebGLLayer('foo');
      const layer3 = getWebGLLayer();

      const map = new Map({
        target: target,
        layers: [layer1, layer2, layer3],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      map.renderSync();

      const mapId = getUid(map);

      expectCacheKeyMatches(layer1, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer2, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/2`);

      layer1.setZIndex(1);
      map.renderSync();

      expectCacheKeyMatches(layer2, `map/${mapId}/group/0`);
      expectCacheKeyMatches(layer3, `map/${mapId}/group/1`);
      expectCacheKeyMatches(layer1, `map/${mapId}/group/1`);

      dispose(map);
    });
    it('skips a layer whose shader programs cannot be created, and recovers', () => {
      const webglLayer = getWebGLLayer();
      const canvasLayer = getCanvasLayer();
      const map = new Map({
        target: target,
        layers: [webglLayer, canvasLayer],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });
      map.renderSync();
      const renderer = webglLayer.getRenderer();
      // the layer has been rendered once, so getData() reaches the renderer
      assert.isTrue(webglLayer.rendered);

      const originalGetProgram = WebGLHelper.prototype.getProgram;
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      let getProgramCalls = 0;
      WebGLHelper.prototype.getProgram = function () {
        getProgramCalls++;
        throw new Error('Fragment shader compilation failed: ');
      };
      const errors = [];
      const originalConsoleError = console.error; // eslint-disable-line no-console
      console.error = (error) => errors.push(error); // eslint-disable-line no-console
      try {
        // e.g. after a context loss the helper is set up again
        renderer.helper.needsToBeRecreated_ = true;
        let frameCompleted = false;
        map.once('postrender', () => {
          frameCompleted = true;
        });
        map.render();
        assert.doesNotThrow(() => map.renderSync());
        // no half-initialized helper is kept around
        assert.isUndefined(renderer.helper);
        // the frame was not aborted
        assert.isTrue(frameCompleted);
        assert.strictEqual(getProgramCalls, 1);
        assert.lengthOf(errors, 1);
        // reading pixel data does not fail on the missing helper
        assert.isNull(webglLayer.getData([10, 10]));

        // the setup is not repeated on every frame
        map.render();
        assert.doesNotThrow(() => map.renderSync());
        assert.strictEqual(getProgramCalls, 1);

        // it is retried after a delay, and a repeated failure is not logged again
        now += 1000;
        map.render();
        assert.doesNotThrow(() => map.renderSync());
        assert.strictEqual(getProgramCalls, 2);
        assert.lengthOf(errors, 1);
      } finally {
        WebGLHelper.prototype.getProgram = originalGetProgram;
        console.error = originalConsoleError; // eslint-disable-line no-console
      }

      now += 1000;
      map.render();
      map.renderSync();
      Date.now = originalNow;
      expectCacheKeyMatches(webglLayer, `map/${getUid(map)}/group/0`);
      assert.exists(renderer.program_);

      dispose(map);
    });

    it('schedules a render to retry setting up a failed layer', async () => {
      const webglLayer = getWebGLLayer();
      const map = new Map({
        target: target,
        layers: [webglLayer],
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });

      const originalGetProgram = WebGLHelper.prototype.getProgram;
      WebGLHelper.prototype.getProgram = function () {
        throw new Error('Fragment shader compilation failed: ');
      };
      setLevel('none');
      try {
        map.renderSync();
        assert.isUndefined(webglLayer.getRenderer().helper);
      } finally {
        WebGLHelper.prototype.getProgram = originalGetProgram;
        setLevel('info');
      }

      // no interaction needed: the layer is set up again by itself
      await new Promise((resolve) => setTimeout(resolve, 1300));
      assert.exists(webglLayer.getRenderer().helper);

      dispose(map);
    });
  });
});
