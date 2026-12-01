/**
 * @module ol/renderer/webgpu/LabelRenderer
 */
import Disposable from '../../Disposable.js';
import {
  GLYPH_INSTANCE_STRIDE,
  packGlyphInstances,
  placeLabelGlyphs,
} from '../../render/webgpu/glyphLayout.js';
import {fadeClock, LABEL_FADE_DURATION} from '../../render/webgpu/labelFade.js';
import {ICON_STRIDE, SYMBOL_STRIDE} from './vectorUtil.js';

/**
 * Label sets with more glyphs only keep the glyphs of shown and fading labels
 * on the GPU.
 * @type {number}
 */
const MIN_COMPACT_GLYPHS = 8192;

/**
 * @param {Array<number>} values Ascending values.
 * @param {number} value Value.
 * @return {number} Index of the first value not below `value`.
 */
function lowerBound(values, value) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (values[mid] < value) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * @classdesc
 * Draws the symbols and text of one label set, normally a single vector tile.
 *
 * Instance data is uploaded once and then left alone. What a frame can change
 * cheaply is a transition triple per instance: start opacity, target opacity,
 * and transition start time. The shader interpolates it without per-frame
 * buffer uploads. Of a large label set, only the glyphs of shown and fading
 * labels are uploaded, again whenever those labels change.
 *
 * Keeping this per tile means a tile entering the view uploads only its own
 * glyphs instead of forcing every visible label to be repacked.
 */
class LabelRenderer extends Disposable {
  constructor() {
    super();

    /**
     * @private
     * @type {import("../../render/webgpu/buffers.js").VectorBuffers|null}
     */
    this.buffers_ = null;

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.symbolBuffer_ = null;

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.symbolOpacityBuffer_ = null;

    /**
     * @private
     * @type {Float32Array}
     */
    this.symbolOpacity_ = new Float32Array(0);

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.iconBuffer_ = null;

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.iconOpacityBuffer_ = null;

    /**
     * @private
     * @type {Float32Array}
     */
    this.iconOpacity_ = new Float32Array(0);

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.glyphBuffer_ = null;

    /**
     * @private
     * @type {GPUBuffer|null}
     */
    this.glyphOpacityBuffer_ = null;

    /**
     * @private
     * @type {Float32Array}
     */
    this.glyphOpacity_ = new Float32Array(0);

    /**
     * Prefix sum of glyphs with visible halos, for deciding whether a draw
     * range needs the halo pass without scanning it every frame.
     * @private
     * @type {Uint32Array}
     */
    this.glyphHaloPrefix_ = new Uint32Array(0);

    /**
     * Font atlas page of each uploaded glyph.
     * @private
     * @type {Uint16Array}
     */
    this.glyphPages_ = new Uint16Array(0);

    /**
     * Only the glyphs of shown and fading labels are uploaded.
     * @private
     * @type {boolean}
     */
    this.compact_ = false;

    /**
     * Labels with glyphs, in glyph order. Only when `compact_`.
     * @private
     * @type {Uint32Array}
     */
    this.glyphLabels_ = new Uint32Array(0);

    /**
     * First glyph of each uploaded label, ascending. Only when `compact_`.
     * @private
     * @type {Array<number>}
     */
    this.uploadedStarts_ = [];

    /**
     * Where the glyphs of each uploaded label are in the GPU buffer, and the
     * uploaded glyph count at the end. Only when `compact_`.
     * @private
     * @type {Array<number>}
     */
    this.uploadedOffsets_ = [0];

    /**
     * Glyphs the GPU buffers have room for. Only when `compact_`.
     * @private
     * @type {number}
     */
    this.glyphCapacity_ = 0;

    /**
     * Changes when draws recorded for this set no longer apply.
     * @private
     * @type {number}
     */
    this.drawVersion_ = 0;

    /**
     * @private
     * @type {number}
     */
    this.symbolCount_ = 0;

    /**
     * @private
     * @type {number}
     */
    this.iconCount_ = 0;

    /**
     * @private
     * @type {number}
     */
    this.glyphCount_ = 0;

    /**
     * Transition per label of this set, kept here so a tile that stays on screen
     * can tell that nothing about it changed even as the surrounding tile set
     * comes and goes.
     * @private
     * @type {Float32Array}
     */
    this.labelOpacity_ = new Float32Array(0);

    /**
     * Set when the uploaded opacities no longer match the wanted ones. A pan
     * that changes nothing about label visibility leaves this false, and the
     * per-frame label cost drops to the draw calls.
     * @private
     * @type {boolean}
     */
    this.opacityDirty_ = true;

    /**
     * Labels whose instance transitions differ from the GPU buffers.
     * @private
     * @type {Set<number>}
     */
    this.dirtyLabels_ = new Set();
  }

