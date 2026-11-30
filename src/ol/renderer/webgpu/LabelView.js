/**
 * @module ol/renderer/webgpu/LabelView
 */
import {extendGlyphBounds} from '../../render/webgpu/glyphLayout.js';
import {imageBounds} from '../../render/webgpu/imageBounds.js';
import {LABEL_COLLISION_MARGIN} from './vectorUtil.js';

/**
 * A source of labels, normally one vector tile.
 *
 * @typedef {Object} LabelSource
 * @property {import("../../render/webgpu/buffers.js").VectorBuffers} buffers Labels, glyphs, symbols.
 * @property {number} worldOffset X offset in view coordinates for a wrapped world.
 * @property {Array<import("../../extent.js").Extent>|null} [labelClipExtents] Regions in which fallback labels may be drawn.
 */

/**
 * @param {import("../../render/webgpu/declutter.js").Label} box Box.
 * @param {Array<number>|undefined} padding `[top, right, bottom, left]`.
 * @param {number} margin Extra margin.
 */
function inflateBox(box, padding, margin) {
  const pad = padding || [0, 0, 0, 0];
  box.minX -= pad[3] + margin;
  box.minY -= pad[0] + margin;
  box.maxX += pad[1] + margin;
  box.maxY += pad[2] + margin;
}

/**
 * Test whether two fallback clip lists describe the same regions.
 * @param {Array<import("../../extent.js").Extent>|null|undefined} a First list.
 * @param {Array<import("../../extent.js").Extent>|null|undefined} b Second list.
 * @return {boolean} The lists are equal.
 */
