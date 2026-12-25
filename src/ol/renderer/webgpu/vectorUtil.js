/**
 * @module ol/renderer/webgpu/vectorUtil
 */
import {warn} from '../../console.js';
import Disposable from '../../Disposable.js';
import {fromUserExtent} from '../../proj.js';
import {ICON_STRIDE, SYMBOL_STRIDE} from '../../render/webgpu/buffers.js';
import {comparePaint} from '../../render/webgpu/drawOrder.js';
import {
  clearWidthCaches,
  GLYPH_INSTANCE_STRIDE,
} from '../../render/webgpu/glyphLayout.js';
import {fadeClock, LABEL_FADE_DURATION} from '../../render/webgpu/labelFade.js';
import {apply as applyTransform} from '../../transform.js';
import ViewHint from '../../ViewHint.js';
import {
  localCoordinateToPixel,
  projectionMatrixFromFrame,
} from '../../webgpu/reproj.js';
import {
  GLYPH_SHADER,
  ICON_SHADER,
  SYMBOL_SHADER,
  VECTOR_FILL_SHADER,
  VECTOR_FILL_WARPED_SHADER,
  VECTOR_STROKE_SHADER,
  VECTOR_STROKE_WARPED_SHADER,
  VECTOR_WARP_SHADER,
} from '../../webgpu/shaders.js';

export {ICON_STRIDE, SYMBOL_STRIDE};
export const MAX_RENDER_CLIP_EXTENTS = 64;
export const FRAME_UNIFORM_SIZE = 144;
export const VECTOR_FRAME_UNIFORM_SIZE =
  (40 + MAX_RENDER_CLIP_EXTENTS * 4) * Float32Array.BYTES_PER_ELEMENT;

/**
 * Maps framebuffer pixels into the unit square of a layer extent, as two rows
 * of an affine transform: `[ux, uy, u0, vx, vy, v0]`. Without an extent, every
 * pixel maps to the center.
 *
 * @param {import("../../Map.js").FrameState} frameState Frame.
 * @param {import("../../extent.js").Extent|undefined} extent Layer extent, in
 * user coordinates.
 * @param {Array<number>} out Output.
 * @return {Array<number>} Output.
 */
export function layerExtentClip(frameState, extent, out) {
  if (!extent) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0.5;
    out[3] = 0;
    out[4] = 0;
    out[5] = 0.5;
    return out;
  }
  const [minX, minY, maxX, maxY] = fromUserExtent(
    extent,
    frameState.viewState.projection,
  );
  const t = frameState.pixelToCoordinateTransform;
  const width = (maxX - minX) * frameState.pixelRatio;
  const height = (maxY - minY) * frameState.pixelRatio;
  out[0] = t[0] / width;
  out[1] = t[2] / width;
  out[2] = (t[4] - minX) / (maxX - minX);
  out[3] = t[1] / height;
  out[4] = t[3] / height;
  out[5] = (t[5] - minY) / (maxY - minY);
  return out;
}

/**
 * @param {Float32Array} data Uniform data.
 * @param {number} vOffset Index of the second row.
 * @param {Array<number>} clip Clip, see {@link layerExtentClip}.
 */
function writeLayerExtentClip(data, vOffset, clip) {
  data[16] = clip[0];
  data[17] = clip[1];
  data[18] = clip[2];
  data[vOffset] = clip[3];
  data[vOffset + 1] = clip[4];
  data[vOffset + 2] = clip[5];
}

/** @type {Array<number>} */
const NO_LAYER_EXTENT_CLIP = layerExtentClip(
  /** @type {any} */ (null),
  undefined,
  [],
);

