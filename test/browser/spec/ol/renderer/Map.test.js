import {assert} from 'chai';
import Disposable from '../../../../../src/ol/Disposable.js';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import View from '../../../../../src/ol/View.js';
import CircleGeometry from '../../../../../src/ol/geom/Circle.js';
import GeometryCollection from '../../../../../src/ol/geom/GeometryCollection.js';
import LineString from '../../../../../src/ol/geom/LineString.js';
import MultiLineString from '../../../../../src/ol/geom/MultiLineString.js';
import MultiPoint from '../../../../../src/ol/geom/MultiPoint.js';
import MultiPolygon from '../../../../../src/ol/geom/MultiPolygon.js';
import Point from '../../../../../src/ol/geom/Point.js';
import Polygon, {fromExtent} from '../../../../../src/ol/geom/Polygon.js';
import VectorLayer from '../../../../../src/ol/layer/Vector.js';
import Projection from '../../../../../src/ol/proj/Projection.js';
import MapRenderer from '../../../../../src/ol/renderer/Map.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';
import Circle from '../../../../../src/ol/style/Circle.js';
import Fill from '../../../../../src/ol/style/Fill.js';
import Stroke from '../../../../../src/ol/style/Stroke.js';
import Style from '../../../../../src/ol/style/Style.js';

