/**
 * @module ol/renderer/webgl/VectorTileLayer
 */
import {assert} from '../../asserts.js';
import EventType from '../../events/EventType.js';
import {colorDecodeId} from '../../render/webgl/encodeUtil.js';
import {createHitDetectionRefs} from '../../render/webgl/MixedGeometryBatch.js';
import {ShaderBuilder} from '../../render/webgl/ShaderBuilder.js';
import {
  createPostProcessDefinition,
  hasTextStyle,
  TextUniforms,
} from '../../render/webgl/textUtil.js';
import VectorStyleRenderer, {
  convertStyleToShaders,
  toFlatStyleLike,
} from '../../render/webgl/VectorStyleRenderer.js';
import {
  apply as applyTransform,
  create as createTransform,
  makeInverse as makeInverseTransform,
  multiply as multiplyTransform,
  setFromArray as setFromTransform,
} from '../../transform.js';
import {fromTransform as mat4FromTransform} from '../../vec/mat4.js';
import {ELEMENT_ARRAY_BUFFER, STATIC_DRAW} from '../../webgl.js';
import WebGLArrayBuffer from '../../webgl/Buffer.js';
import {AttributeType} from '../../webgl/Helper.js';
import WebGLRenderTarget from '../../webgl/RenderTarget.js';
import TileGeometry from '../../webgl/TileGeometry.js';
import WebGLBaseTileLayerRenderer, {
  Uniforms as BaseUniforms,
} from './TileLayerBase.js';
import {applyVectorUniforms, VectorUniforms} from './vectorUtil.js';

export const Uniforms = {
  ...BaseUniforms,
  ...VectorUniforms,
  ...TextUniforms,
  TILE_MASK_TEXTURE: 'u_depthMask',
  TILE_ZOOM_LEVEL: 'u_tileZoomLevel',
};

export const Attributes = {
  POSITION: 'a_position',
};

/**
 * @typedef {import('../../render/webgl/VectorStyleRenderer.js').StyleShaders} StyleShaders
 */
/**
 * @typedef {import('../../style/flat.js').FlatStyleLike | Array<StyleShaders> | StyleShaders} LayerStyle
 */

/**
 * @typedef {Object} Options
 * @property {LayerStyle} style Flat vector style; also accepts shaders
 * @property {import('../../style/flat.js').StyleVariables} [variables] Style variables. Each variable must hold a literal value (not
 * an expression). These variables can be used as {@link import("../../expr/expression.js").ExpressionValue expressions} in the styles properties
 * using the `['var', 'varName']` operator.
 * @property {boolean} [disableHitDetection=false] Setting this to true will provide a slight performance boost, but will
 * prevent all hit detection on the layer.
 * @property {Array<import("./Layer.js").PostProcessesOptions>} [postProcesses] Post-processes definitions
 * @property {number} [cacheSize=512] The vector tile cache size.
 */

/**
 * @typedef {import("../../layer/VectorTile.js").default} LayerType
 */

/**
 * Everything needed to render a tile again in the hit detection pass
 * @typedef {Object} HitDetectionTile
 * @property {import("../../render/webgl/VectorStyleRenderer.js").WebGLBuffers} buffers Tile buffers
 * @property {import("../../extent.js").Extent} tileExtent Tile extent
 * @property {number} tileZ Tile zoom level
 * @property {number} depth Depth
 */

/**
 * @classdesc
 * WebGL renderer for vector tile layers. Experimental.
 * @extends {WebGLBaseTileLayerRenderer<any, import("../../VectorRenderTile.js").default, import("../../webgl/TileGeometry.js").default>}
 */