/** @type {GPUBlendState} */
const BLEND = {
  color: {
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
  alpha: {
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
};

/**
 * Scratch transform for folding a batch's grid into the view transform.
 * @type {import("../../transform.js").Transform}
 */
const localTransform = [1, 0, 0, 1, 0, 0];

/**
 * @classdesc
 * Everything one batch needs on the GPU: geometry in local grid units, its
 * style table, a uniform buffer for the grid-to-clip matrix, and the bind
 * groups tying them together.
 *
 * Geometry is uploaded once. A camera change only rewrites the uniform buffer,
 * and the bind groups stay valid because every buffer they reference is owned
 * here.
 */
export class VectorGpuBuffers extends Disposable {
  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
   */
  constructor(helper, buffers) {
    super();

    /**
     * @type {import("../../render/webgpu/buffers.js").LocalGrid}
     */
    this.grid = buffers.grid;

    /**
     * @type {number}
     */
    this.fillIndexCount = buffers.fillIndices.length;

    /**
     * @type {number}
     */
    this.fillVertexCount = buffers.fillPositions.length / 2;

    /**
     * @type {number}
     */
    this.strokeIndexCount = buffers.strokeIndices.length;

    /**
     * @type {number}
     */
    this.strokeVertexCount = buffers.strokePositions.length / 2;

    /**
     * @private
     * @type {Array<GPUBuffer>}
     */
    this.owned_ = [];

    /**
     * @type {GPUBuffer|null}
     */
    this.fillPositionBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.fillStyleBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.fillExtrusionBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.fillIndexBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokePositionBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeAttributeBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeOffsetBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeStyleBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeIndexBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.styleBuffer = null;

    // Positions and stroke attributes are also read by the warp compute pass.
    const vertex =
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE;
    const index = GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST;
    if (this.fillIndexCount) {
      this.fillPositionBuffer = this.create_(
        helper,
        buffers.fillPositions,
        vertex,
      );
      this.fillStyleBuffer = this.create_(helper, buffers.fillStyles, vertex);
      if (buffers.fillExtrusions.length) {
        this.fillExtrusionBuffer = this.create_(
          helper,
          buffers.fillExtrusions,
          vertex,
        );
      }
      this.fillIndexBuffer = this.create_(helper, buffers.fillIndices, index);
    }
    if (this.strokeIndexCount) {
      this.strokePositionBuffer = this.create_(
        helper,
        buffers.strokePositions,
        vertex,
      );
      this.strokeAttributeBuffer = this.create_(
        helper,
        buffers.strokeAttributes,
        vertex,
      );
      if (buffers.strokeOffsets.length) {
        this.strokeOffsetBuffer = this.create_(
          helper,
          buffers.strokeOffsets,
          vertex,
        );
      }
      this.strokeStyleBuffer = this.create_(
        helper,
        buffers.strokeStyles,
        vertex,
      );
      this.strokeIndexBuffer = this.create_(
        helper,
        buffers.strokeIndices,
        index,
      );
    }
    if (this.fillIndexCount || this.strokeIndexCount) {
      this.styleBuffer = this.create_(
        helper,
        buffers.styles,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      );
    }

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.uniformBuffer_ =
      this.fillIndexCount || this.strokeIndexCount
        ? helper.getDevice().createBuffer({
            size: VECTOR_FRAME_UNIFORM_SIZE,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          })
        : null;

    /**
     * @private
     * @type {Map<string, {bindGroup: GPUBindGroup, texture: GPUTexture|null}>}
     */
    this.bindGroups_ = new Map();

    /**
     * Positions have been warped into the view projection by the compute pass.
     * @type {boolean}
     */
    this.warped = false;

    /**
     * Destroys buffers the warp pass needed only while it ran. Null once they
     * are gone. The pass submits and returns before the GPU is finished, so
     * this waits for that submission without blocking the frame.
     * @private
     * @type {((function(): void)|null)}
     */
    this.warpRelease_ = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.fillWarpedBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.fillWarpedExtrusionBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeWarpedBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeWarpedAttributeBuffer = null;

    /**
     * @type {GPUBuffer|null}
     */
    this.strokeWarpedOffsetBuffer = null;
  }

  /**
   * Project this batch's geometry into the view projection on the GPU.
   *
   * The heavy part, sampling proj4, already happened once when the grid was
   * built; this only interpolates it, and only when the grid changes.
   *
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {import("../../render/webgpu/warpGrid.js").WarpGrid} grid Warp grid.
   */
  applyWarp(helper, grid) {
    if (!grid.usable || !this.uniformBuffer_) {
      return;
    }
    const device = helper.getDevice();
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX;
    /** @type {Array<GPUBuffer>} */
    const retire = [];
    const nodeBuffer = this.create_(
      helper,
      grid.nodes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    );
    // Two buffers, because WebGPU forbids binding one buffer as both readable
    // and writable storage in the same bind group. Nothing reads or writes
    // them: a dispatch that has no attributes still has to bind something.
    const dummyRead = this.createSized_(
      device,
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    );
    const dummyWrite = this.createSized_(
      device,
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    );
    retire.push(nodeBuffer, dummyRead, dummyWrite);
    const pipeline = helper.getComputePipeline(
      'vector-warp',
      /** @type {any} */ ({}),
    );
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);

    /**
     * @param {number} vertexCount Vertices to warp.
     * @param {GPUBuffer} positions Packed int16 grid positions.
     * @param {GPUBuffer|null} inAttributes Stroke normals and widths.
     * @param {boolean} strokeMode Also warp normals.
     * @param {number} attributeStride Floats per attribute vertex.
     * @return {{outPositions: GPUBuffer, outAttributes: GPUBuffer}} Outputs.
     */
    const dispatch = (
      vertexCount,
      positions,
      inAttributes,
      strokeMode,
      attributeStride,
    ) => {
      // The compute pass overwrites every element, so the buffer does not
      // need to be cleared from the CPU first.
      const outPositions = this.createSized_(
        device,
        vertexCount * 4 * 4,
        storage,
      );
      const outAttributes = strokeMode
        ? this.createSized_(device, vertexCount * attributeStride * 4, storage)
        : dummyWrite;
      const uniformData = new ArrayBuffer(32);
      new Uint32Array(uniformData, 0, 4).set([
        grid.cells,
        vertexCount,
        strokeMode ? 1 : 0,
        attributeStride,
      ]);
      new Float32Array(uniformData, 16, 4).set([
        grid.cellSize,
        grid.maxEdge,
        grid.unitsPerCell[0],
        grid.unitsPerCell[1],
      ]);
      const uniforms = this.create_(
        helper,
        new Uint8Array(uniformData),
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      );
      retire.push(uniforms);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            {binding: 0, resource: {buffer: uniforms}},
            {binding: 1, resource: {buffer: nodeBuffer}},
            {binding: 2, resource: {buffer: positions}},
            {binding: 3, resource: {buffer: outPositions}},
            {binding: 4, resource: {buffer: inAttributes || dummyRead}},
            {binding: 5, resource: {buffer: outAttributes}},
          ],
        }),
      );
      pass.dispatchWorkgroups(Math.ceil(vertexCount / 64));
      return {outPositions, outAttributes};
    };

    if (this.fillIndexCount && this.fillPositionBuffer) {
      const fringed = !!this.fillExtrusionBuffer;
      const result = dispatch(
        this.fillVertexCount,
        this.fillPositionBuffer,
        this.fillExtrusionBuffer,
        fringed,
        3,
      );
      this.fillWarpedBuffer = result.outPositions;
      this.fillWarpedExtrusionBuffer = fringed ? result.outAttributes : null;
      if (this.fillPositionBuffer) {
        retire.push(this.fillPositionBuffer);
      }
      if (this.fillExtrusionBuffer) {
        retire.push(this.fillExtrusionBuffer);
      }
    }
    if (this.strokeIndexCount && this.strokePositionBuffer) {
      const result = dispatch(
        this.strokeVertexCount,
        this.strokePositionBuffer,
        this.strokeAttributeBuffer,
        true,
        5,
      );
      this.strokeWarpedBuffer = result.outPositions;
      this.strokeWarpedAttributeBuffer = result.outAttributes;
      if (this.strokePositionBuffer) {
        retire.push(this.strokePositionBuffer);
      }
      if (this.strokeAttributeBuffer) {
        retire.push(this.strokeAttributeBuffer);
      }
      if (this.strokeOffsetBuffer) {
        // Offsets turn with the line, as its normals do.
        const offsets = dispatch(
          this.strokeVertexCount,
          this.strokePositionBuffer,
          this.strokeOffsetBuffer,
          true,
          3,
        );
        this.strokeWarpedOffsetBuffer = offsets.outAttributes;
        retire.push(offsets.outPositions, this.strokeOffsetBuffer);
      }
    }

    pass.end();
    device.queue.submit([encoder.finish()]);
    this.retireAfterWarp_(device, retire);

    // Warped positions are absolute target offsets from the grid origin, so
    // drawing them only needs a translation.
    this.grid = {
      originX: grid.origin[0],
      originY: grid.origin[1],
      scaleX: 1,
      scaleY: 1,
    };
    this.warped = true;
    this.bindGroups_.clear();
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {ArrayBufferView} data Data.
   * @param {number} usage Usage.
   * @return {GPUBuffer} Buffer.
   * @private
   */
  create_(helper, data, usage) {
    const buffer = helper.createBuffer(data, usage);
    this.owned_.push(buffer);
    return buffer;
  }

  /**
   * A buffer the CPU never fills. The warp shader writes output buffers, and
   * the dummy bindings are there only to satisfy the layout.
   * @param {GPUDevice} device Device.
   * @param {number} size Size in bytes.
   * @param {number} usage Usage flags.
   * @return {GPUBuffer} Buffer.
   * @private
   */
  createSized_(device, size, usage) {
    const buffer = device.createBuffer({
      size: Math.max(4, size),
      usage,
    });
    this.owned_.push(buffer);
    return buffer;
  }

  /**
   * Drop one-shot warp buffers once the submission that used them has
   * finished. Drawing keeps the warped results, which stay in `owned_`.
   * @param {GPUDevice} device Device.
   * @param {Array<GPUBuffer>} buffers Buffers.
   * @private
   */
  retireAfterWarp_(device, buffers) {
    for (const buffer of buffers) {
      const index = this.owned_.indexOf(buffer);
      if (index >= 0) {
        this.owned_.splice(index, 1);
      }
    }
    this.warpRelease_ = () => {
      this.warpRelease_ = null;
      for (const buffer of buffers) {
        buffer.destroy();
      }
    };
    device.queue.onSubmittedWorkDone().finally(() => this.warpRelease_?.());
  }

  /**
   * @return {boolean} There is something to draw.
   */
  hasGeometry() {
    return !!this.uniformBuffer_;
  }

  /**
   * Point the batch at the current camera. This is the only per-frame GPU work
   * for geometry that has not changed.
   *
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {Float32Array} data Scratch uniform data.
   * @param {Float32Array} projMat Scratch projection matrix.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {number} hitDetection Hit flag.
   * @param {number} [worldOffset] X offset in view coordinates.
   * @param {Array<import("../../extent.js").Extent>|null} [clipExtents] Regions in world coordinates to draw.
   * @param {Array<number>} [extentClip] Layer extent clip, see {@link layerExtentClip}.
   */
  writeUniforms(
    helper,
    data,
    projMat,
    frameState,
    hitDetection,
    worldOffset,
    clipExtents,
    extentClip = NO_LAYER_EXTENT_CLIP,
  ) {
    if (!this.uniformBuffer_) {
      return;
    }
    const grid = this.grid;
    localCoordinateToPixel(
      frameState.coordinateToPixelTransform,
      grid.originX + (worldOffset || 0),
      grid.originY,
      grid.scaleX,
      grid.scaleY,
      localTransform,
    );
    projectionMatrixFromFrame(frameState, localTransform, projMat);
    data.fill(0);
    data.set(projMat, 0);
    writeLayerExtentClip(data, 36 + MAX_RENDER_CLIP_EXTENTS * 4, extentClip);
    data[20] = frameState.size[0];
    data[21] = frameState.size[1];
    // Layer opacity is applied by the canvas element, once, after every draw.
    data[22] = 1;
    data[23] = hitDetection;
    data[24] = fadeClock(frameState.time || 0);
    data[25] = LABEL_FADE_DURATION;
    data[26] = 1 / frameState.viewState.resolution;
    data[27] = frameState.viewState.rotation;
    // Canvas starts fill patterns at the pixel of map coordinate [0, 0], in
    // steps of 512 CSS pixels.
    const pixelRatio = frameState.pixelRatio;
    const origin = applyTransform(
      frameState.coordinateToPixelTransform,
      [0, 0],
    );
    data[28] = pixelRatio;
    data[30] = (origin[0] * pixelRatio) % (512 * pixelRatio);
    data[31] = (origin[1] * pixelRatio) % (512 * pixelRatio);
    const clips = clipExtents || [];
    // Drawing the whole batch is safer than dropping geometry if an unusually
    // large viewport exhausts the fixed-size uniform array.
    const clipCount =
      clips.length <= MAX_RENDER_CLIP_EXTENTS ? clips.length : 0;
    new Uint32Array(data.buffer)[32] = clipCount;
    for (let i = 0; i < clipCount; ++i) {
      const extent = /** @type {import("../../extent.js").Extent} */ (clips[i]);
      const offset = 36 + i * 4;
      const minX =
        (extent[0] - (worldOffset || 0) - grid.originX) / grid.scaleX;
      const minY = (extent[1] - grid.originY) / grid.scaleY;
      const maxX =
        (extent[2] - (worldOffset || 0) - grid.originX) / grid.scaleX;
      const maxY = (extent[3] - grid.originY) / grid.scaleY;
      data[offset] = Math.min(minX, maxX);
      data[offset + 1] = Math.min(minY, maxY);
      data[offset + 2] = Math.max(minX, maxX);
      data[offset + 3] = Math.max(minY, maxY);
    }
    helper.writeBuffer(this.uniformBuffer_, data);
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {string} name Pipeline name.
   * @param {GPURenderPipeline} pipeline Pipeline.
   * @param {GPUTexture} [texture] Pattern texture bound at binding 2.
   * @return {GPUBindGroup} Bind group.
   */
  getBindGroup(helper, name, pipeline, texture) {
    const cached = this.bindGroups_.get(name);
    if (cached && cached.texture === (texture || null)) {
      return cached.bindGroup;
    }
    /** @type {Array<GPUBindGroupEntry>} */
    const entries = [
      {
        binding: 0,
        resource: {buffer: /** @type {GPUBuffer} */ (this.uniformBuffer_)},
      },
      {
        binding: 1,
        resource: {buffer: /** @type {GPUBuffer} */ (this.styleBuffer)},
      },
    ];
    if (texture) {
      entries.push({binding: 2, resource: texture.createView()});
    }
    const bindGroup = helper.getDevice().createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries,
    });
    this.bindGroups_.set(name, {bindGroup, texture: texture || null});
    return bindGroup;
  }

  /**
   * @override
   */
  disposeInternal() {
    this.warpRelease_?.();
    for (const buffer of this.owned_) {
      buffer.destroy();
    }
    this.owned_.length = 0;
    this.uniformBuffer_?.destroy();
    this.uniformBuffer_ = null;
    this.bindGroups_.clear();
    this.fillPositionBuffer = null;
    this.fillStyleBuffer = null;
    this.fillExtrusionBuffer = null;
    this.fillIndexBuffer = null;
    this.strokePositionBuffer = null;
    this.strokeAttributeBuffer = null;
    this.strokeOffsetBuffer = null;
    this.strokeStyleBuffer = null;
    this.strokeIndexBuffer = null;
    this.styleBuffer = null;
    this.fillWarpedBuffer = null;
    this.strokeWarpedBuffer = null;
    this.strokeWarpedAttributeBuffer = null;
    this.strokeWarpedOffsetBuffer = null;
  }
}

