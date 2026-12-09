/**
 * @module ol/renderer/webgl/VectorLayer
 */
import ViewHint from '../../ViewHint.js';
import {assert} from '../../asserts.js';
import {listen, unlistenByKey} from '../../events.js';
import {buffer, createEmpty, equals} from '../../extent.js';
import BaseVector from '../../layer/BaseVector.js';
import {
  getTransformFromProjections,
  getUserProjection,
  toUserExtent,
  toUserResolution,
} from '../../proj.js';
import {getPixelIndexArray} from '../../render/pixelIndexUtil.js';
import MixedGeometryBatch from '../../render/webgl/MixedGeometryBatch.js';
import VectorStyleRenderer, {
  toFlatStyleLike,
} from '../../render/webgl/VectorStyleRenderer.js';
import {colorDecodeId} from '../../render/webgl/encodeUtil.js';
import {
  createPostProcessDefinition,
  hasTextStyle,
  TextUniforms,
} from '../../render/webgl/textUtil.js';
import VectorEventType from '../../source/VectorEventType.js';
import {
  apply as applyTransform,
  create as createTransform,
  translate as translateTransform,
} from '../../transform.js';
import {DefaultUniform} from '../../webgl/Helper.js';
import WebGLRenderTarget from '../../webgl/RenderTarget.js';
import WebGLLayerRenderer from './Layer.js';
import {applyVectorUniforms, VectorUniforms} from './vectorUtil.js';
import {getWorldParameters} from './worldUtil.js';

export const HIT_DETECT_RESOLUTION = 0.5;

export const Uniforms = {
  ...DefaultUniform,
  ...VectorUniforms,
  ...TextUniforms,
  RENDER_EXTENT: 'u_renderExtent', // intersection of layer, source, and view extent
  GLOBAL_ALPHA: 'u_globalAlpha',
};

/**
 * @type {Array<number>}
 */
const tmpColor = [0, 0, 0, 0];

/**
 * Decodes the feature ref found at the given texel of a hit detection render target.
 * Returns 0 when no feature was rendered at this position.
 * @param {import("../../webgl/RenderTarget.js").default} hitRenderTarget Hit detection render target
 * @param {number} x Texel coordinate
 * @param {number} y Texel coordinate
 * @return {number} Decoded feature ref
 */
function readRefAtTexel(hitRenderTarget, x, y) {
  const data = hitRenderTarget.readPixel(x, y);
  tmpColor[0] = data[0] / 255;
  tmpColor[1] = data[1] / 255;
  tmpColor[2] = data[2] / 255;
  tmpColor[3] = data[3] / 255;
  return colorDecodeId(tmpColor);
}

/**
 * @typedef {import('../../render/webgl/VectorStyleRenderer.js').StyleShaders} StyleShaders
 */
/**
 * @typedef {import('../../style/flat.js').FlatStyleLike | Array<StyleShaders> | StyleShaders} LayerStyle
 */

/**
 * @typedef {Object} Options
 * @property {string} [className='ol-layer'] A CSS class name to set to the canvas element.
 * @property {LayerStyle} style Flat vector style; also accepts shaders
 * @property {Object<string, number|Array<number>|string|boolean>} variables Style variables
 * @property {boolean} [disableHitDetection=false] Setting this to true will provide a slight performance boost, but will
 * prevent all hit detection on the layer.
 * @property {Array<import("./Layer.js").PostProcessesOptions>} [postProcesses] Post-processes definitions
 */

/**
 * @classdesc
 * Experimental WebGL vector renderer. Supports polygons, lines and points:
 *  Polygons are broken down into triangles
 *  Lines are rendered as strips of quads
 *  Points are rendered as quads
 *
 * You need to provide vertex and fragment shaders as well as custom attributes for each type of geometry. All shaders
 * can access the uniforms in the {@link module:ol/webgl/Helper~DefaultUniform} enum.
 * The vertex shaders can access the following attributes depending on the geometry type:
 *  For polygons: {@link module:ol/render/webgl/PolygonBatchRenderer~Attributes}
 *  For line strings: {@link module:ol/render/webgl/LineStringBatchRenderer~Attributes}
 *  For points: {@link module:ol/render/webgl/PointBatchRenderer~Attributes}
 *
 * Please note that the fragment shaders output should have premultiplied alpha, otherwise visual anomalies may occur.
 *
 * Note: this uses {@link module:ol/webgl/Helper~WebGLHelper} internally.
 * @extends {WebGLLayerRenderer<import("../../layer/Vector.js").default>}
 */