class WebGLVectorTileLayerRenderer extends WebGLBaseTileLayerRenderer {
  /**
   * @param {import("../../layer/VectorTile.js").default} tileLayer Tile layer.
   * @param {Options} options Options.
   */
  constructor(tileLayer, options) {
    super(/** @type {LayerType} */ (/** @type {unknown} */ (tileLayer)), {
      cacheSize: options.cacheSize,
      uniforms: {
        [Uniforms.TILE_MASK_TEXTURE]: () =>
          this.tileMaskTarget_?.getTexture() ?? null,
        [Uniforms.ONE]: 1,
      },
      postProcesses: options.postProcesses ?? [],
    });

    /**
     * @type {boolean}
     * @private
     */
    this.hitDetectionEnabled_ = !options.disableHitDetection;

    /**
     * Pool of hit detection refs shared by all tiles of the layer
     * @type {import("../../render/webgl/MixedGeometryBatch.js").HitDetectionRefs}
     * @private
     */
    this.hitDetectionRefs_ = createHitDetectionRefs();

    /**
     * @type {WebGLRenderTarget|null}
     * @private
     */
    this.hitRenderTarget_ = null;

    /**
     * Tiles rendered in the current frame, to be rendered again in the hit detection pass
     * @type {Array<HitDetectionTile>}
     * @private
     */
    this.hitDetectionTiles_ = [];

    /**
     * @type {LayerStyle|null}
     * @private
     */
    this.style_ = null;

    /**
     * @private
     */
    this.hasText_ = false;

    /**
     * @type {import('../../style/flat.js').StyleVariables|undefined}
     * @private
     */
    this.styleVariables_ = undefined;

    /**
     * @type {VectorStyleRenderer|null}
     * @private
     */
    this.styleRenderer_ = null;

    /**
     * Transform that projects from world to viewport [-1,1]
     * @private
     */
    this.currentFrameStateTransform_ = createTransform();

    /**
     * @type {WebGLRenderTarget|null}
     * @private
     */
    this.tileMaskTarget_ = null;

    /**
     * @private
     */
    this.tileMaskIndices_ = new WebGLArrayBuffer(
      ELEMENT_ARRAY_BUFFER,
      STATIC_DRAW,
    );
    this.tileMaskIndices_.fromArray([0, 1, 3, 1, 2, 3]);

    /**
     * @type {Array<import('../../webgl/Helper.js').AttributeDescription>}
     * @private
     */
    this.tileMaskAttributes_ = [
      {
        name: Attributes.POSITION,
        size: 2,
        type: AttributeType.FLOAT,
      },
    ];

    /**
     * @type {WebGLProgram|undefined}
     * @private
     */
    this.tileMaskProgram_;

    /**
     * @private
     */
    this.layerRevision_ = -1;

    /**
     * @private
     */
    this.skipNextTextRender_ = false;

    this.applyOptions_(options);
  }

  /**
   * @param {Options} options Options.
   * @override
   */
  reset(options) {
    super.reset(options);

    this.applyOptions_(options);
    if (this.helper) {
      this.createRenderers_();
      if (this.tileMaskProgram_) {
        this.helper.deleteProgram(this.tileMaskProgram_);
      }
      this.initTileMask_();
    }
  }

  /**
   * @param {Options} options Options.
   * @private
   */
  applyOptions_(options) {
    this.styleVariables_ = options.variables;
    this.style_ = options.style;

    // add text rendering post process if needed
    const flatStyle = toFlatStyleLike(this.style_);
    const newHasText = !!flatStyle && hasTextStyle(flatStyle);

    if (newHasText && !this.hasText_) {
      // add the text overlay post-process
      this.setPostProcesses([
        createPostProcessDefinition(
          () =>
            this.styleRenderer_?.getTextOverlayCanvas() ??
            /** @type {HTMLCanvasElement} */ (document.createElement('canvas')),
          () => {
            const state =
              this.styleRenderer_?.getTextOverlayFrameState() ??
              this.frameState;
            return /** @type {import('../../Map.js').FrameState} */ (state);
          },
        ),
        ...this.getPostProcesses(),
      ]);
    } else if (!newHasText && this.hasText_) {
      // remove the text overlay post-process (always in first place)
      this.setPostProcesses(this.getPostProcesses().slice(1));
    }

    this.hasText_ = newHasText;
  }