/**
 * @classdesc
 * One uniform buffer plus the bind groups that reference it.
 *
 * `queue.writeBuffer` lands before the encoded pass runs, so draws that need
 * different matrices in one pass need one slot each. Slots persist across
 * frames, which lets their bind groups be cached too.
 */
export class FrameUniformSlot extends Disposable {
  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   */
  constructor(helper) {
    super();

    /**
     * @type {GPUBuffer}
     */
    this.buffer = helper.getDevice().createBuffer({
      size: FRAME_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    /**
     * @private
     * @type {Map<string, {bindGroup: GPUBindGroup, texture: GPUTexture|null}>}
     */
    this.bindGroups_ = new Map();
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {Float32Array} data Scratch uniform data.
   * @param {Float32Array} projMat Scratch projection matrix.
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {number} hitDetection Hit flag.
   * @param {number} [worldOffset] X offset in view coordinates.
   * @param {number} [originX] Origin x already subtracted from label anchors.
   * @param {number} [originY] Origin y already subtracted from label anchors.
   * @param {Array<number>} [extentClip] Layer extent clip, see {@link layerExtentClip}.
   */
  write(
    helper,
    data,
    projMat,
    frameState,
    hitDetection,
    worldOffset,
    originX,
    originY,
    extentClip = NO_LAYER_EXTENT_CLIP,
  ) {
    // Fold the origin in here, while the coordinates are still float64. Doing
    // the same subtraction in the shader shakes the label, because both the
    // anchor and the view translation are too large for float32.
    localCoordinateToPixel(
      frameState.coordinateToPixelTransform,
      (originX || 0) + (worldOffset || 0),
      originY || 0,
      1,
      1,
      localTransform,
    );
    projectionMatrixFromFrame(frameState, localTransform, projMat);
    data.fill(0);
    data.set(projMat, 0);
    writeLayerExtentClip(data, 28, extentClip);
    data[20] = frameState.size[0];
    data[21] = frameState.size[1];
    // Layer opacity is applied by the canvas element, once, after every draw.
    data[22] = 1;
    data[23] = hitDetection;
    data[24] = fadeClock(frameState.time || 0);
    data[25] = LABEL_FADE_DURATION;
    data[26] = 1 / frameState.viewState.resolution;
    data[27] = frameState.viewState.rotation;
    const hints = frameState.viewHints;
    const moving = hints[ViewHint.ANIMATING] || hints[ViewHint.INTERACTING];
    data[32] = moving ? 0 : frameState.pixelRatio;
    helper.writeBuffer(this.buffer, data);
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {string} name Pipeline name.
   * @param {GPURenderPipeline} pipeline Pipeline.
   * @param {GPUTexture} [texture] Texture bound at binding 2, with a sampler at 1.
   * @return {GPUBindGroup} Bind group.
   */
  getBindGroup(helper, name, pipeline, texture) {
    const cached = this.bindGroups_.get(name);
    if (cached && cached.texture === (texture || null)) {
      return cached.bindGroup;
    }
    /** @type {Array<GPUBindGroupEntry>} */
    const entries = [{binding: 0, resource: {buffer: this.buffer}}];
    if (texture) {
      entries.push(
        {binding: 1, resource: helper.getLinearSampler()},
        {binding: 2, resource: texture.createView()},
      );
    }
    const bindGroup = helper.getDevice().createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries,
    });
    this.bindGroups_.set(name, {bindGroup, texture: texture || null});
    return bindGroup;
  }

  /**
   * @override
   */
  disposeInternal() {
    this.bindGroups_.clear();
    this.buffer.destroy();
  }
}

/**
 * @param {number} worldOffset X offset in view coordinates.
 * @param {number} originX Label origin x.
 * @param {number} originY Label origin y.
 * @return {string} Key for a uniform slot.
 */
function uniformKey(worldOffset, originX, originY) {
  return `${worldOffset}/${originX}/${originY}`;
}

/**
 * @classdesc
 * A pool of {@link FrameUniformSlot}, one per distinct world offset and label
 * origin in a frame.
 *
 * Tiles that share a world offset still need separate matrices when their
 * anchors are stored relative to different origins.
 */
export class FrameUniformPool extends Disposable {
  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   */
  constructor(helper) {
    super();

    /**
     * @private
     */
    this.helper_ = helper;

    /**
     * @private
     * @type {Array<FrameUniformSlot>}
     */
    this.slots_ = [];

    /**
     * @private
     * @type {Float32Array}
     */
    this.data_ = new Float32Array(FRAME_UNIFORM_SIZE / 4);

    /**
     * @private
     * @type {Float32Array}
     */
    this.projMat_ = new Float32Array(16);

    /**
     * @private
     * @type {Map<string, FrameUniformSlot>}
     */
    this.byOffset_ = new Map();

    /**
     * @private
     * @type {Array<number>}
     */
    this.extentClip_ = NO_LAYER_EXTENT_CLIP;
  }

  /**
   * Forget which slots were handed out for the previous frame.
   * @param {Array<number>} [extentClip] Layer extent clip, see {@link layerExtentClip}.
   */
  begin(extentClip = NO_LAYER_EXTENT_CLIP) {
    this.byOffset_.clear();
    this.extentClip_ = extentClip;
  }

  /**
   * A slot holding uniforms for one world offset, label origin and hit flag,
   * written at most once per frame.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {number} [worldOffset] X offset in view coordinates.
   * @param {number} [hitDetection] Hit flag.
   * @param {number} [originX] Origin x already subtracted from label anchors.
   * @param {number} [originY] Origin y already subtracted from label anchors.
   * @return {FrameUniformSlot} Slot.
   */
  get(frameState, worldOffset = 0, hitDetection = 0, originX = 0, originY = 0) {
    const key = uniformKey(worldOffset, originX, originY) + '/' + hitDetection;
    const existing = this.byOffset_.get(key);
    if (existing) {
      return existing;
    }
    const index = this.byOffset_.size;
    let slot = this.slots_[index];
    if (!slot) {
      slot = new FrameUniformSlot(this.helper_);
      this.slots_[index] = slot;
    }
    slot.write(
      this.helper_,
      this.data_,
      this.projMat_,
      frameState,
      hitDetection,
      worldOffset,
      originX,
      originY,
      this.extentClip_,
    );
    this.byOffset_.set(key, slot);
    return slot;
  }

  /**
   * @override
   */
  disposeInternal() {
    for (const slot of this.slots_) {
      slot.dispose();
    }
    this.slots_.length = 0;
    this.byOffset_.clear();
  }
}

/**
 * Projection uniforms for one label batch.
 *
 * Anchors are stored relative to the batch grid origin. Adding that origin in
 * this matrix, in float64, keeps the shader from cancelling two huge float32
 * terms. That cancellation is what shakes labels while zooming.
 *
 * @param {FrameUniformPool} pool Pool.
 * @param {import("../../Map.js").FrameState} frameState Frame.
 * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
 * @param {number} [worldOffset] X offset in view coordinates.
 * @param {number} [hitDetection] Hit flag.
 * @return {FrameUniformSlot} Slot.
 */
export function labelUniforms(
  pool,
  frameState,
  buffers,
  worldOffset = 0,
  hitDetection = 0,
) {
  const grid = buffers.grid;
  return pool.get(
    frameState,
    worldOffset,
    hitDetection,
    grid ? grid.originX : 0,
    grid ? grid.originY : 0,
  );
}

/**
 * Creates a fill pipeline, and one suffixed `-unfringed` for batches without
 * fringes, which have no fringe buffer.
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {string} name Pipeline name.
 * @param {GPUShaderModule} module Fill shader.
 * @param {GPUVertexBufferLayout} positions Position buffer layout.
 */
function createFillPipelines(helper, name, module, positions) {
  /** @type {Array<GPUVertexBufferLayout>} */
  const buffers = [
    positions,
    {
      arrayStride: 4,
      attributes: [{shaderLocation: 1, offset: 0, format: 'uint32'}],
    },
  ];
  /** @type {GPUVertexBufferLayout} */
  const fringe = {
    arrayStride: 12,
    attributes: [{shaderLocation: 2, offset: 0, format: 'float32x3'}],
  };
  for (const fringed of [true, false]) {
    helper.getRenderPipeline(fringed ? name : name + '-unfringed', {
      layout: 'auto',
      vertex: {
        module,
        entryPoint: fringed ? 'vs_main' : 'vs_unfringed',
        buffers: fringed ? [...buffers, fringe] : buffers,
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{format: helper.getFormat(), blend: BLEND}],
      },
      primitive: {topology: 'triangle-list'},
    });
  }
}

/**
 * Creates a stroke pipeline, and one suffixed `-offset` for batches with line
 * offsets, which have an offset buffer.
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {string} name Pipeline name.
 * @param {GPUShaderModule} module Stroke shader.
 * @param {GPUVertexBufferLayout} positions Position buffer layout.
 */
function createStrokePipelines(helper, name, module, positions) {
  /** @type {Array<GPUVertexBufferLayout>} */
  const buffers = [
    positions,
    {
      arrayStride: 20,
      attributes: [
        {shaderLocation: 1, offset: 0, format: 'float32x4'},
        {shaderLocation: 3, offset: 16, format: 'float32'},
      ],
    },
    {
      arrayStride: 4,
      attributes: [{shaderLocation: 2, offset: 0, format: 'uint32'}],
    },
  ];
  /** @type {GPUVertexBufferLayout} */
  const offsets = {
    arrayStride: 12,
    attributes: [{shaderLocation: 4, offset: 0, format: 'float32x3'}],
  };
  for (const offset of [false, true]) {
    helper.getRenderPipeline(offset ? name + '-offset' : name, {
      layout: 'auto',
      vertex: {
        module,
        entryPoint: offset ? 'vs_offset' : 'vs_main',
        buffers: offset ? [...buffers, offsets] : buffers,
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{format: helper.getFormat(), blend: BLEND}],
      },
      primitive: {topology: 'triangle-list'},
    });
  }
}

