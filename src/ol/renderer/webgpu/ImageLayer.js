/**
 * @module ol/renderer/webgpu/ImageLayer
 */
import ImageState from '../../ImageState.js';
import ViewHint from '../../ViewHint.js';
import {wrapXNearest} from '../../coordinate.js';
import {
  containsCoordinate,
  getCenter,
  getHeight,
  getIntersection,
  getWidth,
  getWorldOffsets,
  isEmpty,
} from '../../extent.js';
import {fromUserExtent} from '../../proj.js';
import {
  apply as applyTransform,
  create as createTransform,
  multiply as multiplyTransform,
  setFromArray as setTransformFromArray,
} from '../../transform.js';
import {getUid} from '../../util.js';
import {readImagePixel} from '../../webgpu/TileTexture.js';
import {TILE_SHADER} from '../../webgpu/shaders.js';
import WebGPULayerRenderer from './Layer.js';

/**
 * Uniforms for the image in one world.
 * @typedef {Object} ImageCopy
 * @property {GPUBuffer} uniformBuffer Uniform buffer.
 * @property {GPUBindGroup|null} bindGroup Bind group for the current texture.
 */

/**
 * @classdesc
 * WebGPU renderer for image layers.
 * @extends {WebGPULayerRenderer<import("../../layer/Image.js").default<import("../../source/Image.js").default>>}
 */
class WebGPUImageLayerRenderer extends WebGPULayerRenderer {
  /**
   * @param {import("../../layer/Image.js").default<import("../../source/Image.js").default>} layer Layer.
   */
  constructor(layer) {
    super(layer);

    /**
     * @type {import("../../Image.js").default|null}
     */
    this.image = null;

    /**
     * @private
     * @type {number}
     */
    this.renderedSourceRevision_ = 0;

    /**
     * The image and source revision the texture holds.
     * @private
     * @type {string}
     */
    this.textureKey_ = '';

    /**
     * @private
     * @type {GPUTexture|null}
     */
    this.texture_ = null;

    /**
     * @private
     * @type {GPURenderPipeline|null}
     */
    this.pipeline_ = null;

    /**
     * One entry for each world the image was visible in at the same time.
     * @private
     * @type {Array<ImageCopy>}
     */
    this.copies_ = [];

    /**
     * @private
     * @type {boolean|undefined}
     */
    this.bindGroupInterpolate_ = undefined;

    /**
     * @private
     * @type {Float32Array}
     */
    this.uniformData_ = new Float32Array(32);

    /**
     * @private
     * @type {import("../../transform.js").Transform}
     */
    this.transform_ = createTransform();

    /**
     * @protected
     * @type {import("../../Map.js").FrameState|null}
     */
    this.frameState = null;

    /**
     * Whether `renderFrame` left a draw for `renderDeferred`.
     * @private
     * @type {boolean}
     */
    this.pendingPaint_ = false;
  }

