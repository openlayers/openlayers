import {assert} from 'chai';
import Map from '../../../../../src/ol/Map.js';
import View from '../../../../../src/ol/View.js';
import {WEBGPU} from '../../../../../src/ol/has.js';
import TileLayer from '../../../../../src/ol/layer/Tile.js';
import {preferRenderer} from '../../../../../src/ol/renderer.js';
import WebGPUTileLayerRenderer from '../../../../../src/ol/renderer/webgpu/TileLayer.js';
import DataTile from '../../../../../src/ol/source/DataTile.js';
import OSM from '../../../../../src/ol/source/OSM.js';
import XYZ from '../../../../../src/ol/source/XYZ.js';
import {getKey as getTileCoordKey} from '../../../../../src/ol/tilecoord.js';
import TileGrid from '../../../../../src/ol/tilegrid/TileGrid.js';
import {getUid} from '../../../../../src/ol/util.js';
import {requestDevice} from '../../../../../src/ol/webgpu/Device.js';

beforeAll(() => {
  preferRenderer('webgpu');
  return loadRenderers('webgpu');
});
afterAll(() => preferRenderer('canvas'));

describe('ol/layer/WebGPUTile', () => {
  it('creates a WebGPU tile renderer', function () {
    if (!WEBGPU) {
      this.skip();
    }
    const layer = new TileLayer({
      source: new OSM(),
    });
    const renderer = layer.createRenderer();
    assert.instanceOf(renderer, WebGPUTileLayerRenderer);
    layer.dispose();
  });

  it('completes rendering when tiles fail to load', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const target = document.createElement('div');
    target.style.width = '100px';
    target.style.height = '100px';
    document.body.appendChild(target);
    const map = new Map({
      target,
      layers: [
        new TileLayer({
          source: new DataTile({
            loader: () => Promise.reject(new Error('failed')),
          }),
        }),
      ],
      view: new View({center: [0, 0], zoom: 1}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    disposeMap(map);
  });

  /**
   * @param {Map} map Map with a size of 100 by 100 pixels.
   * @return {Array<Array<number>>} Color and alpha of all pixels.
   */
  function readPixels(map) {
    map.renderSync();
    const context = document.createElement('canvas').getContext('2d');
    context.drawImage(
      map.getTargetElement().querySelector('.ol-layers canvas'),
      0,
      0,
    );
    const data = context.getImageData(0, 0, 100, 100).data;
    const pixels = [];
    for (let i = 0; i < data.length; i += 4) {
      pixels.push(Array.from(data.slice(i, i + 4)));
    }
    return pixels;
  }

  /**
   * @param {Array<TileLayer>} layers Layers.
   * @return {Promise<Array<Array<number>>>} Color and alpha of all pixels.
   */
  async function getPixels(layers) {
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers,
      view: new View({center: [0, 0], zoom: 2}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));

    const pixels = readPixels(map);
    disposeMap(map);
    return pixels;
  }

  /**
   * @param {TileLayer} layer Layer.
   * @return {Promise<Array<Array<number>>>} Colors of the translucent pixels.
   */
  async function getTranslucentColors(layer) {
    const pixels = await getPixels([layer]);
    return pixels
      .filter(([, , , alpha]) => alpha > 20 && alpha < 235)
      .map((pixel) => pixel.slice(0, 3));
  }

  /**
   * @param {Array<number>} color Color.
   * @param {number} maxZoom Maximum zoom level.
   * @return {DataTile} Source with tiles in one color.
   */
  function createSource(color, maxZoom) {
    return new DataTile({
      loader: () => new Uint8Array(256 * 256 * 4).map((_, i) => color[i % 4]),
      maxZoom,
      transition: 0,
    });
  }

  it('draws a layer over a lower one with a higher tile zoom level', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const pixels = await getPixels([
      new TileLayer({source: createSource([255, 0, 0, 255], 2)}),
      new TileLayer({source: createSource([0, 255, 0, 255], 0)}),
    ]);
    for (const pixel of pixels) {
      assert.deepEqual(pixel, [0, 255, 0, 255]);
    }
  });

  it('draws multiple sources in order', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const sources = [
      createSource([255, 0, 0, 255], 2),
      createSource([0, 255, 0, 255], 0),
    ];
    const pixels = await getPixels([new TileLayer({sources})]);
    for (const pixel of pixels) {
      assert.deepEqual(pixel, [0, 255, 0, 255]);
    }
  });

  it('keeps drawing the previous sources until the new ones are ready', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const previous = createSource([255, 0, 0, 255], 2);
    const next = createSource([0, 255, 0, 255], 3);
    next.setState('loading');
    const view = new View({center: [0, 0], zoom: 2});
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers: [
        new TileLayer({
          sources: (extent, resolution) => [
            resolution < view.getResolutionForZoom(2) ? next : previous,
          ],
        }),
      ],
      view,
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));

    view.setZoom(3);
    for (const pixel of readPixels(map)) {
      assert.deepEqual(pixel, [255, 0, 0, 255]);
    }

    next.setState('ready');
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    for (const pixel of readPixels(map)) {
      assert.deepEqual(pixel, [0, 255, 0, 255]);
    }
    disposeMap(map);
  });

  it('does not darken the edges of enlarged transparent tiles', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const image = document.createElement('canvas');
    image.width = 256;
    image.height = 256;
    const context = image.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 128, 256);
    const colors = await getTranslucentColors(
      new TileLayer({
        source: new XYZ({url: image.toDataURL(), maxZoom: 0, transition: 0}),
      }),
    );
    assert.isAbove(colors.length, 0);
    assert.isAtLeast(Math.min(...colors.flat()), 250);
  });

  it('does not blend nodata into the values of enlarged data tiles', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const data = new Uint8Array(256 * 256 * 2);
    for (let i = 0; i < data.length; i += 2) {
      const masked = (i / 2) % 256 >= 128;
      data[i] = masked ? 100 : 200;
      data[i + 1] = masked ? 0 : 255;
    }
    const source = new DataTile({
      loader: () => data,
      bandCount: 2,
      interpolate: true,
      maxZoom: 0,
      transition: 0,
    });
    source.nodataBandIndex = 2;
    const colors = await getTranslucentColors(
      new TileLayer({
        source,
        style: {
          color: ['case', ['>', ['band', 1], 0.7], [0, 255, 0], [255, 0, 0]],
        },
      }),
    );
    assert.isAbove(colors.length, 0);
    for (const [red, green] of colors) {
      assert.isAtMost(red, 5);
      assert.isAtLeast(green, 250);
    }
  });

  it('interpolates float data tiles without blending nodata', async ({
    skip,
  }) => {
    if (!WEBGPU) {
      skip();
    }
    const {device} = await requestDevice();
    if (!device.features.has('float32-filterable')) {
      skip();
    }
    const valid = [1000, 255];
    const masked = [100, 0];
    const data = new Float32Array(256 * 256 * 2).map(
      (_, i) => (Math.floor(i / 2) % 256 < 128 ? valid : masked)[i % 2],
    );
    const source = new DataTile({
      loader: () => data,
      bandCount: 2,
      interpolate: true,
      maxZoom: 0,
      transition: 0,
    });
    source.nodataBandIndex = 2;
    const colors = await getTranslucentColors(
      new TileLayer({
        source,
        style: {
          color: ['case', ['>', ['band', 1], 990], [0, 255, 0], [255, 0, 0]],
        },
      }),
    );
    assert.isAbove(colors.length, 0);
    for (const [red, green] of colors) {
      assert.isAtMost(red, 5);
      assert.isAtLeast(green, 250);
    }
  });

  it('renders data tiles with more than four bands', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const valid = [50, 0, 0, 0, 200, 255];
    const masked = [250, 0, 0, 0, 100, 0];
    const data = new Uint8Array(256 * 256 * 6).map(
      (_, i) => (Math.floor(i / 6) % 256 < 128 ? valid : masked)[i % 6],
    );
    const source = new DataTile({
      loader: () => data,
      bandCount: 6,
      interpolate: true,
      maxZoom: 0,
      transition: 0,
    });
    source.nodataBandIndex = 6;
    const colors = await getTranslucentColors(
      new TileLayer({
        source,
        style: {color: ['array', ['band', 1], ['band', 5], 0, 1]},
      }),
    );
    assert.isAbove(colors.length, 0);
    for (const [red, green] of colors) {
      assert.closeTo(red, 50, 5);
      assert.closeTo(green, 200, 5);
    }
  });

  it('renders data tiles with one band and nodata in gray', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const data = new Uint8Array(256 * 256 * 2);
    for (let i = 0; i < data.length; i += 2) {
      if ((i / 2) % 256 < 128) {
        data[i] = 200;
        data[i + 1] = 255;
      }
    }
    const source = new DataTile({
      loader: () => data,
      bandCount: 2,
      interpolate: true,
      maxZoom: 0,
      transition: 0,
    });
    source.nodataBandIndex = 2;
    const colors = await getTranslucentColors(new TileLayer({source}));
    assert.isAbove(colors.length, 0);
    for (const value of colors.flat()) {
      assert.closeTo(value, 200, 5);
    }
  });

  for (const projection of ['EPSG:3857', 'EPSG:4326']) {
    it(`does not draw the gutter of data tiles in ${projection}`, async function () {
      if (!WEBGPU) {
        this.skip();
      }
      const red = [255, 0, 0, 255];
      const green = [0, 255, 0, 255];
      const size = 256 + 2 * 10;
      const data = new Uint8Array(size * size * 4).map((_, i) => {
        const x = Math.floor(i / 4) % size;
        const y = Math.floor(i / 4 / size);
        const inside = Math.min(x, y) >= 8 && Math.max(x, y) < size - 8;
        return (inside ? green : red)[i % 4];
      });
      const layer = new TileLayer({
        source: new DataTile({
          loader: () => data,
          gutter: 10,
          projection,
          transition: 0,
        }),
      });
      for (const pixel of await getPixels([layer])) {
        assert.deepEqual(pixel, green);
      }
    });
  }

  it('renders data tiles with padded rows', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const green = [0, 255, 0, 255];
    const stride = 256 * 4 + 8;
    const layer = new TileLayer({
      source: new DataTile({
        loader: () =>
          new Uint8Array(stride * 256).map((_, i) =>
            i % stride < 256 * 4 ? green[i % 4] : 100,
          ),
        transition: 0,
      }),
    });
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers: [layer],
      view: new View({center: [0, 0], zoom: 2}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    for (const pixel of readPixels(map)) {
      assert.deepEqual(pixel, green);
    }
    assert.deepEqual(Array.from(layer.getData([10, 20])), green);
    disposeMap(map);
  });

  it('applies the transform matrix of a reprojected source', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const red = [255, 0, 0, 255];
    const green = [0, 255, 0, 255];
    const data = new Uint8Array(256 * 256 * 4).map(
      (_, i) => (Math.floor(i / 4) % 256 < 128 ? red : green)[i % 4],
    );
    const source = new DataTile({
      loader: () => data,
      projection: 'EPSG:4326',
      tileGrid: new TileGrid({
        extent: [-128, -128, 128, 128],
        resolutions: [1],
      }),
      transition: 0,
    });
    source.transformMatrix = [0, 1, -1, 0, 0, 0];
    const layer = new TileLayer({source});
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers: [layer],
      view: new View({center: [0, 0], zoom: 2}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    const pixels = readPixels(map);
    assert.deepEqual(pixels[10 * 100 + 10], red);
    assert.deepEqual(pixels[10 * 100 + 90], red);
    assert.deepEqual(pixels[90 * 100 + 10], green);
    assert.deepEqual(Array.from(layer.getData([90, 10])), red);
    disposeMap(map);
  });

  it('clips reprojected tiles to the tile grid extent', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const green = [0, 255, 0, 255];
    const layer = new TileLayer({
      source: new DataTile({
        loader: () => new Uint8Array(256 * 256 * 4).map((_, i) => green[i % 4]),
        projection: 'EPSG:4326',
        tileGrid: new TileGrid({
          extent: [-10, -10, 10, 10],
          origin: [-128, 128],
          resolutions: [1],
        }),
        transition: 0,
      }),
    });
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers: [layer],
      view: new View({center: [0, 0], zoom: 2}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    const pixels = readPixels(map);
    assert.deepEqual(pixels[50 * 100 + 75], green);
    assert.deepEqual(pixels[50 * 100 + 82], [0, 0, 0, 0]);
    assert.deepEqual(Array.from(layer.getData([75, 50])), green);
    assert.isNull(layer.getData([82, 50]));
    disposeMap(map);
  });

  it('reprojects sources with different tile grids', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const red = [255, 0, 0, 255];
    const green = [0, 255, 0, 255];
    const sources = [
      [red, 64],
      [green, 5],
    ].map(
      ([color, size]) =>
        new DataTile({
          loader: () =>
            new Uint8Array(256 * 256 * 4).map((_, i) => color[i % 4]),
          projection: 'EPSG:4326',
          tileGrid: new TileGrid({
            extent: [-size, -size, size, size],
            resolutions: [size / 128],
          }),
          transition: 0,
        }),
    );
    const pixels = await getPixels([new TileLayer({sources})]);
    assert.deepEqual(pixels[0], red);
    assert.deepEqual(pixels[50 * 100 + 50], green);
  });

  it('clips reprojected tiles to the layer extent', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const green = [0, 255, 0, 255];
    const pixels = await getPixels([
      new TileLayer({
        extent: [-1e6, -1e6, 1e6, 1e6],
        source: new DataTile({
          loader: () =>
            new Uint8Array(256 * 256 * 4).map((_, i) => green[i % 4]),
          projection: 'EPSG:4326',
          transition: 0,
        }),
      }),
    ]);
    assert.deepEqual(pixels[50 * 100 + 74], green);
    assert.deepEqual(pixels[50 * 100 + 77], [0, 0, 0, 0]);
  });

  it('reprojects precisely at high zoom levels', async function () {
    if (!WEBGPU) {
      this.skip();
    }
    const red = [255, 0, 0, 255];
    const green = [0, 255, 0, 255];
    const center = [18000000.37, 0];
    const resolution = 0.3;
    const degreesPerMeter = 180 / 20037508.342789244;
    const x = (center[0] + 3 * resolution) * degreesPerMeter;
    const sourceResolution = resolution * degreesPerMeter;
    const size = 128 * sourceResolution;
    const layer = new TileLayer({
      source: new DataTile({
        loader: () =>
          new Uint8Array(256 * 256 * 4).map(
            (_, i) => (Math.floor(i / 4) % 256 < 128 ? red : green)[i % 4],
          ),
        projection: 'EPSG:4326',
        tileGrid: new TileGrid({
          extent: [x - size, -size, x + size, size],
          resolutions: [sourceResolution],
        }),
        transition: 0,
      }),
    });
    const map = new Map({
      target: createMapDiv(100, 100),
      pixelRatio: 1,
      layers: [layer],
      view: new View({center, resolution}),
    });
    await new Promise((resolve) => map.once('rendercomplete', resolve));
    const pixels = readPixels(map);
    assert.deepEqual(pixels[50 * 100 + 51], red);
    assert.deepEqual(pixels[50 * 100 + 54], green);
    disposeMap(map);
  });

  it('finds cached parent tiles when the target zoom is not ready', () => {
    const source = new XYZ({
      url: 'https://example.com/{z}/{x}/{y}.png',
    });
    const layer = new TileLayer({source});
    const renderer = /** @type {WebGPUTileLayerRenderer} */ (
      layer.createRenderer()
    );
    const parentCoord = [1, 0, 0];
    const parentRep = {
      ready: true,
      texture: {},
      tile: {tileCoord: parentCoord},
    };
    const cacheKey = `${getUid(source)},${source.getKey()}#0,${getTileCoordKey(parentCoord)}`;
    renderer.tileRepresentationCache.set(cacheKey, parentRep);

    const lookup = {tileIds: new Set(), representationsByZ: {}};
    const tileGrid = source.getTileGrid();
    assert.isOk(tileGrid);
    const covered = renderer.findAltTiles_(tileGrid, [2, 0, 0], 1, lookup);
    assert.isTrue(covered);
    assert.strictEqual(lookup.representationsByZ[1].has(parentRep), true);

    const emptyLookup = {tileIds: new Set(), representationsByZ: {}};
    const uncovered = renderer.findAltTiles_(
      tileGrid,
      [2, 2, 2],
      1,
      emptyLookup,
    );
    assert.isFalse(uncovered);

    const extentLookup = {tileIds: new Set(), representationsByZ: {}};
    const childExtent = tileGrid.getTileCoordExtent([2, 0, 0]);
    renderer.addCachedTilesAtZ_(tileGrid, source, 1, childExtent, extentLookup);
    assert.strictEqual(extentLookup.representationsByZ[1].has(parentRep), true);

    layer.dispose();
  });

  it('stops watching loading sources that a frame no longer uses', () => {
    const first = new XYZ({url: 'https://example.com/a/{z}/{x}/{y}.png'});
    const second = new XYZ({url: 'https://example.com/b/{z}/{x}/{y}.png'});
    first.setState('loading');
    second.setState('loading');
    let current = [first];
    const layer = new TileLayer({sources: () => current});
    const renderer = /** @type {WebGPUTileLayerRenderer} */ (
      layer.createRenderer()
    );
    const frameState = /** @type {any} */ ({
      extent: [0, 0, 1, 1],
      viewState: {resolution: 1},
    });

    renderer.collectFrameSources_(frameState);
    assert.lengthOf(first.getListeners('change'), 1);

    current = [second];
    renderer.collectFrameSources_(frameState);
    assert.isUndefined(first.getListeners('change'));
    assert.lengthOf(second.getListeners('change'), 1);

    second.setState('error');
    assert.lengthOf(second.getListeners('change'), 1);

    renderer.dispose();
    layer.dispose();
    assert.isUndefined(second.getListeners('change'));
  });

  it('renders again and stops watching once a loading source is ready', () => {
    const source = new XYZ({url: 'https://example.com/{z}/{x}/{y}.png'});
    source.setState('loading');
    const layer = new TileLayer({sources: [source]});
    const renderer = /** @type {WebGPUTileLayerRenderer} */ (
      layer.createRenderer()
    );
    renderer.collectFrameSources_(
      /** @type {any} */ ({extent: [0, 0, 1, 1], viewState: {resolution: 1}}),
    );
    const revision = layer.getRevision();

    source.setState('ready');
    assert.isAbove(layer.getRevision(), revision);
    assert.isUndefined(source.getListeners('change'));

    layer.dispose();
  });
});