/**
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 */
export function createVectorPipelines(helper) {
  const format = helper.getFormat();
  createFillPipelines(
    helper,
    'vector-fill',
    helper.createShaderModule(VECTOR_FILL_SHADER),
    {
      arrayStride: 4,
      attributes: [{shaderLocation: 0, offset: 0, format: 'sint16x2'}],
    },
  );

  const warpModule = helper.createShaderModule(VECTOR_WARP_SHADER);
  helper.getComputePipeline('vector-warp', {
    layout: 'auto',
    compute: {module: warpModule, entryPoint: 'main'},
  });

  createFillPipelines(
    helper,
    'vector-fill-warped',
    helper.createShaderModule(VECTOR_FILL_WARPED_SHADER),
    {
      arrayStride: 16,
      attributes: [{shaderLocation: 0, offset: 0, format: 'float32x3'}],
    },
  );

  createStrokePipelines(
    helper,
    'vector-stroke-warped',
    helper.createShaderModule(VECTOR_STROKE_WARPED_SHADER),
    {
      arrayStride: 16,
      attributes: [{shaderLocation: 0, offset: 0, format: 'float32x3'}],
    },
  );
  createStrokePipelines(
    helper,
    'vector-stroke',
    helper.createShaderModule(VECTOR_STROKE_SHADER),
    {
      arrayStride: 4,
      attributes: [{shaderLocation: 0, offset: 0, format: 'sint16x2'}],
    },
  );

  const symbolModule = helper.createShaderModule(SYMBOL_SHADER);
  helper.getRenderPipeline('vector-symbol', {
    layout: 'auto',
    vertex: {
      module: symbolModule,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{shaderLocation: 5, offset: 0, format: 'float32x2'}],
        },
        {
          arrayStride: SYMBOL_STRIDE * 4,
          stepMode: 'instance',
          attributes: [
            {shaderLocation: 0, offset: 0, format: 'float32x2'},
            {shaderLocation: 1, offset: 8, format: 'float32x2'},
            {shaderLocation: 2, offset: 16, format: 'float32x2'},
            {shaderLocation: 3, offset: 24, format: 'float32x4'},
            {shaderLocation: 4, offset: 40, format: 'float32x4'},
            {shaderLocation: 7, offset: 56, format: 'float32x4'},
            {shaderLocation: 8, offset: 72, format: 'float32x2'},
          ],
        },
        {
          arrayStride: 12,
          stepMode: 'instance',
          attributes: [{shaderLocation: 6, offset: 0, format: 'float32x3'}],
        },
      ],
    },
    fragment: {
      module: symbolModule,
      entryPoint: 'fs_main',
      targets: [{format, blend: BLEND}],
    },
    primitive: {topology: 'triangle-strip'},
  });

  const iconModule = helper.createShaderModule(ICON_SHADER);
  helper.getRenderPipeline('vector-icon', {
    layout: 'auto',
    vertex: {
      module: iconModule,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{shaderLocation: 8, offset: 0, format: 'float32x2'}],
        },
        {
          arrayStride: ICON_STRIDE * 4,
          stepMode: 'instance',
          attributes: [
            {shaderLocation: 0, offset: 0, format: 'float32x2'},
            {shaderLocation: 1, offset: 8, format: 'float32x2'},
            {shaderLocation: 2, offset: 16, format: 'float32x2'},
            {shaderLocation: 3, offset: 24, format: 'float32x4'},
            {shaderLocation: 4, offset: 40, format: 'float32x4'},
            {shaderLocation: 5, offset: 56, format: 'float32'},
            {shaderLocation: 6, offset: 60, format: 'float32'},
            {shaderLocation: 7, offset: 64, format: 'float32'},
          ],
        },
        {
          arrayStride: 12,
          stepMode: 'instance',
          attributes: [{shaderLocation: 9, offset: 0, format: 'float32x3'}],
        },
      ],
    },
    fragment: {
      module: iconModule,
      entryPoint: 'fs_main',
      targets: [{format, blend: BLEND}],
    },
    primitive: {topology: 'triangle-strip'},
  });

  const glyphModule = helper.createShaderModule(GLYPH_SHADER);
  /**
   * @param {string} fragmentEntryPoint Fragment entry point.
   * @return {GPURenderPipelineDescriptor} Pipeline descriptor.
   */
  const glyphPipeline = (fragmentEntryPoint) => ({
    layout: 'auto',
    vertex: {
      module: glyphModule,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{shaderLocation: 8, offset: 0, format: 'float32x2'}],
        },
        {
          arrayStride: GLYPH_INSTANCE_STRIDE * 4,
          stepMode: 'instance',
          attributes: [
            {shaderLocation: 0, offset: 0, format: 'float32x2'},
            {shaderLocation: 1, offset: 8, format: 'float32x2'},
            {shaderLocation: 2, offset: 16, format: 'float32x2'},
            {shaderLocation: 3, offset: 24, format: 'float32x4'},
            {shaderLocation: 4, offset: 40, format: 'float32x4'},
            {shaderLocation: 5, offset: 56, format: 'float32x4'},
            {shaderLocation: 6, offset: 72, format: 'float32x4'},
            {shaderLocation: 7, offset: 88, format: 'float32'},
            {shaderLocation: 10, offset: 92, format: 'float32'},
            {shaderLocation: 11, offset: 96, format: 'float32x2'},
          ],
        },
        {
          arrayStride: 12,
          stepMode: 'instance',
          attributes: [{shaderLocation: 9, offset: 0, format: 'float32x3'}],
        },
      ],
    },
    fragment: {
      module: glyphModule,
      entryPoint: fragmentEntryPoint,
      targets: [{format, blend: BLEND}],
    },
    primitive: {topology: 'triangle-strip'},
  });
  helper.getRenderPipeline('vector-glyph-halo', glyphPipeline('fs_halo'));
  helper.getRenderPipeline('vector-glyph-fill', glyphPipeline('fs_fill'));
}

