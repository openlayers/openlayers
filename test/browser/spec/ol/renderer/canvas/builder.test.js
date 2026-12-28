import {assert} from 'chai';
import Feature from '../../../../../../src/ol/Feature.js';
import GeometryCollection from '../../../../../../src/ol/geom/GeometryCollection.js';
import LineString from '../../../../../../src/ol/geom/LineString.js';
import MultiLineString from '../../../../../../src/ol/geom/MultiLineString.js';
import MultiPoint from '../../../../../../src/ol/geom/MultiPoint.js';
import MultiPolygon from '../../../../../../src/ol/geom/MultiPolygon.js';
import Point from '../../../../../../src/ol/geom/Point.js';
import Polygon from '../../../../../../src/ol/geom/Polygon.js';
import CanvasBuilder from '../../../../../../src/ol/render/canvas/Builder.js';
import BuilderGroup from '../../../../../../src/ol/render/canvas/BuilderGroup.js';
import ExecutorGroup from '../../../../../../src/ol/render/canvas/ExecutorGroup.js';
import CanvasInstruction from '../../../../../../src/ol/render/canvas/Instruction.js';
import CanvasLineStringBuilder from '../../../../../../src/ol/render/canvas/LineStringBuilder.js';
import CanvasPolygonBuilder from '../../../../../../src/ol/render/canvas/PolygonBuilder.js';
import {renderFeature} from '../../../../../../src/ol/renderer/vector.js';
import Fill from '../../../../../../src/ol/style/Fill.js';
import Stroke from '../../../../../../src/ol/style/Stroke.js';
import Style from '../../../../../../src/ol/style/Style.js';
import {
  create as createTransform,
  scale as scaleTransform,
} from '../../../../../../src/ol/transform.js';