class WebGLVectorLayerRenderer extends WebGLLayerRenderer {
  /**
   * @param {import("../../layer/Layer.js").default} layer Layer.
   * @param {Options} options Options.
   */
  constructor(layer, options) {
    const uniforms = {
      [Uniforms.RENDER_EXTENT]: [0, 0, 0, 0],
      [Uniforms.GLOBAL_ALPHA]: 1,
      [Uniforms.ONE]: 1,
    };

    super(/** @type {import("../../layer/Vector.js").default} */ (layer), {
      uniforms: uniforms,
      postProcesses: options.postProcesses ?? [],
    });

    /**
     * @type {boolean}
     * @private
     */
    this.hitDetectionEnabled_ = !options.disableHitDetection;

    /**
     * @type {WebGLRenderTarget}
     * @private
     */
    this.hitRenderTarget_;

    /**
     * @private
     */
    this.sourceRevision_ = -1;

    /**
     * @private
     */
    this.layerRevision_ = -1;

    /**
     * @private
     */
    this.skipNextTextRender_ = false;

    /**
     * @private
     */
    this.previousExtent_ = createEmpty();

    /**
     * This transform is updated on every frame and is the composition of:
     * - invert of the world->screen transform that was used when rebuilding buffers (see `this.renderTransform_`)
     * - current world->screen transform
     * @type {import("../../transform.js").Transform}
     * @private
     */
    this.currentTransform_ = createTransform();

    /**
     * @type {import("../../transform.js").Transform}
     * @private
     */
    this.currentFrameStateTransform_ = createTransform();

    /**
     * @type {import('../../style/flat.js').StyleVariables}
     * @private
     */
    this.styleVariables_ = {};

    /**
     * @type {LayerStyle}
     * @private
     */
    this.style_ = [];

    /**
     * @private
     */
    this.hasText_ = false;

    /**
     * @type {VectorStyleRenderer|null}
     * @public
     */
    this.styleRenderer_ = null;

    /**
     * @type {import('../../render/webgl/VectorStyleRenderer.js').WebGLBuffers|null}
     * @private
     */
    this.buffers_ = null;

    /**
     * @private
     */
    this.batch_ = new MixedGeometryBatch();

    /**
     * @private
     * @type {boolean}
     */
    this.initialFeaturesAdded_ = false;

    /**
     * @private
     * @type {Array<import("../../events.js").EventsKey|null>|null}
     */
    this.sourceListenKeys_ = null;

    this.applyOptions_(options);
  }

  /**
   * @private
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   */
  addInitialFeatures_(frameState) {
    const source = this.getLayer().getSource();
    if (!source) {
      return;
    }
    const userProjection = getUserProjection();
    /** @type {import("../../proj.js").TransformFunction|undefined} */
    let projectionTransform;
    if (userProjection) {
      projectionTransform =
        getTransformFromProjections(
          userProjection,
          frameState.viewState.projection,
        ) ?? undefined;
    }
    this.batch_.addFeatures(source.getFeatures(), projectionTransform);
    this.sourceListenKeys_ = [
      listen(
        source,
        VectorEventType.ADDFEATURE,
        /** @type {import("../../events.js").ListenerFunction} */ (
          this.handleSourceFeatureAdded_.bind(this, projectionTransform)
        ),
      ),
      listen(
        source,
        VectorEventType.CHANGEFEATURE,
        /** @type {import("../../events.js").ListenerFunction} */ (
          this.handleSourceFeatureChanged_.bind(this, projectionTransform)
        ),
        this,
      ),
      listen(
        source,
        VectorEventType.REMOVEFEATURE,
        /** @type {import("../../events.js").ListenerFunction} */ (
          this.handleSourceFeatureDelete_
        ),
        this,
      ),
      listen(
        source,
        VectorEventType.CLEAR,
        /** @type {import("../../events.js").ListenerFunction} */ (
          this.handleSourceFeatureClear_
        ),
        this,
      ),
    ];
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
            /** @type {HTMLCanvasElement} */ (
              /** @type {VectorStyleRenderer} */ (
                this.styleRenderer_
              ).getTextOverlayCanvas()
            ),
          () =>
            /** @type {import('../../Map.js').FrameState} */ (
              /** @type {VectorStyleRenderer} */ (
                this.styleRenderer_
              ).getTextOverlayFrameState()
            ),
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
    this.buffers_ = null;
    this.styleRenderer_?.dispose();
    this.styleRenderer_ = new VectorStyleRenderer(
      this.style_,
      this.styleVariables_,
      this.helper,
      this.hitDetectionEnabled_,
    );
  }

