import {assert} from 'chai';
import Map from '../../../../../../src/ol/Map.js';
import TileQueue from '../../../../../../src/ol/TileQueue.js';
import View from '../../../../../../src/ol/View.js';
import {createCanvasContext2D} from '../../../../../../src/ol/dom.js';
import {getForViewAndSize} from '../../../../../../src/ol/extent.js';
import {VOID} from '../../../../../../src/ol/functions.js';
import WebGLTileLayer from '../../../../../../src/ol/layer/WebGLTile.js';
import {get} from '../../../../../../src/ol/proj.js';
import {
  getCacheKey,
  newTileRepresentationLookup,
} from '../../../../../../src/ol/renderer/webgl/TileLayerBase.js';
import DataTile from '../../../../../../src/ol/source/DataTile.js';
import {createXYZ} from '../../../../../../src/ol/tilegrid.js';
import {create} from '../../../../../../src/ol/transform.js';
import {getUid} from '../../../../../../src/ol/util.js';
import TileTexture from '../../../../../../src/ol/webgl/TileTexture.js';

describe('ol/renderer/webgl/TileLayer', function () {
  /** @type {import("../../../../../../src/ol/renderer/webgl/TileLayer.js").default} */
  let renderer;
  /** @type {WebGLTileLayer} */
  let tileLayer;
  /** @type {import('../../../../../../src/ol/Map.js').FrameState} */
  let frameState;
  /** @type {Map} */
  let map;
  beforeEach(function () {
    const size = 256;
    const context = createCanvasContext2D(size, size);

    tileLayer = new WebGLTileLayer({
      source: new DataTile({
        loader: function (z, x, y) {
          context.clearRect(0, 0, size, size);
          context.fillStyle = 'rgba(100, 100, 100, 0.5)';
          context.fillRect(0, 0, size, size);
          const data = context.getImageData(0, 0, size, size).data;
          return data;
        },
      }),
    });

    renderer = tileLayer.getRenderer();

    const proj = get('EPSG:3857');
    frameState = {
      layerStatesArray: [tileLayer.getLayerState()],
      layerIndex: 0,
      extent: proj.getExtent(),
      pixelRatio: 1,
      pixelToCoordinateTransform: create(),
      postRenderFunctions: [],
      time: Date.now(),
      viewHints: [],
      viewState: {
        center: [0, 0],
        resolution: 156543.03392804097,
        projection: proj,
      },
      size: [256, 256],
      usedTiles: {},
      wantedTiles: {},
      tileQueue: new TileQueue(VOID, VOID),
      renderTargets: {},
    };

    map = new Map({
      view: new View(),
    });
    tileLayer.set('map', map, true);
  });

  afterEach(function () {
    tileLayer.dispose();
    map.dispose();
  });

  it('maintains a cache on the renderer', function () {
    assert.strictEqual(renderer.tileRepresentationCache.highWaterMark, 512);
  });

  it('#prepareFrame()', function () {
    const source = tileLayer.getSource();
    tileLayer.setSource(null);
    assert.strictEqual(renderer.prepareFrame(frameState), false);
    tileLayer.setSource(source);
    renderer = tileLayer.getRenderer();
    assert.strictEqual(renderer.prepareFrame(frameState), true);
    const tileGrid = source.getTileGrid();
    tileLayer.setExtent(tileGrid.getTileCoordExtent([2, 0, 0]));
    frameState.resolution = tileGrid.getResolution(2);
    frameState.extent = tileGrid.getTileCoordExtent([2, 2, 2]);
    frameState.layerStatesArray = [tileLayer.getLayerState()];
    assert.strictEqual(renderer.prepareFrame(frameState), false);
  });

  it('#renderFrame()', function () {
    const ready = renderer.prepareFrame(frameState);
    assert.strictEqual(ready, true);

    const rendered = renderer.renderFrame(frameState);
    assert.instanceOf(rendered, HTMLCanvasElement);
    assert.strictEqual(frameState.tileQueue.getCount(), 1);
    assert.strictEqual(Object.keys(frameState.wantedTiles).length, 1);
    assert.strictEqual(renderer.tileRepresentationCache.count_, 1);
  });

  it('#renderFrame() skips the deferred preload after the layer is disposed', async function () {
    tileLayer.setPreload(1);
    renderer.prepareFrame(frameState);
    renderer.renderFrame(frameState);
    const enqueueTiles = vi.spyOn(renderer, 'enqueueTiles');
    tileLayer.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.strictEqual(enqueueTiles.mock.calls.length, 0);
  });

  it('#disposeInternal() deletes its program', () => {
    renderer.prepareFrame(frameState);
    const program = renderer.program_;
    const deleteProgram = vi.spyOn(renderer.helper, 'deleteProgram');
    tileLayer.dispose();
    assert.deepEqual(deleteProgram.mock.calls, [[program]]);
  });

  it('#reset() deletes the previous program', () => {
    renderer.prepareFrame(frameState);
    const program = renderer.program_;
    const deleteProgram = vi.spyOn(renderer.helper, 'deleteProgram');
    tileLayer.setStyle({color: [255, 0, 0, 1]});
    assert.deepEqual(deleteProgram.mock.calls, [[program]]);
  });

  it('#findStaleTile_() ends the transition so the stale tile does not loop', () => {
    const source = tileLayer.getSource();
    const tile = source.getTile(0, 0, 0);
    renderer.tileRepresentationCache.set(
      getCacheKey(source, [0, 0, 0], 'stale'),
      {
        ready: true,
        tile,
        dispose() {},
      },
    );
    renderer.prependStaleKey('stale');
    const endTransition = vi.spyOn(tile, 'endTransition');
    renderer.findStaleTile_([0, 0, 0], newTileRepresentationLookup());
    assert.strictEqual(endTransition.mock.calls.length, 1);
  });

  describe('enqueueTiles()', () => {
    it('enqueues tiles at a single zoom level (preload: 0)', () => {
      renderer.prepareFrame(frameState);
      const extent = [-1, -1, 1, 1];
      renderer.enqueueTiles(
        frameState,
        extent,
        10,
        newTileRepresentationLookup(),
        tileLayer.getPreload(),
      );

      const source = tileLayer.getSource();
      const sourceKey = getUid(source);
      assert.instanceOf(frameState.wantedTiles[sourceKey], Object);

      const wantedTiles = frameState.wantedTiles[sourceKey];

      const expected = {
        [sourceKey + '/10,511,511']: true,
        [sourceKey + '/10,511,512']: true,
        [sourceKey + '/10,512,511']: true,
        [sourceKey + '/10,512,512']: true,
      };
      assert.deepEqual(wantedTiles, expected);
    });

    it('enqueues tiles at multiple zoom levels (preload: 2)', () => {
      tileLayer.setPreload(2);
      renderer.prepareFrame(frameState);
      const extent = [-1, -1, 1, 1];
      renderer.enqueueTiles(
        frameState,
        extent,
        10,
        newTileRepresentationLookup(),
        tileLayer.getPreload(),
      );

      const source = tileLayer.getSource();
      const sourceKey = getUid(source);
      assert.instanceOf(frameState.wantedTiles[sourceKey], Object);

      const wantedTiles = frameState.wantedTiles[sourceKey];

      const expected = {
        [sourceKey + '/10,511,511']: true,
        [sourceKey + '/10,511,512']: true,
        [sourceKey + '/10,512,511']: true,
        [sourceKey + '/10,512,512']: true,
        [sourceKey + '/9,255,255']: true,
        [sourceKey + '/9,255,256']: true,
        [sourceKey + '/9,256,255']: true,
        [sourceKey + '/9,256,256']: true,
        [sourceKey + '/8,127,127']: true,
        [sourceKey + '/8,127,128']: true,
        [sourceKey + '/8,128,127']: true,
        [sourceKey + '/8,128,128']: true,
      };
      assert.deepEqual(wantedTiles, expected);
    });

    it('does not go below layer min zoom', () => {
      tileLayer.setPreload(Infinity);
      tileLayer.setMinZoom(9);
      renderer.prepareFrame(frameState);
      const extent = [-1, -1, 1, 1];
      renderer.enqueueTiles(
        frameState,
        extent,
        10,
        newTileRepresentationLookup(),
        tileLayer.getPreload(),
      );

      const source = tileLayer.getSource();
      const sourceKey = getUid(source);
      assert.instanceOf(frameState.wantedTiles[sourceKey], Object);

      const wantedTiles = frameState.wantedTiles[sourceKey];

      const expected = {
        [sourceKey + '/10,511,511']: true,
        [sourceKey + '/10,511,512']: true,
        [sourceKey + '/10,512,511']: true,
        [sourceKey + '/10,512,512']: true,
        [sourceKey + '/9,255,255']: true,
        [sourceKey + '/9,255,256']: true,
        [sourceKey + '/9,256,255']: true,
        [sourceKey + '/9,256,256']: true,
      };
      assert.deepEqual(wantedTiles, expected);
    });

    it('layer min zoom relates to view zoom levels', () => {
      map.setView(
        new View({maxResolution: map.getView().getMaxResolution() * 2}),
      );
      tileLayer.setPreload(Infinity);
      tileLayer.setMinZoom(9);
      renderer.prepareFrame(frameState);
      const extent = [-1, -1, 1, 1];
      renderer.enqueueTiles(
        frameState,
        extent,
        10,
        newTileRepresentationLookup(),
        tileLayer.getPreload(),
      );

      const source = tileLayer.getSource();
      const sourceKey = getUid(source);
      assert.instanceOf(frameState.wantedTiles[sourceKey], Object);

      const wantedTiles = frameState.wantedTiles[sourceKey];

      const expected = {
        [sourceKey + '/10,511,511']: true,
        [sourceKey + '/10,511,512']: true,
        [sourceKey + '/10,512,511']: true,
        [sourceKey + '/10,512,512']: true,
        [sourceKey + '/9,255,255']: true,
        [sourceKey + '/9,255,256']: true,
        [sourceKey + '/9,256,255']: true,
        [sourceKey + '/9,256,256']: true,
        [sourceKey + '/8,127,127']: true,
        [sourceKey + '/8,127,128']: true,
        [sourceKey + '/8,128,127']: true,
        [sourceKey + '/8,128,128']: true,
      };
      assert.deepEqual(wantedTiles, expected);
    });

    it('skips tiles not in the rotated viewport', () => {
      const z = 10;
      const resolution = map.getView().getResolutionForZoom(z);
      frameState.viewState.resolution = resolution;
      frameState.viewState.rotation = Math.PI / 4;
      const extent = [
        -frameState.size[0],
        -frameState.size[1],
        frameState.size[0],
        frameState.size[1],
      ].map((c) => c * resolution * Math.SQRT2);

      renderer.prepareFrame(frameState);
      renderer.enqueueTiles(
        frameState,
        extent,
        z,
        newTileRepresentationLookup(),
        tileLayer.getPreload(),
      );

      const source = tileLayer.getSource();
      const sourceKey = getUid(source);
      assert.instanceOf(frameState.wantedTiles[sourceKey], Object);

      const wantedTiles = frameState.wantedTiles[sourceKey];

      const expected = {
        [sourceKey + '/10,511,511']: true,
        [sourceKey + '/10,511,512']: true,
        [sourceKey + '/10,512,511']: true,
        [sourceKey + '/10,512,512']: true,
      };
      assert.deepEqual(wantedTiles, expected);
    });
  });

  describe('lookAhead', () => {
    const z = 10;
    let order;

    beforeEach(() => {
      order = [];
      const enqueue = frameState.tileQueue.enqueue;
      frameState.tileQueue.enqueue = function (element) {
        order.push(element[0].tileCoord.slice(1).join('/'));
        return enqueue.call(this, element);
      };
      tileLayer.set('lookAhead', 64);
    });

    /**
     * Render a frame. Tiles are 256 pixels wide, and the viewport of 200 pixels
     * is inside of tile 512/512 at [0, 0].
     * @param {Array<number>} offset Pixels from the center of tile 512/512.
     * @param {Object} [viewState] View state properties to override.
     * @param {Array<number>} [size] Viewport size.
     */
    function render([x, y], viewState, size = [200, 200]) {
      const resolution = createXYZ().getResolution(z);
      frameState.size = size;
      frameState.viewState = {
        ...frameState.viewState,
        center: [(128 + x) * resolution, (y - 128) * resolution],
        resolution,
        rotation: 0,
        ...viewState,
      };
      frameState.extent = getForViewAndSize(
        frameState.viewState.center,
        frameState.viewState.resolution,
        frameState.viewState.rotation,
        frameState.size,
      );
      order.length = 0;
      tileLayer.render(frameState, null);
    }

    const neighbors = [
      '511/511',
      '511/512',
      '511/513',
      '512/511',
      '512/513',
      '513/511',
      '513/512',
      '513/513',
    ];

    it('loads only the tiles in view by default', () => {
      tileLayer.unset('lookAhead');
      render([0, 0]);
      assert.deepEqual(order, ['512/512']);
    });

    it('loads the tiles around the viewport when the view is at rest', () => {
      render([0, 0]);
      assert.strictEqual(order[0], '512/512');
      assert.deepEqual(order.slice(1).sort(), neighbors);
    });

    it('loads only the tiles ahead while panning', () => {
      frameState.viewHints = [0, 1];
      tileLayer.set('lookAhead', 0.5); // looks ahead, but enqueues nothing
      render([0, 0]);
      tileLayer.set('lookAhead', 64);
      render([10, 0]);
      assert.deepEqual(order, ['513/512']);
      render([10, 0]); // the pointer pauses
      assert.deepEqual(order, []);
      render([-10, 0]);
      assert.deepEqual(order, ['511/512']);
    });

    it('looks at most a viewport ahead along the short side', () => {
      const size = [1200, 200];
      tileLayer.set('lookAhead', 0.5);
      render([0, 0], {}, size);
      tileLayer.set('lookAhead', 64);
      render([0, 5], {}, size);
      const rows = order.map((tile) => Number(tile.split('/')[1]));
      assert.strictEqual(Math.min(...rows), 511);
    });

    it('starts with the tiles ahead of the last pan when at rest again', () => {
      tileLayer.set('lookAhead', 0.5);
      render([0, -20]);
      render([0, 0]);
      tileLayer.set('lookAhead', 64);
      render([0, 0]);
      assert.strictEqual(order[0], '512/511');
      assert.deepEqual(order.slice().sort(), neighbors);
    });

    it('looks ahead in a rotated viewport', () => {
      frameState.viewHints = [0, 1];
      tileLayer.set('lookAhead', 0.5);
      render([0, 0], {rotation: Math.PI / 2});
      tileLayer.set('lookAhead', 64);
      render([10, 0], {rotation: Math.PI / 2});
      assert.deepEqual(order, ['513/512']);
    });

    it('does not look ahead while zooming', () => {
      frameState.viewHints = [0, 1];
      const resolution = tileLayer.getSource().getTileGrid().getResolution(z);
      tileLayer.set('lookAhead', 0.5);
      render([0, 0], {resolution: resolution * 1.1});
      tileLayer.set('lookAhead', 64);
      render([0, 0]);
      assert.deepEqual(order, []);
    });

    it('stops at the limit of pending tiles', () => {
      tileLayer.set('lookAhead', 5);
      render([0, 0]);
      assert.strictEqual(order.length, 5);
      assert.strictEqual(renderer.tileRepresentationCache.getCount(), 5);
      const wanted = frameState.wantedTiles[getUid(tileLayer.getSource())];
      frameState.wantedTiles = {};
      render([0, 0]);
      assert.deepEqual(order, []);
      assert.deepEqual(
        frameState.wantedTiles[getUid(tileLayer.getSource())],
        wanted,
      );
    });

    it('leaves loading slots to the tiles in view during an interaction', () => {
      const size = [700, 200];
      tileLayer.set('lookAhead', 0.5);
      render([0, 0], {}, size);
      assert.strictEqual(order.length, 3);
      tileLayer.set('lookAhead', 64);
      frameState.viewHints = [0, 1];
      render([0, -10], {}, size);
      assert.strictEqual(order.length, 1); // of 3 tiles ahead
    });

    it('uses half of the cache at most', () => {
      renderer.tileRepresentationCache.setSize(8);
      render([0, 0]);
      assert.strictEqual(order.length, 4);
      render([0, 0]);
      assert.deepEqual(order, []);
    });

    it('leaves room in the cache for the preloaded tiles', async () => {
      const cache = renderer.tileRepresentationCache;
      cache.setSize(16);
      tileLayer.setPreload(Infinity);
      for (let i = 0; i < 2; ++i) {
        render([0, 0]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assert.strictEqual(cache.getCount(), 16);
    });

    it('does not reload tiles of multiple sources with a small cache', () => {
      const loader = () => new Uint8Array(4);
      tileLayer.dispose();
      tileLayer = new WebGLTileLayer({
        sources: [
          new DataTile({loader, tileGrid: createXYZ({tileSize: 512})}),
          new DataTile({loader}),
        ],
        cacheSize: 16,
        lookAhead: 8,
      });
      tileLayer.set('map', map, true);
      frameState.layerStatesArray = [tileLayer.getLayerState()];
      render([0, 0], {}, [600, 600]);
      assert.strictEqual(order.length, 4 + 9);
      render([0, 0], {}, [600, 600]);
      assert.deepEqual(order, []);
    });

    it('does not take a large jump for a pan', () => {
      frameState.viewHints = [0, 1];
      render([0, 0]);
      render([100 * 256, 0]);
      assert.deepEqual(order, ['612/512']);
      render([100 * 256 - 10, 0]);
      assert.deepEqual(order, ['611/512']);
    });

    it('fades in tiles in view, but not those loaded ahead', async () => {
      render([0, 0]);
      frameState.tileQueue.loadMoreTiles(Infinity, Infinity);
      await vi.waitFor(() => {
        renderer.tileRepresentationCache.forEach((tileRepresentation) =>
          assert.isTrue(tileRepresentation.ready),
        );
      });
      const renderTile = vi.spyOn(renderer, 'renderTile');
      const getAlphas = () => renderTile.mock.calls.map((args) => args.at(-1));
      render([0, 0]);
      render([0, 0]);
      assert.strictEqual(getAlphas().length, 2);
      assert.isBelow(Math.max(...getAlphas()), 1);
      renderTile.mockClear();
      render([256, 0]);
      assert.deepEqual(getAlphas(), [1]);
    });

    it('loads the tiles around the viewport after a single view change', async () => {
      const loader = vi.fn(() => new Uint8Array(256 * 256 * 4));
      const source = new DataTile({loader});
      const tileGrid = source.getTileGrid();
      const target = document.createElement('div');
      target.style.width = '200px';
      target.style.height = '200px';
      document.body.appendChild(target);
      const map = new Map({
        target,
        controls: [],
        layers: [new WebGLTileLayer({source, lookAhead: 4})],
        view: new View({
          center: tileGrid.getTileCoordCenter([5, 16, 16]),
          resolution: tileGrid.getResolution(5),
        }),
      });
      const rendered = () =>
        new Promise((resolve) => map.once('rendercomplete', resolve));
      try {
        await rendered();
        assert.strictEqual(loader.mock.calls.length, 9);
        map.getView().setCenter(tileGrid.getTileCoordCenter([5, 17, 16]));
        await rendered();
        assert.strictEqual(loader.mock.calls.length, 12);
      } finally {
        disposeMap(map);
      }
    });

    it('comes to rest in two maps at different zoom levels', async () => {
      const layer = new WebGLTileLayer({
        source: new DataTile({loader: () => new Uint8Array(256 * 256 * 4)}),
        lookAhead: 4,
      });
      const maps = [5, 6].map(
        (zoom) =>
          new Map({
            target: createMapDiv(200, 200),
            controls: [],
            layers: [layer],
            view: new View({center: [0, 0], zoom}),
          }),
      );
      try {
        await Promise.all(
          maps.map(
            (map) =>
              new Promise((resolve) => map.once('rendercomplete', resolve)),
          ),
        );
      } finally {
        maps.forEach((map) => disposeMap(map));
      }
    });
  });

  describe('#createTileRepresentation', () => {
    let tileRepresentation;
    beforeEach(() => {
      const source = tileLayer.getSource();
      const grid = source.getTileGrid();
      const tile = source.getTile(0, 0, 0);
      renderer.prepareFrame(frameState);
      tileRepresentation = renderer.createTileRepresentation({
        tile,
        grid,
        helper: renderer.helper,
        gutter: 4,
      });
    });
    it('creates a TileTexture instance', () => {
      assert.instanceOf(tileRepresentation, TileTexture);
    });
  });

  describe('stale tiles', () => {
    let staleMap;
    afterEach(() => {
      disposeMap(staleMap);
    });

    it('remembers the previous source key as stale when the key changes', () =>
      new Promise((resolve) => {
        const layer = new WebGLTileLayer({
          source: new DataTile({
            tileSize: 1,
            tileGrid: createXYZ(),
            loader: () => new Uint8Array([1, 2, 3, 255]),
          }),
        });
        staleMap = new Map({
          target: createMapDiv(100, 100),
          layers: [layer],
          view: new View({center: [0, 0], zoom: 2}),
        });
        staleMap.once('rendercomplete', () => {
          const renderer = layer.getRenderer();
          const previousKey = layer.getSource().getKey();
          assert.deepEqual(renderer.getStaleKeys(), []);
          layer.getSource().setKey('changed');
          staleMap.once('rendercomplete', () => {
            assert.include(renderer.getStaleKeys(), previousKey);
            resolve();
          });
        });
      }));
  });
});
