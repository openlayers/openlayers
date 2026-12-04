import {assert} from 'chai';
import Map from '../../../../../../src/ol/Map.js';
import TileQueue from '../../../../../../src/ol/TileQueue.js';
import TileState from '../../../../../../src/ol/TileState.js';
import VectorRenderTile from '../../../../../../src/ol/VectorRenderTile.js';
import VectorTile from '../../../../../../src/ol/VectorTile.js';
import View from '../../../../../../src/ol/View.js';
import {VOID} from '../../../../../../src/ol/functions.js';
import Polygon from '../../../../../../src/ol/geom/Polygon.js';
import VectorTileLayer from '../../../../../../src/ol/layer/VectorTile.js';
import Projection from '../../../../../../src/ol/proj/Projection.js';
import RenderFeature from '../../../../../../src/ol/render/Feature.js';
import {ShaderBuilder} from '../../../../../../src/ol/render/webgl/ShaderBuilder.js';
import VectorStyleRenderer from '../../../../../../src/ol/render/webgl/VectorStyleRenderer.js';
import {createPostProcessDefinition} from '../../../../../../src/ol/render/webgl/textUtil.js';
import WebGLVectorTileLayerRenderer, {
  Attributes,
  Uniforms,
} from '../../../../../../src/ol/renderer/webgl/VectorTileLayer.js';
import VectorTileSource from '../../../../../../src/ol/source/VectorTile.js';
import {createXYZ} from '../../../../../../src/ol/tilegrid.js';
import {create} from '../../../../../../src/ol/transform.js';
import WebGLHelper from '../../../../../../src/ol/webgl/Helper.js';
import WebGLRenderTarget from '../../../../../../src/ol/webgl/RenderTarget.js';
import TileGeometry from '../../../../../../src/ol/webgl/TileGeometry.js';
import {assertArrayLikeEqual} from '../../../../../util/equal.js';

const SAMPLE_STYLE = {
  'fill-color': ['get', 'color'],
  'stroke-width': 2,
  'circle-radius': ['get', 'size'],
};

const SAMPLE_RULES = [
  {
    style: {
      'circle-radius': 4,
      'fill-color': ['get', 'color'],
      'stroke-width': 2,
    },
  },
  {
    filter: ['>', ['zoom'], 10],
    style: {
      'circle-radius': 3,
      'fill-color': 'white',
      'stroke-width': 2,
    },
  },
];

const SAMPLE_SHADERS = () => ({
  builder: new ShaderBuilder()
    .setFillColorExpression('vec4(1.0)')
    .setStrokeColorExpression('vec4(1.0)')
    .setSymbolColorExpression('vec4(1.0)')
    .setFragmentDiscardExpression('u_zoom > 10.0'),
  attributes: {
    attr1: {
      callback: () => 456,
    },
  },
  uniforms: {
    custom: () => 123,
  },
});