  /**
   * @private
   */
  createRenderers_() {
    /**
     * @param {import('../../render/webgl/ShaderBuilder.js').ShaderBuilder} builder Shader builder to configure.
     */
    function addBuilderParams(builder) {
      const exisitingDiscard = builder.getFragmentDiscardExpression();
      const discardFromMask = `texture2D(${Uniforms.TILE_MASK_TEXTURE}, gl_FragCoord.xy / u_pixelRatio / u_viewportSizePx).r * 50. > ${Uniforms.TILE_ZOOM_LEVEL} + 0.5`;
      builder.setFragmentDiscardExpression(
        exisitingDiscard !== null
          ? `(${exisitingDiscard}) || (${discardFromMask})`
          : discardFromMask,
      );
      builder.addUniform(Uniforms.TILE_MASK_TEXTURE, 'sampler2D');
      builder.addUniform(Uniforms.TILE_ZOOM_LEVEL, 'float');
    }

    const styleShaders = convertStyleToShaders(
      /** @type {import('../../style/flat.js').FlatStyleLike} */ (this.style_),
      this.styleVariables_ ?? {},
    );
    for (const styleShader of styleShaders) {
      addBuilderParams(styleShader.builder);
    }

    this.styleRenderer_?.dispose();
    this.styleRenderer_ = new VectorStyleRenderer(
      styleShaders,
      this.styleVariables_ ?? {},
      this.helper,
      this.hitDetectionEnabled_,
    );
  }

  /**
   * @private
   */
  initTileMask_() {
    this.tileMaskTarget_ = new WebGLRenderTarget(this.helper);
    const builder = new ShaderBuilder()
      .setFillColorExpression(
        `vec4(${Uniforms.TILE_ZOOM_LEVEL} / 50., 0., 0., 1.)`,
      )
      .addUniform(Uniforms.TILE_ZOOM_LEVEL, 'float');
    this.tileMaskProgram_ = this.helper.getProgram(
      /** @type {string} */ (builder.getFillFragmentShader()),
      /** @type {string} */ (builder.getFillVertexShader()),
    );
    this.helper.flushBufferData(this.tileMaskIndices_);
  }

  /**
   * @override
   */
  removeHelper() {
    if (this.helper && this.tileMaskProgram_) {
      this.helper.deleteProgram(this.tileMaskProgram_);
      this.tileMaskProgram_ = undefined;
    }
    super.removeHelper();
  }

  /**
   * @override
   */
  afterHelperCreated() {
    this.createRenderers_();
    this.initTileMask_();
    if (this.hitDetectionEnabled_) {
      this.hitRenderTarget_ = new WebGLRenderTarget(this.helper);
    }
  }

