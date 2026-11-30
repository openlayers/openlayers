/**
 * @module ol/render/webgpu/labelFade
 */
/**
 * Fade-in duration for newly visible labels (ms).
 * @type {number}
 */
export const LABEL_FADE_DURATION = 200;

/**
 * `performance.timeOrigin` is a getter that costs about as much as a call,
 * and {@link fadeClock} runs for every label in an opacity update.
 * @type {number}
 */
const TIME_ORIGIN = performance.timeOrigin;

/**
 * Milliseconds since the page time origin.
 *
 * `frameState.time` is `Date.now()`. A float32 cannot separate two of those
 * timestamps by a fade: around 2026 the unit in the last place is more than
 * two minutes, so the shader stays on the start opacity. Subtracting the
 * time origin leaves a session clock the uniform and the vertex attribute
 * can both represent.
 *
 * @param {number} time Frame time.
 * @return {number} Clock value for a float32 uniform or vertex attribute.
 */
export function fadeClock(time) {
  return time - TIME_ORIGIN;
}

/**
 * Copy a transition into a GPU buffer, converting the start time with
 * {@link fadeClock}.
 *
 * @param {Float32Array} target Destination.
 * @param {number} offset Element index.
 * @param {Array<number>} transition Start opacity, target opacity, and start time.
 */
export function writeGpuTransition(target, offset, transition) {
  target[offset] = transition[0];
  target[offset + 1] = transition[1];
  target[offset + 2] = fadeClock(transition[2]);
}

/**
 * @typedef {Object} FadeEntry
 * @property {number} start Opacity at `startTime`.
 * @property {number} target Target opacity.
 * @property {number} startTime Transition start.
 */

/**
 * @param {FadeEntry} entry Entry.
 * @param {number} time Time.
 * @param {number} duration Duration.
 * @return {number} Interpolated opacity.
 */
function entryOpacity(entry, time, duration) {
  if (duration <= 0) {
    return entry.target;
  }
  const progress = Math.max(
    0,
    Math.min(1, (time - entry.startTime) / duration),
  );
  return entry.start + (entry.target - entry.start) * progress;
}

/**
 * @classdesc
 * Persistent bidirectional opacity transitions keyed by symbol identity.
 */
export class LabelFade {
  /**
   * @param {number} [duration] Duration in milliseconds.
   */
  constructor(duration = LABEL_FADE_DURATION) {
    /**
     * @private
     * @type {number}
     */
    this.duration_ = duration;

    /**
     * @private
     * @type {Map<number, FadeEntry>}
     */
    this.entries_ = new Map();
  }

  /**
   * Forget the identities that are not kept.
   * @param {{has: function(number): boolean}} keep Identities to keep.
   */
  prune(keep) {
    for (const id of this.entries_.keys()) {
      if (!keep.has(id)) {
        this.entries_.delete(id);
      }
    }
  }

  /**
   * Set the target opacity of one identity, keeping its current opacity. A new
   * identity starts transparent.
   *
   * @param {number} id Identity.
   * @param {number} target Target opacity.
   * @param {number} time Frame time.
   */
  setTarget(id, target, time) {
    let entry = this.entries_.get(id);
    if (!entry) {
      entry = {start: 0, target: 0, startTime: time};
      this.entries_.set(id, entry);
    }
    if (entry.target === target) {
      return;
    }
    entry.start = entryOpacity(entry, time, this.duration_);
    entry.target = target;
    entry.startTime = time;
  }

  /**
   * @param {number|undefined} id Label id.
   * @param {number} time Frame time.
   * @return {number} Opacity in `[0, 1]`.
   */
  opacity(id, time) {
    const entry = id === undefined ? undefined : this.entries_.get(id);
    return entry ? entryOpacity(entry, time, this.duration_) : 1;
  }

  /**
   * GPU transition values for an identity.
   * @param {number|undefined} id Label id.
   * @return {Array<number>} Start opacity, target opacity, and start time.
   */
  transition(id) {
    const entry = id === undefined ? undefined : this.entries_.get(id);
    return entry ? [entry.start, entry.target, entry.startTime] : [1, 1, 0];
  }

  /**
   * @return {number} Transition duration.
   */
  getDuration() {
    return this.duration_;
  }
}