describe('ol.render.canvas.BuilderGroup', function () {
  describe('#replay', function () {
    let context, builder, fillCount, transform;
    let strokeCount, beginPathCount, moveToCount, lineToCount;
    let feature0, feature1, feature2, feature3;
    let fill0, fill1, style1, style2, style3, style4;
    let sequence;

    /**
     * @param {BuilderGroup} builder The builder to get instructions from.
     * @param {number} [pixelRatio] The pixel ratio.
     * @param {boolean} [overlaps] Whether there is overlaps.
     */
    function execute(builder, pixelRatio, overlaps) {
      const executor = new ExecutorGroup(
        [-180, -90, 180, 90],
        1,
        pixelRatio || 1,
        !!overlaps,
        builder.finish(),
      );
      executor.execute(context, 1, transform, 0, false);
    }

    beforeEach(function () {
      transform = createTransform();
      builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1, false);
      feature0 = new Feature(
        new Polygon([
          [
            [-90, 0],
            [-45, 45],
            [0, 0],
            [1, 1],
            [0, -45],
            [-90, 0],
          ],
        ]),
      );
      feature1 = new Feature(
        new Polygon([
          [
            [-90, -45],
            [-90, 0],
            [0, 0],
            [0, -45],
            [-90, -45],
          ],
        ]),
      );
      feature2 = new Feature(
        new Polygon([
          [
            [90, 45],
            [90, 0],
            [0, 0],
            [0, 45],
            [90, 45],
          ],
        ]),
      );
      feature3 = new Feature(
        new Polygon([
          [
            [-90, -45],
            [-90, 45],
            [90, 45],
            [90, -45],
            [-90, -45],
          ],
        ]),
      );
      fill0 = new Style({
        fill: new Fill({color: 'black'}),
      });
      fill1 = new Style({
        fill: new Fill({color: 'red'}),
      });
      style1 = new Style({
        fill: new Fill({color: 'black'}),
        stroke: new Stroke({color: 'white', width: 1}),
      });
      style2 = new Style({
        fill: new Fill({color: 'white'}),
        stroke: new Stroke({
          color: 'black',
          width: 1,
          lineDash: [3, 6],
          lineDashOffset: 2,
        }),
      });
      style3 = new Style({
        fill: new Fill({color: 'black'}),
        stroke: null,
      });
      style4 = new Style({
        fill: null,
        stroke: new Stroke({color: 'white', width: 1}),
      });
      sequence = [];
      fillCount = 0;
      strokeCount = 0;
      beginPathCount = 0;
      moveToCount = 0;
      lineToCount = 0;
      context = {
        fill: function () {
          sequence.push('fill');
          fillCount++;
        },
        stroke: function () {
          sequence.push('stroke');
          strokeCount++;
        },
        beginPath: function () {
          sequence.push('beginPath');
          beginPathCount++;
        },
        clip: function () {
          sequence.push('clip');
          // remove beginPath, moveTo and lineTo counts for clipping
          beginPathCount--;
          moveToCount--;
          lineToCount -= 3;
        },
        moveTo: function () {
          sequence.push('moveTo');
          moveToCount++;
        },
        lineTo: function () {
          sequence.push('lineTo');
          lineToCount++;
        },
        closePath: function () {
          sequence.push('closePath');
        },
        setLineDash: function () {
          sequence.push('setLineDash');
        },
        save: function () {},
        restore: function () {},
        translate: function () {},
        rotate: function () {},
      };
    });

    it('omits lineTo for repeated coordinates', function () {
      renderFeature(builder, feature0, fill0, 1);
      execute(builder);
      assert.strictEqual(lineToCount, 4);
      lineToCount = 0;
      scaleTransform(transform, 0.25, 0.25);
      execute(builder);
      assert.strictEqual(lineToCount, 3);
    });

    it('does not omit moveTo for repeated coordinates', function () {
      renderFeature(builder, feature0, fill0, 1);
      renderFeature(builder, feature1, fill1, 1);
      execute(builder);
      assert.strictEqual(moveToCount, 2);
    });

    it('does not fill when fill pattern is not loaded', function () {
      const patternFill = new Style({
        fill: new Fill({
          color: {
            src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          },
        }),
      });
      renderFeature(builder, feature1, patternFill, 1, function () {});
      execute(builder);
      assert.strictEqual(fillCount, 0);
    });

    it('batches fill and stroke instructions for same style', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style1, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder);
      assert.strictEqual(fillCount, 1);
      assert.strictEqual(strokeCount, 1);
      assert.strictEqual(beginPathCount, 1);
    });

    it('batches fill and stroke instructions for different styles', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style1, 1);
      renderFeature(builder, feature3, style2, 1);
      execute(builder);
      assert.strictEqual(fillCount, 2);
      assert.strictEqual(strokeCount, 2);
      assert.strictEqual(beginPathCount, 2);
    });

    it('overlaps: false - batches fill and stroke instructions for changing from stroke to no stroke', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style3, 1);
      renderFeature(builder, feature3, style3, 1);
      execute(builder, 1, false);
      assert.deepEqual(sequence, [
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'clip',
        'setLineDash',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'stroke',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'fill',
      ]);
    });

    it('overlaps: false - batches fill and stroke instructions for changing from fill to no fill', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style4, 1);
      renderFeature(builder, feature3, style4, 1);
      execute(builder, 1, false);
      assert.deepEqual(sequence, [
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'clip',
        'setLineDash',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'fill',
        'stroke',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'stroke',
      ]);
    });

    it('overlaps: false - batches fill and stroke instructions for changing from no stroke to stroke', function () {
      renderFeature(builder, feature1, style3, 1);
      renderFeature(builder, feature2, style1, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder, 1, false);
      assert.deepEqual(sequence, [
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'clip',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'fill',
        'setLineDash',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'fill',
        'stroke',
      ]);
    });

    it('overlaps: false - batches fill and stroke instructions for changing from no fill to fill', function () {
      renderFeature(builder, feature1, style4, 1);
      renderFeature(builder, feature2, style1, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder, 1, false);
      assert.deepEqual(sequence, [
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'clip',
        'setLineDash',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'stroke',
        'beginPath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
        'fill',
        'stroke',
      ]);
    });

    it('batches fill and stroke instructions for changing styles', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style2, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder);
      assert.strictEqual(fillCount, 3);
      assert.strictEqual(strokeCount, 3);
      assert.strictEqual(beginPathCount, 3);
    });

    it('does not batch when overlaps is set to true', function () {
      builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1, true);
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, style1, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder, {}, 1, true);
      assert.strictEqual(fillCount, 3);
      assert.strictEqual(strokeCount, 3);
      assert.strictEqual(beginPathCount, 3);
    });

    it('strokes the edge of opaque fills without a stroke', function () {
      const translucent = new Style({
        fill: new Fill({color: 'rgba(0, 0, 0, 0.5)'}),
      });
      renderFeature(builder, feature1, fill0, 1);
      renderFeature(builder, feature2, translucent, 1);
      execute(builder, 1, true);
      assert.strictEqual(fillCount, 2);
      assert.strictEqual(strokeCount, 1);
      assert.strictEqual(context.strokeStyle, 'black');
      assert.strictEqual(context.lineWidth, 0.5);
    });

    it('does not stroke the edge of opaque fills when overlaps is set to false', function () {
      renderFeature(builder, feature1, fill0, 1);
      execute(builder, 1, false);
      assert.strictEqual(fillCount, 1);
      assert.strictEqual(strokeCount, 0);
    });

    it('restores the stroke style after an opaque fill without a stroke', function () {
      renderFeature(builder, feature1, style1, 1);
      renderFeature(builder, feature2, fill0, 1);
      renderFeature(builder, feature3, style1, 1);
      execute(builder, 1, true);
      assert.strictEqual(strokeCount, 3);
      assert.strictEqual(context.strokeStyle, 'white');
      assert.strictEqual(context.lineWidth, 1);
    });

    it('applies the pixelRatio to the linedash array and offset', function () {
      // replay with a pixelRatio of 2
      builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 2, true);

      let lineDash,
        lineDashCount = 0,
        lineDashOffset,
        lineDashOffsetCount = 0;

      context.setLineDash = function (lineDash_) {
        lineDashCount++;
        lineDash = lineDash_.slice();
      };

      Object.defineProperty(context, 'lineDashOffset', {
        set: function (lineDashOffset_) {
          lineDashOffsetCount++;
          lineDashOffset = lineDashOffset_;
        },
      });

      renderFeature(builder, feature1, style2, 1);
      renderFeature(builder, feature2, style2, 1);
      execute(builder, {}, 2, true);

      assert.strictEqual(lineDashCount, 1);
      assert.deepEqual(style2.getStroke().getLineDash(), [3, 6]);
      assert.deepEqual(lineDash, [6, 12]);

      assert.strictEqual(lineDashOffsetCount, 1);
      assert.strictEqual(style2.getStroke().getLineDashOffset(), 2);
      assert.strictEqual(lineDashOffset, 4);
    });

    describe('use renderer and hitDetectionRenderer defined in style', function () {
      let point, multipoint, linestring, multilinestring;
      let polygon, multipolygon, geometrycollection;

      /**
       * @param {BuilderGroup} builder The builder to get instructions from.
       * @param {number} [pixelRatio] The pixel ratio.
       * @param {boolean} [overlaps] Whether there is overlaps.
       * @param {Array<number>} [coordinate] Used for hit detection.
       */
      function executeHitDetectionForCoordinate(
        builder,
        pixelRatio,
        overlaps,
        coordinate,
      ) {
        const executor = new ExecutorGroup(
          [-180, -90, 180, 90],
          1,
          pixelRatio || 1,
          !!overlaps,
          builder.finish(),
        );

        executor.execute(context, 1, transform, 0, false);
        executor.forEachFeatureAtCoordinate(coordinate, 1, 0, 1, () => {});
      }

      beforeEach(function () {
        point = new Feature(new Point([45, 90]));
        multipoint = new Feature(
          new MultiPoint([
            [45, 90],
            [90, 45],
          ]),
        );
        linestring = new Feature(
          new LineString([
            [45, 90],
            [45, 45],
            [90, 45],
          ]),
        );
        multilinestring = new Feature(
          new MultiLineString([
            linestring.getGeometry().getCoordinates(),
            linestring.getGeometry().getCoordinates(),
          ]),
        );
        polygon = feature1;
        multipolygon = new Feature(
          new MultiPolygon([
            polygon.getGeometry().getCoordinates(),
            polygon.getGeometry().getCoordinates(),
          ]),
        );
        geometrycollection = new Feature(
          new GeometryCollection([
            point.getGeometry(),
            linestring.getGeometry(),
            polygon.getGeometry(),
          ]),
        );
      });
      it('calls the renderer function in hit detection', function () {
        const calls = [];
        const style = new Style({
          renderer: function (coords, state) {
            calls.push({
              coords: coords,
              geometry: state.geometry,
              feature: state.feature,
              context: state.context,
              pixelRatio: state.pixelRatio,
              rotation: state.rotation,
              resolution: state.resolution,
            });
          },
        });

        builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1, true);
        renderFeature(builder, point, style, 1);
        renderFeature(builder, multipoint, style, 1);
        renderFeature(builder, linestring, style, 1);
        renderFeature(builder, multilinestring, style, 1);
        renderFeature(builder, polygon, style, 1);
        renderFeature(builder, multipolygon, style, 1);
        renderFeature(builder, geometrycollection, style, 1);
        scaleTransform(transform, 0.1, 0.1);
        executeHitDetectionForCoordinate(builder, 1, true, [45, 90]);

        assert.strictEqual(calls.length, 18);
      });

      it('calls the hit detection renderer in hit detection', function () {
        const calls = [];
        const hitDetectionCalls = [];
        const style = new Style({
          renderer: function (coords, state) {
            calls.push({
              coords: coords,
              geometry: state.geometry,
              feature: state.feature,
              context: state.context,
              pixelRatio: state.pixelRatio,
              rotation: state.rotation,
              resolution: state.resolution,
            });
          },
          hitDetectionRenderer: function (coords, state) {
            hitDetectionCalls.push({
              coords: coords,
              geometry: state.geometry,
              feature: state.feature,
              context: state.context,
              pixelRatio: state.pixelRatio,
              rotation: state.rotation,
              resolution: state.resolution,
            });
          },
        });

        builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1, true);
        renderFeature(builder, point, style, 1);
        renderFeature(builder, multipoint, style, 1);
        renderFeature(builder, linestring, style, 1);
        renderFeature(builder, multilinestring, style, 1);
        renderFeature(builder, polygon, style, 1);
        renderFeature(builder, multipolygon, style, 1);
        renderFeature(builder, geometrycollection, style, 1);
        scaleTransform(transform, 0.1, 0.1);
        executeHitDetectionForCoordinate(builder, 1, true, [45, 90]);
        assert.strictEqual(calls.length, 9);
        assert.strictEqual(hitDetectionCalls.length, 9);
      });

      it('calls the renderer function configured for the style', function () {
        const calls = [];
        const style = new Style({
          renderer: function (coords, state) {
            calls.push({
              coords: coords,
              geometry: state.geometry,
              feature: state.feature,
              context: state.context,
              pixelRatio: state.pixelRatio,
              rotation: state.rotation,
              resolution: state.resolution,
            });
          },
        });

        builder = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1, true);
        renderFeature(builder, point, style, 1);
        renderFeature(builder, multipoint, style, 1);
        renderFeature(builder, linestring, style, 1);
        renderFeature(builder, multilinestring, style, 1);
        renderFeature(builder, polygon, style, 1);
        renderFeature(builder, multipolygon, style, 1);
        renderFeature(builder, geometrycollection, style, 1);
        scaleTransform(transform, 0.1, 0.1);
        execute(builder, 1, true);
        assert.strictEqual(calls.length, 9);
        assert.strictEqual(calls[0].geometry, point.getGeometry());
        assert.strictEqual(calls[0].feature, point);
        assert.strictEqual(calls[0].context, context);
        assert.strictEqual(calls[0].pixelRatio, 1);
        assert.strictEqual(calls[0].rotation, 0);
        assert.strictEqual(calls[0].resolution, 1);
        assert.deepEqual(calls[0].coords, [4.5, 9]);
        assert.strictEqual(calls[1].feature, multipoint);
        assert.deepEqual(calls[1].coords[0], [4.5, 9]);
        assert.strictEqual(calls[2].feature, linestring);
        assert.deepEqual(calls[2].coords[0], [4.5, 9]);
        assert.strictEqual(calls[3].feature, multilinestring);
        assert.deepEqual(calls[3].coords[0][0], [4.5, 9]);
        assert.strictEqual(calls[4].feature, polygon);
        assert.deepEqual(calls[4].coords[0][0], [-9, -4.5]);
        assert.strictEqual(calls[5].feature, multipolygon);
        assert.deepEqual(calls[5].coords[0][0][0], [-9, -4.5]);
        assert.strictEqual(calls[6].feature, geometrycollection);
        assert.deepEqual(calls[6].geometry.getCoordinates(), [45, 90]);
        assert.deepEqual(calls[7].geometry.getCoordinates()[0], [45, 90]);
        assert.deepEqual(calls[8].geometry.getCoordinates()[0][0], [-90, -45]);
      });
    });
  });
});