/**
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {VectorGpuBuffers} gpu Batch geometry.
 * @param {GPUTexture} patternTexture Pattern atlas texture.
 * @param {number} [start] First index.
 * @param {number} [count] Index count. The whole buffer when omitted.
 * @param {GPURenderPassEncoder|GPURenderBundleEncoder} [encoder] Encoder.
 * @param {PaintEncoderState} [state] Encoder state shared by adjacent draws.
 */
export function drawFills(
  helper,
  gpu,
  patternTexture,
  start = 0,
  count,
  encoder,
  state,
) {
  const indexCount = count === undefined ? gpu.fillIndexCount : count;
  if (!indexCount || !gpu.fillPositionBuffer || !gpu.fillIndexBuffer) {
    return;
  }
  const warped = gpu.warped && gpu.fillWarpedBuffer;
  const extrusions = warped
    ? gpu.fillWarpedExtrusionBuffer
    : gpu.fillExtrusionBuffer;
  const name =
    (warped ? 'vector-fill-warped' : 'vector-fill') +
    (extrusions ? '' : '-unfringed');
  const pipeline = helper.getRenderPipeline(name, /** @type {any} */ ({}));
  const pass = encoder || helper.getRenderPass();
  if (!state || state.pipeline !== pipeline) {
    pass.setPipeline(pipeline);
    if (state) {
      state.pipeline = pipeline;
    }
  }
  pass.setBindGroup(
    0,
    gpu.getBindGroup(helper, name, pipeline, patternTexture),
  );
  pass.setVertexBuffer(
    0,
    warped ? gpu.fillWarpedBuffer : gpu.fillPositionBuffer,
  );
  pass.setVertexBuffer(1, gpu.fillStyleBuffer);
  if (extrusions) {
    pass.setVertexBuffer(2, extrusions);
  }
  pass.setIndexBuffer(gpu.fillIndexBuffer, 'uint32');
  pass.drawIndexed(indexCount, 1, start);
}