  /**
   * @override
   */
  afterHelperCreated() {
    this.clearCache();
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Ready.
   * @override
   */
  prepareFrameInternal(frameState) {
    const layerState = frameState.layerStatesArray[frameState.layerIndex];
    const viewState = frameState.viewState;
    const hints = frameState.viewHints;
    const imageSource = this.getLayer().getSource();

    let renderedExtent = /** @type {import("../../extent.js").Extent} */ (
      frameState.extent
    );
    if (layerState.extent !== undefined) {
      renderedExtent = getIntersection(
        renderedExtent,
        fromUserExtent(layerState.extent, viewState.projection),
      );
    }

    if (
      hints[ViewHint.ANIMATING] ||
      hints[ViewHint.INTERACTING] ||
      isEmpty(renderedExtent)
    ) {
      return !!this.image;
    }
    if (!imageSource) {
      this.image = null;
      return false;
    }
    if (
      !(
        /** @type {{rendered: (boolean|undefined)}} */ (
          /** @type {unknown} */ (this.getLayer())
        ).rendered
      ) &&
      this.renderedSourceRevision_ !== imageSource.getRevision()
    ) {
      this.image = null;
    }
    this.renderedSourceRevision_ = imageSource.getRevision();

    const image = imageSource.getImage(
      renderedExtent,
      viewState.resolution,
      frameState.pixelRatio,
      viewState.projection,
    );
    if (!image) {
      return !!this.image;
    }
    if (this.loadImage(image)) {
      this.image = image;
    } else if (image.getState() === ImageState.EMPTY) {
      this.image = null;
    }
    return !!this.image;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @param {HTMLElement|null} target Target.
   * @return {HTMLElement} Canvas.
   * @override
   */
  renderFrame(frameState, target) {
    this.frameState = frameState;
    const helper = this.helper;
    if (!helper) {
      return /** @type {HTMLElement} */ (target);
    }
    this.pendingPaint_ = true;
    if (!frameState.declutter) {
      this.paintFrame_(frameState);
    }
    return helper.getElement();
  }

  /**
   * Paint in ascending layer order once decluttered layers have placed their labels.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @override
   */
  renderDeferred(frameState) {
    if (!frameState.declutter) {
      return;
    }
    this.paintFrame_(frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @private
   */
  paintFrame_(frameState) {
    if (!this.pendingPaint_) {
      return;
    }
    this.pendingPaint_ = false;
    const helper = this.helper;
    if (!helper) {
      return;
    }
    this.preRender(frameState);
    helper.prepareDraw(frameState, false, this.getClearColor(frameState));
    this.drawImage_(frameState, helper.getRenderPass());
    helper.finalizeDraw(frameState);
    this.postRender(frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {GPURenderPassEncoder} pass Pass.
   * @private
   */
  drawImage_(frameState, pass) {
    const helper = /** @type {import("../../webgpu/Helper.js").default} */ (
      this.helper
    );
    const image = this.image;
    const img = image?.getImage();
    if (!image || !img || !img.width || !img.height) {
      return;
    }
    const imageExtent = image.getExtent();
    const offsets = getWorldOffsets(
      imageExtent,
      /** @type {import("../../extent.js").Extent} */ (frameState.extent),
      this.getWorldWidth_(frameState),
    );
    if (!offsets.length) {
      return;
    }
    const texture = this.uploadImage_(
      image,
      /** @type {GPUCopyExternalImageSource} */ (img),
    );
    const interpolate = this.getLayer().getSource()?.getInterpolate() ?? true;
    if (this.bindGroupInterpolate_ !== interpolate) {
      this.bindGroupInterpolate_ = interpolate;
      this.clearBindGroups_();
    }

    pass.setPipeline(this.getPipeline_());
    pass.setVertexBuffer(0, helper.getQuadBuffer());
    const layerExtent =
      frameState.layerStatesArray[frameState.layerIndex].extent;
    const clipExtent =
      layerExtent &&
      fromUserExtent(layerExtent, frameState.viewState.projection);
    offsets.forEach((offset, i) => {
      const extent = [
        imageExtent[0] + offset,
        imageExtent[1],
        imageExtent[2] + offset,
        imageExtent[3],
      ];
      const renderExtent = clipExtent
        ? getIntersection(extent, clipExtent)
        : extent;
      if (isEmpty(renderExtent)) {
        return;
      }
      const copy = this.getCopy_(i, texture, interpolate);
      this.writeUniforms_(frameState, copy, extent, renderExtent);
      pass.setBindGroup(0, copy.bindGroup);
      pass.draw(4);
    });
  }

  /**
   * @param {number} index Index of the visible world.
   * @param {GPUTexture} texture Texture.
   * @param {boolean} interpolate Interpolate between texels.
   * @return {ImageCopy} Uniform buffer and bind group.
   * @private
   */
  getCopy_(index, texture, interpolate) {
    const helper = /** @type {import("../../webgpu/Helper.js").default} */ (
      this.helper
    );
    this.copies_[index] ??= {
      uniformBuffer: helper.getDevice().createBuffer({
        size: this.uniformData_.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      bindGroup: null,
    };
    const copy = this.copies_[index];
    copy.bindGroup ??= helper.getDevice().createBindGroup({
      layout: this.getPipeline_().getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: copy.uniformBuffer}},
        {
          binding: 1,
          resource: interpolate
            ? helper.getLinearSampler()
            : helper.getNearestSampler(),
        },
        {binding: 2, resource: texture.createView({dimension: '2d-array'})},
      ],
    });
    return copy;
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {ImageCopy} copy Copy.
   * @param {import("../../extent.js").Extent} extent Extent of the copy.
   * @param {import("../../extent.js").Extent} renderExtent Part to draw.
   * @private
   */
  writeUniforms_(frameState, copy, extent, renderExtent) {
    const helper = /** @type {import("../../webgpu/Helper.js").default} */ (
      this.helper
    );
    const width = getWidth(extent);
    const height = getHeight(extent);
    // Texture coordinates to view pixels.
    const transform = multiplyTransform(
      setTransformFromArray(
        this.transform_,
        frameState.coordinateToPixelTransform,
      ),
      [width, 0, 0, -height, extent[0], extent[3]],
    );

    const data = this.uniformData_;
    data.fill(0);
    data.set(helper.worldToClip(frameState, transform), 0);
    // The shader clips in map units from the image's top left corner.
    data[16] = renderExtent[0] - extent[0];
    data[17] = renderExtent[1] - extent[3];
    data[18] = renderExtent[2] - extent[0];
    data[19] = renderExtent[3] - extent[3];
    data[21] = 1;
    data[22] = width;
    data[23] = height;
    data[24] = 1;
    // Layer opacity is applied by the canvas element.
    data[25] = 1;
    // The colors in the texture are premultiplied.
    data[26] = 1;
    helper.writeBuffer(copy.uniformBuffer, data);
  }

  /**
   * @private
   */
  clearBindGroups_() {
    for (const copy of this.copies_) {
      copy.bindGroup = null;
    }
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {number|undefined} The world width, or `undefined` if the source does not wrap.
   * @private
   */
  getWorldWidth_(frameState) {
    const projection = frameState.viewState.projection;
    if (!this.getLayer().getSource()?.getWrapX() || !projection.canWrapX()) {
      return undefined;
    }
    return getWidth(projection.getExtent());
  }

  /**
   * Upload the image unless the texture already holds it at the current
   * source revision. Sources like Raster draw new content into the same image.
   * @param {import("../../Image.js").default} image Image.
   * @param {GPUCopyExternalImageSource} img Image element.
   * @return {GPUTexture} Texture.
   * @private
   */
  uploadImage_(image, img) {
    const helper = /** @type {import("../../webgpu/Helper.js").default} */ (
      this.helper
    );
    const key = getUid(image) + ',' + this.renderedSourceRevision_;
    const texture = this.texture_;
    if (texture && key === this.textureKey_) {
      return texture;
    }
    this.textureKey_ = key;
    const {width, height} = /** @type {HTMLCanvasElement} */ (img);
    if (texture && texture.width === width && texture.height === height) {
      helper.copyTextureRegion(texture, img, 0, 0, width, height);
      return texture;
    }
    texture?.destroy();
    this.texture_ = helper.createTextureFromImage(img);
    this.clearBindGroups_();
    return this.texture_;
  }

  /**
   * @return {GPURenderPipeline} Pipeline.
   * @private
   */
  getPipeline_() {
    if (this.pipeline_) {
      return this.pipeline_;
    }
    const helper = /** @type {import("../../webgpu/Helper.js").default} */ (
      this.helper
    );
    const module = helper.createShaderModule(TILE_SHADER);
    const blend = {
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add',
    };
    this.pipeline_ = helper.getRenderPipeline('image', {
      layout: 'auto',
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 8,
            attributes: [{shaderLocation: 0, offset: 0, format: 'float32x2'}],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [
          {
            format: helper.getFormat(),
            blend: /** @type {GPUBlendState} */ ({color: blend, alpha: blend}),
          },
        ],
      },
      primitive: {topology: 'triangle-strip'},
    });
    return this.pipeline_;
  }

  /**
   * @param {import("../../pixel.js").Pixel} pixel Pixel.
   * @return {Uint8ClampedArray|null} Data at the pixel location.
   * @override
   */
  getData(pixel) {
    const frameState = this.frameState;
    const image = this.image;
    const img = image?.getImage();
    if (!frameState || !image || !img) {
      return null;
    }
    const coordinate = applyTransform(
      frameState.pixelToCoordinateTransform,
      pixel.slice(),
    );
    const layerExtent = this.getLayer().getExtent();
    if (
      layerExtent &&
      !containsCoordinate(
        fromUserExtent(layerExtent, frameState.viewState.projection),
        coordinate,
      )
    ) {
      return null;
    }
    const imageExtent = image.getExtent();
    if (this.getWorldWidth_(frameState)) {
      wrapXNearest(
        coordinate,
        frameState.viewState.projection,
        getCenter(imageExtent)[0],
      );
    }
    const col = Math.floor(
      (img.width * (coordinate[0] - imageExtent[0])) / getWidth(imageExtent),
    );
    if (col < 0 || col >= img.width) {
      return null;
    }
    const row = Math.floor(
      (img.height * (imageExtent[3] - coordinate[1])) / getHeight(imageExtent),
    );
    if (row < 0 || row >= img.height) {
      return null;
    }
    return readImagePixel(img, col, row);
  }

  /**
   * @override
   */
  clearCache() {
    this.texture_?.destroy();
    this.texture_ = null;
    this.textureKey_ = '';
    for (const copy of this.copies_) {
      copy.uniformBuffer.destroy();
    }
    this.copies_.length = 0;
    this.pipeline_ = null;
  }
}

export default WebGPUImageLayerRenderer;