describe('ol.render.canvas.Builder', function () {
  describe('constructor', function () {
    it('creates a new replay batch', function () {
      const tolerance = 10;
      const extent = [-180, -90, 180, 90];
      const replay = new CanvasBuilder(tolerance, extent, 1, 1, true);
      assert.instanceOf(replay, CanvasBuilder);
    });
  });

  describe('#appendFlatLineCoordinates()', function () {
    let replay;
    beforeEach(function () {
      replay = new CanvasBuilder(1, [-180, -90, 180, 90], 1, 1, true);
    });

    it('appends coordinates that are within the max extent', function () {
      const flat = [-110, 45, 110, 45, 110, -45, -110, -45];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('appends polygon coordinates that are within the max extent', function () {
      const flat = [-110, 45, 110, 45, 110, -45, -110, -45, -110, 45];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('appends polygon coordinates that are within the max extent (skipping first)', function () {
      const flat = [-110, 45, 110, 45, 110, -45, -110, -45, -110, 45];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(
        replay.coordinates,
        [110, 45, 110, -45, -110, -45, -110, 45],
      );
    });

    it('works with a single coordinate (inside)', function () {
      const flat = [-110, 45];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('always appends first point (even if outside)', function () {
      // this could be changed, but to make the code simpler for properly
      // closing rings, we always add the first point
      const flat = [-110, 145];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('always appends first polygon vertex (even if outside)', function () {
      // this could be changed, but to make the code simpler for properly
      // closing rings, we always add the first point
      const flat = [-110, 145, -110, 145];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('skips first polygon vertex upon request (also when outside)', function () {
      const flat = [-110, 145, -110, 145];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(replay.coordinates, [-110, 145]);
    });

    it('appends points when segments cross (top to bottom)', function () {
      // this means we get a few extra points when coordinates are not
      // part of a linestring or ring, but only a few extra
      const flat = [0, 200, 0, -200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('appends points when segments cross (top to inside)', function () {
      const flat = [0, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('always appends the first segment (even when outside)', function () {
      // this could be changed, but to make the code simpler for properly
      // closing rings, we always add the first segment
      const flat = [-10, 200, 10, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('always appends the first polygon segment (even when outside)', function () {
      // this could be changed, but to make the code simpler for properly
      // closing rings, we always add the first segment
      const flat = [-10, 200, 10, 200, -10, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('skips first polygon segment upon request (also when outside)', function () {
      const flat = [-10, 200, 10, 200, -10, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(replay.coordinates, [10, 200, -10, 200]);
    });

    it('eliminates segments outside (and not changing rel)', function () {
      const flat = [0, 0, 0, 200, 5, 200, 10, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, [0, 0, 0, 200]);
    });

    it('eliminates polygon segments outside (and not changing rel)', function () {
      const flat = [0, 0, 0, 200, 5, 200, 10, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, [0, 0, 0, 200, 10, 200, 0, 0]);
    });

    it('eliminates polygon segments outside (skipping first and not changing rel)', function () {
      const flat = [0, 0, 0, 10, 0, 200, 5, 200, 10, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(replay.coordinates, [0, 10, 0, 200, 10, 200, 0, 0]);
    });

    it('eliminates segments outside (and not changing rel)', function () {
      const flat = [0, 0, 0, 200, 10, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, [0, 0, 0, 200]);
    });

    it('includes polygon segments outside (and not changing rel) when on last segment', function () {
      const flat = [0, 0, 0, 200, 10, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('includes polygon segments outside (skipping first and not changing rel) when on last segment', function () {
      const flat = [0, 0, 0, 200, 10, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(replay.coordinates, [0, 200, 10, 200, 0, 0]);
    });

    it('includes outside segments that change relationship', function () {
      const flat = [0, 0, 0, 200, 200, 200, 250, 200];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, false, false);
      assert.deepEqual(replay.coordinates, [0, 0, 0, 200, 200, 200]);
    });

    it('includes outside polygon segments that change relationship when on last segment', function () {
      const flat = [0, 0, 0, 200, 200, 200, 250, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, false);
      assert.deepEqual(replay.coordinates, flat);
    });

    it('includes outside polygon segments that change relationship when on last segment (when skipping first)', function () {
      const flat = [0, 0, 0, 200, 200, 200, 250, 200, 0, 0];
      replay.appendFlatLineCoordinates(flat, 0, flat.length, 2, true, true);
      assert.deepEqual(replay.coordinates, [0, 200, 200, 200, 250, 200, 0, 0]);
    });
  });
});

describe('ol.render.canvas.LineStringBuilder', function () {
  describe('#getBufferedMaxExtent()', function () {
    it('buffers the max extent to accommodate stroke width', function () {
      const tolerance = 1;
      const extent = [-180, -90, 180, 90];
      const resolution = 10;
      const replay = new CanvasLineStringBuilder(tolerance, extent, resolution);
      const stroke = new Stroke({
        width: 2,
      });
      replay.setFillStrokeStyle(null, stroke);
      const buffered = replay.getBufferedMaxExtent();
      assert.deepEqual(buffered, [-195, -105, 195, 105]);
    });
  });

  describe('line runs outside the max extent', function () {
    let replay;

    beforeEach(function () {
      // buffered max extent with a 1 pixel stroke: [-181, -91, 181, 91]
      replay = new CanvasLineStringBuilder(1, [-180, -90, 180, 90], 1, 1);
      replay.setFillStrokeStyle(null, new Stroke({color: 'black', width: 1}));
    });

    /**
     * @param {Array<*>} instructions Instructions.
     * @return {Array<Array<*>>} Move to line to instructions.
     */
    function moveToLineTos(instructions) {
      return instructions.filter(
        (instruction) => instruction[0] === CanvasInstruction.MOVE_TO_LINE_TO,
      );
    }

    /**
     * @param {Array<*>} instructions Instructions.
     * @param {number} type Instruction type.
     * @return {number} Number of instructions of that type.
     */
    function count(instructions, type) {
      return instructions.filter((instruction) => instruction[0] === type)
        .length;
    }

    /**
     * @param {Array<number>} flat Flat coordinates of the outside run.
     */
    function assertSkipped(flat) {
      replay.drawLineString(new LineString([0, 0, 10, 10], 'XY'), null);
      const coordinates = replay.coordinates.slice();
      replay.drawLineString(new LineString(flat, 'XY'), null);
      assert.deepEqual(replay.coordinates, coordinates);
      assert.lengthOf(moveToLineTos(replay.instructions), 1);
      assert.lengthOf(moveToLineTos(replay.hitDetectionInstructions), 1);
    }

    /**
     * @param {Array<number>} flat Flat coordinates of the kept run.
     */
    function assertKept(flat) {
      replay.drawLineString(new LineString(flat, 'XY'), null);
      assert.deepEqual(replay.coordinates, flat);
      assert.lengthOf(moveToLineTos(replay.instructions), 1);
      assert.lengthOf(moveToLineTos(replay.hitDetectionInstructions), 1);
    }

    for (const [name, flat] of [
      ['left of the extent', [-300, 0, -200, 10, -250, 50]],
      ['right of the extent', [300, 0, 200, 10, 250, 50]],
      ['above the extent', [0, 100, 100, 150, -100, 120]],
      ['below the extent', [0, -100, 100, -150, -100, -120]],
      ['in a corner zone', [-300, 200, -250, 300, -200, 100]],
      // LEFT -> LEFT|ABOVE -> LEFT
      ['that changes zone on the same side', [-300, 0, -300, 200, -250, 50]],
    ]) {
      it(`skips a run ${name}`, function () {
        assertSkipped(flat);
      });
    }

    for (const [name, flat] of [
      ['that crosses the extent', [-300, 0, 300, 0]],
      ['that cuts a corner with all points outside', [-200, 0, 0, 200]],
      ['outside the extent with a single point', [-300, 0]],
    ]) {
      it(`keeps a run ${name}`, function () {
        assertKept(flat);
      });
    }

    it('only skips the outside parts of a multilinestring', function () {
      const geometry = new MultiLineString(
        [
          [
            [-300, 0],
            [-200, 10],
          ],
          [
            [0, 0],
            [10, 10],
          ],
          [
            [300, 0],
            [200, 10],
          ],
        ],
        'XY',
      );
      replay.drawMultiLineString(geometry, null);
      assert.deepEqual(replay.coordinates, [0, 0, 10, 10]);
      for (const instructions of [
        replay.instructions,
        replay.hitDetectionInstructions,
      ]) {
        const moves = moveToLineTos(instructions);
        assert.lengthOf(moves, 1);
        assert.strictEqual(moves[0][1], 0);
        assert.strictEqual(moves[0][2], 4);
        assert.strictEqual(
          count(instructions, CanvasInstruction.BEGIN_GEOMETRY),
          1,
        );
        assert.strictEqual(
          count(instructions, CanvasInstruction.END_GEOMETRY),
          1,
        );
      }
    });

    it('keeps outside runs with a stroke offset', function () {
      replay.setFillStrokeStyle(
        null,
        new Stroke({color: 'black', width: 1, offset: 2}),
      );
      assertKept([-300, 0, -200, 10]);
    });

    it('buffers by a line width increased after a first draw', function () {
      replay.drawLineString(new LineString([0, 0, 10, 10], 'XY'), null);
      const flat = [-220, 0, -210, 10];
      replay.drawLineString(new LineString(flat, 'XY'), null);
      assert.lengthOf(moveToLineTos(replay.instructions), 1);
      // buffered max extent: [-230.5, -140.5, 230.5, 140.5]
      replay.setFillStrokeStyle(null, new Stroke({color: 'black', width: 100}));
      replay.drawLineString(new LineString(flat, 'XY'), null);
      assert.deepEqual(replay.coordinates, [0, 0, 10, 10, ...flat]);
      assert.lengthOf(moveToLineTos(replay.instructions), 2);
    });

    it('keeps polygon rings outside the extent', function () {
      const polygonReplay = new CanvasPolygonBuilder(
        1,
        [-180, -90, 180, 90],
        1,
        1,
      );
      polygonReplay.setFillStrokeStyle(
        new Fill({color: 'black'}),
        new Stroke({color: 'black', width: 1}),
      );
      const flat = [-300, 0, -200, 0, -200, 10, -300, 0];
      polygonReplay.drawPolygon(new Polygon(flat, 'XY', [8]), null);
      assert.deepEqual(polygonReplay.coordinates, [-300, 0, -200, 10, -300, 0]);
      assert.lengthOf(moveToLineTos(polygonReplay.instructions), 1);
      assert.lengthOf(moveToLineTos(polygonReplay.hitDetectionInstructions), 1);
    });

    it('hit detects the inside part of a multilinestring', function () {
      const builderGroup = new BuilderGroup(1, [-180, -90, 180, 90], 1, 1);
      const feature = new Feature(
        new MultiLineString([
          [
            [-300, 0],
            [-200, 0],
          ],
          [
            [-10, 0],
            [10, 0],
          ],
        ]),
      );
      renderFeature(
        builderGroup,
        feature,
        new Style({stroke: new Stroke({color: 'black', width: 2})}),
        1,
      );
      const executorGroup = new ExecutorGroup(
        [-180, -90, 180, 90],
        1,
        1,
        false,
        builderGroup.finish(),
      );
      const hits = [];
      executorGroup.forEachFeatureAtCoordinate([0, 0], 1, 0, 1, (f) => {
        hits.push(f);
      });
      assert.deepEqual(hits, [feature]);
    });
  });
});

describe('ol.render.canvas.PolygonBuilder', function () {
  let replay;

  beforeEach(function () {
    const tolerance = 1;
    const extent = [-180, -90, 180, 90];
    const resolution = 10;
    replay = new CanvasPolygonBuilder(tolerance, extent, resolution);
  });

  describe('#drawFlatCoordinatess_()', function () {
    it('returns correct offset', function () {
      const coords = [1, 2, 3, 4, 5, 6, 1, 2, 1, 2, 3, 4, 5, 6, 1, 2];
      const ends = [7, 14];
      const stroke = new Stroke({
        width: 5,
      });
      replay.setFillStrokeStyle(null, stroke);
      let offset = replay.drawFlatCoordinatess_(coords, 0, ends, 2);
      assert.strictEqual(offset, 14);
      replay.setFillStrokeStyle(null, null);
      offset = replay.drawFlatCoordinatess_(coords, 0, ends, 2);
      assert.strictEqual(offset, 14);
    });
  });

  describe('#getBufferedMaxExtent()', function () {
    it('buffers the max extent to accommodate stroke width', function () {
      const stroke = new Stroke({
        width: 5,
      });
      replay.setFillStrokeStyle(null, stroke);
      const buffered = replay.getBufferedMaxExtent();
      assert.deepEqual(buffered, [-210, -120, 210, 120]);
    });
  });
});