  /**
   * Upload a label set. Repeated calls with the same buffers do nothing.
   *
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Labels, glyphs, symbols.
   */
  setLabels(helper, buffers) {
    if (this.buffers_ === buffers) {
      return;
    }
    this.release_();
    this.buffers_ = buffers;
    this.symbolCount_ = buffers.symbolInstances.length / SYMBOL_STRIDE;
    this.iconCount_ = (buffers.iconInstances?.length || 0) / ICON_STRIDE;
    this.glyphCount_ = buffers.glyphs.length;
    this.labelOpacity_ = new Float32Array(buffers.labels.length * 3);
    this.opacityDirty_ = true;
    this.dirtyLabels_.clear();

    const usage = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
    if (this.symbolCount_) {
      this.symbolBuffer_ = helper.createBuffer(buffers.symbolInstances, usage);
      this.symbolOpacity_ = new Float32Array(this.symbolCount_ * 3);
      this.symbolOpacityBuffer_ = helper.createBuffer(
        this.symbolOpacity_,
        usage,
      );
    }
    if (this.iconCount_) {
      this.iconBuffer_ = helper.createBuffer(buffers.iconInstances, usage);
      this.iconOpacity_ = new Float32Array(this.iconCount_ * 3);
      this.iconOpacityBuffer_ = helper.createBuffer(this.iconOpacity_, usage);
    }
    this.compact_ = this.glyphCount_ > MIN_COMPACT_GLYPHS;
    if (this.compact_) {
      const labels = buffers.labels;
      const glyphLabels = [];
      for (let i = 0; i < labels.length; ++i) {
        if (labels[i].glyphCount) {
          glyphLabels.push(i);
        }
      }
      glyphLabels.sort(
        (a, b) => (labels[a].glyphStart || 0) - (labels[b].glyphStart || 0),
      );
      this.glyphLabels_ = new Uint32Array(glyphLabels);
      return;
    }
    if (this.glyphCount_) {
      for (const label of buffers.labels) {
        placeLabelGlyphs(buffers.glyphs, label);
      }
      this.glyphOpacity_ = new Float32Array(this.glyphCount_ * 3);
      this.uploadGlyphs_(helper, buffers.glyphs, this.glyphOpacity_);
    }
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {Array<import("../../render/webgpu/glyphLayout.js").GlyphInstance>} glyphs Glyphs.
   * @param {Float32Array} opacities Transition of each glyph.
   * @private
   */
  uploadGlyphs_(helper, glyphs, opacities) {
    const buffers =
      /** @type {import("../../render/webgpu/buffers.js").VectorBuffers} */ (
        this.buffers_
      );
    const count = glyphs.length;
    // Same origin as the symbol anchors and the geometry grid. The draw
    // matrix adds it back; packing the absolute coordinate here is what
    // makes labels shake at high zoom.
    const originX = buffers.grid ? buffers.grid.originX : 0;
    const originY = buffers.grid ? buffers.grid.originY : 0;
    const instances = packGlyphInstances(glyphs, undefined, originX, originY);
    this.glyphPages_ = new Uint16Array(count);
    this.glyphHaloPrefix_ = new Uint32Array(count + 1);
    for (let i = 0; i < count; ++i) {
      this.glyphPages_[i] = glyphs[i].page || 0;
      this.glyphHaloPrefix_[i + 1] =
        this.glyphHaloPrefix_[i] + (glyphs[i].hasHalo ? 1 : 0);
    }
    if (this.glyphBuffer_ && count <= this.glyphCapacity_) {
      helper.writeBuffer(this.glyphBuffer_, instances);
      helper.writeBuffer(
        /** @type {GPUBuffer} */ (this.glyphOpacityBuffer_),
        opacities,
      );
      return;
    }
    this.glyphBuffer_?.destroy();
    this.glyphOpacityBuffer_?.destroy();
    const usage = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
    if (!this.compact_) {
      this.glyphBuffer_ = helper.createBuffer(instances, usage);
      this.glyphOpacityBuffer_ = helper.createBuffer(opacities, usage);
      return;
    }
    // Room to grow, so most changes only write.
    const capacity = Math.max(1024, Math.ceil(count * 1.5));
    const paddedInstances = new Float32Array(capacity * GLYPH_INSTANCE_STRIDE);
    paddedInstances.set(instances);
    const paddedOpacities = new Float32Array(capacity * 3);
    paddedOpacities.set(opacities);
    this.glyphBuffer_ = helper.createBuffer(paddedInstances, usage);
    this.glyphOpacityBuffer_ = helper.createBuffer(paddedOpacities, usage);
    this.glyphCapacity_ = capacity;
  }

  /**
   * Upload the glyphs of the labels that are shown or still fading.
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @private
   */
  uploadShownGlyphs_(helper) {
    const buffers =
      /** @type {import("../../render/webgpu/buffers.js").VectorBuffers} */ (
        this.buffers_
      );
    const labels = buffers.labels;
    const transitions = this.labelOpacity_;
    // A label that just finished fading out may be dropped a frame early.
    const fadedBefore = fadeClock(Date.now()) - LABEL_FADE_DURATION - 100;
    /** @type {Array<import("../../render/webgpu/glyphLayout.js").GlyphInstance>} */
    const glyphs = [];
    /** @type {Array<number>} */
    const opacities = [];
    const starts = [];
    const offsets = [0];
    for (const i of this.glyphLabels_) {
      const startOpacity = transitions[i * 3];
      const targetOpacity = transitions[i * 3 + 1];
      const startTime = transitions[i * 3 + 2];
      if (
        targetOpacity <= 0 &&
        (startOpacity <= 0 || startTime < fadedBefore)
      ) {
        continue;
      }
      const label = labels[i];
      placeLabelGlyphs(buffers.glyphs, label);
      const start = label.glyphStart || 0;
      const count = /** @type {number} */ (label.glyphCount);
      for (let g = start; g < start + count; ++g) {
        glyphs.push(buffers.glyphs[g]);
        opacities.push(startOpacity, targetOpacity, startTime);
      }
      starts.push(start);
      offsets.push(glyphs.length);
    }
    this.uploadedStarts_ = starts;
    this.uploadedOffsets_ = offsets;
    ++this.drawVersion_;
    if (glyphs.length) {
      this.uploadGlyphs_(helper, glyphs, new Float32Array(opacities));
    }
  }

  /**
   * @return {number} Changes when draws recorded for this set no longer apply.
   */
  getDrawVersion() {
    return this.drawVersion_;
  }

  /**
   * Mark the uploaded opacities stale, for example after a declutter pass.
   */
  setOpacityDirty() {
    this.opacityDirty_ = true;
    const count = this.labelOpacity_.length / 3;
    for (let i = 0; i < count; ++i) {
      this.dirtyLabels_.add(i);
    }
  }

  /**
   * Take this set's share of the committed transitions.
   *
   * @param {Float32Array} opacities Three floats per label for the whole label view.
   * @param {number} offset Index of this set's first label.
   * @param {Array<number>} [indices] Local label indices to read. Every label
   * of this set when omitted.
   * @return {boolean} Something changed since the last upload.
   */
  setOpacities(opacities, offset, indices) {
    let changed = false;
    const sourceOffset = offset * 3;
    const count = this.labelOpacity_.length / 3;
    const limit = indices ? indices.length : count;
    for (let n = 0; n < limit; ++n) {
      const labelIndex = indices ? indices[n] : n;
      if (labelIndex < 0 || labelIndex >= count) {
        continue;
      }
      const targetOffset = labelIndex * 3;
      let labelChanged = false;
      for (let component = 0; component < 3; ++component) {
        const index = targetOffset + component;
        const opacity = opacities[sourceOffset + index];
        if (this.labelOpacity_[index] !== opacity) {
          this.labelOpacity_[index] = opacity;
          labelChanged = true;
        }
      }
      if (labelChanged) {
        this.dirtyLabels_.add(labelIndex);
        changed = true;
      }
    }
    if (changed) {
      this.opacityDirty_ = true;
    }
    return changed;
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @private
   */
  updateOpacity_(helper) {
    const buffers = this.buffers_;
    if (!buffers) {
      return;
    }
    let symbolMin = Infinity;
    let symbolMax = -1;
    let iconMin = Infinity;
    let iconMax = -1;
    let glyphMin = Infinity;
    let glyphMax = -1;
    let glyphsChanged = false;
    for (const i of this.dirtyLabels_) {
      const transitionOffset = i * 3;
      const startOpacity = this.labelOpacity_[transitionOffset];
      const targetOpacity = this.labelOpacity_[transitionOffset + 1];
      const startTime = this.labelOpacity_[transitionOffset + 2];
      const label = buffers.labels[i];
      if (label.glyphCount && this.compact_) {
        glyphsChanged = true;
      } else if (label.glyphCount) {
        const start = label.glyphStart || 0;
        for (let g = start; g < start + label.glyphCount; ++g) {
          const offset = g * 3;
          this.glyphOpacity_[offset] = startOpacity;
          this.glyphOpacity_[offset + 1] = targetOpacity;
          this.glyphOpacity_[offset + 2] = startTime;
        }
        glyphMin = Math.min(glyphMin, start);
        glyphMax = Math.max(glyphMax, start + label.glyphCount);
      }
      const symbolIndex = /** @type {number|undefined} */ (
        /** @type {any} */ (label).symbolIndex
      );
      if (symbolIndex !== undefined && symbolIndex < this.symbolCount_) {
        const offset = symbolIndex * 3;
        this.symbolOpacity_[offset] = startOpacity;
        this.symbolOpacity_[offset + 1] = targetOpacity;
        this.symbolOpacity_[offset + 2] = startTime;
        symbolMin = Math.min(symbolMin, symbolIndex);
        symbolMax = Math.max(symbolMax, symbolIndex + 1);
      }
      const iconIndex = label.iconIndex;
      if (iconIndex !== undefined && iconIndex < this.iconCount_) {
        const offset = iconIndex * 3;
        this.iconOpacity_[offset] = startOpacity;
        this.iconOpacity_[offset + 1] = targetOpacity;
        this.iconOpacity_[offset + 2] = startTime;
        iconMin = Math.min(iconMin, iconIndex);
        iconMax = Math.max(iconMax, iconIndex + 1);
      }
    }
    if (this.symbolOpacityBuffer_ && symbolMax > symbolMin) {
      helper.writeBuffer(
        this.symbolOpacityBuffer_,
        this.symbolOpacity_.subarray(symbolMin * 3, symbolMax * 3),
        symbolMin * 3 * 4,
      );
    }
    if (glyphsChanged) {
      this.uploadShownGlyphs_(helper);
    }
    if (this.glyphOpacityBuffer_ && glyphMax > glyphMin) {
      helper.writeBuffer(
        this.glyphOpacityBuffer_,
        this.glyphOpacity_.subarray(glyphMin * 3, glyphMax * 3),
        glyphMin * 3 * 4,
      );
    }
    if (this.iconOpacityBuffer_ && iconMax > iconMin) {
      helper.writeBuffer(
        this.iconOpacityBuffer_,
        this.iconOpacity_.subarray(iconMin * 3, iconMax * 3),
        iconMin * 3 * 4,
      );
    }
    this.dirtyLabels_.clear();
    this.opacityDirty_ = false;
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {import("./vectorUtil.js").FrameUniformSlot} slot Uniforms for this set's world.
   * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
   * @param {GPUBuffer} cornerBuffer Corner quad.
   * @param {import("../../webgpu/ImageAtlas.js").default} imageAtlas Image atlas.
   */
  draw(helper, slot, atlas, cornerBuffer, imageAtlas) {
    this.drawInstances(
      helper,
      'symbol',
      0,
      this.symbolCount_,
      slot,
      atlas,
      cornerBuffer,
      imageAtlas,
    );
    this.drawInstances(
      helper,
      'icon',
      0,
      this.iconCount_,
      slot,
      atlas,
      cornerBuffer,
      imageAtlas,
    );
    this.drawInstances(
      helper,
      'glyph',
      0,
      this.glyphCount_,
      slot,
      atlas,
      cornerBuffer,
      imageAtlas,
    );
  }

  /**
   * Draw one contiguous run of symbol or glyph instances. `firstInstance`
   * applies to the instance step, including the opacity buffer, so a z-index
   * can be a slice of the packed instances. A glyph run is split where the
   * font atlas page changes, so each draw samples one texture.
   *
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {'symbol'|'icon'|'glyph'} kind Instance kind.
   * @param {number} firstInstance First instance.
   * @param {number} instanceCount Instance count.
   * @param {import("./vectorUtil.js").FrameUniformSlot} slot Uniforms.
   * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
   * @param {GPUBuffer} cornerBuffer Corner quad.
   * @param {import("../../webgpu/ImageAtlas.js").default} [imageAtlas] Image atlas.
   * @param {GPURenderPassEncoder|GPURenderBundleEncoder} [encoder] Encoder.
   * @param {import("./vectorUtil.js").PaintEncoderState} [state] Encoder state shared by adjacent draws.
   * @param {number} [fontGeneration] Font atlas generation these glyphs sample.
   * @param {number} [imageGeneration] Image atlas generation these icons sample.
   */
  drawInstances(
    helper,
    kind,
    firstInstance,
    instanceCount,
    slot,
    atlas,
    cornerBuffer,
    imageAtlas,
    encoder,
    state,
    fontGeneration,
    imageGeneration,
  ) {
    if (!this.buffers_ || !instanceCount) {
      return;
    }
    this.prepareDraw(helper);
    if (kind === 'icon') {
      if (!this.iconCount_ || !this.iconBuffer_ || !imageAtlas) {
        return;
      }
      const pipeline = helper.getRenderPipeline(
        'vector-icon',
        /** @type {any} */ ({}),
      );
      const pass = encoder || helper.getRenderPass();
      this.setPipeline_(pass, pipeline, state);
      pass.setBindGroup(
        0,
        slot.getBindGroup(
          helper,
          'vector-icon',
          pipeline,
          imageAtlas.getTexture(imageGeneration) || imageAtlas.upload(helper),
        ),
      );
      pass.setVertexBuffer(0, cornerBuffer);
      pass.setVertexBuffer(1, this.iconBuffer_);
      pass.setVertexBuffer(2, this.iconOpacityBuffer_);
      pass.draw(4, instanceCount, 0, firstInstance);
      return;
    }
    if (kind === 'symbol') {
      if (!this.symbolCount_ || !this.symbolBuffer_) {
        return;
      }
      const pipeline = helper.getRenderPipeline(
        'vector-symbol',
        /** @type {any} */ ({}),
      );
      const pass = encoder || helper.getRenderPass();
      this.setPipeline_(pass, pipeline, state);
      pass.setBindGroup(
        0,
        slot.getBindGroup(helper, 'vector-symbol', pipeline),
      );
      pass.setVertexBuffer(0, cornerBuffer);
      pass.setVertexBuffer(1, this.symbolBuffer_);
      pass.setVertexBuffer(2, this.symbolOpacityBuffer_);
      pass.draw(4, instanceCount, 0, firstInstance);
      return;
    }
    if (!this.glyphBuffer_) {
      return;
    }
    let start = firstInstance;
    let end = Math.min(firstInstance + instanceCount, this.glyphCount_);
    if (this.compact_) {
      // The uploaded glyphs of the labels in the range.
      const starts = this.uploadedStarts_;
      const offsets = this.uploadedOffsets_;
      start = offsets[lowerBound(starts, start)];
      end = offsets[lowerBound(starts, end)];
    }
    atlas.upload(helper);
    const pages = this.glyphPages_;
    while (start < end) {
      const page = pages[start];
      let stop = start + 1;
      while (stop < end && pages[stop] === page) {
        ++stop;
      }
      const atlasTexture = atlas.getTexture(page, fontGeneration);
      const count = stop - start;
      if (atlasTexture) {
        const hasHalo =
          this.glyphHaloPrefix_[stop] !== this.glyphHaloPrefix_[start];
        if (hasHalo) {
          this.drawGlyphPass_(
            helper,
            'vector-glyph-halo',
            start,
            count,
            slot,
            atlasTexture,
            cornerBuffer,
            encoder,
            state,
          );
        }
        this.drawGlyphPass_(
          helper,
          'vector-glyph-fill',
          start,
          count,
          slot,
          atlasTexture,
          cornerBuffer,
          encoder,
          state,
        );
      }
      start = stop;
    }
  }

  /**
   * Upload changed opacity transitions before direct or bundled draws.
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   */
  prepareDraw(helper) {
    if (this.opacityDirty_) {
      this.updateOpacity_(helper);
    }
  }

  /**
   * @param {import("../../webgpu/Helper.js").default} helper Helper.
   * @param {'vector-glyph-halo'|'vector-glyph-fill'} name Pipeline name.
   * @param {number} firstInstance First instance.
   * @param {number} instanceCount Instance count.
   * @param {import("./vectorUtil.js").FrameUniformSlot} slot Uniforms.
   * @param {GPUTexture} atlasTexture Font atlas.
   * @param {GPUBuffer} cornerBuffer Corner quad.
   * @param {GPURenderPassEncoder|GPURenderBundleEncoder} [encoder] Encoder.
   * @param {import("./vectorUtil.js").PaintEncoderState} [state] Encoder state shared by adjacent draws.
   * @private
   */
  drawGlyphPass_(
    helper,
    name,
    firstInstance,
    instanceCount,
    slot,
    atlasTexture,
    cornerBuffer,
    encoder,
    state,
  ) {
    const pipeline = helper.getRenderPipeline(name, /** @type {any} */ ({}));
    const pass = encoder || helper.getRenderPass();
    this.setPipeline_(pass, pipeline, state);
    pass.setBindGroup(
      0,
      slot.getBindGroup(helper, name, pipeline, atlasTexture),
    );
    pass.setVertexBuffer(0, cornerBuffer);
    pass.setVertexBuffer(1, this.glyphBuffer_);
    pass.setVertexBuffer(2, this.glyphOpacityBuffer_);
    pass.draw(4, instanceCount, 0, firstInstance);
  }

  /**
   * Bind a pipeline only when the preceding draw used a different one.
   * @param {GPURenderPassEncoder|GPURenderBundleEncoder} pass Encoder.
   * @param {GPURenderPipeline} pipeline Pipeline.
   * @param {import("./vectorUtil.js").PaintEncoderState} [state] Shared state.
   * @private
   */
  setPipeline_(pass, pipeline, state) {
    if (!state || state.pipeline !== pipeline) {
      pass.setPipeline(pipeline);
      if (state) {
        state.pipeline = pipeline;
      }
    }
  }

  /**
   * @private
   */
  release_() {
    this.symbolBuffer_?.destroy();
    this.symbolOpacityBuffer_?.destroy();
    this.iconBuffer_?.destroy();
    this.iconOpacityBuffer_?.destroy();
    this.glyphBuffer_?.destroy();
    this.glyphOpacityBuffer_?.destroy();
    this.symbolBuffer_ = null;
    this.symbolOpacityBuffer_ = null;
    this.iconBuffer_ = null;
    this.iconOpacityBuffer_ = null;
    this.glyphBuffer_ = null;
    this.glyphOpacityBuffer_ = null;
    this.glyphHaloPrefix_ = new Uint32Array(0);
    this.glyphPages_ = new Uint16Array(0);
    this.glyphLabels_ = new Uint32Array(0);
    this.uploadedStarts_ = [];
    this.uploadedOffsets_ = [0];
    this.glyphCapacity_ = 0;
    ++this.drawVersion_;
    this.symbolCount_ = 0;
    this.iconCount_ = 0;
    this.glyphCount_ = 0;
    this.labelOpacity_ = new Float32Array(0);
    this.buffers_ = null;
  }

  /**
   * Drop GPU buffers, for example when the device is replaced.
   */
  clear() {
    this.release_();
  }

  /**
   * @override
   */
  disposeInternal() {
    this.release_();
  }
}

export default LabelRenderer;
