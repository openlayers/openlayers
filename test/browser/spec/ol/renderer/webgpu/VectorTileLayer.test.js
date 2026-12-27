import {assert} from 'chai';
import Feature from '../../../../../../src/ol/Feature.js';
import LineString from '../../../../../../src/ol/geom/LineString.js';
import Point from '../../../../../../src/ol/geom/Point.js';
import VectorTileLayer from '../../../../../../src/ol/layer/VectorTile.js';
import {
  fromLonLat,
  get as getProjection,
} from '../../../../../../src/ol/proj.js';
import {preferRenderer} from '../../../../../../src/ol/renderer.js';
import VectorTileSource from '../../../../../../src/ol/source/VectorTile.js';
import CircleStyle from '../../../../../../src/ol/style/Circle.js';
import Fill from '../../../../../../src/ol/style/Fill.js';
import Style from '../../../../../../src/ol/style/Style.js';
import {getCacheKey} from '../../../../../../src/ol/tilecoord.js';
import {createXYZ, wrapX} from '../../../../../../src/ol/tilegrid.js';
import TileState from '../../../../../../src/ol/TileState.js';
import {getUid} from '../../../../../../src/ol/util.js';
import ViewHint from '../../../../../../src/ol/ViewHint.js';

beforeAll(() => {
  preferRenderer('webgpu');
  return loadRenderers('webgpu');
});
afterAll(() => preferRenderer('canvas'));

/**
 * @param {number} z Z.
 * @param {number} x X.
 * @param {number} y Y.
 * @return {import('../../../../../../src/ol/VectorRenderTile.js').default} Idle tile.
 */
function idleTile(z, x, y) {
  return /** @type {any} */ ({
    tileCoord: [z, x, y],
    key: `${z}/${x}/${y}`,
    getState() {
      return TileState.IDLE;
    },
    getKey() {
      return `${z}/${x}/${y}`;
    },
    getSourceTiles() {
      return [];
    },
  });
}

/**
 * @param {number} z Z.
 * @param {number} x X.
 * @param {number} y Y.
 * @return {import('../../../../../../src/ol/VectorRenderTile.js').default} Loaded tile.
 */
function loadedTile(z, x, y) {
  return /** @type {any} */ ({
    tileCoord: [z, x, y],
    wrappedTileCoord: [z, x, y],
    key: `${z}/${x}/${y}`,
    getState() {
      return TileState.LOADED;
    },
    getKey() {
      return `${z}/${x}/${y}`;
    },
    getSourceTiles() {
      return [
        {
          getState() {
            return TileState.LOADED;
          },
          getFeatures() {
            return [new Feature(new Point([0, 0]))];
          },
        },
      ];
    },
  });
}

