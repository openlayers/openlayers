import {assert} from 'chai';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import View from '../../../../../src/ol/View.js';
import ViewHint from '../../../../../src/ol/ViewHint.js';
import {getWidth} from '../../../../../src/ol/extent.js';
import GeoJSON from '../../../../../src/ol/format/GeoJSON.js';
import Point from '../../../../../src/ol/geom/Point.js';
import Polygon from '../../../../../src/ol/geom/Polygon.js';
import {WEBGPU} from '../../../../../src/ol/has.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import {fromLonLat, get as getProjection} from '../../../../../src/ol/proj.js';
import {
  LABEL_FADE_DURATION,
  fadeClock,
} from '../../../../../src/ol/render/webgpu/labelFade.js';
import {preferRenderer} from '../../../../../src/ol/renderer.js';
import CanvasVectorLayerRenderer from '../../../../../src/ol/renderer/canvas/VectorLayer.js';
import WebGPUVectorLayerRenderer from '../../../../../src/ol/renderer/webgpu/VectorLayer.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';
import Fill from '../../../../../src/ol/style/Fill.js';
import Icon from '../../../../../src/ol/style/Icon.js';
import Style from '../../../../../src/ol/style/Style.js';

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

where('WebGPU').describe('ol/layer/WebGPUVector', function () {
  /** @type {VectorLayer} */
  let layer;
  /** @type {Map} */
  let map, target;

  beforeEach(function () {
    layer = new VectorLayer({
      className: 'testlayer',
      source: new VectorSource(),
      style: {
        'fill-color': 'red',
        'stroke-color': 'blue',
        'stroke-width': 2,
        'text-value': 'hi',
      },
      declutter: true,
    });
    target = document.createElement('div');
    target.style.width = '100px';
    target.style.height = '100px';
    document.body.appendChild(target);
    map = new Map({
      target: target,
      layers: [layer],
      view: new View({
        center: [0, 0],
        zoom: 2,
      }),
    });
  });

  afterEach(function () {
    if (map) {
      disposeMap(map);
    }
  });

  it('creates a renderer and exposes the declutter group', () => {
    const renderer = layer.getRenderer();
    assert.instanceOf(renderer, WebGPUVectorLayerRenderer);
    assert.strictEqual(layer.getDeclutter(), 'true');
  });

  it('sets the class name on an element around the canvas', async () => {
    await renderComplete(map);
    const element = target.querySelector('.testlayer');
    assert.instanceOf(element, HTMLDivElement);
    assert.instanceOf(element.firstElementChild, HTMLCanvasElement);
  });

  it('uses the renderer option over the preferred renderer', () => {
    const canvasLayer = new VectorLayer({renderer: 'canvas'});
    assert.instanceOf(canvasLayer.getRenderer(), CanvasVectorLayerRenderer);
    assert.strictEqual(canvasLayer.getRendererName(), 'canvas');
    assert.strictEqual(layer.getRendererName(), 'webgpu');
    canvasLayer.dispose();
  });

  it('loads features from the vector source', async () => {
    const source = layer.getSource();
    const spy = vi.spyOn(source, 'loadFeatures');
    layer.changed();
    await renderComplete(map);
    assert.isAtLeast(spy.mock.calls.length, 1);
  });

  it('dispatches rendercomplete after labels have faded in', async () => {
    layer.getSource().addFeature(new Feature(new Point([0, 0])));
    const event = await new Promise((resolve) =>
      map.once('rendercomplete', resolve),
    );
    const [start, target, startTime] = layer.getRenderer().fades_.opacities;
    assert.strictEqual(start, 0);
    assert.strictEqual(target, 1);
    assert.isAtLeast(
      fadeClock(event.frameState.time) - startTime,
      LABEL_FADE_DURATION - 1,
    );
  });

  it('does not repeat the world in the headroom', async () => {
    const worldWidth = getWidth(getProjection('EPSG:3857').getExtent());
    const resolution = worldWidth / 100;
    map.setView(
      new View({
        center: [0, 0],
        resolution,
        maxResolution: resolution,
        multiWorld: true,
      }),
    );
    await renderComplete(map);
    assert.approximately(
      getWidth(layer.getRenderer().renderedExtent_),
      worldWidth + 200 * resolution,
      1,
    );
  });

  it('loads features in the view projection by default', async () => {
    const source = new VectorSource({
      format: new GeoJSON(),
      url: 'spec/ol/source/vectorsource/single-feature.json',
    });
    const spy = vi.spyOn(source, 'loadFeatures');
    layer.setSource(source);
    await renderComplete(map);
    assert.strictEqual(spy.mock.calls[0][2].getCode(), 'EPSG:3857');
  });

  it('hits a fill whose geometry stays in a different CRS than the view', async () => {
    const feature = new Feature(
      new Polygon([
        [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2],
          [0, 0],
        ],
      ]),
    );
    const source = new VectorSource({features: [feature]});
    source.setProjection('EPSG:4326');
    layer.setStyle({
      'fill-color': 'red',
    });
    layer.setSource(source);
    map.setView(
      new View({
        projection: 'EPSG:3857',
        center: fromLonLat([1, 1]),
        zoom: 5,
      }),
    );
    await renderComplete(map);
    const pixel = map.getPixelFromCoordinate(fromLonLat([1, 1]));
    const hit = await map.forEachFeatureAtPixel(pixel, (f) => f, {
      promise: true,
    });
    assert.strictEqual(hit, feature);
  });

  it('hits a displaced fill at its rendered position', async () => {
    const feature = new Feature(
      new Polygon([
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ]),
    );
    layer.setSource(new VectorSource({features: [feature]}));
    layer.setStyle({
      'fill-color': 'red',
      'fill-displacement': [30, 0],
      'fill-displacement-anchor': 'viewport',
    });
    map.setView(
      new View({
        center: [0, 0],
        resolution: 1,
      }),
    );
    await renderComplete(map);

    assert.isUndefined(
      await map.forEachFeatureAtPixel([50, 50], (f) => f, {promise: true}),
    );
    assert.strictEqual(
      await map.forEachFeatureAtPixel([80, 50], (f) => f, {promise: true}),
      feature,
    );
  });

  it('styles with a style function and rebuilds on changed()', async () => {
    const feature = new Feature(
      new Polygon([
        [
          [-1e6, -1e6],
          [1e6, -1e6],
          [1e6, 1e6],
          [-1e6, 1e6],
          [-1e6, -1e6],
        ],
      ]),
    );
    const styleFunction = vi.fn(
      () => new Style({fill: new Fill({color: 'red'})}),
    );
    layer.setSource(new VectorSource({features: [feature]}));
    layer.setStyle(styleFunction);
    await renderComplete(map);
    const calls = styleFunction.mock.calls.length;
    assert.isAtLeast(calls, 1);
    assert.strictEqual(styleFunction.mock.calls[0][0], feature);
    layer.changed();
    await renderComplete(map);
    assert.isAbove(styleFunction.mock.calls.length, calls);
  });

  it('styles features with their own style, and restyles on setStyle()', async () => {
    const feature = new Feature(new Point([0, 0]));
    const featureStyle = vi.fn(() => new Style());
    feature.setStyle(featureStyle);
    const layerStyle = vi.fn(() => new Style());
    layer.setSource(new VectorSource({features: [feature]}));
    layer.setStyle(layerStyle);
    await renderComplete(map);
    assert.isAtLeast(featureStyle.mock.calls.length, 1);
    assert.strictEqual(layerStyle.mock.calls.length, 0);
    feature.setStyle(null);
    await renderComplete(map);
    assert.isAtLeast(layerStyle.mock.calls.length, 1);
  });

  it('keeps drawing while features change, and shows features added during a build', async () => {
    const left = new Feature(
      new Polygon([
        [
          [-40, -10],
          [-20, -10],
          [-20, 10],
          [-40, 10],
          [-40, -10],
        ],
      ]),
    );
    const source = new VectorSource({features: [left]});
    layer.setSource(source);
    layer.setStyle({'fill-color': 'red'});
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const buffers = renderer.buffers_;
    assert.isOk(buffers);

    const middle = new Feature(
      new Polygon([
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ]),
    );
    source.addFeature(middle);
    assert.strictEqual(renderer.buffers_, buffers);
    map.renderSync();
    assert.isTrue(renderer.buildPending_);

    const right = new Feature(
      new Polygon([
        [
          [20, -10],
          [40, -10],
          [40, 10],
          [20, 10],
          [20, -10],
        ],
      ]),
    );
    source.addFeature(right);
    await renderComplete(map);
    assert.strictEqual(
      await map.forEachFeatureAtPixel([20, 50], (f) => f, {promise: true}),
      left,
    );
    assert.strictEqual(
      await map.forEachFeatureAtPixel([50, 50], (f) => f, {promise: true}),
      middle,
    );
    assert.strictEqual(
      await map.forEachFeatureAtPixel([80, 50], (f) => f, {promise: true}),
      right,
    );
  });

  it('evaluates styles at the resolution the view settles at', async () => {
    const feature = new Feature(
      new Polygon([
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ]),
    );
    const styleFunction = vi.fn(
      () => new Style({fill: new Fill({color: 'red'})}),
    );
    layer.setSource(new VectorSource({features: [feature]}));
    layer.setStyle(styleFunction);
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    assert.strictEqual(styleFunction.mock.lastCall[1], 1);

    map.getView().setResolution(1.2);
    await renderComplete(map);
    assert.strictEqual(styleFunction.mock.lastCall[1], 1.2);
  });

  it('keeps the buffers of a style without view expressions when zooming out', async () => {
    const feature = new Feature(new Point([0, 0]));
    layer.setSource(new VectorSource({features: [feature]}));
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const buffers = renderer.buffers_;

    map.getView().setResolution(1.2);
    await renderComplete(map);
    assert.strictEqual(renderer.buffers_, buffers);

    map.getView().setResolution(0.8);
    await renderComplete(map);
    assert.notStrictEqual(renderer.buffers_, buffers);
  });

  it('rebuilds a style with view expressions when zooming out', async () => {
    const feature = new Feature(new Point([0, 0]));
    layer.setSource(new VectorSource({features: [feature]}));
    layer.setStyle({'circle-radius': ['zoom'], 'circle-fill-color': 'red'});
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const buffers = renderer.buffers_;

    map.getView().setResolution(1.2);
    await renderComplete(map);
    assert.notStrictEqual(renderer.buffers_, buffers);
  });

  it('uploads only the glyphs of shown labels of a large label set', async () => {
    const features = [];
    for (let i = 0; i < 1000; ++i) {
      features.push(new Feature(new Point([i % 40, Math.floor(i / 40)])));
    }
    layer.setSource(new VectorSource({features}));
    layer.setStyle({'text-value': 'ten glyphs'});
    map.setView(new View({center: [20, 12], resolution: 1}));
    await renderComplete(map);
    const labels = layer.getRenderer().labels_;
    const uploaded = labels.uploadedOffsets_.at(-1);
    assert.strictEqual(labels.glyphCount_, 10000);
    assert.isAbove(uploaded, 0);
    assert.isBelow(uploaded, 1000);
  });

  it('restyles while interacting only with updateWhileInteracting', async () => {
    const polygon = new Polygon([
      [
        [-10, -10],
        [10, -10],
        [10, 10],
        [-10, 10],
        [-10, -10],
      ],
    ]);
    const lazyStyle = vi.fn(() => new Style({fill: new Fill({color: 'red'})}));
    layer.setSource(new VectorSource({features: [new Feature(polygon)]}));
    layer.setStyle(lazyStyle);
    const eagerStyle = vi.fn(() => new Style({fill: new Fill({color: 'red'})}));
    const eager = new VectorLayer({
      source: new VectorSource({features: [new Feature(polygon.clone())]}),
      style: eagerStyle,
      updateWhileInteracting: true,
    });
    map.addLayer(eager);
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);

    const view = map.getView();
    view.setHint(ViewHint.INTERACTING, 1);
    view.setResolution(1.2);
    map.renderSync();
    view.setHint(ViewHint.INTERACTING, -1);
    assert.strictEqual(lazyStyle.mock.lastCall[1], 1);
    assert.strictEqual(eagerStyle.mock.lastCall[1], 1.2);
  });

  it('rebuilds icons after a full image atlas starts over', async () => {
    const icon = document.createElement('canvas');
    icon.width = 8;
    icon.height = 8;
    icon.getContext('2d').fillRect(0, 0, 8, 8);
    layer.setSource(
      new VectorSource({features: [new Feature(new Point([0, 0]))]}),
    );
    layer.setStyle(new Style({image: new Icon({img: icon})}));
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const buffers = renderer.buffers_;
    assert.lengthOf(buffers.imageEntries, 1);

    const imageAtlas = renderer.imageAtlas_;
    const filler = document.createElement('canvas');
    filler.width = 1100;
    filler.height = 1000;
    filler.getContext('2d');
    for (let i = 0; !imageAtlas.isFull(); ++i) {
      imageAtlas.add(
        /** @type {*} */ ({
          image: filler,
          sourceX: i,
          sourceY: 0,
          sourceWidth: 1000,
          sourceHeight: 1000,
        }),
      );
    }
    const generation = imageAtlas.getGeneration();
    map.renderSync();
    assert.isAbove(imageAtlas.getGeneration(), generation);
    map.render();
    await renderComplete(map);
    assert.notStrictEqual(renderer.buffers_, buffers);
    assert.lengthOf(renderer.buffers_.imageEntries, 1);
    assert.isFalse(renderer.hasPendingWork());
  });

  it('rebuilds labels in the frame after the font atlas starts over', async () => {
    layer.setSource(
      new VectorSource({features: [new Feature(new Point([0, 0]))]}),
    );
    layer.setStyle({'text-value': 'hi'});
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const buffers = renderer.buffers_;
    assert.isAbove(buffers.glyphs.length, 0);

    renderer.atlas_.clear();
    map.renderSync();
    assert.notStrictEqual(renderer.buffers_, buffers);
    assert.isFalse(renderer.hasPendingWork());
  });

  it('follows the new source after setSource()', async () => {
    const oldSource = layer.getSource();
    layer.setStyle({'fill-color': 'red'});
    map.setView(new View({center: [0, 0], resolution: 1}));
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const feature = new Feature(
      new Polygon([
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ]),
    );
    const newSource = new VectorSource();
    layer.setSource(newSource);
    await renderComplete(map);
    assert.strictEqual(layer.getRenderer(), renderer);
    const buffers = renderer.buffers_;
    assert.isOk(buffers);

    oldSource.addFeature(feature.clone());
    assert.strictEqual(renderer.buffers_, buffers);

    newSource.addFeature(feature);
    await renderComplete(map);
    assert.strictEqual(
      await map.forEachFeatureAtPixel([50, 50], (f) => f, {promise: true}),
      feature,
    );
  });

  it('releases GPU resources when removed from the map, and renders again when added back', async () => {
    layer.setStyle({'fill-color': 'red'});
    map.setView(new View({center: [0, 0], resolution: 1}));
    const feature = new Feature(
      new Polygon([
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ]),
    );
    layer.getSource().addFeature(feature);
    await renderComplete(map);
    const renderer = layer.getRenderer();
    assert.isOk(renderer.helper);
    assert.isOk(renderer.buffers_);

    const generation = renderer.atlas_.getGeneration();
    renderer.clearCache();
    assert.strictEqual(renderer.atlas_.getGeneration(), generation);

    map.removeLayer(layer);
    assert.isUndefined(renderer.helper);
    assert.isNull(renderer.buffers_);
    assert.isNull(renderer.cornerBuffer_);
    assert.isAbove(renderer.atlas_.getGeneration(), generation);

    map.addLayer(layer);
    await renderComplete(map);
    assert.strictEqual(layer.getRenderer(), renderer);
    assert.strictEqual(
      await map.forEachFeatureAtPixel([50, 50], (f) => f, {promise: true}),
      feature,
    );
  });

  it('releases GPU resources when an unmanaged layer leaves the map', async () => {
    map.removeLayer(layer);
    layer.setMap(map);
    await renderComplete(map);
    const renderer = layer.getRenderer();
    assert.isOk(renderer.helper);

    layer.setMap(null);
    assert.isUndefined(renderer.helper);
  });

  it('destroys the label corner buffer when replaced and on disposal', async () => {
    await renderComplete(map);
    const renderer = layer.getRenderer();
    const first = renderer.cornerBuffer_;
    const destroyFirst = vi.spyOn(first, 'destroy');
    renderer.afterHelperCreated();
    assert.strictEqual(destroyFirst.mock.calls.length, 1);

    const second = renderer.cornerBuffer_;
    assert.notStrictEqual(second, first);
    const destroySecond = vi.spyOn(second, 'destroy');
    map.removeLayer(layer);
    layer.dispose();
    assert.strictEqual(destroySecond.mock.calls.length, 1);
  });
});

describe('ol/layer/WebGPUVector', function () {
  /** @type {VectorLayer} */
  let layer;
  /** @type {Map} */
  let map, target;

  beforeEach(function () {
    if (!WEBGPU) {
      this.skip();
    }
    layer = new VectorLayer({
      className: 'testlayer',
      source: new VectorSource(),
      style: {
        'fill-color': 'red',
        'stroke-color': 'blue',
        'stroke-width': 2,
        'text-value': 'hi',
      },
      declutter: true,
    });
    target = document.createElement('div');
    target.style.width = '100px';
    target.style.height = '100px';
    document.body.appendChild(target);
    map = new Map({
      target: target,
      layers: [layer],
      view: new View({
        center: [0, 0],
        zoom: 2,
      }),
    });
  });

  afterEach(function () {
    if (map) {
      disposeMap(map);
    }
  });

  it('creates a renderer and exposes the declutter group', () => {
    const renderer = layer.createRenderer();
    assert.instanceOf(renderer, WebGPUVectorLayerRenderer);
    assert.strictEqual(layer.getDeclutter(), 'true');
    renderer.dispose();
  });
});