  /**
   * @param {import("../../webgl/BaseTileRepresentation.js").TileRepresentationOptions<import("../../VectorRenderTile.js").default>} options tile representation options
   * @override
   */
  createTileRepresentation(options) {
    const tileRep = new TileGeometry(
      options,
      /** @type {import("../../render/webgl/VectorStyleRenderer.js").default} */ (
        this.styleRenderer_
      ),
      this.hitDetectionRefs_,
    );
    // redraw the layer when the tile is ready
    const listener = () => {
      if (tileRep.ready) {
        this.getLayer().changed();
        tileRep.removeEventListener(EventType.CHANGE, listener);
      }
    };
    tileRep.addEventListener(EventType.CHANGE, listener);
    return tileRep;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {boolean} tilesWithAlpha Whether tiles need alpha blending.
   * @override
   */
  beforeTilesRender(frameState, tilesWithAlpha) {
    super.beforeTilesRender(frameState, true); // always consider that tiles need alpha blending

    const layerChanged = this.layerRevision_ < this.getLayer().getRevision();
    this.layerRevision_ = this.getLayer().getRevision();

    if (layerChanged) {
      this.skipNextTextRender_ = false;
    }

    this.hitDetectionTiles_.length = 0;

    this.helper.makeProjectionTransform(
      frameState,
      this.currentFrameStateTransform_,
    );
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @override
   */
  beforeTilesMaskRender(frameState) {
    const tileMaskTarget = this.tileMaskTarget_;
    const tileMaskProgram = this.tileMaskProgram_;
    if (!tileMaskTarget || !tileMaskProgram) {
      return false;
    }
    this.helper.makeProjectionTransform(
      frameState,
      this.currentFrameStateTransform_,
    );
    const pixelRatio = frameState.pixelRatio;
    const size = frameState.size;
    tileMaskTarget.setSize([size[0] * pixelRatio, size[1] * pixelRatio]);
    this.helper.prepareDrawToRenderTarget(
      frameState,
      tileMaskTarget,
      true,
      true,
    );
    this.helper.useProgram(tileMaskProgram, frameState);
    return true;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @override
   */
  beforeFinalize(frameState) {
    const styleRenderer = this.styleRenderer_;
    if (this.hitDetectionEnabled_ && styleRenderer) {
      this.renderHitDetection_(frameState, styleRenderer);
    }
    if (this.hasText_ && styleRenderer) {
      styleRenderer.finalizeTextRender(frameState).then(() => {
        if (this.skipNextTextRender_) {
          this.skipNextTextRender_ = false;
          return;
        }
        // asking for a new render of the layer because the text overlay is now ready to be drawn;
        // next time this happens we should skip this logic otherwise the layer enters an infinite render loop
        this.skipNextTextRender_ = true;
        this.layerRevision_++; // anticipating the layer revision after `layer.changed()`
        this.getLayer().changed();
      });
    }
  }

  /**
   * @param {import("../../webgl/TileGeometry.js").default} tileRepresentation Tile representation.
   * @param {number} tileZ Tile Z.
   * @param {import("../../extent.js").Extent} extent Render extent.
   * @param {number} depth Depth.
   * @override
   */
  renderTileMask(tileRepresentation, tileZ, extent, depth) {
    if (!tileRepresentation.ready) {
      return;
    }
    const geomTile = /** @type {TileGeometry} */ (tileRepresentation);
    const buffers = geomTile.buffers;
    if (!buffers) {
      return;
    }
    const invertTransform = buffers.invertVerticesTransform;
    setFromTransform(this.tmpTransform_, this.currentFrameStateTransform_);
    multiplyTransform(this.tmpTransform_, invertTransform);
    this.helper.setUniformMatrixValue(
      Uniforms.PROJECTION_MATRIX,
      mat4FromTransform(this.tmpMat4_, this.tmpTransform_),
    );
    makeInverseTransform(this.tmpTransform_, this.tmpTransform_);
    this.helper.setUniformMatrixValue(
      Uniforms.INVERT_PROJECTION_MATRIX,
      mat4FromTransform(this.tmpMat4_, this.tmpTransform_),
    );
    this.helper.setUniformFloatValue(Uniforms.DEPTH, depth);
    this.helper.setUniformFloatValue(Uniforms.TILE_ZOOM_LEVEL, tileZ);
    this.helper.setUniformFloatValue(Uniforms.GLOBAL_ALPHA, 1);
    this.applyRenderExtentUniform(
      extent,
      makeInverseTransform(this.tmpTransform_, invertTransform),
    );
    this.helper.bindBuffer(
      /** @type {TileGeometry} */ (tileRepresentation).maskVertices,
    );
    this.helper.bindBuffer(this.tileMaskIndices_);
    this.helper.enableAttributes(this.tileMaskAttributes_);
    const renderCount = this.tileMaskIndices_.getSize();
    this.helper.drawElements(0, renderCount);
  }

  /**
   * @param {number} alpha Alpha value of the tile
   * @param {import("../../extent.js").Extent} renderExtent Which extent to restrict drawing to
   * @param {import("../../transform.js").Transform} batchInvertTransform Inverse of the transformation in which tile geometries are expressed
   * @param {number} tileZ Tile zoom level
   * @param {number} depth Depth of the tile
   * @param {import("../../Map.js").FrameState} frameState Frame state
   * @private
   */
  applyUniforms_(
    alpha,
    renderExtent,
    batchInvertTransform,
    tileZ,
    depth,
    frameState,
  ) {
    applyVectorUniforms(
      this.helper,
      this.currentFrameStateTransform_,
      batchInvertTransform,
      frameState,
    );

    this.helper.setUniformFloatValue(Uniforms.GLOBAL_ALPHA, alpha);
    this.helper.setUniformFloatValue(Uniforms.DEPTH, depth);
    this.helper.setUniformFloatValue(Uniforms.TILE_ZOOM_LEVEL, tileZ);
    this.applyRenderExtentUniform(
      renderExtent,
      makeInverseTransform(this.tmpTransform_, batchInvertTransform),
    );
  }

  /**
   * @param {import("../../webgl/TileGeometry.js").default} tileRepresentation Tile representation.
   * @param {import("../../transform.js").Transform} tileTransform Tile transform.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {import("../../extent.js").Extent} renderExtent Render extent.
   * @param {number} tileResolution Tile resolution.
   * @param {import("../../size.js").Size} tileSize Tile size.
   * @param {import("../../coordinate.js").Coordinate} tileOrigin Tile origin.
   * @param {import("../../extent.js").Extent} tileExtent Tile extent.
   * @param {number} depth Depth.
   * @param {number} gutter Gutter.
   * @param {number} alpha Alpha.
   * @override
   */
  renderTile(
    tileRepresentation,
    tileTransform,
    frameState,
    renderExtent,
    tileResolution,
    tileSize,
    tileOrigin,
    tileExtent,
    depth,
    gutter,
    alpha,
  ) {
    const styleRenderer = this.styleRenderer_;
    if (!styleRenderer) {
      return;
    }
    const tileZ = tileRepresentation.tile.getTileCoord()[0];
    const buffers = tileRepresentation.buffers;
    if (!buffers) {
      return;
    }
    styleRenderer.render(buffers, frameState, () => {
      this.applyUniforms_(
        alpha,
        tileExtent,
        buffers.invertVerticesTransform,
        tileZ,
        depth,
        frameState,
      );
      this.helper.applyHitDetectionUniform(false);
    });
    if (this.hitDetectionEnabled_) {
      this.hitDetectionTiles_.push({buffers, tileExtent, tileZ, depth});
    }
  }

  /**
   * Render all the tiles drawn in the current frame again into the hit detection
   * render target, using hit detection colors instead of the actual style.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {VectorStyleRenderer} styleRenderer Style renderer.
   * @private
   */
  renderHitDetection_(frameState, styleRenderer) {
    const hitRenderTarget = this.hitRenderTarget_;
    const tiles = this.hitDetectionTiles_;
    if (!hitRenderTarget) {
      tiles.length = 0;
      return;
    }
    hitRenderTarget.setSize([
      Math.floor(frameState.size[0] / 2),
      Math.floor(frameState.size[1] / 2),
    ]);
    // depth testing is needed so that tiles from different zoom levels do not overwrite each other
    this.helper.prepareDrawToRenderTarget(
      frameState,
      hitRenderTarget,
      true,
      true,
    );
    for (let i = 0, ii = tiles.length; i < ii; ++i) {
      const tile = tiles[i];
      styleRenderer.render(tile.buffers, frameState, () => {
        this.applyUniforms_(
          1,
          tile.tileExtent,
          tile.buffers.invertVerticesTransform,
          tile.tileZ,
          tile.depth,
          frameState,
        );
        this.helper.applyHitDetectionUniform(true);
      });
    }
    hitRenderTarget.clearCachedData();
    tiles.length = 0;
  }

  /**
   * @param {import("../../coordinate.js").Coordinate} coordinate Coordinate.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {number} hitTolerance Hit tolerance in pixels.
   * @param {import("../vector.js").FeatureCallback<T>} callback Feature callback.
   * @param {Array<import("../Map.js").HitMatch<T>>} matches The hit detected matches with tolerance.
   * @return {T|undefined} Callback result.
   * @template T
   * @override
   */
  forEachFeatureAtCoordinate(
    coordinate,
    frameState,
    hitTolerance,
    callback,
    matches,
  ) {
    assert(
      this.hitDetectionEnabled_,
      '`forEachFeatureAtCoordinate` cannot be used on a WebGL layer if the hit detection logic has been disabled using the `disableHitDetection: true` option.',
    );
    const hitRenderTarget = this.hitRenderTarget_;
    if (!this.styleRenderer_ || !hitRenderTarget) {
      return undefined;
    }

    const pixel = applyTransform(
      frameState.coordinateToPixelTransform,
      coordinate.slice(),
    );

    const data = hitRenderTarget.readPixel(pixel[0] / 2, pixel[1] / 2);
    const color = [data[0] / 255, data[1] / 255, data[2] / 255, data[3] / 255];
    const ref = colorDecodeId(color);
    const feature = this.hitDetectionRefs_.refToFeature.get(ref);
    if (feature) {
      return callback(
        feature,
        this.getLayer(),
        /** @type {import("../../geom/SimpleGeometry.js").default} */ (
          /** @type {unknown} */ (null)
        ),
      );
    }
    return undefined;
  }

  /**
   * Render declutter items for this layer
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   */
  renderDeclutter(frameState) {}

  /**
   * Clean up.
   * @override
   */
  disposeInternal() {
    this.styleRenderer_?.dispose();
    super.disposeInternal();
  }
}

export default WebGLVectorTileLayerRenderer;