  /**
   * @param {Options} options Options.
   * @override
   */
  reset(options) {
    this.applyOptions_(options);
    if (this.helper) {
      this.createRenderers_();
    }
    super.reset(options);
  }

  /**
   * @override
   */
  afterHelperCreated() {
    if (this.styleRenderer_) {
      // To reuse buffers
      this.styleRenderer_.setHelper(this.helper, this.buffers_);
    } else {
      this.createRenderers_();
    }

    if (this.hitDetectionEnabled_) {
      this.hitRenderTarget_ = new WebGLRenderTarget(this.helper);
    }
  }

  /**
   * @param {import("../../proj.js").TransformFunction|undefined} projectionTransform Transform function.
   * @param {import("../../source/Vector.js").VectorSourceEvent} event Event.
   * @private
   */
  handleSourceFeatureAdded_(projectionTransform, event) {
    const feature = event.feature;
    if (!feature) {
      return;
    }
    this.batch_.addFeature(feature, projectionTransform);
  }

  /**
   * @param {import("../../proj.js").TransformFunction|undefined} projectionTransform Transform function.
   * @param {import("../../source/Vector.js").VectorSourceEvent} event Event.
   * @private
   */
  handleSourceFeatureChanged_(projectionTransform, event) {
    const feature = event.feature;
    if (!feature) {
      return;
    }
    this.batch_.changeFeature(feature, projectionTransform);
  }

  /**
   * @param {import("../../source/Vector.js").VectorSourceEvent} event Event.
   * @private
   */
  handleSourceFeatureDelete_(event) {
    const feature = event.feature;
    if (!feature) {
      return;
    }
    this.batch_.removeFeature(feature);
  }

  /**
   * @private
   */
  handleSourceFeatureClear_() {
    this.batch_.clear();
  }

  /**
   * @param {import("../../transform.js").Transform} batchInvertTransform Inverse of the transformation in which geometries are expressed
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @private
   */
  applyUniforms_(batchInvertTransform, frameState) {
    applyVectorUniforms(
      this.helper,
      this.currentFrameStateTransform_,
      batchInvertTransform,
      frameState,
    );
  }

  /**
   * Render the layer.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {HTMLElement} The rendered element.
   * @override
   */
  renderFrame(frameState) {
    const gl = this.helper.getGL();
    this.preRender(gl, frameState);

    const layer = this.getLayer();

    const [startWorld, endWorld, worldWidth] = getWorldParameters(
      frameState,
      layer,
    );

    // draw the normal canvas
    this.helper.prepareDraw(frameState);
    this.renderWorlds(frameState, false, startWorld, endWorld, worldWidth);

    if (this.hasText_) {
      this.styleRenderer_?.finalizeTextRender(frameState).then(() => {
        if (this.skipNextTextRender_) {
          this.skipNextTextRender_ = false;
          return;
        }
        // asking for a new render of the layer because the text overlay is now ready to be drawn;
        // next time this happens we should skip this logic otherwise the layer enters an infinite render loop
        this.skipNextTextRender_ = true;
        this.layerRevision_++; // anticipating the layer revision after `layer.changed()`
        layer.changed();
      });
    }

    this.helper.finalizeDraw(
      frameState,
      this.dispatchPreComposeEvent,
      this.dispatchPostComposeEvent,
    );

    const canvas = this.helper.getCanvas();

    if (this.hitDetectionEnabled_ && this.hitRenderTarget_) {
      this.renderWorlds(frameState, true, startWorld, endWorld, worldWidth);
      this.hitRenderTarget_.clearCachedData();
    }

    this.postRender(gl, frameState);

    return canvas;
  }

