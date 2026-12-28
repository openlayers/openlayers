import {assert} from 'chai';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import View from '../../../../../src/ol/View.js';
import Point from '../../../../../src/ol/geom/Point.js';
import {fromExtent} from '../../../../../src/ol/geom/Polygon.js';
import {WEBGPU} from '../../../../../src/ol/has.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import {
  getRenderPixel,
  getVectorContext,
} from '../../../../../src/ol/render.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';
import CircleStyle from '../../../../../src/ol/style/Circle.js';
import Fill from '../../../../../src/ol/style/Fill.js';
import Style from '../../../../../src/ol/style/Style.js';

describe('render events of WebGPU layers', () => {
  const everywhere = [-100, -100, 200, 200];
  let map;

  beforeEach(function () {
    if (!WEBGPU) {
      this.skip();
    }
  });
  afterEach(() => {
    if (map) {
      disposeMap(map);
      map = null;
    }
  });

  function createLayer(extent, color, options) {
    return new VectorLayer({
      renderer: 'webgpu',
      source: new VectorSource({features: [new Feature(fromExtent(extent))]}),
      style: {'fill-color': color},
      ...options,
    });
  }

  async function render(layers, pixelRatio = 1) {
    map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio,
      layers,
      view: new View({center: [50, 50], resolution: 1}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
  }

  function getCanvas() {
    return map.getViewport().querySelector('.ol-layers canvas');
  }

  /**
   * @param {number} x CSS pixel from the left.
   * @param {number} y CSS pixel from the top.
   * @return {string} Color.
   */
  function colorAt(x, y) {
    const canvas = getCanvas();
    const context = document.createElement('canvas').getContext('2d');
    const ratio = canvas.width / 100;
    context.drawImage(canvas, -x * ratio, -y * ratio);
    return context.getImageData(0, 0, 1, 1).data.join();
  }

  for (const declutter of [false, true]) {
    it(`clips a layer and draws between layers (declutter: ${declutter})`, async () => {
      const clipped = createLayer(everywhere, 'blue', {declutter});
      clipped.on('prerender', (event) => {
        const context = event.context;
        context.save();
        context.beginPath();
        context.rect(0, 0, ...getRenderPixel(event, [50, 100]));
        context.clip();
      });
      clipped.on('postrender', ({context}) => {
        context.restore();
        context.fillStyle = 'yellow';
        context.fillRect(0, 0, 20, 100);
      });
      await render([
        createLayer(everywhere, 'red'),
        clipped,
        createLayer([0, 0, 100, 20], 'lime'),
      ]);
      assert.strictEqual(colorAt(10, 50), '255,255,0,255');
      assert.strictEqual(colorAt(30, 50), '0,0,255,255');
      assert.strictEqual(colorAt(70, 50), '255,0,0,255');
      assert.strictEqual(colorAt(10, 90), '0,255,0,255');
    });
  }

  it('blends a layer, and shows the WebGPU canvas without listeners', async () => {
    const layer = createLayer(everywhere, '#808080');
    const multiply = ({context}) => {
      context.globalCompositeOperation = 'multiply';
    };
    const reset = ({context}) => {
      context.globalCompositeOperation = 'source-over';
    };
    layer.on('prerender', multiply);
    layer.on('postrender', reset);
    await render([createLayer(everywhere, '#ff0000'), layer]);
    assert.strictEqual(colorAt(50, 50), '128,0,0,255');

    layer.un('prerender', multiply);
    layer.un('postrender', reset);
    map.renderSync();
    assert.strictEqual(colorAt(50, 50), '128,128,128,255');
    assert.isNull(getCanvas().getContext('2d'));
  });

  it('keeps the WebGPU canvas when listeners do not read the context', async () => {
    const layer = createLayer(everywhere, 'red');
    layer.on('postrender', (event) => assert.isOk(event.frameState));
    await render([layer]);
    assert.isNull(getCanvas().getContext('2d'));
  });

  it('works with getVectorContext()', async () => {
    const layer = createLayer(everywhere, 'red');
    layer.on('postrender', (event) => {
      const vectorContext = getVectorContext(event);
      vectorContext.setStyle(
        new Style({
          image: new CircleStyle({radius: 5, fill: new Fill({color: 'blue'})}),
        }),
      );
      vectorContext.drawGeometry(new Point([80, 80]));
    });
    await render([layer], 2);
    assert.strictEqual(colorAt(80, 20), '0,0,255,255');
    assert.strictEqual(colorAt(20, 80), '255,0,0,255');
  });
});
