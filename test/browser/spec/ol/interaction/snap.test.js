import {assert} from 'chai';
import Collection from '../../../../../src/ol/Collection.js';
import Feature from '../../../../../src/ol/Feature.js';
import Map from '../../../../../src/ol/Map.js';
import MapBrowserEvent from '../../../../../src/ol/MapBrowserEvent.js';
import View from '../../../../../src/ol/View.js';
import Circle from '../../../../../src/ol/geom/Circle.js';
import GeometryCollection from '../../../../../src/ol/geom/GeometryCollection.js';
import LineString from '../../../../../src/ol/geom/LineString.js';
import MultiPoint from '../../../../../src/ol/geom/MultiPoint.js';
import Point from '../../../../../src/ol/geom/Point.js';
import Snap from '../../../../../src/ol/interaction/Snap.js';
import {
  clearUserProjection,
  setUserProjection,
  transform,
  useGeographic,
} from '../../../../../src/ol/proj.js';
import VectorSource from '../../../../../src/ol/source/Vector.js';

describe('ol.interaction.Snap', function () {
  /** @type {Map} */
  let map;
  /**
   * @param {import('../../../../../src/ol/coordinate.js').Coordinate} coordinate Coordinate
   * @return {{pixel: Array<number>, coordinate: import('../../../../../src/ol/coordinate.js').Coordinate, map: Map}} Event
   */
  function eventFromCoordinate(coordinate) {
    return {
      pixel: map.getPixelFromCoordinate(coordinate),
      coordinate,
      map,
    };
  }

  /**
   * @param {Array<number>} pixel Pixel
   * @return {{pixel: Array<number>, coordinate: import('../../../../../src/ol/coordinate.js').Coordinate, map: Map}} Event
   */
  function eventFromPixel(pixel) {
    return {
      pixel,
      coordinate: map.getCoordinateFromPixel(pixel),
      map,
    };
  }

  describe('constructor', function () {
    it('can be constructed without arguments', function () {
      const instance = new Snap();
      assert.instanceOf(instance, Snap);
    });
  });

  describe('handleEvent', function () {
    let target;

    const width = 360;
    const height = 180;

    beforeEach(function () {
      target = document.createElement('div');

      const style = target.style;
      style.position = 'absolute';
      style.left = '-1000px';
      style.top = '-1000px';
      style.width = width + 'px';
      style.height = height + 'px';
      document.body.appendChild(target);

      map = new Map({
        target: target,
        view: new View({
          projection: 'EPSG:4326',
          center: [0, 0],
          resolution: 1,
        }),
      });
      map.renderSync();
    });

    afterEach(function () {
      disposeMap(map);
      clearUserProjection();
    });

    it('can handle XYZ coordinates', function () {
      const point = new Feature(new Point([0, 0, 123]));
      const snapInteraction = new Snap({
        features: new Collection([point]),
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([0, 0]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.type, 'snap');
        assert.strictEqual(snapEvent.vertex, event.coordinate);
        assert.strictEqual(snapEvent.vertexPixel, event.pixel);
        assert.deepEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [0, 0]);
      });

      snapInteraction.handleEvent(event);
    });

    it('can handle view rotation', function () {
      map.getView().setRotation(Math.PI / 4);
      map.renderSync();

      const point = new Feature(new Point([0, 0]));
      const snapInteraction = new Snap({
        features: new Collection([point]),
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([1, 3]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.vertex, event.coordinate);
        assert.strictEqual(snapEvent.vertexPixel, event.pixel);
        assert.strictEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [0, 0]);
        assert.deepEqual(event.pixel, [width / 2, height / 2]);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to edges only', function () {
      const line = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([line]),
        pixelTolerance: 5,
        vertex: false,
      });
      snapInteraction.setMap(map);
      const event = eventFromCoordinate([7, 4]);

      snapInteraction.on('snap', function (snapEvent) {
        assert.deepEqual(snapEvent.feature, line);
        assert.deepEqual(snapEvent.segment, [
          [-10, 0],
          [10, 0],
        ]);

        assert.deepEqual(event.coordinate, [7, 0]);
      });

      snapInteraction.handleEvent(event);
    });

    it('snaps to edges in a user projection', function () {
      const userProjection = 'EPSG:3857';
      setUserProjection(userProjection);
      const viewProjection = map.getView().getProjection();
      const line = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]).transform(viewProjection, userProjection),
      );
      const snapInteraction = new Snap({
        features: new Collection([line]),
        pixelTolerance: 5,
        vertex: false,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate(
        transform([7, 4], viewProjection, userProjection),
      );

      const coordinate = transform([7, 0], viewProjection, userProjection);

      snapInteraction.on('snap', function (snapEvent) {
        assert.deepEqual(snapEvent.feature, line);
        assert.deepEqual(snapEvent.segment, [
          transform([-10, 0], viewProjection, userProjection),
          transform([10, 0], viewProjection, userProjection),
        ]);

        assert.approximately(event.coordinate[0], coordinate[0], 1e-10);
        assert.approximately(event.coordinate[1], coordinate[1], 1e-10);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to vertices only', function () {
      const point = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([point]),
        pixelTolerance: 5,
        edge: false,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([7, 4]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [10, 0]);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to point', function () {
      const line = new Feature(
        new LineString([
          [0, 0],
          [50, 0],
        ]),
      );
      const point = new Feature(new Point([5, 0]));
      const snapInteraction = new Snap({
        features: new Collection([line, point]),
      });
      snapInteraction.setMap(map);
      const event = eventFromCoordinate([3, 0]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [5, 0]);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to multi point', function () {
      const multiPoint = new Feature(
        new MultiPoint([
          [0, 0],
          [50, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([multiPoint]),
        pixelTolerance: 5,
      });
      snapInteraction.setMap(map);

      const event1 = eventFromCoordinate([3, 0]);
      const event2 = eventFromCoordinate([53, 0]);
      const snapEvents = [];
      snapInteraction.on('snap', function (snapEvent) {
        snapEvents.push(snapEvent);
        if (snapEvents.length != 2) {
          return;
        }
        assert.strictEqual(snapEvent.feature, multiPoint);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event1.coordinate, [0, 0]);
        assert.deepEqual(event2.coordinate, [50, 0]);
      });
      snapInteraction.handleEvent(event1);
      snapInteraction.handleEvent(event2);
    });

    it('snaps to intersection only', function () {
      const line = new Feature(
        new LineString([
          [0, 0],
          [100, 100],
          [0, 100],
          [100, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([line]),
        intersection: true,
        vertex: false,
        edge: false,
      });
      snapInteraction.setMap(map);
      const event = eventFromCoordinate([48, 48]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, line);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [50, 50]);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to point along line', function () {
      const line = new Feature(
        new LineString([
          [0, 0],
          [50, 0],
        ]),
      );
      const point = new Feature(new Point([5, 0]));
      const snapInteraction = new Snap({
        features: new Collection([line, point]),
      });
      snapInteraction.setMap(map);
      const event = eventFromCoordinate([16, 5]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, line);
        assert.deepEqual(snapEvent.segment, [
          [0, 0],
          [50, 0],
        ]);

        assert.deepEqual(event.coordinate, [16, 0]);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to circle', function () {
      const circle = new Feature(new Circle([0, 0], 10));
      const snapInteraction = new Snap({
        features: new Collection([circle]),
        pixelTolerance: 5,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([5, 5]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.deepEqual(snapEvent.feature, circle);
        assert.strictEqual(snapEvent.segment, null);

        assert.approximately(
          event.coordinate[0],
          Math.sin(Math.PI / 4) * 10,
          1e-10,
        );
        assert.approximately(
          event.coordinate[1],
          Math.sin(Math.PI / 4) * 10,
          1e-10,
        );
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to circle in a user projection', function () {
      const userProjection = 'EPSG:3857';
      setUserProjection(userProjection);
      const viewProjection = map.getView().getProjection();

      const circle = new Feature(
        new Circle([0, 0], 10).transform(viewProjection, userProjection),
      );
      const snapInteraction = new Snap({
        features: new Collection([circle]),
        pixelTolerance: 5,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate(
        transform([5, 5], viewProjection, userProjection),
      );

      const coordinate = transform(
        [Math.sin(Math.PI / 4) * 10, Math.sin(Math.PI / 4) * 10],
        viewProjection,
        userProjection,
      );

      snapInteraction.on('snap', function (snapEvent) {
        assert.deepEqual(snapEvent.feature, circle);
        assert.strictEqual(snapEvent.segment, null);

        assert.approximately(event.coordinate[0], coordinate[0], 1e-10);
        assert.approximately(event.coordinate[1], coordinate[1], 1e-10);
      });
      snapInteraction.handleEvent(event);
    });

    it('uses custom segmenters for geometries of GeometryCollection', function () {
      const geometryCollection = new Feature(
        new GeometryCollection([new Point([0, 0])]),
      );
      const segmenter = vi.fn((geometry) => {
        return [geometry.getCoordinates()];
      });
      const snapInteraction = new Snap({
        features: new Collection([geometryCollection]),
        segmenters: {
          Point: segmenter,
        },
      });
      snapInteraction.setMap(map);
      snapInteraction.handleEvent(eventFromCoordinate([1, 1]));
      assert.isAbove(segmenter.mock.calls.length, 0);
    });

    it('handle feature without geometry', function () {
      const feature = new Feature();
      const snapInteraction = new Snap({
        features: new Collection([feature]),
        pixelTolerance: 5,
        edge: false,
      });
      snapInteraction.setMap(map);

      feature.setGeometry(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );

      const event = eventFromCoordinate([7, 4]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, feature);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [10, 0]);
      });
      snapInteraction.handleEvent(event);
    });

    it('handle geometry changes', function () {
      const line = new Feature(
        new LineString([
          [-10, 0],
          [0, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([line]),
        pixelTolerance: 5,
        edge: false,
      });
      snapInteraction.setMap(map);

      line.getGeometry().setCoordinates([
        [-10, 0],
        [10, 0],
      ]);

      const event = eventFromCoordinate([7, 4]);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, line);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [10, 0]);
      });
      snapInteraction.handleEvent(event);
    });

    it('handle geometry name changes', function () {
      const line = new Feature({
        geometry: new LineString([
          [-10, 0],
          [0, 0],
        ]),
        alt_geometry: new LineString([
          [-10, 0],
          [10, 0],
        ]),
      });
      const snapInteraction = new Snap({
        features: new Collection([line]),
        pixelTolerance: 5,
        edge: false,
      });
      snapInteraction.setMap(map);

      line.setGeometryName('alt_geometry');

      const event = eventFromCoordinate([7, 4]);

      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, line);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [10, 0]);
      });

      snapInteraction.handleEvent(event);
    });

    it('unsnaps not snapped to anything', function () {
      const point = new Feature(new Point([10, 10]));

      const snapInteraction = new Snap({
        features: new Collection([point]),
      });
      snapInteraction.setMap(map);

      snapInteraction.snapped_ = {
        vertex: [10, 10],
        vertexPixel: map.getPixelFromCoordinate([10, 10]),
        feature: point,
        segment: null,
      };

      const event = eventFromCoordinate([50, 50]);

      snapInteraction.on('unsnap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);
      });
      snapInteraction.handleEvent(event);
    });

    it('snaps to intersection when a vertex is closer, but vertex is false', function () {
      const line1 = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );
      const line2 = new Feature(
        new LineString([
          [0, -10],
          [0, 10],
        ]),
      );

      const snapInteraction = new Snap({
        features: new Collection([line1, line2]),
        pixelTolerance: 11,
        intersection: true,
        vertex: false,
      });
      snapInteraction.setMap(map);
      snapInteraction.on('snap', (evt) => {
        assert.deepEqual(evt.vertex, [0, 0]);
      });
      snapInteraction.handleEvent(eventFromCoordinate([0, -10]));
    });

    it('unsnaps if snapped to other feature', function () {
      const point1 = new Feature(new Point([10, 10]));
      const point2 = new Feature(new Point([30, 30]));

      const snapInteraction = new Snap({
        features: new Collection([point1, point2]),
      });
      snapInteraction.setMap(map);

      snapInteraction.snapped_ = {
        vertex: [10, 10],
        vertexPixel: map.getPixelFromCoordinate([10, 10]),
        feature: point1,
        segment: null,
      };

      const snapEvents = [];
      snapInteraction.on(['unsnap', 'snap'], (e) => {
        snapEvents.push(e);
        if (snapEvents.length !== 2) {
          return;
        }
        assert.deepEqual(
          snapEvents.map((e) => e.type),
          ['unsnap', 'snap'],
        );
        assert.deepEqual(
          snapEvents.map((e) => e.feature),
          [point1, point2],
        );
      });

      snapInteraction.handleEvent(eventFromCoordinate([30, 30]));
    });

    it('calls the filter each time a snap is computed', function () {
      const point = new Feature(new Point([10, 10]));
      let snappable = false;
      const snapInteraction = new Snap({
        features: new Collection([point]),
        filter: () => snappable,
      });
      snapInteraction.setMap(map);

      const rejected = eventFromCoordinate([12, 12]);
      snapInteraction.handleEvent(rejected);
      assert.deepEqual(rejected.coordinate, [12, 12]);

      snappable = true;
      const accepted = eventFromCoordinate([12, 12]);
      snapInteraction.handleEvent(accepted);
      assert.deepEqual(accepted.coordinate, [10, 10]);
    });

    it('does not snap to intersections with features rejected by the filter', function () {
      const line1 = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );
      const line2 = new Feature(
        new LineString([
          [0, -10],
          [0, 10],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([line1, line2]),
        intersection: true,
        vertex: false,
        edge: false,
        filter: (feature) => feature !== line2,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([2, 2]);
      snapInteraction.handleEvent(event);
      assert.deepEqual(event.coordinate, [2, 2]);
    });

    it('snaps to geometries as they were at pointer down', function () {
      const line = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([line]),
        pixelTolerance: 5,
        edge: false,
      });
      snapInteraction.setMap(map);
      const event = (type, coordinate) => {
        const evt = new MapBrowserEvent(type, map, new PointerEvent(type));
        evt.coordinate = coordinate;
        evt.pixel = map.getPixelFromCoordinate(coordinate);
        return evt;
      };

      snapInteraction.handleEvent(event('pointerdown', [9, 1]));
      line.getGeometry().setCoordinates([
        [-10, 0],
        [30, 0],
      ]);
      const drag = event('pointerdrag', [9, 1]);
      snapInteraction.handleEvent(drag);
      assert.deepEqual(drag.coordinate, [10, 0]);

      snapInteraction.handleEvent(event('pointerup', [9, 1]));
      const move = event('pointermove', [9, 1]);
      snapInteraction.handleEvent(move);
      assert.deepEqual(move.coordinate, [9, 1]);
    });
  });

  describe('handleEvent - useGeographic', () => {
    let target;
    const size = 256;

    beforeEach(() => {
      useGeographic();
      target = document.createElement('div');

      Object.assign(target.style, {
        position: 'absolute',
        top: 0,
        left: 0,
        width: `${size}px`,
        height: `${size}px`,
      });
      document.body.appendChild(target);

      map = new Map({
        target: target,
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });
      map.renderSync();
    });

    afterEach(() => {
      disposeMap(map);
      clearUserProjection();
    });

    it('snaps to user coordinates', () => {
      const lon = -90;
      const lat = 45;
      const point = new Feature(new Point([lon, lat]));

      const snapInteraction = new Snap({
        features: new Collection([point]),
      });
      snapInteraction.setMap(map);

      const expectedPixel = map
        .getPixelFromCoordinate([lon, lat])
        .map((value) => Math.round(value));
      const delta = 5;
      const pixel = [expectedPixel[0] + delta, expectedPixel[1] + delta];
      const event = eventFromPixel(pixel);
      snapInteraction.on('snap', function (snapEvent) {
        assert.strictEqual(snapEvent.feature, point);
        assert.strictEqual(snapEvent.segment, null);

        assert.deepEqual(event.coordinate, [lon, lat]);
        assert.deepEqual(event.pixel, expectedPixel);
      });
      snapInteraction.handleEvent(event);
    });
  });

  describe('setMap', function () {
    let featureCollection;

    beforeEach(function () {
      setUserProjection();
      map = new Map({
        target: createMapDiv(),
        view: new View({
          center: [0, 0],
          zoom: 0,
        }),
      });
      featureCollection = new Collection();
      featureCollection.push(new Feature(new Point([0, 0])));
    });

    afterEach(function () {
      disposeMap(map);
      clearUserProjection();
    });

    it('does not listen to features', function () {
      const feature = featureCollection.item(0);
      const snapInteraction = new Snap({
        features: featureCollection,
      });
      snapInteraction.setMap(map);
      assert.strictEqual(feature.getListeners('change'), undefined);
    });
  });

  describe('intersection', () => {
    beforeEach(() => {
      map = new Map({
        target: createMapDiv(100, 100),
        view: new View({
          projection: 'EPSG:4326',
          center: [0, 0],
          resolution: 1,
        }),
      });
      map.renderSync();
    });

    afterEach(() => {
      disposeMap(map);
    });

    const cases = [false, true];

    for (const intersection of cases) {
      it('snaps to intersection point only with intersection option', function () {
        const line1 = new Feature(
          new LineString([
            [0, 0],
            [10, 10],
          ]),
        );
        const line2 = new Feature(
          new LineString([
            [0, 10],
            [10, 0],
          ]),
        );

        const snapInteraction = new Snap({
          features: new Collection([line1, line2]),
          intersection,
          vertex: false,
          edge: false,
        });

        snapInteraction.setMap(map);

        const event = eventFromCoordinate([6, 6]);
        snapInteraction.handleEvent(event);
        assert.deepEqual(event.coordinate, intersection ? [5, 5] : [6, 6]);
      });
    }

    it('ignores point coordinates with mixed GeometryCollection', function () {
      const feature = new Feature(
        new GeometryCollection([
          new Point([5, 5]),
          new LineString([
            [1, 1],
            [3, 3],
            [5, 5],
            [7, 7],
          ]),
        ]),
      );
      const snapInteraction = new Snap({
        features: new Collection([feature]),
        intersection: true,
        vertex: false,
        edge: false,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([5, 6]);
      snapInteraction.handleEvent(event);
      assert.deepEqual(event.coordinate, [5, 6]);
    });

    it('only snaps to single self intersection point', function () {
      const line1 = new Feature(
        new LineString([
          [-10, 0],
          [10, 0],
          [10, 10],
          [-10, -10],
        ]),
      );

      const snapInteraction = new Snap({
        features: new Collection([line1]),
        intersection: true,
        vertex: false,
        edge: false,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([1, 1]);
      snapInteraction.handleEvent(event);
      assert.deepEqual(event.coordinate, [0, 0]);

      const eventNearVertex = eventFromCoordinate([12, 1]);
      snapInteraction.handleEvent(eventNearVertex);
      assert.deepEqual(eventNearVertex.coordinate, [12, 1]);
    });

    for (const i of [0, 1]) {
      it('removes intersections if either feature is removed', function () {
        const features = [
          new Feature(
            new LineString([
              [0, 0],
              [10, 10],
            ]),
          ),
          new Feature(
            new LineString([
              [0, 10],
              [10, 0],
            ]),
          ),
        ];

        const collection = new Collection(features.slice());
        const snapInteraction = new Snap({
          features: collection,
          intersection: true,
          vertex: false,
          edge: false,
        });
        snapInteraction.setMap(map);

        const event2 = eventFromCoordinate([6, 6]);
        snapInteraction.handleEvent(event2);
        assert.deepEqual(event2.coordinate, [5, 5]);

        collection.remove(features[i]);
        const event1 = eventFromCoordinate([6, 6]);
        snapInteraction.handleEvent(event1);
        assert.deepEqual(event1.coordinate, [6, 6]);
      });
    }
  });

  describe('Custom segmenters', () => {
    beforeEach(() => {
      map = new Map({
        target: createMapDiv(100, 100),
        view: new View({
          projection: 'EPSG:4326',
          center: [0, 0],
          resolution: 1,
        }),
      });
      map.renderSync();
    });

    afterEach(() => {
      disposeMap(map);
    });

    it('calls custom segmenters and uses their results', function () {
      const customSegmenters = {
        Point(geometry) {
          const coordinates = geometry.getCoordinates();
          return [
            [
              [coordinates[0] - 1, coordinates[1]],
              [coordinates[0] + 1, coordinates[1]],
            ],
          ];
        },
      };

      const point = new Feature(new Point([0, 0]));
      const snapInteraction = new Snap({
        features: new Collection([point]),
        segmenters: customSegmenters,
        vertex: false,
      });
      snapInteraction.setMap(map);

      const event = eventFromCoordinate([0.5, 2]);
      snapInteraction.handleEvent(event);
      assert.deepEqual(event.coordinate, [0.5, 0]);
    });
  });

  describe('with a source projection', () => {
    beforeEach(() => {
      map = new Map({
        target: createMapDiv(100, 100),
        view: new View({center: [0, 0], resolution: 1000}),
      });
      map.renderSync();
    });

    afterEach(() => {
      disposeMap(map);
    });

    for (const [type, geometry] of [
      [
        'edge',
        new LineString([
          [0.1, -1],
          [0.1, 1],
        ]),
      ],
      ['circle', new Circle([0, 0], 0.1)],
    ]) {
      it(`snaps to a ${type} in the view projection`, () => {
        const source = new VectorSource({features: [new Feature(geometry)]});
        source.setProjection('EPSG:4326');
        const snap = new Snap({source, vertex: false});
        snap.setMap(map);

        const event = eventFromCoordinate([14000, 0]);
        snap.handleEvent(event);
        assert.approximately(event.coordinate[0], 11131.949, 1e-3);
        assert.approximately(event.coordinate[1], 0, 1e-3);
      });
    }
  });
});