  /**
   * Determine whether renderFrame should be called.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Layer is ready to be rendered.
   * @override
   */
  prepareFrameInternal(frameState) {
    if (!this.initialFeaturesAdded_) {
      this.addInitialFeatures_(frameState);
      this.initialFeaturesAdded_ = true;
    }

    const layer = this.getLayer();
    const vectorSource = layer.getSource();
    if (!vectorSource) {
      return true;
    }
    const viewState = frameState.viewState;
    const viewNotMoving =
      !frameState.viewHints[ViewHint.ANIMATING] &&
      !frameState.viewHints[ViewHint.INTERACTING];
    const frameExtent = frameState.extent;
    if (!frameExtent) {
      return true;
    }
    const extentChanged = !equals(this.previousExtent_, frameExtent);
    const sourceChanged = this.sourceRevision_ < vectorSource.getRevision();
    const layerChanged = this.layerRevision_ < layer.getRevision();

    this.sourceRevision_ = vectorSource.getRevision();
    this.layerRevision_ = layer.getRevision();

    // if layer/extent/source changed the next text overlay render should not be skipped
    if (layerChanged || extentChanged || sourceChanged) {
      this.skipNextTextRender_ = false;
    }

    if (viewNotMoving && (extentChanged || sourceChanged)) {
      const projection = viewState.projection;
      const resolution = viewState.resolution;

      const renderBuffer =
        (layer instanceof BaseVector ? layer.getRenderBuffer() : 0) ?? 0;
      const extent = buffer(frameExtent, renderBuffer * resolution);

      const userProjection = getUserProjection();
      if (userProjection) {
        vectorSource.loadFeatures(
          toUserExtent(extent, userProjection),
          toUserResolution(resolution, projection),
          userProjection,
        );
      } else {
        vectorSource.loadFeatures(extent, resolution, projection);
      }

      this.ready = false;

      const styleRenderer = this.styleRenderer_;
      if (!styleRenderer) {
        return true;
      }

      const transform = this.helper.makeProjectionTransform(
        frameState,
        createTransform(),
        true,
      );

      styleRenderer
        .generateBuffers(
          this.batch_,
          transform,
          frameState.viewState.resolution,
        )
        .then((buffers) => {
          if (this.buffers_) {
            this.disposeBuffers(this.buffers_);
          }
          this.buffers_ = buffers;
          this.ready = true;
          this.getLayer()?.changed();
        });

      this.previousExtent_ = frameExtent.slice();
    }

    return true;
  }