/**
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {VectorGpuBuffers} gpu Batch geometry.
 * @param {number} [start] First index.
 * @param {number} [count] Index count. The whole buffer when omitted.
 * @param {GPURenderPassEncoder|GPURenderBundleEncoder} [encoder] Encoder.
 * @param {PaintEncoderState} [state] Encoder state shared by adjacent draws.
 */
export function drawStrokes(helper, gpu, start = 0, count, encoder, state) {
  const indexCount = count === undefined ? gpu.strokeIndexCount : count;
  if (!indexCount || !gpu.strokePositionBuffer || !gpu.strokeIndexBuffer) {
    return;
  }
  const warped = gpu.warped && gpu.strokeWarpedBuffer;
  const offsets = warped
    ? gpu.strokeWarpedOffsetBuffer
    : gpu.strokeOffsetBuffer;
  const name =
    (warped ? 'vector-stroke-warped' : 'vector-stroke') +
    (offsets ? '-offset' : '');
  const pipeline = helper.getRenderPipeline(name, /** @type {any} */ ({}));
  const pass = encoder || helper.getRenderPass();
  if (!state || state.pipeline !== pipeline) {
    pass.setPipeline(pipeline);
    if (state) {
      state.pipeline = pipeline;
    }
  }
  pass.setBindGroup(0, gpu.getBindGroup(helper, name, pipeline));
  pass.setVertexBuffer(
    0,
    warped ? gpu.strokeWarpedBuffer : gpu.strokePositionBuffer,
  );
  pass.setVertexBuffer(
    1,
    warped ? gpu.strokeWarpedAttributeBuffer : gpu.strokeAttributeBuffer,
  );
  pass.setVertexBuffer(2, gpu.strokeStyleBuffer);
  if (offsets) {
    pass.setVertexBuffer(3, offsets);
  }
  pass.setIndexBuffer(gpu.strokeIndexBuffer, 'uint32');
  pass.drawIndexed(indexCount, 1, start);
}

/**
 * One batch's commands, drawn with that batch's grid and world offset.
 *
 * @typedef {Object} PaintBatch
 * @property {Array<import("../../render/webgpu/drawOrder.js").DrawCommand>} commands Commands.
 * @property {number} tileOrder Tile draw order.
 * @property {VectorGpuBuffers|null} gpu Geometry, or null for labels only.
 * @property {import("./LabelRenderer.js").default|null} labels Label renderer.
 * @property {FrameUniformSlot|null} slot Label uniforms.
 * @property {function(): void} prepare Writes this batch's geometry uniforms.
 * @property {boolean} [labelsOnly] Skip fills and strokes.
 * @property {number} [fontGeneration] Font atlas generation the labels sample.
 * @property {number} [imageGeneration] Image atlas generation the batch samples.
 */

/**
 * Pipeline state while one paint plan is encoded.
 *
 * @typedef {Object} PaintEncoderState
 * @property {GPURenderPipeline|null} pipeline Last bound pipeline.
 */

/**
 * Stable draw commands recorded once and replayed while only uniforms and
 * opacity buffers change.
 *
 * @typedef {Object} PaintCache
 * @property {Array<PaintBatch>} [batches] Batch references used by the bundle.
 * @property {GPUTexture} [patternTexture] Pattern/icon atlas texture.
 * @property {number} [fontRevision] Font atlas revision. Changes when a page
 *     texture object is replaced, not when new texels are copied into it.
 * @property {GPURenderBundle} [bundle] Recorded draw commands.
 * @property {Array<number>} [labelVersions] Draw version of each batch's labels.
 * @property {Array<PaintRun>} [runs] The draws of the batches, in paint order.
 */

/**
 * Adjacent commands of a batch that are one draw.
 *
 * @typedef {Object} PaintRun
 * @property {number} batch Batch index.
 * @property {import("../../render/webgpu/drawOrder.js").DrawCommand["pipeline"]} pipeline Pipeline.
 * @property {number} start First index or instance.
 * @property {number} count Index or instance count.
 */

/**
 * @param {PaintCache} cache Cache.
 * @param {Array<PaintBatch>} batches Current batches.
 * @param {GPUTexture} patternTexture Pattern texture.
 * @param {number} fontRevision Font atlas revision.
 * @return {boolean} The bundle can be reused.
 */
function paintBundleMatches(cache, batches, patternTexture, fontRevision) {
  if (
    !cache.bundle ||
    cache.patternTexture !== patternTexture ||
    cache.fontRevision !== fontRevision
  ) {
    return false;
  }
  const versions = /** @type {Array<number>} */ (cache.labelVersions);
  for (let i = 0; i < batches.length; ++i) {
    if (versions[i] !== (batches[i].labels?.getDrawVersion() ?? 0)) {
      return false;
    }
  }
  return true;
}

/**
 * @param {PaintCache} cache Cache.
 * @param {Array<PaintBatch>} batches Current batches.
 * @return {boolean} The runs can be reused.
 */