describe('ol/renderer/webgpu/VectorTileLayer', () => {
  /** @type {import('../../../../../../src/ol/proj/Projection.js').default} */
  let projection;
  /** @type {VectorTileSource} */
  let source;
  /** @type {VectorTileLayer} */
  let layer;
  /** @type {import('../../../../../../src/ol/renderer/webgpu/VectorTileLayer.js').default} */
  let renderer;

  beforeEach(() => {
    projection =
      /** @type {import('../../../../../../src/ol/proj/Projection.js').default} */ (
        getProjection('EPSG:3857')
      );
    source = new VectorTileSource({
      url: '{z}/{x}/{y}.pbf',
      projection,
    });
    layer = new VectorTileLayer({
      source,
      style: {
        'circle-radius': 2,
        'circle-fill-color': '#000',
      },
    });
    renderer = layer.createRenderer();
  });

  afterEach(() => {
    layer.dispose();
  });

  /**
   * @param {number} z Zoom.
   * @return {import('../../../../../../src/ol/Map.js').FrameState} Frame.
   */
  function frameAtZ(z) {
    const tileGrid = source.getTileGridForProjection(projection);
    return /** @type {any} */ ({
      extent: tileGrid.getTileCoordExtent([0, 0, 0]),
      index: 0,
      pixelRatio: 1,
      wantedTiles: {},
      viewHints: [0, 0],
      tileQueue: {
        isKeyQueued: () => false,
        enqueue: () => {},
      },
      viewState: {
        projection,
        resolution: tileGrid.getResolution(z),
        center: [0, 0],
      },
    });
  }

  /**
   * Tessellation is handed to a worker, so a batch appears a frame or two after
   * the tile does.
   *
   * @param {import('../../../../../../src/ol/Map.js').FrameState} frameState Frame.
   * @param {number} expected Batches to wait for.
   * @return {Promise<Array<Object>>} Batches.
   */
  async function collectBatches(frameState, expected) {
    let batches = renderer.collectBatches_(frameState);
    for (let i = 0; i < 200 && batches.length < expected; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      ++frameState.index;
      batches = renderer.collectBatches_(frameState);
    }
    return batches;
  }

  it('draws cached parent tiles while current zoom tiles are loading', async () => {
    const requested = [];
    source.getTile = function (z, x, y) {
      requested.push([z, x, y]);
      return idleTile(z, x, y);
    };
    const sourceKey = source.getKey();
    renderer.renderTiles_.set(
      getCacheKey(source, sourceKey, 0, 0, 0),
      loadedTile(0, 0, 0),
    );

    const batches = await collectBatches(frameAtZ(1), 1);

    assert.strictEqual(batches.length, 1);
    assert.match(batches[0].key, /^0\/0\/0\//);
    assert.isFalse(requested.some((coord) => coord[0] === 0));
    assert.isNotEmpty(requested);
  });

  it('leaves loading idle tiles to the tile queue', () => {
    const enqueued = [];
    let loaded = 0;
    source.getTile = function (z, x, y) {
      const tile = idleTile(z, x, y);
      tile.getSourceTiles = () => {
        ++loaded;
        return [];
      };
      return tile;
    };
    const frameState = frameAtZ(1);
    frameState.tileQueue.enqueue = (element) => enqueued.push(element);

    renderer.collectBatches_(frameState);

    assert.strictEqual(loaded, 0);
    assert.isNotEmpty(enqueued);
  });

  it('clips cached parents to holes between loaded current tiles', async () => {
    source.getTile = function (z, x, y) {
      return z === 1 && x === 0 && y === 0
        ? loadedTile(z, x, y)
        : idleTile(z, x, y);
    };
    const sourceKey = source.getKey();
    renderer.renderTiles_.set(
      getCacheKey(source, sourceKey, 0, 0, 0),
      loadedTile(0, 0, 0),
    );
    const batches = await collectBatches(frameAtZ(1), 2);

    const tileGrid = source.getTileGridForProjection(projection);
    const current = batches.find((batch) => /^1\/0\/0\//.test(batch.key));
    const fallback = batches.find((batch) => /^0\/0\/0\//.test(batch.key));
    assert.deepEqual(current.geometryClipExtents, [
      tileGrid.getTileCoordExtent([1, 0, 0]),
    ]);
    assert.deepEqual(fallback.geometryClipExtents, [
      tileGrid.getTileCoordExtent([1, 0, 1]),
      tileGrid.getTileCoordExtent([1, 1, 0]),
      tileGrid.getTileCoordExtent([1, 1, 1]),
    ]);
  });

  it('draws cached child tiles when zooming out before parent tiles load', async () => {
    source.getTile = function (z, x, y) {
      return idleTile(z, x, y);
    };
    const sourceKey = source.getKey();
    for (let x = 0; x <= 1; ++x) {
      for (let y = 0; y <= 1; ++y) {
        renderer.renderTiles_.set(
          getCacheKey(source, sourceKey, 1, x, y),
          loadedTile(1, x, y),
        );
      }
    }

    const batches = await collectBatches(frameAtZ(0), 4);

    assert.strictEqual(batches.length, 4);
    const coords = batches
      .map((batch) => batch.key.split('/').slice(0, 3).join('/'))
      .sort();
    assert.deepEqual(coords, ['1/0/0', '1/0/1', '1/1/0', '1/1/1']);
  });

  it('draws cached grandchild tiles when zooming out past a level', async () => {
    source.getTile = function (z, x, y) {
      return idleTile(z, x, y);
    };
    const sourceKey = source.getKey();
    for (let x = 0; x <= 1; ++x) {
      for (let y = 0; y <= 1; ++y) {
        renderer.renderTiles_.set(
          getCacheKey(source, sourceKey, 2, x, y),
          loadedTile(2, x, y),
        );
      }
    }

    const batches = await collectBatches(frameAtZ(0), 4);

    const coords = batches
      .map((batch) => batch.key.split('/').slice(0, 3).join('/'))
      .sort();
    assert.deepEqual(coords, ['2/0/0', '2/0/1', '2/1/0', '2/1/1']);
  });

  it('keeps drawing tiles with their labels while fonts change', async () => {
    source.getTile = function (z, x, y) {
      return loadedTile(z, x, y);
    };
    const frameState = frameAtZ(0);
    const [before] = await collectBatches(frameState, 1);
    assert.isNotEmpty(before.buffers.labels);

    renderer.handleFontsChanged();
    renderer.prepareFrameInternal(frameState);
    const during = renderer.collectBatches_(frameState);

    assert.deepEqual(during, [before]);
    assert.isNotEmpty(before.buffers.labels);
    let after = during;
    for (let i = 0; i < 200 && after[0] === before; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      after = renderer.collectBatches_(frameState);
    }
    assert.notStrictEqual(after[0], before);
    assert.isNotEmpty(after[0].buffers.labels);
  });

  it('reuses bounded source subdivisions across deeper overzoom tiles', async () => {
    layer.dispose();
    const sourceGrid = createXYZ({maxZoom: 0});
    source = new VectorTileSource({
      tileGrid: sourceGrid,
      projection,
      url: '{z}/{x}/{y}.pbf',
    });
    const [minX, , maxX] = sourceGrid.getExtent();
    const street = new LineString([
      [minX, 1],
      [maxX, 1],
    ]);
    const sourceTile = /** @type {any} */ ({
      tileCoord: [0, 0, 0],
      extent: sourceGrid.getTileCoordExtent([0, 0, 0]),
      getKey() {
        return 'source/0/0/0';
      },
      getState() {
        return TileState.LOADED;
      },
      getFeatures() {
        return [new Feature(street)];
      },
    });
    source.getTile = function (z, x, y) {
      const tile = loadedTile(z, x, y);
      tile.getSourceTiles = () => [sourceTile];
      return tile;
    };
    layer = new VectorTileLayer({
      source,
      style: {
        'text-value': 'Street',
        'text-placement': 'line',
      },
    });
    renderer = layer.createRenderer();

    const frameAtOne = frameAtZ(1);
    frameAtOne.index = 1;
    const frameAtTwo = frameAtZ(2);
    frameAtTwo.index = 2;
    const batchesAtOne = await collectBatches(frameAtOne, 4);
    let batchesAtTwo = await collectBatches(frameAtTwo, 4);
    // Batches of zoom 1 are used until those of zoom 2 are built
    while (
      !batchesAtTwo.every((batch) => /^source\/\d+\/2\//.test(batch.key))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      ++frameAtTwo.index;
      batchesAtTwo = await collectBatches(frameAtTwo, 4);
    }

    assert.strictEqual(batchesAtOne.length, 4);
    assert.strictEqual(batchesAtTwo.length, 4);
    assert.isTrue(batchesAtOne.every((batch) => /^source\//.test(batch.key)));
    assert.deepEqual(
      batchesAtTwo.map((batch) => batch.geometryClipExtents.length),
      [4, 4, 4, 4],
    );
    // One label in the middle of each tile the line crosses
    const labelX = batchesAtTwo
      .flatMap((batch) => batch.buffers.labels)
      .map((label) => Math.round((label.anchor[0] / maxX) * 100) / 100)
      .sort((a, b) => a - b);
    assert.deepEqual(labelX, [-0.75, -0.25, 0.25, 0.75]);
  });

  it('filters original geometries before evaluating function styles', async () => {
    layer.dispose();
    const sourceGrid = createXYZ({maxZoom: 0});
    source = new VectorTileSource({
      tileGrid: sourceGrid,
      projection,
      url: '{z}/{x}/{y}.pbf',
    });
    const tileGrid = source.getTileGridForProjection(projection);
    const renderCoord = [2, 0, 0];
    const batchExtent = tileGrid.getTileCoordExtent([1, 0, 0]);
    const resolution = tileGrid.getResolution(renderCoord[0]);
    const center = [
      (batchExtent[0] + batchExtent[2]) / 2,
      (batchExtent[1] + batchExtent[3]) / 2,
    ];
    const inside = new Feature(new Point(center));
    inside.setId('inside');
    const buffered = new Feature(
      new Point([batchExtent[2] + 50 * resolution, center[1]]),
    );
    buffered.setId('buffered');
    const alternateOutside = new Feature(
      new Point([center[0], center[1] + resolution]),
    );
    alternateOutside.setId('alternate-outside');
    alternateOutside.set(
      'draw',
      new Point([batchExtent[2] + 200 * resolution, center[1]]),
    );
    const originalOutside = new Feature(
      new Point([batchExtent[2] + 200 * resolution, center[1] + resolution]),
    );
    originalOutside.setId('original-outside');
    originalOutside.set('draw', new Point(center));
    const features = [inside, buffered, alternateOutside, originalOutside];
    const sourceTile = /** @type {any} */ ({
      tileCoord: [0, 0, 0],
      projection,
      getKey: () => 'source/0/0/0',
      getState: () => TileState.LOADED,
      getFeatures: () => features,
    });
    const renderTile = loadedTile(...renderCoord);
    renderTile.getSourceTiles = () => [sourceTile];
    const calls = [];
    const image = new CircleStyle({
      radius: 3,
      fill: new Fill({color: '#000'}),
    });
    layer = new VectorTileLayer({
      source,
      style: (feature) => {
        calls.push(feature.getId());
        return new Style({
          geometry: feature.get('draw') || feature.getGeometry(),
          image,
        });
      },
    });
    renderer = layer.createRenderer();

    let batch = null;
    for (let i = 0; i < 200 && !batch; ++i) {
      renderer.batchBuildBudget_ = 1;
      renderer.batchBuildDeadline_ = Infinity;
      batch = renderer.getBatch_(
        renderTile,
        renderCoord,
        {
          projection,
          resolution,
          zoom: renderCoord[0],
          center,
        },
        1,
      );
      if (!batch) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    assert.sameMembers(calls, ['inside', 'buffered', 'alternate-outside']);
    assert.lengthOf(batch.buffers.labels, 2);
    assert.deepEqual(
      batch.buffers.labels.map((label) => label.anchor),
      [center, [batchExtent[2] + 50 * resolution, center[1]]],
    );
  });

  it('admits one batch preparation while the view is moving', async () => {
    source.getTile = function (z, x, y) {
      return loadedTile(z, x, y);
    };
    const frameState = frameAtZ(0);
    frameState.viewHints[ViewHint.ANIMATING] = 1;

    renderer.collectBatches_(frameState);
    assert.strictEqual(renderer.pendingKeys_.size, 1);

    frameState.viewHints[ViewHint.ANIMATING] = 0;
    const batches = await collectBatches(frameState, 1);
    assert.strictEqual(batches.length, 1);
  });

  it('builds a large flat-styled tile in slices that fit the frame budget', async () => {
    const features = [];
    for (let i = 0; i < 200; ++i) {
      features.push(new Feature(new Point([i, i])));
    }
    const sourceTiles = [
      {
        getState: () => TileState.LOADED,
        getFeatures: () => features,
      },
    ];
    source.getTile = function (z, x, y) {
      const tile = loadedTile(z, x, y);
      tile.getSourceTiles = () => sourceTiles;
      return tile;
    };
    const styleFunction = renderer.styleFunction_;
    let calls = 0;
    renderer.styleFunction_ = (feature, resolution, zoom) => {
      ++calls;
      // Make every feature cost about a tenth of a millisecond.
      const end = performance.now() + 0.1;
      while (performance.now() < end) {
        // Wait.
      }
      return styleFunction(feature, resolution, zoom);
    };
    const frameState = frameAtZ(0);
    frameState.viewHints[ViewHint.ANIMATING] = 1;

    renderer.collectBatches_(frameState);
    const firstFrameCalls = calls;
    assert.isAbove(firstFrameCalls, 0);
    assert.isBelow(firstFrameCalls, features.length);
    assert.strictEqual(renderer.pendingKeys_.size, 0);

    for (let i = 0; i < 200 && renderer.pendingKeys_.size === 0; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      renderer.collectBatches_(frameState);
    }
    assert.strictEqual(renderer.pendingKeys_.size, 1);
    // Every feature was styled once, and the slices continued where they
    // stopped.
    assert.strictEqual(calls, features.length);
  });

  it('restyles tiles at the view resolution once the view settles', async () => {
    layer.dispose();
    const features = [new Feature(new Point([0, 0]))];
    const sourceTiles = [
      {
        getState: () => TileState.LOADED,
        getFeatures: () => features,
      },
    ];
    source.getTile = function (z, x, y) {
      const tile = loadedTile(z, x, y);
      tile.getSourceTiles = () => sourceTiles;
      return tile;
    };
    const resolutions = [];
    const image = new CircleStyle({
      radius: 3,
      fill: new Fill({color: '#000'}),
    });
    layer = new VectorTileLayer({
      source,
      style: (feature, resolution) => {
        resolutions.push(resolution);
        return new Style({image});
      },
    });
    renderer = layer.createRenderer();
    const frameState = frameAtZ(0);
    const builtKey = (await collectBatches(frameState, 1))[0].key;

    const settledResolution = frameState.viewState.resolution * 0.8;
    frameState.viewState.resolution = settledResolution;
    frameState.viewHints[ViewHint.INTERACTING] = 1;
    assert.strictEqual(renderer.collectBatches_(frameState)[0].key, builtKey);
    assert.notInclude(resolutions, settledResolution);

    frameState.viewHints[ViewHint.INTERACTING] = 0;
    assert.strictEqual(renderer.collectBatches_(frameState)[0].key, builtKey);
    let key = builtKey;
    for (let i = 0; i < 200 && key === builtKey; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      key = renderer.collectBatches_(frameState)[0].key;
    }
    assert.notStrictEqual(key, builtKey);
    assert.include(resolutions, settledResolution);
  });

  it('prepares the tile nearest the view center first', () => {
    source.getTile = function (z, x, y) {
      return loadedTile(z, x, y);
    };
    const frameState = frameAtZ(1);
    const tileGrid = source.getTileGridForProjection(projection);
    frameState.viewState.center = tileGrid.getTileCoordCenter([1, 0, 0]);

    renderer.collectBatches_(frameState);

    assert.match(Array.from(renderer.pendingKeys_)[0], /^1\/0\/0\//);
  });

  it('offsets geometry of tiles repeated across the antimeridian', async () => {
    const tileGrid = source.getTileGridForProjection(projection);
    const worldExtent = tileGrid.getExtent();
    const worldWidth = worldExtent[2] - worldExtent[0];
    source.getTile = function (z, x, y) {
      const tile = loadedTile(z, x, y);
      tile.wrappedTileCoord = wrapX(tileGrid, [z, x, y], projection);
      return tile;
    };

    const frameState = /** @type {any} */ ({
      extent: [
        worldExtent[0] - worldWidth * 0.25,
        worldExtent[1],
        worldExtent[2],
        worldExtent[3],
      ],
      pixelRatio: 1,
      wantedTiles: {},
      viewHints: [0, 0],
      tileQueue: {
        isKeyQueued: () => false,
        enqueue: () => {},
      },
      viewState: {
        projection,
        resolution: tileGrid.getResolution(0),
        center: [worldExtent[0], 0],
      },
    });
    const batches = await collectBatches(frameState, 2);

    const offsets = batches.map((batch) => batch.worldOffset);
    assert.isTrue(offsets.some((offset) => Math.abs(offset) < 1e-6));
    assert.isTrue(
      offsets.some((offset) => Math.abs(offset + worldWidth) < 1e-3),
    );
  });

  it('rasterizes glyphs again and rebuilds when fonts change', () => {
    const glyph = renderer.atlas_.getGlyph('12px sans-serif', 'A');
    const revision = layer.getRevision();
    renderer.handleFontsChanged();
    assert.isAbove(layer.getRevision(), revision);
    assert.notStrictEqual(
      renderer.atlas_.getGlyph('12px sans-serif', 'A'),
      glyph,
    );
  });

  it('keeps its batches when a font it has not drawn loads', () => {
    renderer.atlas_.getGlyph('12px "Noto Sans"', 'A');
    const revision = layer.getRevision();
    renderer.handleFontsChanged('italic 400 16px "Noto Sans"');
    assert.strictEqual(layer.getRevision(), revision);
    renderer.handleFontsChanged('normal 400 16px "Noto Sans"');
    assert.isAbove(layer.getRevision(), revision);
  });

  it('does not keep labels of disposed batches for fading', () => {
    renderer.renderedBatches_ = [
      {isDisposed: () => true, labelIdentities: [1]},
    ];
    renderer.updateRetiredBatches_([], 0);
    assert.lengthOf(renderer.retiredBatches_, 0);
  });

  it('keeps the atlases on clearCache() and releases them with the helper', () => {
    const glyph = renderer.atlas_.getGlyph('12px sans-serif', 'A');
    renderer.clearCache();
    assert.strictEqual(renderer.atlas_.getGlyph('12px sans-serif', 'A'), glyph);
    renderer.removeHelper();
    assert.notStrictEqual(
      renderer.atlas_.getGlyph('12px sans-serif', 'A'),
      glyph,
    );
  });

  it('starts the font atlas over when the view is idle', () => {
    const atlas = renderer.atlas_;
    for (let i = 0; atlas.getPageCount() < 4; ++i) {
      atlas.getGlyph('1800px sans-serif', String(i));
    }
    renderer.declutterBatches_ = [{atlasPages: [2]}];
    const revision = layer.getRevision();
    const frameState = frameAtZ(0);
    frameState.viewHints = [0, 1];
    renderer.prepareFrameInternal(frameState);
    assert.strictEqual(atlas.getPageCount(), 4);
    frameState.viewHints = [0, 0];
    renderer.prepareFrameInternal(frameState);
    assert.strictEqual(atlas.getPageCount(), 0);
    assert.isAbove(layer.getRevision(), revision);
  });

  it('starts a full image atlas over once the view is idle and few images are in use', () => {
    const imageAtlas = renderer.imageAtlas_;
    const source = document.createElement('canvas');
    source.width = 1100;
    source.height = 1000;
    const entries = [];
    for (let i = 0; !imageAtlas.isFull(); ++i) {
      entries.push(
        imageAtlas.add(
          /** @type {*} */ ({
            image: source,
            sourceX: i,
            sourceY: 0,
            sourceWidth: 1000,
            sourceHeight: 1000,
          }),
        ),
      );
    }
    const revision = layer.getRevision();
    const frameState = frameAtZ(0);
    renderer.renderedBatches_ = [{buffers: {imageEntries: entries}}];
    renderer.prepareFrameInternal(frameState);
    assert.isTrue(imageAtlas.isFull());

    renderer.renderedBatches_ = [
      {buffers: {imageEntries: entries.slice(0, 2)}},
    ];
    frameState.viewHints = [0, 1];
    renderer.prepareFrameInternal(frameState);
    assert.isTrue(imageAtlas.isFull());

    frameState.viewHints = [0, 0];
    renderer.prepareFrameInternal(frameState);
    assert.isFalse(imageAtlas.isFull());
    assert.strictEqual(imageAtlas.getSize(), 512);
    assert.isAbove(layer.getRevision(), revision);
  });

  it('evicts batches beyond the byte budget, except those of the frame', () => {
    const cache = renderer.tileCache_;
    const batches = ['a', 'b', 'c', 'd', 'e', 'f'].map((key) => {
      const batch = /** @type {*} */ ({key, byteLength: 100 * 1024 * 1024});
      cache.set(key, batch);
      return batch;
    });
    renderer.expireTileCache_(batches);
    assert.strictEqual(cache.getCount(), 6);
    // Twice the frame's bytes are more than the budget.
    renderer.expireTileCache_(batches.slice(0, 3));
    assert.deepEqual(cache.getKeys(), ['c', 'b', 'a', 'f', 'e', 'd']);
    renderer.expireTileCache_(batches.slice(0, 2));
    assert.deepEqual(cache.getKeys(), ['b', 'a', 'c', 'f']);
    renderer.expireTileCache_([batches[0]]);
    assert.deepEqual(cache.getKeys(), ['a', 'b']);
  });

  it('evicts prefetched batches after all others, but does not protect them', () => {
    const cache = renderer.tileCache_;
    const batches = ['a', 'b', 'c', 'd'].map((key) => {
      const batch = /** @type {*} */ ({key, byteLength: 100 * 1024 * 1024});
      cache.set(key, batch);
      return batch;
    });
    // The oldest, a, is prefetched, so it outlives b and c.
    renderer.expireTileCache_([batches[3]], [batches[0]]);
    assert.deepEqual(cache.getKeys(), ['d', 'a']);
    // Beyond the budget, prefetched batches are evicted too.
    cache.set('b', batches[1]);
    cache.set('c', batches[2]);
    renderer.expireTileCache_([batches[3]], batches.slice(0, 3));
    assert.deepEqual(cache.getKeys(), ['d', 'c']);
  });

  /**
   * A frame of an animation from zoom 0 to the tile 1/0/0.
   * @return {import('../../../../../../src/ol/Map.js').FrameState} Frame.
   */
  function animationFrame() {
    const tileGrid = source.getTileGridForProjection(projection);
    const frameState = frameAtZ(0);
    frameState.viewHints[ViewHint.ANIMATING] = 1;
    frameState.viewState.zoom = 0;
    frameState.viewState.nextResolution = tileGrid.getResolution(1);
    frameState.nextExtent = tileGrid.getTileCoordExtent([1, 0, 0]);
    return frameState;
  }

  it('prefetches the tiles an animation is heading for, at its resolution', async () => {
    const tiles = {};
    source.getTile = function (z, x, y) {
      return (tiles[`${z}/${x}/${y}`] ??= loadedTile(z, x, y));
    };
    await collectBatches(frameAtZ(0), 1);

    const frameState = animationFrame();
    // Tiles are prefetched with what is left of the frame's build budget. On a slow
    // machine, that can be nothing, and the tile has to wait for the next frame.
    // With the clock stopped, one frame is always enough.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const batches = renderer.collectBatches_(frameState);
    clock.mockRestore();
    assert.lengthOf(batches, 1);
    assert.match(Array.from(renderer.pendingKeys_)[0], /^1\/0\/0\//);
    assert.strictEqual(
      renderer.styleStates_.get(tiles['1/0/0']).resolution,
      frameState.viewState.nextResolution,
    );
    assert.strictEqual(renderer.styleStates_.get(tiles['1/0/0']).zoom, 1);
    for (let i = 0; i < 200 && renderer.tileCache_.getCount() < 2; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(renderer.tileCache_.getCount(), 2);
    // Only the tiles of the view are drawn.
    assert.lengthOf(renderer.collectBatches_(frameState), 1);
  });

  it('queues the tiles an animation is heading for, but builds them only once the view is complete', () => {
    source.getTile = function (z, x, y) {
      return z === 0 ? idleTile(z, x, y) : loadedTile(z, x, y);
    };
    const frameState = animationFrame();
    renderer.collectBatches_(frameState);
    assert.strictEqual(renderer.pendingKeys_.size, 0);
    assert.hasAllKeys(frameState.wantedTiles[getUid(source)], [
      '0/0/0',
      '1/0/0',
    ]);
  });

  it('drops references to a batch when it is disposed', () => {
    const batch = {references: []};
    const newer = {references: []};
    renderer.setBatchReference_(renderer.renderBatchesByKey_, 'a', batch);
    renderer.setBatchReference_(renderer.renderBatchesByKey_, 'b', batch);
    renderer.setBatchReference_(renderer.renderBatchesByKey_, 'b', newer);
    renderer.retiredBatches_ = [{batch, until: Infinity}];
    renderer.handleBatchDispose_(batch);
    assert.isFalse(renderer.renderBatchesByKey_.has('a'));
    assert.strictEqual(renderer.renderBatchesByKey_.get('b'), newer);
    assert.lengthOf(renderer.retiredBatches_, 0);
  });

  it('finds features of the last rendered zoom in an extent, once per source tile', () => {
    const inside = new Feature(new Point([-1e6, 1e6]));
    const outside = new Feature(new Point([1e6, -1e6]));
    const sourceTile = {
      tileCoord: [0, 0, 0],
      getKey: () => 'shared',
      getFeatures: () => [inside, outside],
    };
    const renderTile = (z, x, y, sourceTiles) =>
      Object.assign(loadedTile(z, x, y), {getSourceTiles: () => sourceTiles});
    renderer.renderTiles_.set('a', renderTile(1, 0, 0, [sourceTile]));
    renderer.renderTiles_.set('b', renderTile(1, 1, 0, [sourceTile]));
    renderer.renderTiles_.set(
      'c',
      renderTile(0, 0, 0, [
        {
          tileCoord: [0, 0, 0],
          getKey: () => 'other',
          getFeatures: () => [new Feature(new Point([-1e6, 1e6]))],
        },
      ]),
    );
    renderer.restyleZ_ = 1;

    const features = renderer.getFeaturesInExtent([-2e6, 0, 0, 2e6]);

    assert.deepEqual(features, [inside]);
  });

  describe('with a source in another projection', () => {
    /** @type {Feature} */
    let feature;

    beforeEach(() => {
      source = new VectorTileSource({
        url: '{z}/{x}/{y}.pbf',
        projection: 'EPSG:4326',
      });
      feature = new Feature(new Point([90, 45]));
      source.getTile = (z, x, y) =>
        Object.assign(loadedTile(z, x, y), {
          getSourceTiles: () => [
            {
              tileCoord: [0, 0, 0],
              getKey: () => 'source',
              getState: () => TileState.LOADED,
              getFeatures: () => [feature],
            },
          ],
        });
      layer.setSource(source);
    });

    it('projects tiles without copying their features', async () => {
      const [batch] = await collectBatches(frameAtZ(0), 1);

      const {labels, featuresByRef} = batch.buffers;
      assert.lengthOf(labels, 1);
      const expected = fromLonLat([90, 45]);
      assert.approximately(labels[0].anchor[0], expected[0], 1e-3);
      assert.approximately(labels[0].anchor[1], expected[1], 1e-3);
      assert.include(Object.values(featuresByRef), feature);
      assert.isTrue(batch.warpGrid_.usable);
    });

    it('finds features in an extent in the view projection', async () => {
      const frameState = frameAtZ(0);
      renderer.prepareFrameInternal(frameState);
      await collectBatches(frameState, 1);

      assert.deepEqual(renderer.getFeaturesInExtent([9e6, 5e6, 11e6, 6e6]), [
        feature,
      ]);
      assert.deepEqual(renderer.getFeaturesInExtent([0, 0, 100, 100]), []);
    });

    it('drops its tiles when the view projection changes', () => {
      const frameState = frameAtZ(0);
      renderer.prepareFrameInternal(frameState);
      renderer.collectBatches_(frameState);
      assert.isAbove(renderer.renderTiles_.getCount(), 0);

      frameState.viewState.projection = getProjection('EPSG:4326');
      renderer.prepareFrameInternal(frameState);

      assert.strictEqual(renderer.renderTiles_.getCount(), 0);
    });
  });

  it('releases its render tiles when the source is refreshed', () => {
    const frame = frameAtZ(0);
    renderer.renderTiles_.set('a', loadedTile(0, 0, 0));
    renderer.prepareFrameInternal(frame);
    assert.strictEqual(renderer.renderTiles_.getCount(), 1);

    source.refresh();
    renderer.prepareFrameInternal(frame);

    assert.strictEqual(renderer.renderTiles_.getCount(), 0);
  });

  it('shows labels of alt tiles only in the holes they fill', () => {
    const view = /** @type {any} */ ({
      labels: [{anchor: [5, 5]}, {anchor: [15, 5]}, {anchor: [15, 5]}],
      clipExtents: [null, [[10, 0, 20, 10]], [[0, 0, 10, 10]]],
      getCount: () => 3,
    });

    assert.deepEqual(renderer.clipAltTileLabels_(view), [true, true, false]);
  });

  it('keeps what it needs to draw when its cache is cleared', () => {
    let disposed = 0;
    const uniforms = {dispose: () => ++disposed};
    const cornerBuffer = {destroy: () => ++disposed};
    renderer.uniforms_ = uniforms;
    renderer.cornerBuffer_ = cornerBuffer;

    renderer.clearCache();
    assert.strictEqual(renderer.uniforms_, uniforms);
    assert.strictEqual(renderer.cornerBuffer_, cornerBuffer);

    renderer.removeHelper();
    assert.strictEqual(disposed, 2);
    assert.isNull(renderer.uniforms_);
  });
});