  /**
   * Render the world, either to the main framebuffer or to the hit framebuffer
   * @param {import("../../Map.js").FrameState} frameState current frame state
   * @param {boolean} forHitDetection whether the rendering is for hit detection
   * @param {number} startWorld the world to render in the first iteration
   * @param {number} endWorld the last world to render
   * @param {number} worldWidth the width of the worlds being rendered
   */
  renderWorlds(frameState, forHitDetection, startWorld, endWorld, worldWidth) {
    let world = startWorld;

    if (forHitDetection) {
      const hitRenderTarget = this.hitRenderTarget_;
      if (!hitRenderTarget) {
        return;
      }
      hitRenderTarget.setSize([
        Math.ceil(frameState.size[0] * HIT_DETECT_RESOLUTION),
        Math.ceil(frameState.size[1] * HIT_DETECT_RESOLUTION),
      ]);
      this.helper.prepareDrawToRenderTarget(frameState, hitRenderTarget, true);
    }

    do {
      this.helper.makeProjectionTransform(
        frameState,
        this.currentFrameStateTransform_,
      );
      translateTransform(
        this.currentFrameStateTransform_,
        world * worldWidth,
        0,
      );
      const buffers = this.buffers_;
      if (!buffers) {
        continue;
      }
      const styleRenderer = this.styleRenderer_;
      if (!styleRenderer) {
        continue;
      }
      styleRenderer.render(buffers, frameState, () => {
        this.applyUniforms_(buffers.invertVerticesTransform, frameState);
        this.helper.applyHitDetectionUniform(forHitDetection);
      });
    } while (++world < endWorld);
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
    if (!this.styleRenderer_ || !this.hitDetectionEnabled_) {
      return undefined;
    }

    const pixel = applyTransform(
      frameState.coordinateToPixelTransform,
      coordinate.slice(),
    );
    const texelX = Math.floor(pixel[0] * HIT_DETECT_RESOLUTION);
    const texelY = Math.floor(pixel[1] * HIT_DETECT_RESOLUTION);
    const layer = this.getLayer();

    const hitRenderTarget = this.hitRenderTarget_;
    if (!hitRenderTarget) {
      return undefined;
    }
    const toleranceSq = hitTolerance * hitTolerance;
    hitTolerance = Math.ceil(hitTolerance * HIT_DETECT_RESOLUTION);
    const hitSize = hitTolerance * 2 + 1;
    const indexes = getPixelIndexArray(hitTolerance);
    const found = new Set();
    const geometry =
      /** @type {import("../../geom/SimpleGeometry.js").default} */ (
        /** @type {unknown} */ (null)
      );
    for (let i = 0, ii = indexes.length; i < ii; ++i) {
      const index = (indexes[i] - 3) / 4;
      const x = hitTolerance - (index % hitSize);
      const y = hitTolerance - ((index / hitSize) | 0);
      const ref = readRefAtTexel(hitRenderTarget, texelX + x, texelY + y);
      if (!ref || found.has(ref)) {
        continue;
      }
      found.add(ref);
      const feature = this.batch_.getFeatureFromRef(ref);
      if (!feature) {
        continue;
      }
      const distanceSq =
        (x * x + y * y) / (HIT_DETECT_RESOLUTION * HIT_DETECT_RESOLUTION);
      if (distanceSq > toleranceSq) {
        continue;
      } else if (distanceSq === 0) {
        const result = callback(feature, layer, geometry);
        if (result) {
          return result;
        }
      } else {
        matches.push({
          feature,
          layer,
          geometry,
          distanceSq,
          callback,
        });
      }
    }
    return undefined;
  }

  /**
   * Will release a set of Webgl buffers
   * @param {import('../../render/webgl/VectorStyleRenderer.js').WebGLBuffers} buffers Buffers
   */
  disposeBuffers(buffers) {
    if (!this.helper) {
      return;
    }

    /**
     * @param {Array<import('../../webgl/Buffer.js').default>} typeBuffers Buffers
     */
    const disposeBuffersOfType = (typeBuffers) => {
      for (const buffer of typeBuffers) {
        if (buffer) {
          this.helper.deleteBuffer(buffer);
        }
      }
    };
    if (buffers.pointBuffers) {
      disposeBuffersOfType(buffers.pointBuffers);
    }
    if (buffers.lineStringBuffers) {
      disposeBuffersOfType(buffers.lineStringBuffers);
    }
    if (buffers.polygonBuffers) {
      disposeBuffersOfType(buffers.polygonBuffers);
    }
    if (buffers.textInstructionsKey) {
      this.styleRenderer_?.disposeTextInstructions(buffers.textInstructionsKey);
    }
  }

  /**
   * @protected
   * @override
   */
  removeHelper() {
    this.buffers_.length = 0;

    super.removeHelper();
  }

  /**
   * Clean up.
   * @override
   */
  disposeInternal() {
    if (this.buffers_) {
      this.disposeBuffers(this.buffers_);
    }
    if (this.sourceListenKeys_) {
      this.sourceListenKeys_.forEach(function (key) {
        if (key) {
          unlistenByKey(key);
        }
      });
      this.sourceListenKeys_ = null;
    }
    if (this.styleRenderer_) {
      this.styleRenderer_.dispose();
    }
    super.disposeInternal();
  }

  renderDeclutter() {}
}

export default WebGLVectorLayerRenderer;
