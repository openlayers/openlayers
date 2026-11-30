/**
 * @module ol/render/webgpu/collision
 */
import {resolveDeclutter} from './declutter.js';
import {isGlyphDrawn} from './glyphLayout.js';

/**
 * The collision boxes of labels, without view rotation, as world points with
 * pixel extents. A label's box at a resolution spans the extents of its points
 * projected at that resolution, so it is cheap to compute for any resolution,
 * also on a worker. Labels keep their order.
 * @typedef {Object} CollisionRecords
 * @property {Float64Array} points World x and y, then min x, min y, max x and
 * max y pixel extents of each point.
 * @property {Uint32Array} starts First point of each label, and the end.
 * @property {Float64Array} priorities Priorities.
 * @property {Float64Array} sequences Render sequences.
 * @property {Float64Array} pairs Pair ids, NaN for none.
 * @property {Uint8Array} flags Mode, see `MODES`, and the `OPTIONAL` and
 * `FIXED` bits.
 */

/**
 * @type {Array<import("../../style/Style.js").DeclutterMode|undefined>}
 */
const MODES = [undefined, 'obstacle', 'none'];

/**
 * The other pair member may be shown when this one is decluttered.
 * @type {number}
 */
const OPTIONAL = 4;

/**
 * The box is in screen pixels, not relative to a point. Such a label never
 * collides with others in the declutter pass at a resolution.
 * @type {number}
 */
const FIXED = 8;

/**
 * Point fields.
 * @type {number}
 */
const STRIDE = 6;

/**
 * Collects the collision records of labels as they are built.
 */
export class CollisionRecorder {
  /**
   * @param {number} margin Margin around text and images, in pixels.
   */
  constructor(margin) {
    /**
     * @private
     */
    this.margin_ = margin;

    /**
     * @private
     * @type {Array<number>}
     */
    this.points_ = [];

    /**
     * @private
     * @type {Array<number>}
     */
    this.starts_ = [0];

    /**
     * @private
     * @type {Array<number>}
     */
    this.priorities_ = [];

    /**
     * @private
     * @type {Array<number>}
     */
    this.sequences_ = [];

    /**
     * @private
     * @type {Array<number>}
     */
    this.pairs_ = [];

    /**
     * @private
     * @type {Array<number>}
     */
    this.flags_ = [];
  }

  /**
   * Record the labels added since the last call.
   * @param {Array<import("./declutter.js").Label>} labels Labels.
   * @param {Array<import("./glyphLayout.js").GlyphInstance>} glyphs Glyphs.
   */
  add(labels, glyphs) {
    const points = this.points_;
    for (let i = this.priorities_.length; i < labels.length; ++i) {
      const label = labels[i];
      const padding = label.padding || [0, 0, 0, 0];
      let flags =
        (label.mode === 'obstacle' ? 1 : 0) |
        (label.mode === 'none' ? 2 : 0) |
        (label.optional ? OPTIONAL : 0);
      if (label.glyphCount && !label.corners) {
        // Text along a line, glyph by glyph.
        const margin = this.margin_;
        for (let g = 0; g < label.glyphCount; ++g) {
          const glyph = glyphs[(label.glyphStart || 0) + g];
          if (!isGlyphDrawn(glyph, 0)) {
            continue;
          }
          const x0 = glyph.offsetX;
          const y0 = glyph.offsetY;
          const x1 = x0 + glyph.width;
          const y1 = y0 + glyph.height;
          let minX = x0;
          let minY = y0;
          let maxX = x1;
          let maxY = y1;
          if (glyph.angle) {
            const c = Math.cos(glyph.angle);
            const s = Math.sin(glyph.angle);
            minX = Infinity;
            minY = Infinity;
            maxX = -Infinity;
            maxY = -Infinity;
            for (let k = 0; k < 4; ++k) {
              const lx = k & 1 ? x1 : x0;
              const ly = k & 2 ? y1 : y0;
              const x = c * lx - s * ly;
              const y = s * lx + c * ly;
              minX = Math.min(minX, x);
              minY = Math.min(minY, y);
              maxX = Math.max(maxX, x);
              maxY = Math.max(maxY, y);
            }
          }
          points.push(
            glyph.x,
            glyph.y,
            minX - padding[3] - margin,
            minY - padding[0] - margin,
            maxX + padding[1] + margin,
            maxY + padding[2] + margin,
          );
        }
      } else if (label.anchor) {
        // Point text, the text box without halo and margin, or an image.
        const margin = label.glyphCount ? 0 : this.margin_;
        const pad = label.glyphCount ? padding : [0, 0, 0, 0];
        let minX = label.minX;
        let minY = label.minY;
        let maxX = label.maxX;
        let maxY = label.maxY;
        const corners = label.corners;
        if (corners) {
          const angle = label.rotation || 0;
          const c = Math.cos(angle);
          const s = Math.sin(angle);
          minX = Infinity;
          minY = Infinity;
          maxX = -Infinity;
          maxY = -Infinity;
          for (let k = 0; k < corners.length; k += 2) {
            const x = c * corners[k] - s * corners[k + 1];
            const y = s * corners[k] + c * corners[k + 1];
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
          }
        }
        points.push(
          label.anchor[0],
          label.anchor[1],
          minX - pad[3] - margin,
          minY - pad[0] - margin,
          maxX + pad[1] + margin,
          maxY + pad[2] + margin,
        );
      } else {
        flags |= FIXED;
      }
      this.starts_.push(points.length / STRIDE);
      this.priorities_.push(label.priority);
      this.sequences_.push(label.sequence ?? NaN);
      this.pairs_.push(label.pairId ?? NaN);
      this.flags_.push(flags);
    }
  }