describe('ol/renderer/Map.js', function () {
  describe('constructor', function () {
    it('createst an instance', function () {
      const map = new Map({});
      const renderer = new MapRenderer(null, map);
      assert.instanceOf(renderer, MapRenderer);
      assert.instanceOf(renderer, Disposable);
      renderer.dispose();
      map.dispose();
    });
  });

  [1, 2].forEach((pixelRatio) => {
    describe('#forEachFeatureAtPixel', function () {
      let map;
      beforeEach(function () {
        const target = document.createElement('div');
        target.style.width = '100px';
        target.style.height = '100px';
        document.body.appendChild(target);
        map = new Map({
          target: target,
          pixelRatio,
          view: new View({
            center: [0, 0],
            zoom: 2,
          }),
        });
      });

      afterEach(function () {
        disposeMap(map);
      });

      it('calls callback with feature, layer and geometry', function () {
        let hit;
        const point = new Point([0, 0]);
        const polygon = fromExtent([0, -1e6, 1e6, 1e6]);
        const geometryCollection = new Feature(
          new GeometryCollection([polygon, point]),
        );
        const multiPoint = new MultiPoint([
          [-1e6, -1e6],
          [-1e6, 1e6],
        ]);
        const multiGeometry = new Feature(multiPoint);
        const layer = new VectorLayer({
          source: new VectorSource({
            features: [geometryCollection, multiGeometry],
          }),
        });
        map.addLayer(layer);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.strictEqual(hit.feature, geometryCollection);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, point);
        hit = map.forEachFeatureAtPixel(
          [75, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.strictEqual(hit.feature, geometryCollection);
        assert.strictEqual(hit.geometry, polygon);
        hit = map.forEachFeatureAtPixel(
          [25, 25],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.strictEqual(hit.feature, multiGeometry);
        assert.strictEqual(hit.geometry, multiPoint);
      });

      it('hits Polygon, Circle geometry, Circle style stroke and transparent fill', function () {
        const target = map.getTargetElement();
        target.style.width = '300px';
        target.style.height = '300px';
        map.updateSize();
        map.setView(
          new View({
            center: [4.5, 7],
            resolution: 0.05,
          }),
        );

        const styles = {
          transparent: new Style({
            stroke: new Stroke({
              color: 'blue',
              width: 3,
            }),
            fill: new Fill({
              color: 'transparent',
            }),
            image: new Circle({
              radius: 30,
              stroke: new Stroke({
                color: 'blue',
                width: 3,
              }),
              fill: new Fill({
                color: 'transparent',
              }),
            }),
          }),
          none: new Style({
            stroke: new Stroke({
              color: 'blue',
              width: 3,
            }),
            image: new Circle({
              radius: 30,
              stroke: new Stroke({
                color: 'blue',
                width: 3,
              }),
            }),
          }),
        };

        const source = new VectorSource({
          features: [
            new Feature({
              geometry: fromExtent([0, 10, 3, 13]),
              fillType: 'none',
            }),
            new Feature({
              geometry: fromExtent([1, 11, 4, 14]),
              fillType: 'none',
            }),
            new Feature({
              geometry: fromExtent([5, 10, 8, 13]),
              fillType: 'transparent',
            }),
            new Feature({
              geometry: fromExtent([6, 11, 9, 14]),
              fillType: 'transparent',
            }),
            new Feature({
              geometry: new CircleGeometry([1.5, 6.5], 1.5),
              fillType: 'none',
            }),
            new Feature({
              geometry: new CircleGeometry([2.5, 7.5], 1.5),
              fillType: 'none',
            }),
            new Feature({
              geometry: new CircleGeometry([6.5, 6.5], 1.5),
              fillType: 'transparent',
            }),
            new Feature({
              geometry: new CircleGeometry([7.5, 7.5], 1.5),
              fillType: 'transparent',
            }),
            new Feature({
              geometry: new Point([1.5, 1.5]),
              fillType: 'none',
            }),
            new Feature({
              geometry: new Point([2.5, 2.5]),
              fillType: 'none',
            }),
            new Feature({
              geometry: new Point([6.5, 1.5]),
              fillType: 'transparent',
            }),
            new Feature({
              geometry: new Point([7.5, 2.5]),
              fillType: 'transparent',
            }),
          ],
        });
        const layer = new VectorLayer({
          source: source,
          style: function (feature, resolution) {
            return styles[feature.get('fillType')];
          },
        });
        map.addLayer(layer);
        map.renderSync();

        function hitTest(coordinate) {
          const features = map.getFeaturesAtPixel(
            map.getPixelFromCoordinate(coordinate),
          );
          const result = {count: 0};
          if (features && features.length > 0) {
            result.count = features.length;
            result.extent = features[0].getGeometry().getExtent();
          }
          return result;
        }
        let res;

        res = hitTest([0, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 0);
        res = hitTest([1, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1);
        res = hitTest([2, 12]);
        assert.strictEqual(res.count, 0);
        res = hitTest([3, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 0);
        res = hitTest([4, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1);
        res = hitTest([5, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 5);
        res = hitTest([6, 12]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([7, 12]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([8, 12]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([9, 12]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 6);

        res = hitTest([0, 6.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 0);
        res = hitTest([1, 7.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1);
        res = hitTest([2, 7.0]);
        assert.strictEqual(res.count, 0);
        res = hitTest([3, 6.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 0);
        res = hitTest([4, 7.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1);
        res = hitTest([5, 6.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 5);
        res = hitTest([6, 7.5]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([7, 7.0]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([8, 6.5]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 6);
        res = hitTest([9, 7.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 6);

        res = hitTest([0, 1.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1.5);
        res = hitTest([1, 2.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 2.5);
        res = hitTest([2, 2.0]);
        assert.strictEqual(res.count, 0);
        res = hitTest([3, 1.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 1.5);
        res = hitTest([4, 2.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 2.5);
        res = hitTest([5, 1.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 6.5);
        res = hitTest([6, 2.5]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 7.5);
        res = hitTest([7, 2.0]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 7.5);
        res = hitTest([8, 1.5]);
        assert.strictEqual(res.count, 2);
        assert.strictEqual(res.extent[0], 7.5);
        res = hitTest([9, 2.5]);
        assert.strictEqual(res.count, 1);
        assert.strictEqual(res.extent[0], 7.5);
      });

      it('hits lines even if they are dashed', function () {
        map.getView().setResolution(1);
        let geometry, hit;
        const feature = new Feature();
        const layer = new VectorLayer({
          source: new VectorSource({
            features: [feature],
          }),
          style: new Style({
            stroke: new Stroke({
              color: 'black',
              width: 8,
              lineDash: [10, 20],
            }),
          }),
        });
        map.addLayer(layer);

        geometry = new LineString([
          [-20, 0],
          [20, 0],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new MultiLineString([
          [
            [-20, 0],
            [20, 0],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new Polygon([
          [
            [-20, 0],
            [20, 0],
            [20, -20],
            [-20, -20],
            [-20, 0],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new MultiPolygon([
          [
            [
              [-20, 0],
              [20, 0],
              [20, -20],
              [-20, -20],
              [-20, 0],
            ],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new CircleGeometry([0, -40 / Math.PI], 40 / Math.PI);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);
      });

      it('hits lines even if they are transparent', function () {
        map.getView().setResolution(1);
        let geometry, hit;
        const feature = new Feature();
        const layer = new VectorLayer({
          source: new VectorSource({
            features: [feature],
          }),
          style: new Style({
            stroke: new Stroke({
              color: 'rgba(0, 0, 0, 0)',
              width: 8,
            }),
          }),
        });
        map.addLayer(layer);

        geometry = new LineString([
          [-20, 0],
          [20, 0],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new MultiLineString([
          [
            [-20, 0],
            [20, 0],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new Polygon([
          [
            [-20, 0],
            [20, 0],
            [20, -20],
            [-20, -20],
            [-20, 0],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new MultiPolygon([
          [
            [
              [-20, 0],
              [20, 0],
              [20, -20],
              [-20, -20],
              [-20, 0],
            ],
          ],
        ]);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        geometry = new CircleGeometry([0, -40 / Math.PI], 40 / Math.PI);
        feature.setGeometry(geometry);
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);
      });

      it('hits Text stroke, transparent fill and background fill', function () {
        let hit;
        const geometry = new Point([0, 0]);
        const feature = new Feature(geometry);
        const layer = new VectorLayer({
          source: new VectorSource({
            features: [feature],
          }),
        });
        map.addLayer(layer);

        layer.setStyle({
          'text-value': 'X',
          'text-font': 'bold 100px sans-serif',
          'text-baseline': 'top',
          'text-offset-y': -50,
          'text-stroke-width': 20,
          'text-stroke-color': 'black',
          'text-fill-color': 'none',
        });
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        layer.setStyle({
          'text-value': 'X',
          'text-font': 'bold 100px sans-serif',
          'text-baseline': 'top',
          'text-offset-y': -50,
          'text-stroke-width': 1,
          'text-stroke-color': 'black',
          'text-fill-color': 'none',
        });
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.strictEqual(hit, undefined);

        layer.setStyle({
          'text-value': 'X',
          'text-font': 'bold 100px sans-serif',
          'text-baseline': 'top',
          'text-offset-y': -50,
          'text-stroke-width': 1,
          'text-stroke-color': 'black',
          'text-fill-color': 'transparent',
        });
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);

        layer.setStyle({
          'text-value': 'X',
          'text-font': 'bold 100px sans-serif',
          'text-baseline': 'top',
          'text-offset-y': -50,
          'text-stroke-width': 1,
          'text-stroke-color': 'black',
          'text-fill-color': 'none',
          'text-background-fill-color': 'transparent',
        });
        map.renderSync();
        hit = map.forEachFeatureAtPixel(
          [50, 50],
          (feature, layer, geometry) => ({
            feature,
            layer,
            geometry,
          }),
        );
        assert.isOk(hit);
        assert.strictEqual(hit.feature, feature);
        assert.strictEqual(hit.layer, layer);
        assert.strictEqual(hit.geometry, geometry);
      });

      describe('Line placement text', function () {
        let layer, feature, geometry;
        beforeEach(function () {
          geometry = new LineString([
            [-1e6, 0],
            [1e6, 0],
          ]);
          feature = new Feature(geometry);
          layer = new VectorLayer({
            source: new VectorSource({
              features: [feature],
            }),
          });
          map.addLayer(layer);
        });

        afterEach(function () {
          map.removeLayer(layer);
        });

        it('with wide stroke', () =>
          new Promise((resolve, reject) => {
            layer.setStyle({
              'text-value': 'X',
              'text-font': 'bold 100px sans-serif',
              'text-baseline': 'top',
              'text-offset-y': -50,
              'text-stroke-width': 20,
              'text-stroke-color': 'black',
              'text-fill-color': 'none',
              'text-placement': 'line',
              'text-overflow': true,
            });
            map.once('rendercomplete', () => {
              try {
                const hit = map.forEachFeatureAtPixel(
                  [50, 50],
                  (feature, layer, geometry) => ({
                    feature,
                    layer,
                    geometry,
                  }),
                );
                assert.isOk(hit);
                assert.strictEqual(hit.feature, feature);
                assert.strictEqual(hit.layer, layer);
                assert.strictEqual(hit.geometry, geometry);
                resolve();
              } catch (e) {
                reject(e);
              }
            });
          }));

        it('with no fill', () =>
          new Promise((resolve, reject) => {
            layer.setStyle({
              'text-value': 'X',
              'text-font': 'bold 100px sans-serif',
              'text-baseline': 'top',
              'text-offset-y': -50,
              'text-stroke-width': 1,
              'text-stroke-color': 'black',
              'text-fill-color': 'none',
              'text-placement': 'line',
              'text-overflow': true,
            });
            map.once('rendercomplete', () => {
              try {
                const hit = map.forEachFeatureAtPixel(
                  [50, 50],
                  (feature, layer, geometry) => ({
                    feature,
                    layer,
                    geometry,
                  }),
                );
                assert.strictEqual(hit, undefined);
                resolve();
              } catch (e) {
                reject(e);
              }
            });
          }));

        it('with transparent fill', () =>
          new Promise((resolve, reject) => {
            layer.setStyle({
              'text-value': 'X',
              'text-font': 'bold 100px sans-serif',
              'text-baseline': 'top',
              'text-offset-y': -50,
              'text-stroke-width': 1,
              'text-stroke-color': 'black',
              'text-fill-color': 'transparent',
              'text-placement': 'line',
              'text-overflow': true,
            });
            map.once('rendercomplete', () => {
              try {
                const hit = map.forEachFeatureAtPixel(
                  [50, 50],
                  (feature, layer, geometry) => ({
                    feature,
                    layer,
                    geometry,
                  }),
                );
                assert.isOk(hit);
                assert.strictEqual(hit.feature, feature);
                assert.strictEqual(hit.layer, layer);
                assert.strictEqual(hit.geometry, geometry);
                resolve();
              } catch (e) {
                reject(e);
              }
            });
          }));

        it('with transparent fill', () =>
          new Promise((resolve, reject) => {
            layer.setStyle({
              'text-value': 'X',
              'text-font': 'bold 100px sans-serif',
              'text-baseline': 'top',
              'text-offset-y': -50,
              'text-stroke-width': 1,
              'text-stroke-color': 'black',
              'text-fill-color': 'transparent',
              'text-placement': 'line',
              'text-overflow': true,
            });
            map.once('rendercomplete', () => {
              try {
                const hit = map.forEachFeatureAtPixel(
                  [50, 50],
                  (feature, layer, geometry) => ({
                    feature,
                    layer,
                    geometry,
                  }),
                );
                assert.isOk(hit);
                assert.strictEqual(hit.feature, feature);
                assert.strictEqual(hit.layer, layer);
                assert.strictEqual(hit.geometry, geometry);
                resolve();
              } catch (e) {
                reject(e);
              }
            });
          }));
      });

      it('prioritizes closer features when no direct hit is found', function () {
        map.getView().setResolution(1);
        map.addLayer(
          new VectorLayer({
            style: new Style({
              image: new Circle({
                radius: 4,
                fill: new Fill({
                  color: 'black',
                }),
              }),
            }),
            source: new VectorSource({
              features: [
                [0, -10],
                [0, 0],
                [0, 10],
                [10, 0],
              ].map((coordinate) => new Feature(new Point(coordinate))),
            }),
          }),
        );
        map.renderSync();

        let feature = map.forEachFeatureAtPixel(
          map.getPixelFromCoordinate([8, 6]),
          (feature) => feature,
          {hitTolerance: 20},
        );
        assert.deepEqual(feature.getGeometry().getCoordinates(), [10, 0]);

        feature = map.forEachFeatureAtPixel(
          map.getPixelFromCoordinate([6, -8]),
          (feature) => feature,
          {hitTolerance: 20},
        );
        assert.deepEqual(feature.getGeometry().getCoordinates(), [0, -10]);

        feature = map.forEachFeatureAtPixel(
          map.getPixelFromCoordinate([-6, -4]),
          (feature) => feature,
          {hitTolerance: 20},
        );
        assert.deepEqual(feature.getGeometry().getCoordinates(), [0, 0]);

        feature = map.forEachFeatureAtPixel(
          map.getPixelFromCoordinate([-6, 7]),
          (feature) => feature,
          {hitTolerance: 20},
        );
        assert.deepEqual(feature.getGeometry().getCoordinates(), [0, 10]);
      });
    });
  });

  describe('#forEachFeatureAtCoordinate', function () {
    let map, source, style;
    beforeEach(function () {
      const target = document.createElement('div');
      target.style.width = '100px';
      target.style.height = '100px';
      document.body.appendChild(target);
      const projection = new Projection({
        code: 'EPSG:21781',
        units: 'm',
      });
      source = new VectorSource({
        projection: projection,
        features: [new Feature(new Point([660000, 190000]))],
      });
      style = new Style({
        image: new Circle({
          radius: 6,
          fill: new Fill({
            color: 'fuchsia',
          }),
        }),
      });
      map = new Map({
        target: target,
        layers: [
          new VectorLayer({
            source: source,
            renderBuffer: 12,
            style: style,
          }),
        ],
        view: new View({
          projection: projection,
          center: [660000, 190000],
          zoom: 9,
        }),
      });
    });

    afterEach(function () {
      disposeMap(map);
    });

    it('works with custom projection', function () {
      map.renderSync();
      const features = map.getFeaturesAtPixel([50, 50]);
      assert.strictEqual(features.length, 1);
    });

    it('works with negative image scale', function () {
      style.getImage().setScale([-1, -1]);
      map.renderSync();
      const features = map.getFeaturesAtPixel([50, 50]);
      assert.strictEqual(features.length, 1);
    });

    it('works with zero opacity image', function () {
      style.getImage().setOpacity(0);
      map.renderSync();
      const features = map.getFeaturesAtPixel([50, 50]);
      assert.strictEqual(features.length, 1);
    });

    it('only draws features that intersect the hit detection viewport', function () {
      const resolution = map.getView().getResolution();
      source.addFeature(
        new Feature(new Point([660000 + resolution * 6, 190000])),
      );
      source.addFeature(
        new Feature(new Point([660000 - resolution * 12, 190000])),
      );
      map.renderSync();
      const spy = vi.spyOn(CanvasRenderingContext2D.prototype, 'drawImage');
      const features = map.getFeaturesAtPixel([50, 44]);
      assert.strictEqual(features.length, 1);
      assert.strictEqual(spy.mock.calls.length, 2);
      spy.mockRestore();
    });
  });

  describe('canvas target', function () {
    it('clears the canvas before each render when target is a canvas element', function () {
      const canvas = document.createElement('canvas');
      canvas.width = 100;
      canvas.height = 100;
      const feature = new Feature(fromExtent([-1e6, -1e6, 1e6, 1e6]));
      const layer = new VectorLayer({
        source: new VectorSource({features: [feature]}),
        style: new Style({
          fill: new Fill({color: 'rgba(255, 0, 0, 0.5)'}),
        }),
      });
      const map = new Map({
        target: canvas,
        pixelRatio: 1,
        layers: [layer],
        view: new View({center: [0, 0], zoom: 1}),
      });
      map.renderSync();
      const ctx = canvas.getContext('2d');
      const firstRender = ctx.getImageData(50, 50, 1, 1).data;
      // Render again — alpha should not accumulate
      map.renderSync();
      const secondRender = ctx.getImageData(50, 50, 1, 1).data;
      assert.strictEqual(secondRender[3], firstRender[3]);
      map.dispose();
    });

    [1, 2].forEach((pixelRatio) => {
      it(`renders layers directly onto the canvas when dimensions match (pixelRatio=${pixelRatio})`, function () {
        const canvas = document.createElement('canvas');
        // Size the canvas at physical pixels and pre-scale the context so
        // updateSize() reports 100 CSS pixels, matching what prepareContainer expects
        canvas.width = 100 * pixelRatio;
        canvas.height = 100 * pixelRatio;
        canvas.getContext('2d').scale(pixelRatio, pixelRatio);
        const feature = new Feature(fromExtent([-1e6, -1e6, 1e6, 1e6]));
        const layer = new VectorLayer({
          source: new VectorSource({features: [feature]}),
          style: new Style({fill: new Fill({color: 'red'})}),
        });
        const map = new Map({
          target: canvas,
          pixelRatio,
          layers: [layer],
          view: new View({center: [0, 0], zoom: 1, rotation: 0}),
        });
        const spy = vi.spyOn(CanvasRenderingContext2D.prototype, 'drawImage');
        map.renderSync();
        assert.strictEqual(spy.mock.calls.length, 0);
        spy.mockRestore();
        map.dispose();
      });
    });

    [0, Math.PI / 4].forEach((rotation) => {
      it(`fills the whole canvas and keeps its size when pixelRatio is not 1 (rotation=${rotation})`, function () {
        const pixelRatio = 2;
        const canvas = document.createElement('canvas');
        canvas.width = 100 * pixelRatio;
        canvas.height = 100 * pixelRatio;
        canvas.getContext('2d').scale(pixelRatio, pixelRatio);
        const feature = new Feature(fromExtent([-1e7, -1e7, 1e7, 1e7]));
        const layer = new VectorLayer({
          source: new VectorSource({features: [feature]}),
          style: new Style({fill: new Fill({color: 'red'})}),
        });
        const map = new Map({
          target: canvas,
          pixelRatio,
          layers: [layer],
          view: new View({center: [0, 0], zoom: 1, rotation}),
        });
        map.renderSync();
        const pixel = canvas.getContext('2d').getImageData(190, 190, 1, 1).data;
        assert.deepEqual(Array.from(pixel), [255, 0, 0, 255]);
        map.updateSize();
        assert.deepEqual(map.getSize(), [100, 100]);
        map.dispose();
      });
    });

    it('fills the layer background over the whole canvas when the context scale is below 1', function () {
      const canvas = document.createElement('canvas');
      canvas.width = 100;
      canvas.height = 100;
      canvas.getContext('2d').scale(0.5, 0.5);
      const feature = new Feature(fromExtent([-1e5, -1e5, 1e5, 1e5]));
      const layer = new VectorLayer({
        source: new VectorSource({features: [feature]}),
        style: new Style({fill: new Fill({color: 'red'})}),
        background: 'blue',
      });
      const map = new Map({
        target: canvas,
        pixelRatio: 1,
        layers: [layer],
        view: new View({center: [0, 0], zoom: 1}),
      });
      map.renderSync();
      const pixel = canvas.getContext('2d').getImageData(95, 95, 1, 1).data;
      assert.deepEqual(Array.from(pixel), [0, 0, 255, 255]);
      map.dispose();
    });
  });
});
