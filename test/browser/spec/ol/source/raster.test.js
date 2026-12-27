import {assert} from 'chai';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import TileState from '../../../../../src/ol/TileState.js';
import View from '../../../../../src/ol/View.js';
import Point from '../../../../../src/ol/geom/Point.js';
import ImageLayer from '../../../../../src/ol/layer/Image.js';
import TileLayer from '../../../../../src/ol/layer/Tile.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import VectorImageLayer from '../../../../../src/ol/layer/VectorImage.js';
import Projection from '../../../../../src/ol/proj/Projection.js';
import DataTileSource from '../../../../../src/ol/source/DataTile.js';
import Static from '../../../../../src/ol/source/ImageStatic.js';
import ImageTileSource from '../../../../../src/ol/source/ImageTile.js';
import RasterSource, {Processor} from '../../../../../src/ol/source/Raster.js';
import Source from '../../../../../src/ol/source/Source.js';
import TileSource from '../../../../../src/ol/source/Tile.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';
import XYZ from '../../../../../src/ol/source/XYZ.js';
import Circle from '../../../../../src/ol/style/Circle.js';
import Fill from '../../../../../src/ol/style/Fill.js';
import Style from '../../../../../src/ol/style/Style.js';
import TileGrid from '../../../../../src/ol/tilegrid/TileGrid.js';

const red =
  'data:image/gif;base64,R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAA' +
  'BAAEAAAICRAEAOw==';

const green =
  'data:image/gif;base64,R0lGODlhAQABAPAAAAD/AP///yH5BAAAAAAALAAAA' +
  'AABAAEAAAICRAEAOw==';