  /**
   * @return {CollisionRecords} Records.
   */
  finish() {
    return {
      points: new Float64Array(this.points_),
      starts: new Uint32Array(this.starts_),
      priorities: new Float64Array(this.priorities_),
      sequences: new Float64Array(this.sequences_),
      pairs: new Float64Array(this.pairs_),
      flags: new Uint8Array(this.flags_),
    };
  }
}

/**
 * The labels whose boxes are reused, so their placement order is too.
 * @type {WeakMap<Float64Array, Array<import("./declutter.js").Label>>}
 */
const boxCache = new WeakMap();

/**
 * The labels that survive decluttering at a resolution, without view rotation.
 * @param {CollisionRecords} records Records.
 * @param {number} resolution Resolution.
 * @return {Uint8Array} Set for the surviving labels.
 */
export function collisionCandidates(records, resolution) {
  const {points, starts, priorities, sequences, pairs, flags} = records;
  const count = priorities.length;
  let labels = boxCache.get(points);
  if (!labels) {
    labels = new Array(count);
    for (let i = 0; i < count; ++i) {
      const flag = flags[i];
      labels[i] = {
        minX: Infinity,
        minY: Infinity,
        maxX: -Infinity,
        maxY: -Infinity,
        priority: priorities[i],
        sequence: isNaN(sequences[i]) ? undefined : sequences[i],
        pairId: isNaN(pairs[i]) ? undefined : pairs[i],
        mode: MODES[flag & 3],
        optional: (flag & OPTIONAL) !== 0,
      };
    }
    boxCache.set(points, labels);
  }
  // Far from the origin, so no label is left of or above the viewport the
  // pass would otherwise cull.
  const origin = 2 ** 40;
  for (let i = 0; i < count; ++i) {
    const label = labels[i];
    label.minX = Infinity;
    label.minY = Infinity;
    label.maxX = -Infinity;
    label.maxY = -Infinity;
    for (let p = starts[i] * STRIDE; p < starts[i + 1] * STRIDE; p += STRIDE) {
      const x = origin + points[p] / resolution;
      const y = origin - points[p + 1] / resolution;
      label.minX = Math.min(label.minX, x + points[p + 2]);
      label.minY = Math.min(label.minY, y + points[p + 3]);
      label.maxX = Math.max(label.maxX, x + points[p + 4]);
      label.maxY = Math.max(label.maxY, y + points[p + 5]);
    }
  }
  const shown = resolveDeclutter(labels, Infinity, Infinity);
  const mask = new Uint8Array(count);
  for (let i = 0; i < count; ++i) {
    mask[i] = shown[i] || (flags[i] & FIXED) !== 0 ? 1 : 0;
  }
  return mask;
}