function equalClipExtents(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; ++i) {
    const left = a[i];
    const right = b[i];
    if (
      left[0] !== right[0] ||
      left[1] !== right[1] ||
      left[2] !== right[2] ||
      left[3] !== right[3]
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @classdesc
 * A flat view over the labels of several tiles, without copying them.
 *
 * Declutter has to see every visible label at once to resolve collisions
 * across tile boundaries, but merging the tiles into one array meant copying
 * every glyph whenever a single tile came or went. This keeps references
 * instead, so a change to the tile set costs one pass over the labels rather
 * than a rebuild of their geometry.
 */
class LabelView {
  constructor() {
    /**
     * @type {Array<import("../../render/webgpu/declutter.js").Label>}
     */
    this.labels = [];

    /**
     * Glyph array each label indexes into, one entry per label.
     * @type {Array<Array<import("../../render/webgpu/glyphLayout.js").GlyphInstance>>}
     */
    this.glyphs = [];

    /**
     * @type {Array<number>}
     */
    this.worldOffsets = [];

    /**
     * Fallback regions aligned with `labels`.
     * @type {Array<Array<import("../../extent.js").Extent>|null>}
     */
    this.clipExtents = [];

    /**
     * Added to a label's `pairId` so image and text pairs of different tiles
     * cannot merge. Tiles number their pairs from one independently.
     * @type {Array<number>}
     */
    this.pairOffsets = [];

    /**
     * Where each source's labels start in the flat arrays.
     * @type {Array<number>}
     */
    this.starts = [];

    /**
     * @type {Array<LabelSource>}
     */
    this.sources = [];

    /**
     * Persistent symbol ids aligned with `labels`.
     * @type {Array<number>}
     */
    this.identities = [];

    /**
     * @private
     * @type {Array<import("../../render/webgpu/declutter.js").Label>}
     */
    this.boxes_ = [];

    /**
     * Whether each entry in `boxes_` was projected with `screenTransform_`.
     * @private
     * @type {Array<boolean>}
     */
    this.projected_ = [];

    /**
     * Coordinate-to-pixel transform used to produce `boxes_`.
     * @private
     * @type {Array<number>|null}
     */
    this.screenTransform_ = null;

    /**
     * Rotation used to produce `boxes_`.
     * @private
     * @type {number}
     */
    this.screenRotation_ = 0;

    /**
     * Mask of the last `toScreen()` call, null after `update()`.
     * @private
     * @type {Uint8Array|undefined|null}
     */
    this.mask_ = null;

    /**
     * Indices of the labels to project with `mask_`.
     * @private
     * @type {Array<number>}
     */
    this.maskIndices_ = [];
  }

  /**
   * @param {Array<LabelSource>} sources Label sources, in draw order.
   */
  update(sources) {
    const oldSources = this.sources;
    const oldStarts = this.starts.slice();
    const oldBoxes = this.boxes_;
    const oldProjected = this.projected_;
    const usedOldSources = new Set();
    /** @type {Array<import("../../render/webgpu/declutter.js").Label>} */
    const boxes = [];
    /** @type {Array<boolean>} */
    const projected = [];
    this.labels.length = 0;
    this.glyphs.length = 0;
    this.worldOffsets.length = 0;
    this.clipExtents.length = 0;
    this.pairOffsets.length = 0;
    this.starts.length = 0;
    this.sources = sources;
    this.identities.length = 0;

    let pairOffset = 0;
    for (const source of sources) {
      const buffers = source.buffers;
      let oldSourceIndex = -1;
      for (let i = 0; i < oldSources.length; ++i) {
        const old = oldSources[i];
        if (
          !usedOldSources.has(i) &&
          old.buffers === buffers &&
          old.worldOffset === source.worldOffset &&
          equalClipExtents(old.labelClipExtents, source.labelClipExtents)
        ) {
          oldSourceIndex = i;
          usedOldSources.add(i);
          break;
        }
      }
      const oldStart =
        oldSourceIndex === -1 ? -1 : oldStarts[oldSourceIndex] || 0;
      this.starts.push(this.labels.length);
      let maxPair = 0;
      for (let i = 0; i < buffers.labels.length; ++i) {
        const label = buffers.labels[i];
        const pairId = /** @type {any} */ (label).pairId;
        if (pairId !== undefined) {
          maxPair = Math.max(maxPair, pairId);
        }
        this.labels.push(label);
        this.glyphs.push(buffers.glyphs);
        this.worldOffsets.push(source.worldOffset);
        this.clipExtents.push(source.labelClipExtents || null);
        this.pairOffsets.push(pairOffset);
        const box = oldStart === -1 ? undefined : oldBoxes[oldStart + i];
        if (box) {
          box.id = label.id;
          box.pairId = pairId === undefined ? undefined : pairId + pairOffset;
          boxes.push(box);
          projected.push(oldProjected[oldStart + i] === true);
          continue;
        }
        boxes.push(
          /** @type {any} */ ({
            minX: Infinity,
            minY: Infinity,
            maxX: Infinity,
            maxY: Infinity,
            priority: label.priority,
            sequence: label.sequence,
            id: label.id,
            mode: label.mode,
            pairId: pairId === undefined ? undefined : pairId + pairOffset,
            optional: /** @type {any} */ (label).optional,
            padding: label.padding,
            glyphStart: label.glyphStart,
            glyphCount: label.glyphCount,
          }),
        );
        projected.push(false);
      }
      pairOffset += maxPair + 1;
    }
    this.boxes_ = boxes;
    this.projected_ = projected;
    this.mask_ = null;
  }

  /**
   * @return {number} Label count.
   */
  getCount() {
    return this.labels.length;
  }

  /**
   * @param {Array<number>} identities Persistent ids aligned with labels.
   */
  setIdentities(identities) {
    this.identities = identities;
    for (let i = 0; i < this.boxes_.length; ++i) {
      this.boxes_[i].id = identities[i] ?? this.labels[i].id;
    }
  }

  /**
   * Screen-space boxes for the declutter pass, in CSS pixels.
   *
   * The boxes are reused between passes, since only their numbers change.
   *
   * @param {import("../../Map.js").FrameState} frameState Frame.
   * @param {Uint8Array} [mask] Only project the labels set here. The others
   * get boxes outside every viewport. Pass the same array while it applies.
   * @return {Array<import("../../render/webgpu/declutter.js").Label>} Boxes.
   */
  toScreen(frameState, mask) {
    const transform = frameState.coordinateToPixelTransform;
    const viewRotation = frameState.viewState?.rotation || 0;
    const boxes = this.boxes_;
    const previous = this.screenTransform_;
    const sameLinearTransform =
      previous &&
      previous[0] === transform[0] &&
      previous[1] === transform[1] &&
      previous[2] === transform[2] &&
      previous[3] === transform[3] &&
      this.screenRotation_ === viewRotation;
    if (mask !== this.mask_) {
      // Labels outside the mask get boxes outside every viewport.
      const indices = [];
      for (let i = 0; i < boxes.length; ++i) {
        if (!mask || mask[i]) {
          indices.push(i);
          continue;
        }
        const box = boxes[i];
        box.minX = Infinity;
        box.minY = Infinity;
        box.maxX = Infinity;
        box.maxY = Infinity;
        this.projected_[i] = false;
      }
      this.mask_ = mask;
      this.maskIndices_ = indices;
    }
    const indices = this.maskIndices_;
    if (sameLinearTransform) {
      const dx = transform[4] - previous[4];
      const dy = transform[5] - previous[5];
      if (dx || dy) {
        for (let k = 0; k < indices.length; ++k) {
          const i = indices[k];
          const box = boxes[i];
          if (!this.projected_[i] || !isFinite(box.minX)) {
            continue;
          }
          box.minX += dx;
          box.maxX += dx;
          box.minY += dy;
          box.maxY += dy;
        }
      }
      previous[4] = transform[4];
      previous[5] = transform[5];
    } else {
      this.projected_.fill(false);
    }
    for (let k = 0; k < indices.length; ++k) {
      const i = indices[k];
      const label = this.labels[i];
      const extra = /** @type {any} */ (label);
      const offset = this.worldOffsets[i];
      const box = boxes[i];
      if (sameLinearTransform && this.projected_[i]) {
        continue;
      }

      const anchor =
        /** @type {import("../../coordinate.js").Coordinate|undefined} */ (
          extra.anchor
        );
      const clipExtents = this.clipExtents[i];
      if (
        clipExtents &&
        anchor &&
        !clipExtents.some(
          (extent) =>
            anchor[0] >= extent[0] &&
            anchor[0] <= extent[2] &&
            anchor[1] >= extent[1] &&
            anchor[1] <= extent[3],
        )
      ) {
        box.minX = Infinity;
        box.minY = Infinity;
        box.maxX = Infinity;
        box.maxY = Infinity;
        continue;
      }
      if (label.glyphCount && !extra.corners) {
        const glyphs = this.glyphs[i];
        const bounds = [Infinity, Infinity, -Infinity, -Infinity];
        for (let g = 0; g < label.glyphCount; ++g) {
          const glyph = glyphs[(label.glyphStart || 0) + g];
          const x = glyph.x + offset;
          const pixelX =
            transform[0] * x + transform[2] * glyph.y + transform[4];
          const pixelY =
            transform[1] * x + transform[3] * glyph.y + transform[5];
          extendGlyphBounds(bounds, glyph, pixelX, pixelY, viewRotation);
        }
        box.minX = bounds[0];
        box.minY = bounds[1];
        box.maxX = bounds[2];
        box.maxY = bounds[3];
        inflateBox(box, label.padding, LABEL_COLLISION_MARGIN);
      } else if (anchor) {
        const x = anchor[0] + offset;
        const pixelX =
          transform[0] * x + transform[2] * anchor[1] + transform[4];
        const pixelY =
          transform[1] * x + transform[3] * anchor[1] + transform[5];
        imageBounds(box, label, pixelX, pixelY, viewRotation);
        if (label.glyphCount) {
          // Point text: the text box, without halo and margin
          inflateBox(box, label.padding, 0);
        } else {
          inflateBox(box, undefined, LABEL_COLLISION_MARGIN);
        }
      } else {
        box.minX = label.minX;
        box.minY = label.minY;
        box.maxX = label.maxX;
        box.maxY = label.maxY;
        inflateBox(box, label.padding, LABEL_COLLISION_MARGIN);
      }
      this.projected_[i] = true;
    }
    this.screenTransform_ = transform.slice();
    this.screenRotation_ = viewRotation;
    return boxes;
  }
}

export default LabelView;