where('Uint8ClampedArray').describe('ol.source.Raster', function () {
  let map, target, redSource, greenSource, blueSource, vectorSource, layer;
  let raster;

  beforeEach(function () {
    target = document.createElement('div');

    const style = target.style;
    style.position = 'absolute';
    style.left = '-1000px';
    style.top = '-1000px';
    style.width = '2px';
    style.height = '2px';
    document.body.appendChild(target);

    const extent = [-1, -1, 1, 1];

    redSource = new Static({
      url: red,
      imageExtent: extent,
      attributions: ['red raster source'],
    });

    greenSource = new Static({
      url: green,
      imageExtent: extent,
      attributions: (frameState) => 'green raster source',
    });

    blueSource = new VectorImageLayer({
      source: new VectorSource({
        features: [new Feature(new Point([0, 0]))],
      }),
      style: new Style({
        image: new Circle({
          radius: 3,
          fill: new Fill({color: 'blue'}),
        }),
      }),
    });

    vectorSource = new VectorLayer({
      source: new VectorSource(),
    });

    raster = new RasterSource({
      threads: 0,
      sources: [redSource, greenSource, blueSource, vectorSource],
      operation: function (inputs) {
        return inputs[0];
      },
    });

    layer = new ImageLayer({
      source: raster,
    });

    map = new Map({
      target: target,
      view: new View({
        resolutions: [1],
        projection: new Projection({
          code: 'image',
          units: 'pixels',
          extent: extent,
        }),
      }),
      layers: [layer],
    });
  });

  afterEach(function () {
    if (map) {
      disposeMap(map);
    }
    map = null;
    raster.dispose();
    greenSource.dispose();
    redSource.dispose();
    blueSource.dispose();
    vectorSource.dispose();
  });

  describe('constructor', function () {
    it('returns a raster source', function () {
      const source = new RasterSource({
        threads: 0,
        sources: [new TileSource({})],
      });
      assert.instanceOf(source, Source);
      assert.instanceOf(source, RasterSource);
    });

    it('defaults to "pixel" operation', () =>
      new Promise((resolve) => {
        const log = [];

        const source = new RasterSource({
          threads: 0,
          sources: [redSource, greenSource, blueSource],
          operation: function (inputs) {
            log.push(inputs);
            return inputs[0];
          },
        });

        source.once('afteroperations', function () {
          assert.equal(log.length, 4);
          const inputs = log[0];
          const pixel = inputs[0];
          assert.isArray(pixel);
          resolve();
        });

        map.getLayers().item(0).setSource(source);
        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('uses resolutions from the first source where available', function () {
      greenSource.setResolutions([100, 10, 1]);
      const source = new RasterSource({
        threads: 0,
        sources: [redSource, greenSource, blueSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });

      assert.deepEqual(source.getResolutions(), [100, 10, 1]);
    });

    it('accepts a "resolutions" option', () =>
      new Promise((resolve) => {
        const source = new RasterSource({
          threads: 0,
          sources: [redSource],
          resolutions: [1],
          operation: function (inputs) {
            return inputs[0];
          },
        });

        source.on('afteroperations', function (event) {
          assert.equal(event.resolution, 1);
          resolve();
        });

        map.getLayers().item(0).setSource(source);
        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('uses the view resolution when "resolutions" are set to null', function () {
      redSource.setResolutions([100, 10, 1]);
      const source = new RasterSource({
        threads: 0,
        sources: [redSource],
        resolutions: null,
        operation: function (inputs) {
          return inputs[0];
        },
      });

      assert.strictEqual(source.getResolutions(), null);
    });

    it('disposes the processor when disposed', function () {
      const source = new RasterSource({
        threads: 0,
        sources: [redSource, greenSource, blueSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });

      source.dispose();

      assert.strictEqual(source.processor_.disposed, true);
    });

    it('allows operation type to be set to "image"', () =>
      new Promise((resolve) => {
        const log = [];

        const source = new RasterSource({
          operationType: 'image',
          threads: 0,
          sources: [redSource, greenSource, blueSource],
          operation: function (inputs) {
            log.push(inputs);
            return inputs[0];
          },
        });

        source.once('afteroperations', function () {
          assert.equal(log.length, 1);
          const inputs = log[0];
          const imageData = inputs[0];
          assert.instanceOf(imageData.data, Uint8ClampedArray);
          assert.strictEqual(imageData.width, 2);
          assert.strictEqual(imageData.height, 2);
          resolve();
        });

        map.getLayers().item(0).setSource(source);
        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('passes the interpolate option to the parent source', function () {
      const source = new RasterSource({
        threads: 0,
        interpolate: false,
        sources: [redSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });

      assert.strictEqual(source.getInterpolate(), false);
      source.dispose();
    });
  });

  describe('config option `attributions`', function () {
    it('handles empty attributions', function () {
      const blue = new RasterSource({
        operationType: 'image',
        threads: 0,
        sources: [blueSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });
      const blueAttributions = blue.getAttributions();
      assert.deepEqual(blueAttributions(), []);
    });

    it('shows single attributions', function () {
      const red = new RasterSource({
        operationType: 'image',
        threads: 0,
        sources: [redSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });
      const redAttribtuions = red.getAttributions();

      assert.notEqual(redAttribtuions(), null);
      assert.strictEqual(typeof redAttribtuions, 'function');
      assert.deepEqual(redAttribtuions(), ['red raster source']);
    });

    it('concatinates multiple attributions', function () {
      const redGreen = new RasterSource({
        operationType: 'image',
        threads: 0,
        sources: [redSource, greenSource],
        operation: function (inputs) {
          return inputs[0];
        },
      });
      const redGreenAttributions = redGreen.getAttributions();

      assert.notEqual(redGreenAttributions(), null);
      assert.strictEqual(typeof redGreenAttributions, 'function');
      assert.deepEqual(redGreenAttributions(), [
        'red raster source',
        'green raster source',
      ]);
    });
  });

  where('WebGPU').it('reads adjacent WebGPU inputs back separately', () => {
    const transparent =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const tileGrid = new TileGrid({
      extent: [-1, -1, 1, 1],
      resolutions: [1],
      tileSize: 2,
    });
    const projection = map.getView().getProjection();
    const inputs = [red, transparent].map(
      (url) =>
        new TileLayer({
          renderer: 'webgpu',
          style: {color: ['array', 0, ['band', 1], 0, ['band', 4]]},
          source: new ImageTileSource({
            url,
            tileGrid,
            projection,
            transition: 0,
          }),
        }),
    );
    const webgpuRaster = new RasterSource({
      threads: 0,
      sources: inputs,
      operation: (pixels, data) => {
        data.pixels = pixels;
        return pixels[0];
      },
    });
    layer.setSource(webgpuRaster);
    const view = map.getView();
    view.setCenter([0, 0]);
    view.setZoom(0);
    return new Promise((resolve) => {
      webgpuRaster.on('afteroperations', (event) => {
        // the first pass can come before the tiles are loaded
        if (event.data.pixels[0][3] !== 0) {
          resolve(event.data.pixels);
        }
      });
    }).then(([first, second]) => {
      webgpuRaster.dispose();
      inputs.forEach((input) => input.dispose());
      assert.deepEqual(Array.from(first), [0, 255, 0, 255]);
      assert.deepEqual(Array.from(second), [0, 0, 0, 0]);
    });
  });

  describe('#setOperation()', function () {
    it('allows operation to be set', () =>
      new Promise((resolve) => {
        let count = 0;
        raster.setOperation(function (pixels) {
          ++count;
          const redPixel = pixels[0];
          const greenPixel = pixels[1];
          const bluePixel = pixels[2];
          assert.deepEqual(redPixel, [255, 0, 0, 255]);
          assert.deepEqual(greenPixel, [0, 255, 0, 255]);
          assert.deepEqual(bluePixel, [0, 0, 255, 255]);
          return pixels[0];
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);

        raster.once('afteroperations', function (event) {
          assert.equal(count, 4);
          resolve();
        });
      }));

    it('updates and re-runs the operation', () =>
      new Promise((resolve) => {
        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);

        let count = 0;
        raster.on('afteroperations', function (event) {
          ++count;
          if (count === 1) {
            raster.setOperation(function (inputs) {
              return inputs[0];
            });
          } else {
            resolve();
          }
        });
      }));

    it('disposes the previous processor', function () {
      const previousProcessor = raster.processor_;

      raster.setOperation(function (pixels) {
        return pixels[0];
      });

      assert.strictEqual(previousProcessor.disposed, true);
      assert.strictEqual(raster.processor_.disposed, false);
    });
  });

  describe('beforeoperations', function () {
    it('gets called before operations are run', () =>
      new Promise((resolve) => {
        let count = 0;
        raster.setOperation(function (inputs) {
          ++count;
          return inputs[0];
        });

        raster.once('beforeoperations', function (event) {
          assert.equal(count, 0);
          assert.strictEqual(!!event, true);
          assert.isArray(event.extent);
          assert.isNumber(event.resolution);
          assert.isObject(event.data);
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('allows data to be set for the operation', () =>
      new Promise((resolve) => {
        raster.setOperation(function (inputs, data) {
          ++data.count;
          return inputs[0];
        });

        raster.on('beforeoperations', function (event) {
          event.data.count = 0;
        });

        raster.once('afteroperations', function (event) {
          assert.equal(event.data.count, 4);
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));
  });

  describe('#getData()', function () {
    it('returns the values per input', () =>
      new Promise((resolve) => {
        raster.once('afteroperations', function () {
          const [red, green, blue, vector] = raster.getData([-0.5, 0.5]);
          assert.deepEqual(Array.from(red), [255, 0, 0, 255]);
          assert.deepEqual(Array.from(green), [0, 255, 0, 255]);
          assert.isAbove(blue[3], 0);
          // the canvas vector layer renderer does not support reading data
          assert.isNull(vector);
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));
  });

  describe('afteroperations', function () {
    it('gets called after operations are run', () =>
      new Promise((resolve) => {
        let count = 0;
        raster.setOperation(function (inputs) {
          ++count;
          return inputs[0];
        });

        raster.once('afteroperations', function (event) {
          assert.equal(count, 4);
          assert.strictEqual(!!event, true);
          assert.isArray(event.extent);
          assert.isNumber(event.resolution);
          assert.isObject(event.data);
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('receives data set by the operation', () =>
      new Promise((resolve) => {
        raster.setOperation(function (inputs, data) {
          data.message = 'hello world';
          return inputs[0];
        });

        raster.once('afteroperations', function (event) {
          assert.equal(event.data.message, 'hello world');
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('is passed an array of data if more than one thread', () =>
      new Promise((resolve) => {
        const threads = 3;

        raster = new RasterSource({
          threads: threads,
          sources: [redSource, greenSource, blueSource],
          operation: function (inputs, data) {
            data.prop = 'value';
            return inputs[0];
          },
        });

        layer.setSource(raster);

        raster.once('afteroperations', function (event) {
          assert.instanceOf(event.data, Array);
          assert.lengthOf(event.data, threads);
          assert.equal(event.data[0].prop, 'value');
          resolve();
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));

    it('discards stale worker results when a source changes mid-pass', () =>
      new Promise((resolve) => {
        const vectorSource = new VectorSource();
        const source = new RasterSource({
          threads: 0,
          sources: [
            new VectorImageLayer({
              source: vectorSource,
              style: new Style({
                image: new Circle({
                  radius: 3,
                  fill: new Fill({color: 'blue'}),
                }),
              }),
            }),
          ],
          operation: function (inputs) {
            return inputs[0];
          },
        });

        layer.setSource(source);

        const worker = source.processor_.workers_[0];
        const postMessage = worker.postMessage;
        let workerCompleteCount = 0;
        worker.postMessage = function () {
          const args = arguments;
          setTimeout(function () {
            ++workerCompleteCount;
            postMessage.apply(worker, args);
          }, 32);
        };

        let afterCount = 0;
        source.on('afteroperations', function () {
          ++afterCount;
        });

        setTimeout(function () {
          vectorSource.addFeature(new Feature(new Point([0, 0])));
        }, 16);

        source.once('afteroperations', function () {
          setTimeout(function () {
            assert.strictEqual(workerCompleteCount, 2);
            assert.strictEqual(afterCount, 1);
            const image = source.renderedImageCanvas_.getImage();
            const context = image.getContext('2d');
            assert.deepEqual(
              Array.from(context.getImageData(1, 1, 1, 1).data),
              [0, 0, 255, 255],
            );
            resolve();
          }, 80);
        });

        const view = map.getView();
        view.setCenter([0, 0]);
        view.setZoom(0);
      }));
  });

  describe('tile loading', function () {
    let map2;
    afterEach(function () {
      disposeMap(map2);
      map2 = null;
    });

    it('is initiated on the underlying source', () =>
      new Promise((resolve) => {
        const source = new XYZ({
          url: 'spec/ol/data/osm-{z}-{x}-{y}.png',
        });

        raster = new RasterSource({
          threads: 0,
          sources: [source],
          operation: function (inputs) {
            return inputs[0];
          },
        });

        map2 = new Map({
          target: target,
          view: new View({
            center: [0, 0],
            zoom: 0,
          }),
          layers: [
            new ImageLayer({
              source: raster,
            }),
          ],
        });

        const tileCache = raster.renderers_[0].tileCache_;

        assert.equal(tileCache.getCount(), 0);

        map2.once('moveend', function () {
          assert.equal(tileCache.getCount(), 1);
          const state = tileCache.peekLast().getState();
          assert.strictEqual(
            state === TileState.LOADING || state === TileState.LOADED,
            true,
          );
          resolve();
        });
      }));

    it('runs the operation once the inputs are complete', () =>
      new Promise((resolve) => {
        let releaseFine;
        const fineLoaded = new Promise((r) => (releaseFine = r));
        const source = new XYZ({
          url: '{z}/{x}/{y}',
          tileLoadFunction: (tile) => {
            const z = tile.getTileCoord()[0];
            const image = /** @type {HTMLImageElement} */ (tile.getImage());
            if (z === 0) {
              image.src = red;
            } else {
              fineLoaded.then(() => (image.src = green));
            }
          },
        });
        raster = new RasterSource({
          threads: 0,
          sources: [source],
          operation: (inputs) => inputs[0],
        });
        let operations = 0;
        raster.on('afteroperations', () => ++operations);

        map2 = new Map({
          target: target,
          view: new View({center: [0, 0], zoom: 1}),
          layers: [new ImageLayer({source: raster})],
        });
        map2.once('rendercomplete', () => {
          assert.strictEqual(operations, 1);
          const context = raster.renderedImageCanvas_
            .getImage()
            .getContext('2d');
          // only the loaded zoom level 1 tile, no coarser fallback
          assert.deepEqual(
            Array.from(context.getImageData(0, 0, 1, 1).data),
            [0, 255, 0, 255],
          );
          resolve();
        });
        // let the coarser tile load and render first
        setTimeout(releaseFine, 200);
      }));

    it('reads all inputs while one is incomplete', () =>
      new Promise((resolve) => {
        // only the top left tile loads
        const incomplete = new XYZ({
          url: 'a/{z}/{x}/{y}',
          tileLoadFunction: (tile) => {
            if (tile.getTileCoord().join() === '1,0,0') {
              /** @type {HTMLImageElement} */ (tile.getImage()).src = red;
            }
          },
        });
        const complete = new XYZ({
          url: 'b/{z}/{x}/{y}',
          tileLoadFunction: (tile) => {
            /** @type {HTMLImageElement} */ (tile.getImage()).src = green;
          },
        });
        raster = new RasterSource({
          threads: 0,
          sources: [incomplete, complete],
          operation: (inputs) => inputs[0],
        });

        map2 = new Map({
          target: target,
          view: new View({center: [0, 0], zoom: 1}),
          layers: [new ImageLayer({source: raster})],
        });
        setTimeout(() => {
          assert.deepEqual(
            raster
              .getData([-20000000, 20000000])
              .map((pixel) => Array.from(pixel)),
            [
              [255, 0, 0, 255],
              [0, 255, 0, 255],
            ],
          );
          resolve();
        }, 200);
      }));

    it('does not wait for tile transitions', () =>
      new Promise((resolve) => {
        const source = new XYZ({
          url: '{z}/{x}/{y}',
          transition: 60000,
          tileLoadFunction: (tile) => {
            /** @type {HTMLImageElement} */ (tile.getImage()).src = green;
          },
        });
        raster = new RasterSource({
          threads: 0,
          sources: [source],
          operation: (inputs) => inputs[0],
        });
        raster.once('afteroperations', () => resolve());
        map2 = new Map({
          target: target,
          view: new View({center: [0, 0], zoom: 1}),
          layers: [new ImageLayer({source: raster})],
        });
      }));
  });
});

where('Uint8ClampedArray').describe(
  'ol.source.Raster - data tile sources',
  function () {
    let map, target, raster;

    const projection = new Projection({
      code: 'raster-image',
      units: 'pixels',
      extent: [-1, -1, 1, 1],
    });

    beforeEach(function () {
      target = document.createElement('div');
      const style = target.style;
      style.position = 'absolute';
      style.left = '-1000px';
      style.top = '-1000px';
      style.width = '2px';
      style.height = '2px';
      document.body.appendChild(target);
    });

    afterEach(function () {
      if (map) {
        disposeMap(map);
      }
      map = null;
      if (raster) {
        raster.dispose();
      }
    });

    it('runs a pixel operation on native multi-band tile data', () =>
      new Promise((resolve) => {
        // one 2x2 tile covering the whole extent, two Float32 bands per pixel;
        // pixel order is row-major, bands interleaved
        const tileGrid = new TileGrid({
          extent: [-1, -1, 1, 1],
          origin: [-1, 1],
          resolutions: [1],
          tileSize: [2, 2],
        });

        const dataSource = new DataTileSource({
          projection: projection,
          tileGrid: tileGrid,
          bandCount: 2,
          loader: () =>
            new Float32Array([
              // (col 0, row 0)   (col 1, row 0)
              10, 20, 30, 40,
              // (col 0, row 1)   (col 1, row 1)
              50, 60, 70, 80,
            ]),
        });

        raster = new RasterSource({
          threads: 0,
          sources: [dataSource],
          operation: function (pixels) {
            const [a, b] = pixels[0];
            return [a, b, 0, 255];
          },
        });

        raster.once('afteroperations', function () {
          const image = raster.renderedImageCanvas_.getImage();
          const context = image.getContext('2d');
          // top-left rendered pixel carries the first tile pixel's two bands
          assert.deepEqual(
            Array.from(context.getImageData(0, 0, 1, 1).data),
            [10, 20, 0, 255],
          );
          // bottom-right rendered pixel carries the last tile pixel's two bands
          assert.deepEqual(
            Array.from(context.getImageData(1, 1, 1, 1).data),
            [70, 80, 0, 255],
          );
          // getData returns the input bands at a coordinate, one array per source
          assert.deepEqual(raster.getData([-0.5, 0.5]), [[10, 20]]);
          assert.deepEqual(raster.getData([0.5, -0.5]), [[70, 80]]);
          resolve();
        });

        map = new Map({
          target: target,
          view: new View({
            projection: projection,
            resolutions: [1],
            center: [0, 0],
            resolution: 1,
          }),
          layers: [new ImageLayer({source: raster})],
        });
      }));

    it('fires rendercomplete without data tiles in view', () =>
      new Promise((resolve) => {
        const dataSource = new DataTileSource({
          projection: projection,
          tileGrid: new TileGrid({
            extent: [-1, -1, 1, 1],
            origin: [-1, 1],
            resolutions: [1],
            tileSize: [2, 2],
          }),
          loader: () => new Uint8Array(16),
        });
        raster = new RasterSource({
          threads: 0,
          sources: [dataSource],
          operation: (pixels) => pixels[0],
        });
        map = new Map({
          target: target,
          view: new View({
            projection: projection,
            resolutions: [1],
            center: [100, 100],
            resolution: 1,
          }),
          layers: [new ImageLayer({source: raster})],
        });
        map.once('rendercomplete', () => resolve());
      }));
  },
);

where('Uint8ClampedArray').describe('Processor', function () {
  const identity = function (inputs) {
    return inputs[0];
  };

  describe('constructor', function () {
    it('creates a new processor', function () {
      const processor = new Processor({
        operation: identity,
      });

      assert.instanceOf(processor, Processor);
    });
  });

  describe('#process()', function () {
    it('calls operation with input pixels', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          operation: function (inputs, meta) {
            ++meta.count;
            const pixel = inputs[0];
            for (let i = 0, ii = pixel.length; i < ii; ++i) {
              meta.sum += pixel[i];
            }
            return pixel;
          },
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
        const input = new ImageData(array, 1, 2);

        processor.process(
          [input],
          {count: 0, sum: 0},
          function (err, output, m) {
            if (err) {
              reject(err);
              return;
            }
            assert.equal(m.count, 2);
            assert.equal(m.sum, 36);
            resolve();
          },
        );
      }));

    it('calls callback with processed image data', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          operation: function (inputs) {
            const pixel = inputs[0];
            pixel[0] *= 2;
            pixel[1] *= 2;
            pixel[2] *= 2;
            pixel[3] *= 2;
            return pixel;
          },
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
        const input = new ImageData(array, 1, 2);

        processor.process([input], {}, function (err, output, m) {
          if (err) {
            reject(err);
            return;
          }
          assert.instanceOf(output, ImageData);
          assert.deepEqual(
            output.data,
            new Uint8ClampedArray([2, 4, 6, 8, 10, 12, 14, 16]),
          );
          resolve();
        });
      }));

    it('allows library functions to be called', () =>
      new Promise((resolve, reject) => {
        const lib = {
          sum: function (a, b) {
            return a + b;
          },
          diff: function (a, b) {
            return a - b;
          },
        };

        const normalizedDiff = function (pixels) {
          const pixel = pixels[0];
          const r = pixel[0];
          const g = pixel[1];
          // eslint-disable-next-line no-undef
          const nd = diff(r, g) / sum(r, g);
          const index = Math.round((255 * (nd + 1)) / 2);
          return [index, index, index, pixel[3]];
        };

        const processor = new Processor({
          operation: normalizedDiff,
          lib: lib,
        });

        const array = new Uint8ClampedArray([10, 2, 0, 0, 5, 8, 0, 1]);
        const input = new ImageData(array, 1, 2);

        processor.process([input], {}, function (err, output, m) {
          if (err) {
            reject(err);
            return;
          }
          assert.instanceOf(output, ImageData);
          const v0 = Math.round((255 * (1 + 8 / 12)) / 2);
          const v1 = Math.round((255 * (1 + -3 / 13)) / 2);
          assert.deepEqual(
            output.data,
            new Uint8ClampedArray([v0, v0, v0, 0, v1, v1, v1, 1]),
          );

          resolve();
        });
      }));

    it('calls callbacks for each call', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          operation: identity,
        });

        let calls = 0;

        function createCallback(index) {
          return function (err, output, meta) {
            if (err) {
              reject(err);
              return;
            }
            assert.instanceOf(output, ImageData);
            ++calls;
          };
        }

        for (let i = 0; i < 5; ++i) {
          const input = new ImageData(
            new Uint8ClampedArray([1, 2, 3, 4]),
            1,
            1,
          );
          processor.process([input], {}, createCallback(i));
        }

        setTimeout(function () {
          assert.strictEqual(calls, 5);
          resolve();
        }, 1000);
      }));

    it('respects max queue length', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          queue: 1,
          operation: identity,
        });

        const log = [];

        function createCallback(index) {
          return function (err, output, meta) {
            if (err) {
              reject(err);
              return;
            }
            log.push(output);
          };
        }

        for (let i = 0; i < 5; ++i) {
          const input = new ImageData(
            new Uint8ClampedArray([1, 2, 3, 4]),
            1,
            1,
          );
          processor.process([input], {}, createCallback(i));
        }

        setTimeout(function () {
          assert.lengthOf(log, 5);
          assert.strictEqual(log[0], null);
          assert.strictEqual(log[1], null);
          assert.strictEqual(log[2], null);
          assert.instanceOf(log[3], ImageData);
          assert.instanceOf(log[4], ImageData);
          resolve();
        }, 1000);
      }));

    it('can run on multiple threads', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          threads: 2,
          operation: identity,
        });

        const input = new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1);
        processor.process([input], {}, function (err) {
          if (err) {
            reject(err);
          }
        });

        processor.dispose();
        setTimeout(resolve, 20);
      }));
  });

  describe('#process() - faux worker', function () {
    let identitySpy;
    beforeEach(function () {
      identitySpy = vi.fn(identity);
    });

    it('calls operation with input pixels', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          threads: 0,
          operation: identitySpy,
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
        const input = new ImageData(array, 1, 2);

        processor.process([input], {}, function (err, output, m) {
          if (err) {
            reject(err);
            return;
          }
          assert.strictEqual(identitySpy.mock.calls.length, 2);
          const first = identitySpy.mock.calls[0];
          assert.lengthOf(first, 2);
          resolve();
        });
      }));

    it('passes meta object to operations', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          threads: 0,
          operation: identitySpy,
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4]);
        const input = new ImageData(array, 1, 1);
        const meta = {foo: 'bar'};

        processor.process([input], meta, function (err, output, m) {
          if (err) {
            reject(err);
            return;
          }
          assert.deepEqual(m, meta);
          assert.strictEqual(identitySpy.mock.calls.length, 1);
          resolve();
        });
      }));
  });

  describe('#dispose()', function () {
    it('stops callbacks from being called', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          operation: identity,
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
        const input = new ImageData(array, 1, 2);

        processor.process([input], {}, function () {
          reject(
            new Error('Expected abort to stop callback from being called'),
          );
        });

        processor.dispose();
        setTimeout(resolve, 500);
      }));
  });

  describe('#dispose() - faux worker', function () {
    it('stops callbacks from being called', () =>
      new Promise((resolve, reject) => {
        const processor = new Processor({
          threads: 0,
          operation: identity,
        });

        const array = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
        const input = new ImageData(array, 1, 2);

        processor.process([input], {}, function () {
          reject(
            new Error('Expected abort to stop callback from being called'),
          );
        });

        processor.dispose();
        setTimeout(resolve, 20);
      }));
  });
});
