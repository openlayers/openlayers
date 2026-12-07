import {assert} from 'chai';
import Map from '../../../../../src/ol/Map.js';
import View from '../../../../../src/ol/View.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import {preferRenderer} from '../../../../../src/ol/renderer.js';
import CanvasVectorLayerRenderer from '../../../../../src/ol/renderer/canvas/VectorLayer.js';
import WebGPUVectorLayerRenderer from '../../../../../src/ol/renderer/webgpu/VectorLayer.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';

describe('WebGPU fallback', () => {
  let requestAdapter;
  beforeEach(() => {
    requestAdapter = navigator.gpu?.requestAdapter;
    if (navigator.gpu) {
      navigator.gpu.requestAdapter = async () => null;
    }
    preferRenderer('webgpu');
  });
  afterEach(() => {
    if (navigator.gpu) {
      navigator.gpu.requestAdapter = requestAdapter;
    }
    preferRenderer('canvas');
  });

  it('renders with Canvas when there is no WebGPU adapter', async () => {
    const layer = new VectorLayer({source: new VectorSource()});
    const map = new Map({
      target: createMapDiv(100, 100),
      layers: [layer],
      view: new View({center: [0, 0], resolution: 1}),
    });
    const rendererName = await new Promise((resolve) =>
      layer.once('prerender', () => resolve(layer.getRendererName())),
    );
    assert.strictEqual(rendererName, 'canvas');
    assert.instanceOf(layer.getRenderer(), CanvasVectorLayerRenderer);

    const later = new VectorLayer();
    assert.instanceOf(later.getRenderer(), CanvasVectorLayerRenderer);
    later.dispose();
    disposeMap(map);
  });

  it('keeps WebGPU from the renderer option', async () => {
    const layer = new VectorLayer({renderer: 'webgpu'});
    layer.getRenderer();
    await new Promise((resolve) => layer.once('change', resolve));
    assert.strictEqual(layer.getRendererName(), 'webgpu');
    assert.instanceOf(layer.getRenderer(), WebGPUVectorLayerRenderer);
    layer.dispose();
  });
});