function paintRunsMatch(cache, batches) {
  if (!cache.runs || cache.batches?.length !== batches.length) {
    return false;
  }
  for (let i = 0; i < batches.length; ++i) {
    const previous = /** @type {Array<PaintBatch>} */ (cache.batches)[i];
    const current = batches[i];
    if (
      previous.commands !== current.commands ||
      previous.tileOrder !== current.tileOrder ||
      previous.gpu !== current.gpu ||
      previous.labels !== current.labels ||
      previous.labelsOnly !== current.labelsOnly ||
      previous.slot !== current.slot
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The image texture a batch samples. The current one, unless the batch was
 * built before the atlas started over.
 * @param {import("../../webgpu/ImageAtlas.js").default} imageAtlas Image atlas.
 * @param {number|undefined} generation Batch generation.
 * @param {GPUTexture} current Texture of the current generation.
 * @return {GPUTexture} Texture.
 */
function imageTextureFor(imageAtlas, generation, current) {
  if (generation === undefined || generation === imageAtlas.getGeneration()) {
    return current;
  }
  return imageAtlas.getTexture(generation) || current;
}

/**
 * The draws of the batches in one painter's order. Adjacent ranges that share
 * a pipeline and sit next to each other in the same batch become one draw.
 * @param {Array<PaintBatch>} batches Batches.
 * @return {Array<PaintRun>} Runs.
 */
function paintRuns(batches) {
  /** @type {Array<{batch: number, tileOrder: number, command: import("../../render/webgpu/drawOrder.js").DrawCommand}>} */
  const items = [];
  for (let i = 0; i < batches.length; ++i) {
    const batch = batches[i];
    const commands = batch.commands || [];
    for (let c = 0; c < commands.length; ++c) {
      const command = commands[c];
      if (
        batch.labelsOnly &&
        (command.pipeline === 'fill' || command.pipeline === 'stroke')
      ) {
        continue;
      }
      items.push({batch: i, tileOrder: batch.tileOrder, command});
    }
  }
  items.sort((a, b) =>
    comparePaint(a.command, a.tileOrder, b.command, b.tileOrder),
  );
  /** @type {Array<PaintRun>} */
  const runs = [];
  for (let i = 0; i < items.length;) {
    const first = items[i];
    let count = first.command.count;
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (
        next.batch !== first.batch ||
        next.command.pipeline !== first.command.pipeline ||
        next.command.start !== first.command.start + count
      ) {
        break;
      }
      count += next.command.count;
      ++j;
    }
    runs.push({
      batch: first.batch,
      pipeline: first.command.pipeline,
      start: first.command.start,
      count,
    });
    i = j;
  }
  return runs;
}

/**
 * Draw every batch in one painter's order.
 *
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {Array<PaintBatch>} batches Batches.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {import("../../webgpu/ImageAtlas.js").default} imageAtlas Image atlas.
 * @param {GPUBuffer|null} cornerBuffer Corner quad.
 * @param {PaintCache} [cache] Render bundle cache.
 */
export function paintBatches(
  helper,
  batches,
  atlas,
  imageAtlas,
  cornerBuffer,
  cache,
) {
  const patternTexture = imageAtlas.upload(helper);
  const fontRevision = atlas.upload(helper);
  const currentImage = imageAtlas.getGeneration();
  const currentFont = atlas.getGeneration();
  // A batch built before the atlas started over samples the retained texture.
  // Recording that mixes with the current one, so the bundle is not reused.
  const retainedAtlas = batches.some(
    (batch) =>
      (batch.imageGeneration !== undefined &&
        batch.imageGeneration !== currentImage) ||
      (batch.fontGeneration !== undefined &&
        batch.fontGeneration !== currentFont),
  );
  for (const batch of batches) {
    batch.prepare();
    batch.labels?.prepareDraw(helper);
  }
  const cachedRuns = cache && !retainedAtlas && paintRunsMatch(cache, batches);
  if (
    cache &&
    cachedRuns &&
    paintBundleMatches(cache, batches, patternTexture, fontRevision)
  ) {
    helper
      .getRenderPass()
      .executeBundles([/** @type {GPURenderBundle} */ (cache.bundle)]);
    return;
  }
  const runs =
    cache && cachedRuns
      ? /** @type {Array<PaintRun>} */ (cache.runs)
      : paintRuns(batches);
  const encoder =
    cache && !retainedAtlas
      ? helper.getDevice().createRenderBundleEncoder({
          colorFormats: [helper.getFormat()],
        })
      : undefined;
  /** @type {PaintEncoderState} */
  const state = {pipeline: null};
  for (const run of runs) {
    const first = {batch: batches[run.batch], command: run};
    const count = run.count;
    const pipeline = first.command.pipeline;
    if (pipeline === 'fill' && first.batch.gpu) {
      drawFills(
        helper,
        first.batch.gpu,
        imageTextureFor(
          imageAtlas,
          first.batch.imageGeneration,
          patternTexture,
        ),
        first.command.start,
        count,
        encoder,
        state,
      );
    } else if (pipeline === 'stroke' && first.batch.gpu) {
      drawStrokes(
        helper,
        first.batch.gpu,
        first.command.start,
        count,
        encoder,
        state,
      );
    } else if (
      (pipeline === 'symbol' || pipeline === 'icon' || pipeline === 'glyph') &&
      first.batch.labels &&
      first.batch.slot &&
      cornerBuffer
    ) {
      first.batch.labels.drawInstances(
        helper,
        pipeline,
        first.command.start,
        count,
        first.batch.slot,
        atlas,
        cornerBuffer,
        imageAtlas,
        encoder,
        state,
        first.batch.fontGeneration,
        first.batch.imageGeneration,
      );
    }
  }
  if (cache && encoder) {
    cache.runs = runs;
    cache.labelVersions = batches.map(
      (batch) => batch.labels?.getDrawVersion() ?? 0,
    );
    cache.batches = batches.map((batch) => ({...batch}));
    cache.patternTexture = patternTexture;
    cache.fontRevision = fontRevision;
    cache.bundle = encoder.finish();
    helper.getRenderPass().executeBundles([cache.bundle]);
  }
}

/**
 * Identifies the inputs a declutter pass depends on, apart from where the view
 * has been panned to: which labels there are, and how the view scales and
 * rotates them. Translation is deliberately absent. A short pan does not
 * change collisions, and the scheduler places again once the pan exceeds the
 * declutter padding.
 *
 * @param {number} labelVersion Label set version.
 * @param {import("../../Map.js").FrameState} frameState Frame.
 * @return {string} Key.
 */
export function placementKey(labelVersion, frameState) {
  const transform = frameState.coordinateToPixelTransform;
  return (
    labelVersion +
    '/' +
    transform[0].toPrecision(7) +
    ',' +
    transform[1].toPrecision(7) +
    ',' +
    transform[2].toPrecision(7) +
    ',' +
    transform[3].toPrecision(7)
  );
}

/**
 * Main-thread time per frame for processing the features of a build, in
 * milliseconds, while the view is still and while it moves.
 */
export const BUILD_BUDGET_STILL = 12;
export const BUILD_BUDGET_MOVING = 4;

/**
 * A build whose features are processed over several frames. Glyphs and images
 * its builder already added to the atlases belong to the generations they had
 * when it started.
 * @typedef {Object} PendingBuild
 * @property {import("../../render/webgpu/buffers.js").VectorRequestBuilder} builder Builder.
 * @property {number} fontAtlasGeneration Font atlas generation when it started.
 * @property {number} imageAtlasGeneration Image atlas generation when it started.
 */

/**
 * Extra CSS pixels around every declutter box so near-miss labels do not touch.
 * @type {number}
 */
export const LABEL_COLLISION_MARGIN = 2;

/**
 * The font atlas starts over when more pages than this hold no label that is
 * currently in use.
 * @type {number}
 */
const MAX_UNUSED_ATLAS_PAGES = 2;

/**
 * Cache identities are the key without the trailing `@generation`. A tile
 * draws the batch built for `generation` when that batch is cached, and
 * otherwise the newest cached generation. Superseded entries can stay in the
 * LRU without keeping their atlas textures alive.
 * @template {{key: string}} T
 * @param {Array<T>} batches Cached batches.
 * @param {number} generation Current batch generation.
 * @return {Array<T>} The batch each cache identity would draw.
 */
export function atlasPinningBatches(batches, generation) {
  /** @type {Map<string, {batch: T, generation: number}>} */
  const chosen = new Map();
  for (const batch of batches) {
    const at = batch.key.lastIndexOf('@');
    const identity = at === -1 ? batch.key : batch.key.slice(0, at);
    const batchGeneration = at === -1 ? 0 : Number(batch.key.slice(at + 1));
    const existing = chosen.get(identity);
    if (
      !existing ||
      batchGeneration === generation ||
      (existing.generation !== generation &&
        batchGeneration > existing.generation)
    ) {
      chosen.set(identity, {batch, generation: batchGeneration});
    }
  }
  return Array.from(chosen.values(), (entry) => entry.batch);
}

/**
 * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Buffers.
 * @return {Array<number>} Font atlas pages the glyphs are drawn from.
 */
export function atlasPages(buffers) {
  /** @type {Set<number>} */
  const pages = new Set();
  for (const glyph of buffers.glyphs) {
    if (glyph) {
      pages.add(glyph.page);
    }
  }
  /** @type {Set<import("../../render/webgpu/glyphLayout.js").PointLayout>} */
  const layouts = new Set();
  for (const label of buffers.labels) {
    if (label.layout) {
      layouts.add(label.layout);
    }
  }
  for (const layout of layouts) {
    for (const glyph of layout.glyphs) {
      pages.add(glyph.page);
    }
  }
  return Array.from(pages);
}

/**
 * Font atlases that started over because they were full while the view was
 * moving, until the view is idle again.
 * @type {WeakSet<import("../../webgpu/FontAtlas.js").default>}
 */
const fullWhileMoving = new WeakSet();

/**
 * Whether `hasUnusedAtlasPages()` has warned about a full font atlas, so it
 * does so only once.
 * @type {boolean}
 */
let fontAtlasFullWarned = false;

/**
 * Whether the font atlas should start over: it holds pages that no current
 * label uses, and the view is idle, so rebuilding all labels goes unnoticed.
 * Afterwards the atlas holds only what the current labels use, so this cannot
 * repeat until more labels have come and gone.
 *
 * A full atlas leaves new glyphs undrawn, so it starts over as soon as a page
 * is unused, even while the view moves. To keep labels that are still being
 * rebuilt from filling it again on every frame, that happens once until the
 * view is idle. A full atlas whose pages are all in use stays full.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Font atlas.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {function(): Array<Array<number>>} getUsedPages Atlas pages of the
 * current labels, only called when needed.
 * @return {boolean} The atlas should start over.
 */
export function hasUnusedAtlasPages(atlas, frameState, getUsedPages) {
  const pageCount = atlas.getPageCount();
  const hints = frameState.viewHints;
  const moving = !!(hints[ViewHint.ANIMATING] || hints[ViewHint.INTERACTING]);
  if (!moving) {
    fullWhileMoving.delete(atlas);
  }
  const full = atlas.isFull();
  if (moving && (!full || fullWhileMoving.has(atlas))) {
    return false;
  }
  // With this many pages, at most MAX_UNUSED_ATLAS_PAGES can be unused.
  if (!full && pageCount <= 1 + MAX_UNUSED_ATLAS_PAGES) {
    return false;
  }
  const used = new Set();
  for (const pages of getUsedPages()) {
    for (const page of pages) {
      used.add(page);
    }
  }
  if (!full) {
    return pageCount > used.size + MAX_UNUSED_ATLAS_PAGES;
  }
  if (used.size < pageCount) {
    if (moving) {
      fullWhileMoving.add(atlas);
    }
    return true;
  }
  if (!fontAtlasFullWarned) {
    fontAtlasFullWarned = true;
    warn(
      'The WebGPU font atlas is full. Some glyphs are not drawn while this many are in view.',
    );
  }
  return false;
}

/**
 * Start the font atlas over and rebuild all labels of the layer, e.g. after a
 * font has loaded, so labels no longer use glyphs and metrics of a fallback
 * font.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Font atlas.
 * @param {import("../../layer/Layer.js").default} layer Layer.
 */
export function startFontAtlasOver(atlas, layer) {
  clearWidthCaches();
  atlas.clear(true);
  layer.changed();
}

/**
 * Whether `shouldStartImageAtlasOver()` has warned, so it does so only once.
 * @type {boolean}
 */
let imageAtlasFullWarned = false;

/**
 * Whether a full image atlas should start over. Starting over helps only when
 * the icons and pattern fills on screen would leave room once the others are
 * gone, and only goes unnoticed while the view is idle. When the images in use
 * take more than half the atlas, the atlas stays full instead, and the images
 * that did not fit stay undrawn until fewer are in view; starting over then
 * would only fill it again on every frame. An atlas that holds only images in
 * use stays full for the same reason.
 * @param {import("../../webgpu/ImageAtlas.js").default} imageAtlas Image atlas.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {function(): Array<Array<import("../../webgpu/ImageAtlas.js").ImageAtlasEntry>>} getUsedEntries
 * Atlas entries of the current batches, only called when needed.
 * @return {boolean} The atlas should start over.
 */
export function shouldStartImageAtlasOver(
  imageAtlas,
  frameState,
  getUsedEntries,
) {
  const hints = frameState.viewHints;
  if (
    !imageAtlas.isFull() ||
    hints[ViewHint.ANIMATING] ||
    hints[ViewHint.INTERACTING]
  ) {
    return false;
  }
  const used = new Set(getUsedEntries().flat());
  let usedArea = 0;
  for (const entry of used) {
    usedArea += (entry.texX1 - entry.texX0) * (entry.texY1 - entry.texY0);
  }
  const size = imageAtlas.getSize();
  if (usedArea < imageAtlas.getAllocatedArea() && usedArea * 2 <= size * size) {
    return true;
  }
  if (!imageAtlasFullWarned) {
    imageAtlasFullWarned = true;
    warn(
      'The WebGPU image atlas is full. Some icons and pattern fills are not drawn while this many are in view.',
    );
  }
  return false;
}

/**
 * Start the image atlas over and rebuild all icons and pattern fills of the
 * layer. Only images that are still needed come back.
 * @param {import("../../webgpu/ImageAtlas.js").default} imageAtlas Image atlas.
 * @param {import("../../layer/Layer.js").default} layer Layer.
 */
export function startImageAtlasOver(imageAtlas, layer) {
  imageAtlas.clear(true);
  layer.changed();
}
