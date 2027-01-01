import {assert} from 'chai';
import {getBottomLeft, getTopRight} from '../../../../../src/ol/extent.js';
import WMTSCapabilities from '../../../../../src/ol/format/WMTSCapabilities.js';
import {get as getProjection} from '../../../../../src/ol/proj.js';
import Projection from '../../../../../src/ol/proj/Projection.js';
import WMTS, {
  optionsFromCapabilities,
} from '../../../../../src/ol/source/WMTS.js';
import WMTSTileGrid from '../../../../../src/ol/tilegrid/WMTS.js';

describe('ol/source/WMTS', function () {
  describe('when creating options from capabilities', function () {
    const parser = new WMTSCapabilities();
    let capabilities, content;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText('spec/ol/format/wmts/ogcsample.xml', function (xml) {
            try {
              content = xml;
              capabilities = parser.read(xml);
            } catch (e) {
              reject(e);
              return;
            }
            resolve();
          });
        }),
    );

    it('returns null if the layer was not found in the capabilities', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'invalid',
      });

      assert.strictEqual(options, null);
    });

    it('passes the crossOrigin option', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
        crossOrigin: '',
      });

      assert.deepEqual(options.crossOrigin, '');
    });

    it('prioritizes matrixSet from config over projection', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        projection: 'EPSG:3857',
        matrixSet: 'google3857subset',
      });

      assert.strictEqual(options.matrixSet, 'google3857subset');
    });

    it('can create KVP options from spec/ol/format/wmts/ogcsample.xml', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'http://www.maps.bob/cgi-bin/MiraMon5_0.cgi?',
      );

      assert.deepEqual(options.layer, 'BlueMarbleNextGeneration');

      assert.deepEqual(options.matrixSet, 'google3857');

      assert.deepEqual(options.format, 'image/jpeg');

      assert.instanceOf(options.projection, Projection);
      assert.deepEqual(options.projection, getProjection('EPSG:3857'));

      assert.deepEqual(options.requestEncoding, 'KVP');

      assert.instanceOf(options.tileGrid, WMTSTileGrid);

      assert.deepEqual(options.style, 'DarkBlue');

      assert.deepEqual(options.dimensions, {Time: '20110805'});

      assert.strictEqual(options.crossOrigin, undefined);
    });

    it('can create REST options from spec/ol/format/wmts/ogcsample.xml', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
        requestEncoding: 'REST',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'http://www.example.com/wmts/coastlines/{TileMatrix}/{TileRow}/{TileCol}.png',
      );

      assert.deepEqual(options.layer, 'BlueMarbleNextGeneration');

      assert.deepEqual(options.matrixSet, 'google3857');

      assert.deepEqual(options.format, 'image/png');

      assert.instanceOf(options.projection, Projection);
      assert.deepEqual(options.projection, getProjection('EPSG:3857'));

      assert.deepEqual(options.requestEncoding, 'REST');

      assert.instanceOf(options.tileGrid, WMTSTileGrid);

      assert.deepEqual(options.style, 'DarkBlue');

      assert.deepEqual(options.dimensions, {Time: '20110805'});
    });

    it('can find a MatrixSet by SRS identifier', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        projection: 'EPSG:3857',
        requestEncoding: 'REST',
      });

      assert.deepEqual(options.matrixSet, 'google3857');
      assert.deepEqual(options.projection.getCode(), 'EPSG:3857');
    });

    it('can find a MatrixSet by equivalent SRS identifier', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        projection: 'EPSG:900913',
        requestEncoding: 'REST',
      });

      assert.deepEqual(options.matrixSet, 'google3857');
      assert.deepEqual(options.projection.getCode(), 'EPSG:900913');
    });

    it('can find the default MatrixSet', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        requestEncoding: 'REST',
      });

      assert.deepEqual(options.matrixSet, 'BigWorldPixel');
      assert.deepEqual(
        options.projection.getCode(),
        'urn:ogc:def:crs:OGC:1.3:CRS84',
      );
    });

    it("uses the projection of the default MatrixSet if the config's projection is not supported", function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        projection: new Projection({
          code: 'EPSG:2056',
          units: 'm',
        }),
      });

      assert.deepEqual(options.matrixSet, 'BigWorldPixel');
      assert.deepEqual(
        options.projection.getCode(),
        'urn:ogc:def:crs:OGC:1.3:CRS84',
      );
    });

    it('uses tile ranges of tile matrix instead of projection extent', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857subset',
      });

      // Since google3857subset defines subset of space defined by the google3857 matrix set:
      // - top left corner: -10000000, 10000000
      // - one single tile at the first zoom level
      // then the tiles cover only a part of the full projection extent.

      const tileRange = options.tileGrid.getFullTileRange(0);
      assert.deepEqual(
        [tileRange.minX, tileRange.maxX, tileRange.minY, tileRange.maxY],
        [0, 0, 0, 0],
      );

      const gridExtent = options.tileGrid.getTileCoordExtent([0, 0, 0]);
      const gridBottomLeft = getBottomLeft(gridExtent);
      const gridTopRight = getTopRight(gridExtent);
      assert.deepEqual(Math.round(gridBottomLeft[0]), -10000000);
      assert.deepEqual(Math.round(gridBottomLeft[1]), 9999847);
      assert.deepEqual(Math.round(gridTopRight[0]), -9999847);
      assert.deepEqual(Math.round(gridTopRight[1]), 10000000);

      const projExtent = options.projection.getExtent();
      const projBottomLeft = getBottomLeft(projExtent);
      const projTopRight = getTopRight(projExtent);
      assert.deepEqual(Math.round(projBottomLeft[0]), -20037508);
      assert.deepEqual(Math.round(projBottomLeft[1]), -20037508);
      assert.deepEqual(Math.round(projTopRight[0]), 20037508);
      assert.deepEqual(Math.round(projTopRight[1]), 20037508);
    });

    it("doesn't fail if the GetCap doesn't contains Constraint tags", function () {
      const tmpXml = content.replace(
        /<ows:Constraint[\s\S]*?<\/ows:Constraint>/g,
        '',
      );
      const tmpCapabilities = parser.read(tmpXml);
      assert.strictEqual(
        tmpCapabilities['OperationsMetadata']['GetTile']['DCP']['HTTP'][
          'Get'
        ][0]['Constraint'],
        undefined,
      );
      const options = optionsFromCapabilities(tmpCapabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
      });
      assert.deepEqual(options.layer, 'BlueMarbleNextGeneration');
      assert.deepEqual(options.matrixSet, 'google3857');
    });

    it('uses the configured or an empty style if the layer has no Style', function () {
      const tmpCapabilities = parser.read(
        content.replace(/<Style[\s\S]*?<\/Style>/g, ''),
      );
      assert.strictEqual(
        tmpCapabilities['Contents']['Layer'][0]['Style'],
        undefined,
      );
      const config = {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
      };
      assert.strictEqual(
        optionsFromCapabilities(tmpCapabilities, config).style,
        '',
      );
      assert.strictEqual(
        optionsFromCapabilities(tmpCapabilities, {...config, style: 'custom'})
          .style,
        'custom',
      );
    });

    it("set KVP as default request encoding if the GetCap doesn't contains Constraint and ResourceUrl tags", function () {
      let tmpXml = content.replace(
        /<ows:Constraint[\s\S]*?<\/ows:Constraint>/g,
        '',
      );
      tmpXml = tmpXml.replace(/<ResourceURL[\s\S]*?"\/>/g, '');

      const tmpCapabilities = parser.read(tmpXml);
      assert.strictEqual(
        tmpCapabilities['OperationsMetadata']['GetTile']['DCP']['HTTP'][
          'Get'
        ][0]['Constraint'],
        undefined,
      );
      assert.strictEqual(
        tmpCapabilities['Contents']['Layer'][0]['ResourceURL'],
        undefined,
      );
      const options = optionsFromCapabilities(tmpCapabilities, {
        layer: 'BlueMarbleNextGeneration',
        matrixSet: 'google3857',
      });
      assert.deepEqual(options.layer, 'BlueMarbleNextGeneration');
      assert.deepEqual(options.matrixSet, 'google3857');
      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'http://www.maps.bob/cgi-bin/MiraMon5_0.cgi?',
      );
    });
  });

  describe('#getInterpolate()', function () {
    it('is true by default', function () {
      const source = new WMTS({});
      assert.strictEqual(source.getInterpolate(), true);
    });

    it('is false if constructed with interpolate: false', function () {
      const source = new WMTS({interpolate: false});
      assert.strictEqual(source.getInterpolate(), false);
    });
  });

  describe('when creating tileUrlFunction', function () {
    const defaultTileGrid = new WMTSTileGrid({
      origin: [-20037508.342789244, 20037508.342789244],
      resolutions: [
        559082264.029 * 0.28e-3,
        279541132.015 * 0.28e-3,
        139770566.007 * 0.28e-3,
      ],
      matrixIds: [0, 1, 2],
    });

    it('can replace lowercase REST parameters', function () {
      const source = new WMTS({
        layer: 'layer',
        style: 'default',
        urls: [
          'http://host/{layer}/{style}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg',
        ],
        matrixSet: 'EPSG:3857',
        requestEncoding: 'REST',
        tileGrid: defaultTileGrid,
      });

      const projection = getProjection('EPSG:3857');
      const url = source.tileUrlFunction(
        source.getTileCoordForTileUrlFunction([1, 1, 1]),
        1,
        projection,
      );
      assert.deepEqual(url, 'http://host/layer/default/EPSG:3857/1/1/1.jpg');
    });

    it('can replace camelcase REST parameters', function () {
      const source = new WMTS({
        layer: 'layer',
        style: 'default',
        urls: [
          'http://host/{Layer}/{Style}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg',
        ],
        matrixSet: 'EPSG:3857',
        requestEncoding: 'REST',
        tileGrid: defaultTileGrid,
      });

      const projection = getProjection('EPSG:3857');
      const url = source.tileUrlFunction(
        source.getTileCoordForTileUrlFunction([1, 1, 1]),
        1,
        projection,
      );
      assert.deepEqual(url, 'http://host/layer/default/EPSG:3857/1/1/1.jpg');
    });

    it('can replace dimensions', function () {
      const source = new WMTS({
        layer: 'layer',
        style: 'default',
        dimensions: {'Time': 42},
        urls: [
          'http://host/{Layer}/{Style}/{Time}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg',
        ],
        matrixSet: 'EPSG:3857',
        requestEncoding: 'REST',
        tileGrid: defaultTileGrid,
      });

      const projection = getProjection('EPSG:3857');
      const url = source.tileUrlFunction(
        source.getTileCoordForTileUrlFunction([1, 1, 1]),
        1,
        projection,
      );
      assert.deepEqual(url, 'http://host/layer/default/42/EPSG:3857/1/1/1.jpg');
      assert.deepEqual(
        source.getKey(),
        'http://host/{Layer}/{Style}/{Time}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg/Time-42',
      );
    });

    it('properly encodes values from dimensions', function () {
      const source = new WMTS({
        layer: 'layer',
        style: 'default',
        dimensions: {'Time': '2010/2020'},
        urls: [
          'http://host/{Layer}/{Style}/{Time}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg',
        ],
        matrixSet: 'EPSG:3857',
        requestEncoding: 'REST',
        tileGrid: defaultTileGrid,
      });

      const projection = getProjection('EPSG:3857');
      const url = source.tileUrlFunction(
        source.getTileCoordForTileUrlFunction([1, 1, 1]),
        1,
        projection,
      );
      assert.deepEqual(
        url,
        'http://host/layer/default/2010%2F2020/EPSG:3857/1/1/1.jpg',
      );
      assert.deepEqual(
        source.getKey(),
        'http://host/{Layer}/{Style}/{Time}/{tilematrixset}/{TileMatrix}/{TileCol}/{TileRow}.jpg/Time-2010/2020',
      );
    });
  });

  describe('when creating options from Esri capabilities', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText('spec/ol/format/wmts/arcgis.xml', function (xml) {
            try {
              capabilities = parser.read(xml);
            } catch (e) {
              reject(e);
              return;
            }
            resolve();
          });
        }),
    );

    it('can create KVP options from spec/ol/format/wmts/arcgis.xml', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'Demographics_USA_Population_Density',
        requestEncoding: 'KVP',
        matrixSet: 'default028mm',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'https://services.arcgisonline.com/arcgis/rest/services/' +
          'Demographics/USA_Population_Density/MapServer/WMTS?',
      );
    });

    it('can create REST options from spec/ol/format/wmts/arcgis.xml', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'Demographics_USA_Population_Density',
        matrixSet: 'default028mm',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'https://services.arcgisonline.com/arcgis/rest/services/' +
          'Demographics/USA_Population_Density/MapServer/WMTS/' +
          'tile/1.0.0/Demographics_USA_Population_Density/' +
          '{Style}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.png',
      );
    });
  });

  describe('when creating options from wgs84 capabilities', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_wgs84.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('returns correct bounding box', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'baselayer',
        matrixSet: 'inspire_quad',
        requestEncoding: 'REST',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'https://example.com/wmts/baselayer/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png',
      );

      assert.deepEqual(options.layer, 'baselayer');

      assert.deepEqual(options.matrixSet, 'inspire_quad');

      assert.deepEqual(options.format, 'image/png');

      assert.instanceOf(options.projection, Projection);
      assert.deepEqual(options.projection, getProjection('EPSG:4326'));

      assert.deepEqual(options.requestEncoding, 'REST');

      assert.instanceOf(options.tileGrid, WMTSTileGrid);
      assert.deepEqual(options.style, 'default');

      const extent = options.tileGrid.getExtent();

      // compare with delta, due to rounding not the exact bounding box is returned...
      const expectDelta = (value, expected) =>
        assert.isBelow(Math.abs(value - expected), 1e-10);

      expectDelta(extent[0], -180);
      expectDelta(extent[1], -90);
      expectDelta(extent[2], 180);
      expectDelta(extent[3], 90);
    });
  });
  describe('when creating options from wgs84 capabilities with BoundingBox', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_wgs84_with_boundingbox.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('returns correct bounding box when the layer has BoundingBox', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'bmaphidpi',
        matrixSet: 'google3857',
        style: 'normal',
      });

      assert.deepEqual(options.layer, 'bmaphidpi');

      assert.deepEqual(options.matrixSet, 'google3857');

      assert.deepEqual(options.format, 'image/jpeg');

      assert.deepEqual(options.requestEncoding, 'REST');

      assert.instanceOf(options.tileGrid, WMTSTileGrid);
      assert.deepEqual(options.style, 'normal');

      assert.instanceOf(options.projection, Projection);
      assert.deepEqual(options.projection, getProjection('EPSG:3857'));

      const expectedMatrixSetExtend = [977650, 5838030, 1913530, 6281290];
      const extent = options.tileGrid.getExtent();

      // compare with delta, due to rounding not the exact bounding box is returned...
      const expectDelta = (value, expected) =>
        assert.isBelow(Math.abs(value - expected), 1e-1);
      expectDelta(extent[0], expectedMatrixSetExtend[0]);
      expectDelta(extent[1], expectedMatrixSetExtend[1]);
      expectDelta(extent[2], expectedMatrixSetExtend[2]);
      expectDelta(extent[3], expectedMatrixSetExtend[3]);
    });
  });

  describe('when creating options from epsg:4326 capabilities with BoundingBox', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_epsg4326_with_boundingbox.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('returns correct bounding box when the layer has BoundingBox', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 's2cloudless-2020',
      });

      const extent = options.tileGrid.getExtent();
      assert.deepEqual(extent, [-180, -90, 180, 90]);
    });
  });

  describe('when creating options from capabilities with layer BoundingBox', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_with_layer_boundingbox.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('returns correct projection bounding box when the layer has BoundingBox in the right projection', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'overlay_3857',
        projection: 'EPSG:387',
      });

      const extent = options.tileGrid.getExtent();
      assert.deepEqual(
        extent,
        [
          -20037508.3427892, -20037508.3427892, 20037508.3427892,
          20037508.3427892,
        ],
      );
    });
  });

  describe('set wrap x from the tile matrix', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_wrapx.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('sets wrapx when no bounding box is set', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'no-bb',
        matrixSet: 'EPSG:3857',
        crossOrigin: 'anonymous',
      });
      assert.strictEqual(options.wrapX, true);
    });
    it('sets wrapx when only wgs 84 bb is set', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'only-wgs84-bb',
        matrixSet: 'EPSG:3857',
        crossOrigin: 'anonymous',
      });
      assert.strictEqual(options.wrapX, true);
    });
    it('sets wrapx when the tile matrix wraps, but the wgs84 bb does not', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'no-wrap-wgs84-bb',
        matrixSet: 'EPSG:3857',
        crossOrigin: 'anonymous',
      });
      assert.strictEqual(options.wrapX, true);
    });
    it('does not set wrapx when tile matrix does not wrap', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'no-wrap-tm',
        matrixSet: 'EPSG:3857',
        crossOrigin: 'anonymous',
      });
      assert.strictEqual(options.wrapX, false);
    });
  });
  describe('set wrap x from a rounded tile matrix', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText('spec/ol/format/wmts/ign.xml', function (xml) {
            try {
              capabilities = parser.read(xml);
            } catch (e) {
              reject(e);
              return;
            }
            resolve();
          });
        }),
    );

    it('sets wrapx when the tile matrix coordinates are rounded', function () {
      // the tile matrices advertise a TopLeftCorner of whole meters
      const options = optionsFromCapabilities(capabilities, {
        layer: 'ORTHOIMAGERY.ORTHOPHOTOS',
      });
      assert.strictEqual(options.wrapX, true);
    });
  });
  describe('when creating options from capabilities with TileMatrixSetLink', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_with_tilematrixsetlink.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('returns correct bounding box for a layer', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'mean_atlas_land',
        matrixSet: 'inspire_quad',
        requestEncoding: 'REST',
      });

      assert.isArray(options.urls);
      assert.lengthOf(options.urls, 1);
      assert.deepEqual(
        options.urls[0],
        'https://example.com/wmts/mean_atlas_land/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png',
      );

      assert.deepEqual(options.layer, 'mean_atlas_land');

      assert.deepEqual(options.matrixSet, 'inspire_quad');

      assert.deepEqual(options.format, 'image/png');

      assert.instanceOf(options.projection, Projection);
      assert.deepEqual(options.projection, getProjection('EPSG:4326'));

      assert.deepEqual(options.requestEncoding, 'REST');

      assert.instanceOf(options.tileGrid, WMTSTileGrid);
      assert.deepEqual(options.style, 'default');

      const extent = options.tileGrid.getExtent();

      // calculate with of one tile, this will be used as tolerance for result extent
      const tile_width =
        ((68247.34668319306 * 0.00028) /
          getProjection('EPSG:4326').getMetersPerUnit()) *
        256;

      // compare with delta, due to rounding not the exact bounding box is returned...
      const expectDelta = (value, expected) =>
        assert.isBelow(Math.abs(value - expected), tile_width + 1e-10);

      expectDelta(extent[0], -36);
      expectDelta(extent[1], 15);
      expectDelta(extent[2], 43);
      expectDelta(extent[3], 90);
    });
  });

  describe('when creating options from capabilities with TileMatrixSetLimits', function () {
    const parser = new WMTSCapabilities();
    let capabilities;
    beforeAll(
      () =>
        new Promise((resolve, reject) => {
          afterLoadText(
            'spec/ol/format/wmts/capabilities_with_tilematrixsetlimits.xml',
            function (xml) {
              try {
                capabilities = parser.read(xml);
              } catch (e) {
                reject(e);
                return;
              }
              resolve();
            },
          );
        }),
    );

    it('does not derive the extent from the tile limits', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'wide_at_low_zoom',
      });

      // the layer covers [0, 0, 4000000, 4000000] at zoom level 0 and only
      // [2000000, 1000000, 3000000, 2000000] at zoom level 2, so an extent
      // taken from one of the limits would exclude tiles of the other levels.
      // No bounding box is advertised, so the tile ranges of each level are
      // the only limitation for tile requests.
      assert.isNull(options.tileGrid.getExtent());
    });

    it('restricts the tile ranges to the limits of each level', function () {
      const options = optionsFromCapabilities(capabilities, {
        layer: 'wide_at_low_zoom',
      });
      const tileGrid = options.tileGrid;

      const r0 = tileGrid.getFullTileRange(0);
      assert.equal(r0.minX, 0);
      assert.equal(r0.maxX, 3);
      assert.equal(r0.minY, 0);
      assert.equal(r0.maxY, 3);

      const r2 = tileGrid.getFullTileRange(2);
      assert.equal(r2.minX, 8);
      assert.equal(r2.maxX, 11);
      assert.equal(r2.minY, 8);
      assert.equal(r2.maxY, 11);
    });
  });

  describe('#setUrls()', function () {
    it('sets the URL for the source', function () {
      const source = new WMTS({});

      const urls = [
        'https://a.example.com/',
        'https://b.example.com/',
        'https://c.example.com/',
      ];
      source.setUrls(urls);

      assert.deepEqual(source.getUrls(), urls);
    });

    it('updates the key for the source', function () {
      const source = new WMTS({});

      const urls = [
        'https://a.example.com/',
        'https://b.example.com/',
        'https://c.example.com/',
      ];
      source.setUrls(urls);

      assert.deepEqual(source.getKey(), urls.join('\n'));
    });

    it('generates the correct tileUrlFunction during application of setUrl()', function () {
      const projection = getProjection('EPSG:3857');
      const source = new WMTS({
        projection: projection,
        requestEncoding: 'REST',
        urls: [
          'http://1.example.com/{TileMatrix}/{TileRow}/{TileCol}.jpeg',
          'http://2.example.com/{TileMatrix}/{TileRow}/{TileCol}.jpeg',
        ],
        tileGrid: new WMTSTileGrid({
          matrixIds: [0, 1, 2, 3, 4, 5, 6, 7],
          origin: [2690000, 1285000],
          resolutions: [4000, 3750, 3500, 3250, 3000, 2750, 2500, 2250],
        }),
      });

      const urls = [
        'https://a.example.com/{TileMatrix}/{TileRow}/{TileCol}.jpg',
        'https://b.example.com/{TileMatrix}/{TileRow}/{TileCol}.jpg',
      ];
      source.setUrls(urls);
      const tileUrl1 = source.tileUrlFunction([2, 9, -5], 1, projection);
      assert.match(tileUrl1, /https\:\/\/[ab]\.example\.com\/2\/-5\/9\.jpg/);
    });
  });

  describe('url option', function () {
    it('expands url template', function () {
      const tileSource = new WMTS({
        url: '{1-3}',
      });

      const urls = tileSource.getUrls();
      assert.deepEqual(urls, ['1', '2', '3']);
    });
  });

  describe('#getUrls', function () {
    let sourceOptions;
    let source;

    beforeEach(function () {
      sourceOptions = {
        layer: 'layer',
        style: 'default',
        matrixSet: 'foo',
        requestEncoding: 'REST',
        tileGrid: new WMTSTileGrid({
          origin: [0, 0],
          resolutions: [],
          matrixIds: [],
        }),
      };
    });

    describe('using a "url" option', function () {
      beforeEach(function () {
        sourceOptions.url = 'some_wmts_url';
        source = new WMTS(sourceOptions);
      });

      it('returns the WMTS URLs', function () {
        const urls = source.getUrls();
        assert.deepEqual(urls, ['some_wmts_url']);
      });
    });

    describe('using a "urls" option', function () {
      beforeEach(function () {
        sourceOptions.urls = ['some_wmts_url1', 'some_wmts_url2'];
        source = new WMTS(sourceOptions);
      });

      it('returns the WMTS URLs', function () {
        const urls = source.getUrls();
        assert.deepEqual(urls, ['some_wmts_url1', 'some_wmts_url2']);
      });
    });
  });

  describe('#getRequestEncoding', function () {
    let source;

    beforeEach(function () {
      source = new WMTS({
        layer: 'layer',
        style: 'default',
        matrixSet: 'foo',
        requestEncoding: 'REST',
        tileGrid: new WMTSTileGrid({
          origin: [0, 0],
          resolutions: [],
          matrixIds: [],
        }),
      });
    });

    it('returns the request encoding', function () {
      const requestEncoding = source.getRequestEncoding();
      assert.deepEqual(requestEncoding, 'REST');
    });
  });
});