describe('ol/renderer/webgl/VectorTileLayer', function () {
  /** @type {import("../../../../../../src/ol/renderer/webgl/VectorTileLayer.js").default} */
  let renderer;
  /** @type {VectorTileLayer} */
  let vectorTileLayer;
  /** @type {import('../../../../../../src/ol/Map.js').FrameState} */
  let frameState;
  /** @type {Map} */
  let map;

  beforeEach(function () {
    const proj = new Projection({
      code: 'custom',
      units: 'pixels',
      extent: [-128, -128, 128, 128],
    });
    vectorTileLayer = new VectorTileLayer({
      source: new VectorTileSource({
        projection: proj,
        tileGrid: createXYZ({
          tileSize: [256, 256],
          maxZoom: 5,
          extent: [-128, -128, 128, 128],
        }),
        tileUrlFunction: (tileCoord) => tileCoord.join('/'),
        tileLoadFunction: (tile) => {
          const polygon = new Polygon([
            [
              [0, 0],
              [0, 10],
              [10, 10],
              [10, 0],
              [0, 0],
            ],
          ]);
          tile.setFeatures([
            new RenderFeature('Point', [0, 16], [], 2, {}, 1),
            new RenderFeature(
              'LineString',
              [0, 5, 4, 12],
              [],
              2,
              {
                color: 'red',
              },
              2,
            ),
            new RenderFeature(
              'Polygon',
              polygon.getOrientedFlatCoordinates(),
              polygon.getEnds(),
              2,
              {},
              3,
            ),
          ]);
        },
      }),
    });
    renderer = new WebGLVectorTileLayerRenderer(vectorTileLayer, {
      style: SAMPLE_RULES,
    });

    frameState = {
      layerStatesArray: [vectorTileLayer.getLayerState()],
      layerIndex: 0,
      extent: [-31, 1, 31, 31],
      pixelRatio: 2,
      pixelToCoordinateTransform: create(),
      postRenderFunctions: [],
      time: Date.now(),
      viewHints: [],
      viewState: {
        center: [0, 16],
        resolution: 0.25, // tiles at that resolution cover a 64x64 area
        rotation: 0,
        projection: proj,
      },
      size: [200, 100],
      usedTiles: {},
      wantedTiles: {},
      tileQueue: new TileQueue(VOID, VOID),
      renderTargets: {},
    };

    map = new Map({
      view: new View(),
    });
    vectorTileLayer.set('map', map, true);
  });

  afterEach(function () {
    vectorTileLayer.dispose();
    renderer.dispose();
    map.dispose();
  });

  it('creates a new instance', function () {
    assert.instanceOf(renderer, WebGLVectorTileLayerRenderer);
  });

  it('do not create renderer initially', function () {
    assert.deepEqual(renderer.styleRenderer_, null);
  });

  it('does include the post processing step for text rendering', () => {
    assert.deepEqual(renderer.postProcesses_, []);
  });

  describe('#afterHelperCreated', () => {
    beforeEach(() => {
      renderer.helper = new WebGLHelper();
      renderer.afterHelperCreated(frameState);
    });
    afterEach(() => {
      renderer.helper.dispose();
    });

    it('creates renderer', () => {
      assert.instanceOf(renderer.styleRenderer_, VectorStyleRenderer);
    });
    it('passes the shaders to renderer', () => {
      const firstBuilder = renderer.styleRenderer_.styleShaders[0].builder;
      const secondBuilder = renderer.styleRenderer_.styleShaders[1].builder;
      assert.strictEqual(firstBuilder.getFillColorExpression(), 'a_prop_color');
      assert.strictEqual(
        secondBuilder.getFillColorExpression(),
        'vec4(1.0, 1.0, 1.0, 1.0)',
      );
    });
    it('adds a discard expression and uniforms to the styles', () => {
      const firstBuilder = renderer.styleRenderer_.styleShaders[0].builder;
      const secondBuilder = renderer.styleRenderer_.styleShaders[1].builder;
      assert.deepEqual(firstBuilder.uniforms_, [
        {name: 'u_depthMask', type: 'sampler2D'},
        {name: 'u_tileZoomLevel', type: 'float'},
      ]);
      assert.strictEqual(
        firstBuilder.getFragmentDiscardExpression(),
        'texture2D(u_depthMask, gl_FragCoord.xy / u_pixelRatio / u_viewportSizePx).r * 50. > u_tileZoomLevel + 0.5',
      );
      assert.deepEqual(secondBuilder.uniforms_, [
        {name: 'u_depthMask', type: 'sampler2D'},
        {name: 'u_tileZoomLevel', type: 'float'},
      ]);
      assert.strictEqual(
        secondBuilder.getFragmentDiscardExpression(),
        'texture2D(u_depthMask, gl_FragCoord.xy / u_pixelRatio / u_viewportSizePx).r * 50. > u_tileZoomLevel + 0.5',
      );
    });
    it('instantiates the tile mask target, indices, attributes and program', () => {
      assert.instanceOf(renderer.tileMaskTarget_, WebGLRenderTarget);
      assertArrayLikeEqual(
        renderer.tileMaskIndices_.getArray(),
        [0, 1, 3, 1, 2, 3],
      );
      assert.strictEqual(
        renderer.tileMaskAttributes_[0].name,
        Attributes.POSITION,
      );
      assert.instanceOf(renderer.tileMaskProgram_, WebGLProgram);
    });
  });

  describe('#disposeInternal', () => {
    it('deletes its tile mask program', () => {
      renderer.helper = new WebGLHelper();
      renderer.afterHelperCreated(frameState);
      const program = renderer.tileMaskProgram_;
      const deleteProgram = vi.spyOn(renderer.helper, 'deleteProgram');
      renderer.dispose();
      assert.include(
        deleteProgram.mock.calls.map((call) => call[0]),
        program,
      );
    });
  });

  describe('#reset', () => {
    it('disposes the previous renderer and deletes the tile mask program', () => {
      renderer.prepareFrame(frameState);
      const dispose = vi.spyOn(renderer.styleRenderer_, 'dispose');
      const program = renderer.tileMaskProgram_;
      const deleteProgram = vi.spyOn(renderer.helper, 'deleteProgram');
      renderer.reset({style: SAMPLE_STYLE});
      assert.strictEqual(dispose.mock.calls.length, 1);
      assert.include(
        deleteProgram.mock.calls.map((call) => call[0]),
        program,
      );
    });

    describe('use a single style', () => {
      beforeEach(() => {
        renderer.reset({
          style: SAMPLE_STYLE,
        });
        renderer.prepareFrame(frameState);
      });

      it('recreates renderer', () => {
        assert.instanceOf(renderer.styleRenderer_, VectorStyleRenderer);
      });
      it('passes the correct styles to renderer', () => {
        const builder = renderer.styleRenderer_.styleShaders[0].builder;
        assert.include(builder.getSymbolColorExpression(), 'a_prop_size');
      });
      it('does not include the post processing step for text rendering', () => {
        assert.deepEqual(renderer.postProcesses_, []);
      });
    });

    describe('use shaders', () => {
      beforeEach(() => {
        renderer.reset({
          style: SAMPLE_SHADERS(),
        });
        renderer.prepareFrame(frameState);
      });

      it('recreates renderer', () => {
        assert.instanceOf(renderer.styleRenderer_, VectorStyleRenderer);
      });
      it('passes the correct styles to renderer', () => {
        const builder = renderer.styleRenderer_.styleShaders[0].builder;
        assert.include(builder.getSymbolColorExpression(), 'vec4(1.0)');
      });
      it('adds the mask discard expression to the existing fragment discard', () => {
        const builder = renderer.styleRenderer_.styleShaders[0].builder;
        assert.strictEqual(
          builder.getFragmentDiscardExpression(),
          '(u_zoom > 10.0) || (texture2D(u_depthMask, gl_FragCoord.xy / u_pixelRatio / u_viewportSizePx).r * 50. > u_tileZoomLevel + 0.5)',
        );
      });
      it('does not include the post processing step for text rendering', () => {
        assert.deepEqual(renderer.postProcesses_, []);
      });
    });
  });

  describe('style with text & with post processes', () => {
    const POST_PROCESS = {
      hello: 'world',
    };
    let finalizeTextRenderStub;

    beforeEach(() => {
      renderer = new WebGLVectorTileLayerRenderer(vectorTileLayer, {
        style: [
          {
            style: {
              'circle-radius': 4,
              'text-value': 'hello world',
            },
          },
        ],
        postProcesses: [POST_PROCESS],
      });
      // this will initialize the style renderer
      renderer.prepareFrame(frameState);
      renderer.renderFrame(frameState);

      finalizeTextRenderStub = vi
        .spyOn(renderer.styleRenderer_, 'finalizeTextRender')
        .mockReturnValue(Promise.resolve());
    });

    it('does include the post processing step for text rendering', () => {
      const mockPostProcess = createPostProcessDefinition(
        () => null,
        () => null,
      );
      assert.strictEqual(renderer.postProcesses_.length, 2);
      assert.deepEqual(
        renderer.postProcesses_[0].fragmentShader,
        mockPostProcess.fragmentShader,
      );
      assert.deepEqual(
        renderer.postProcesses_[0].vertexShader,
        mockPostProcess.vertexShader,
      );
      assert.deepEqual(renderer.postProcesses_[1], POST_PROCESS);
    });

    describe('when a style without text is set later on', () => {
      beforeEach(() => {
        renderer.reset({
          style: SAMPLE_RULES,
        });
      });

      it('does not include the text post processing step', () => {
        assert.deepEqual(renderer.postProcesses_, [POST_PROCESS]);
      });
    });

    describe('#renderFrame', () => {
      beforeEach(async () => {
        renderer.renderFrame(frameState);
      });
      it('calls styleRenderer.finalizeTextRender once', () => {
        assert.strictEqual(
          renderer.styleRenderer_.finalizeTextRender.mock.calls.length,
          1,
        );
      });
    });

    describe('text overlay rerender', () => {
      let finalizeTextRenderResolver;

      beforeEach(() => {
        finalizeTextRenderStub.mockReturnValue(
          new Promise((resolve) => {
            finalizeTextRenderResolver = resolve;
          }),
        );
        vi.spyOn(vectorTileLayer, 'changed');
      });

      it('calls layer.changed() after the text overlay is ready to be rendered', async () => {
        vectorTileLayer.revision_++; // increasing the revision so a new text overlay is drawn
        renderer.renderFrame(frameState);
        finalizeTextRenderResolver();
        await new Promise((resolve) => setTimeout(resolve)); // awaiting next tick
        assert.strictEqual(vectorTileLayer.changed.mock.calls.length, 1);

        // no update to the layer in the meantime: layer.changed() should not be called again
        renderer.renderFrame(frameState);
        finalizeTextRenderResolver();
        await new Promise((resolve) => setTimeout(resolve));
        assert.strictEqual(vectorTileLayer.changed.mock.calls.length, 1);

        // after a layer update: layer.changed should be called once more
        vectorTileLayer.revision_++;
        renderer.renderFrame(frameState);
        finalizeTextRenderResolver();
        await new Promise((resolve) => setTimeout(resolve));
        assert.strictEqual(vectorTileLayer.changed.mock.calls.length, 2);
      });
    });
  });

  describe('#createTileRepresentation', () => {
    let tileRepresentation, sourceTile;
    beforeEach(() => {
      const grid = vectorTileLayer
        .getSource()
        .getTileGridForProjection(frameState.viewState.projection);
      sourceTile = new VectorTile([0, 0, 0], TileState.LOADING);
      sourceTile.features_ = [];
      tileRepresentation = renderer.createTileRepresentation({
        tile: new VectorRenderTile(
          [1, 2, 3],
          TileState.LOADING,
          [0, 0, 0],
          () => sourceTile,
          () => {},
        ),
        grid,
        helper: renderer.helper,
        gutter: 4,
      });
      vi.spyOn(vectorTileLayer, 'changed');
    });
    it('creates a TileGeometry instance', () => {
      assert.instanceOf(tileRepresentation, TileGeometry);
    });
    it('triggers a redraw of the layer when the tile representation is ready', () => {
      tileRepresentation.setReady();
      assert.strictEqual(vectorTileLayer.changed.mock.calls.length, 1);
    });
  });

  describe('#renderFrame', () => {
    beforeEach(async () => {
      // prepare renderer and enqueue tiles
      // note: we've set up the frame state to show two tiles only
      renderer.prepareFrame(frameState);
      renderer.renderFrame(frameState);
      frameState.tileQueue.loadMoreTiles(Infinity, Infinity);
      await vi.waitFor(() => {
        let ready = 0;
        renderer.tileRepresentationCache.forEach((rep) => {
          if (rep.ready) {
            ready++;
          }
        });
        assert.isAbove(ready, 0);
      });

      vi.spyOn(renderer.helper, 'setUniformFloatValue');
      vi.spyOn(renderer.helper, 'setUniformFloatVec4');
      vi.spyOn(renderer.helper, 'setUniformMatrixValue');
      vi.spyOn(renderer.helper, 'bindTexture');
      vi.spyOn(renderer.styleRenderer_, 'render');
      vi.spyOn(renderer.styleRenderer_, 'finalizeTextRender');

      // Snapshot reused matrix arguments so mock.calls keep the values from
      // each call (the same objects are mutated across calls).
      renderer.helper.setUniformMatrixValue = new Proxy(
        renderer.helper.setUniformMatrixValue,
        {
          apply(target, thisArg, [uniform, value]) {
            return Reflect.apply(target, thisArg, [uniform, [...value]]);
          },
        },
      );

      renderer.renderFrame(frameState);
    });
    it('sets the size of the tile mask target according to frame state', () => {
      assert.deepEqual(renderer.tileMaskTarget_.getSize(), [400, 200]);
    });
    it('sets TILE_ZOOM_LEVEL uniform three times for each tile and style renderer (main and hit detection passes), plus two times for tile masks', () => {
      const calls = renderer.helper.setUniformFloatValue.mock.calls.filter(
        (args) => args[0] === Uniforms.TILE_ZOOM_LEVEL,
      );
      assert.strictEqual(calls.length, 26);
      assertArrayLikeEqual(calls[0], [Uniforms.TILE_ZOOM_LEVEL, 2]);
      assertArrayLikeEqual(calls[1], [Uniforms.TILE_ZOOM_LEVEL, 2]);
      assertArrayLikeEqual(calls[2], [Uniforms.TILE_ZOOM_LEVEL, 2]);
      assertArrayLikeEqual(calls[8], [Uniforms.TILE_ZOOM_LEVEL, 2]);
    });
    it('sets GLOBAL_ALPHA uniform three times for each tile and style renderer (main and hit detection passes), plus two times for tile masks', () => {
      const calls = renderer.helper.setUniformFloatValue.mock.calls.filter(
        (args) => args[0] === Uniforms.GLOBAL_ALPHA,
      );
      assert.strictEqual(calls.length, 26);
      assertArrayLikeEqual(calls[0], [Uniforms.GLOBAL_ALPHA, 1]);
      assertArrayLikeEqual(calls[1], [Uniforms.GLOBAL_ALPHA, 1]);
      assertArrayLikeEqual(calls[2], [Uniforms.GLOBAL_ALPHA, 1]);
      assertArrayLikeEqual(calls[8], [Uniforms.GLOBAL_ALPHA, 1]);
    });
    it('sets RENDER_EXTENT uniform three times for each tile and style renderer (main and hit detection passes), plus two times for tile masks', () => {
      const calls = renderer.helper.setUniformFloatVec4.mock.calls.filter(
        (args) => args[0] === Uniforms.RENDER_EXTENT,
      );
      assert.strictEqual(calls.length, 26);
      assertArrayLikeEqual(calls[0], [Uniforms.RENDER_EXTENT, [0, 0, 64, 64]]);
      assertArrayLikeEqual(calls[1], [Uniforms.RENDER_EXTENT, [0, 0, 64, 64]]);
      assertArrayLikeEqual(calls[2], [Uniforms.RENDER_EXTENT, [0, 0, 64, 64]]);
      assertArrayLikeEqual(calls[8], [Uniforms.RENDER_EXTENT, [0, 0, 64, 64]]);
    });
    it('sets PROJECTION matrix uniform three times for each tile and style renderer (main and hit detection passes), plus one time per tiles for their mask', () => {
      const calls = renderer.helper.setUniformMatrixValue.mock.calls.filter(
        (args) => args[0] === Uniforms.PROJECTION_MATRIX,
      );
      assert.strictEqual(calls.length, 26);
      assertArrayLikeEqual(calls[0], [
        Uniforms.PROJECTION_MATRIX,
        // 0.04   0     0     0      combination of:
        // 0      0.08  0     0        translate( 0 , -16 )  ->  subtract view center
        // 0      0     1     0        translate( -64 , 0 )  ->  add tile origin
        // -2.56 -1.28  0     1        scale( 2 / ( 0.25 * 200px ) , 2 / ( 0.25 * 100px ) )  ->  divide by resolution and viewport size
        [0.04, 0, 0, 0, 0, 0.08, 0, 0, 0, 0, 1, 0, -2.56, -1.28, 0, 1],
      ]);
      assertArrayLikeEqual(calls[2], [
        Uniforms.PROJECTION_MATRIX,
        // 0.04   0     0     0      combination of:
        // 0      0.08  0     0        translate( 0 , -16 )  ->  subtract view center
        // 0      0     1     0        translate( -64 , 0 )  ->  add tile origin
        // -2.56 -1.28  0     1        scale( 2 / ( 0.25 * 200px ) , 2 / ( 0.25 * 100px ) )  ->  divide by resolution and viewport size
        [0.04, 0, 0, 0, 0, 0.08, 0, 0, 0, 0, 1, 0, -2.56, -1.28, 0, 1],
      ]);
      assertArrayLikeEqual(calls[8], [
        Uniforms.PROJECTION_MATRIX,
        // 0.04   0     0     0      combination of:
        // 0      0.08  0     0        translate( 0 , -16 )  ->  subtract view center
        // 0      0     1     0        translate( 0 , 0 )  ->  add tile origin
        // 0     -1.28  0     1        scale( 2 / ( 0.25 * 200px ) , 2 / ( 0.25 * 100px ) )  ->  divide by resolution and viewport size
        [0.04, 0, 0, 0, 0, 0.08, 0, 0, 0, 0, 1, 0, 0, -1.28, 0, 1],
      ]);
    });
    it('sets INVERT_PROJECTION_MATRIX matrix uniform three times for each tile and style renderer (main and hit detection passes), plus one time per tiles for their mask', () => {
      const calls = renderer.helper.setUniformMatrixValue.mock.calls.filter(
        (args) => args[0] === Uniforms.INVERT_PROJECTION_MATRIX,
      );
      assert.strictEqual(calls.length, 26);
      assertArrayLikeEqual(calls[0], [
        Uniforms.INVERT_PROJECTION_MATRIX,
        // 25     0     0     0      combination of:
        // 0      12.5  0     0      * scale( 0.25 * 200px / 2 , 0.25 * 100px / 2 )  ->  view resolution and viewport size
        // 0      0     1     0      * translate( 64 , 0 )  ->  subtract add tile origin
        // 64     16    0     1      * translate( 0 , 16 )  ->  add view center
        [25, 0, 0, 0, 0, 12.5, 0, 0, 0, 0, 1, 0, 64, 16, 0, 1],
      ]);
      assertArrayLikeEqual(calls[2], [
        Uniforms.INVERT_PROJECTION_MATRIX,
        [25, 0, 0, 0, 0, 12.5, 0, 0, 0, 0, 1, 0, 64, 16, 0, 1],
      ]);
      assertArrayLikeEqual(calls[8], [
        Uniforms.INVERT_PROJECTION_MATRIX,
        [25, 0, 0, 0, 0, 12.5, 0, 0, 0, 0, 1, 0, 0, 16, 0, 1],
      ]);
    });
    it('bind TILE_MASK_TEXTURE uniform three times for each tile and style renderer (main and hit detection passes), plus one time before rendering tile masks', () => {
      const calls = renderer.helper.bindTexture.mock.calls;
      assert.strictEqual(calls.length, 25);
      assertArrayLikeEqual(calls[0], [
        renderer.tileMaskTarget_.getTexture(),
        0,
        Uniforms.TILE_MASK_TEXTURE,
      ]);
    });
    it('calls render for each tile on each renderer, for the main and the hit detection passes', () => {
      assert.strictEqual(renderer.styleRenderer_.render.mock.calls.length, 4);
    });
    it('does not call styleRenderer.finalizeTextRender (no text style)', () => {
      assert.strictEqual(
        renderer.styleRenderer_.finalizeTextRender.mock.calls.length,
        0,
      );
    });
  });
  describe('hit detection', () => {
    describe('#afterHelperCreated', () => {
      it('creates a hit detection render target', () => {
        renderer.prepareFrame(frameState);
        assert.instanceOf(renderer.hitRenderTarget_, WebGLRenderTarget);
      });
      it('does not create a hit detection render target if hit detection is disabled', () => {
        renderer.dispose();
        renderer = new WebGLVectorTileLayerRenderer(vectorTileLayer, {
          style: SAMPLE_RULES,
          disableHitDetection: true,
        });
        renderer.prepareFrame(frameState);
        assert.isNull(renderer.hitRenderTarget_);
      });
    });

    describe('#createTileRepresentation', () => {
      it('shares the hit detection refs pool with all tiles', () => {
        renderer.prepareFrame(frameState);
        const tileRep1 = renderer.createTileRepresentation({
          tile: new VectorRenderTile(
            [0, 0, 0],
            TileState.IDLE,
            [0, 0, 0],
            () => [],
            () => {},
          ),
          grid: vectorTileLayer.getSource().getTileGrid(),
          helper: renderer.helper,
          gutter: 0,
        });
        const tileRep2 = renderer.createTileRepresentation({
          tile: new VectorRenderTile(
            [0, 1, 0],
            TileState.IDLE,
            [0, 1, 0],
            () => [],
            () => {},
          ),
          grid: vectorTileLayer.getSource().getTileGrid(),
          helper: renderer.helper,
          gutter: 0,
        });
        assert.strictEqual(tileRep1.batch_.refs_, renderer.hitDetectionRefs_);
        assert.strictEqual(tileRep2.batch_.refs_, renderer.hitDetectionRefs_);
      });
    });

    describe('#renderFrame', () => {
      beforeEach(async () => {
        renderer.prepareFrame(frameState);
        renderer.renderFrame(frameState);
        frameState.tileQueue.loadMoreTiles(Infinity, Infinity);
        await vi.waitFor(() => {
          let ready = 0;
          renderer.tileRepresentationCache.forEach((rep) => {
            if (rep.ready) {
              ready++;
            }
          });
          assert.strictEqual(ready, 2);
        });
        vi.spyOn(renderer.helper, 'prepareDrawToRenderTarget');
        vi.spyOn(renderer.helper, 'applyHitDetectionUniform');
        vi.spyOn(renderer.hitRenderTarget_, 'clearCachedData');
        renderer.renderFrame(frameState);
      });
      it('assigns unique hit detection refs to the features of all tiles', () => {
        const refToFeature = renderer.hitDetectionRefs_.refToFeature;
        // 3 features per tile, 2 tiles
        assert.strictEqual(refToFeature.size, 6);
        assert.deepEqual(
          [...refToFeature.keys()].sort((a, b) => a - b),
          [1, 2, 3, 4, 5, 6],
        );
        assert.strictEqual(new Set(refToFeature.values()).size, 6);
      });
      it('renders to the hit detection render target with depth enabled and the hit detection uniform on', () => {
        const calls =
          renderer.helper.prepareDrawToRenderTarget.mock.calls.filter(
            (args) => args[1] === renderer.hitRenderTarget_,
          );
        assert.lengthOf(calls, 1);
        assert.isTrue(calls[0][3]);
        // 2 tiles * 2 style shaders * 3 render passes
        const uniformCalls =
          renderer.helper.applyHitDetectionUniform.mock.calls.filter(
            (args) => args[0] === true,
          );
        assert.lengthOf(uniformCalls, 12);
      });
      it('sizes the hit detection render target to half the frame state size', () => {
        assert.deepEqual(renderer.hitRenderTarget_.getSize(), [100, 50]);
      });
      it('invalidates the cached hit detection data and clears the list of tiles', () => {
        assert.strictEqual(
          renderer.hitRenderTarget_.clearCachedData.mock.calls.length,
          1,
        );
        assert.lengthOf(renderer.hitDetectionTiles_, 0);
      });
    });

    describe('#forEachFeatureAtCoordinate', () => {
      beforeEach(async () => {
        renderer.prepareFrame(frameState);
        renderer.renderFrame(frameState);
        frameState.tileQueue.loadMoreTiles(Infinity, Infinity);
        await vi.waitFor(() => {
          let ready = 0;
          renderer.tileRepresentationCache.forEach((rep) => {
            if (rep.ready) {
              ready++;
            }
          });
          assert.strictEqual(ready, 2);
        });
        renderer.renderFrame(frameState);
        frameState.coordinateToPixelTransform = create();
      });
      it('throws if hit detection is disabled', () => {
        renderer.dispose();
        renderer = new WebGLVectorTileLayerRenderer(vectorTileLayer, {
          style: SAMPLE_RULES,
          disableHitDetection: true,
        });
        assert.throws(() => {
          renderer.forEachFeatureAtCoordinate(
            [0, 0],
            frameState,
            0,
            () => {},
            [],
          );
        });
      });
      it('resolves the feature from the color read in the hit detection render target', () => {
        const ref = 5;
        const expected = renderer.hitDetectionRefs_.refToFeature.get(ref);
        assert.instanceOf(expected, RenderFeature);
        vi.spyOn(renderer.hitRenderTarget_, 'readPixel').mockReturnValue(
          new Uint8Array([0, 0, 0, ref]),
        );
        const callback = vi.fn(() => 'result');
        const result = renderer.forEachFeatureAtCoordinate(
          [10, 20],
          frameState,
          0,
          callback,
          [],
        );
        assert.strictEqual(result, 'result');
        assert.strictEqual(callback.mock.calls.length, 1);
        assert.strictEqual(callback.mock.calls[0][0], expected);
        assert.strictEqual(callback.mock.calls[0][1], vectorTileLayer);
        // pixel coordinates are halved to match the hit detection render target size
        assert.deepEqual(
          renderer.hitRenderTarget_.readPixel.mock.calls[0],
          [5, 10],
        );
      });
      it('does not call the callback if no feature was hit', () => {
        vi.spyOn(renderer.hitRenderTarget_, 'readPixel').mockReturnValue(
          new Uint8Array([0, 0, 0, 0]),
        );
        const callback = vi.fn();
        const result = renderer.forEachFeatureAtCoordinate(
          [10, 20],
          frameState,
          0,
          callback,
          [],
        );
        assert.isUndefined(result);
        assert.strictEqual(callback.mock.calls.length, 0);
      });
    });

    describe('tile disposal', () => {
      it('releases the hit detection refs of disposed tiles', async () => {
        renderer.prepareFrame(frameState);
        renderer.renderFrame(frameState);
        frameState.tileQueue.loadMoreTiles(Infinity, Infinity);
        await vi.waitFor(() => {
          let ready = 0;
          renderer.tileRepresentationCache.forEach((rep) => {
            if (rep.ready) {
              ready++;
            }
          });
          assert.strictEqual(ready, 2);
        });
        assert.strictEqual(renderer.hitDetectionRefs_.refToFeature.size, 6);
        renderer.clearCache();
        assert.strictEqual(renderer.hitDetectionRefs_.refToFeature.size, 0);
        assert.lengthOf(renderer.hitDetectionRefs_.free, 6);
      });
    });
  });
});
