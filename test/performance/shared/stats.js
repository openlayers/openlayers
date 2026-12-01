/** Default display interval when refresh measurement is unavailable. */
export const DEFAULT_DISPLAY_MS = 1000 / 60;

/**
 * A presented-frame gap longer than this is a visible freeze at both 30 Hz
 * and 60 Hz, so a normal refresh is not counted as a stall.
 */
export const STALL_MS = 100;

/**
 * @typedef {Object} FrameExperience
 * @property {number} frames Presented frames.
 * @property {number} displayMs Measured display interval.
 * @property {number} lateFrames Gaps longer than 1.5× the display interval.
 * @property {number} droppedFrames Estimated missed display refreshes.
 * @property {number} stalls Gaps longer than {@link STALL_MS}.
 * @property {number} worstGapMs Longest presented-frame interval.
 * @property {number} longTasks Main-thread tasks longer than {@link LONG_TASK_MS}.
 * @property {number} blockingMs Time those tasks ran beyond {@link LONG_TASK_MS}.
 * @property {number} [renderMs] Mean render time per presented frame.
 * @property {number} [renderP95Ms] 95th percentile of that time.
 */

/**
 * The Long Tasks API reports main-thread tasks longer than this.
 */
export const LONG_TASK_MS = 50;

/**
 * @param {Array<number>} samples Samples.
 * @return {number} Median.
 */
export function median(samples) {
  if (!samples.length) {
    return 0;
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * @param {Array<number>} samples Samples.
 * @param {number} share Share of the samples at or below the result, 0 to 1.
 * @return {number} Percentile, by nearest rank.
 */
function percentile(samples, share) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}

/**
 * Classifies presented-frame gaps relative to the measured display interval.
 * @param {Array<number>} gaps Milliseconds between presented frames.
 * @param {number} displayMs Measured display interval.
 * @param {Array<number>} [longTaskMs] Durations of the long main-thread tasks.
 * @param {Array<number>} [renderMs] Render time of each presented frame.
 * @return {FrameExperience} Experience summary.
 */
export function frameExperience(
  gaps,
  displayMs,
  longTaskMs = [],
  renderMs = [],
) {
  const interval = displayMs > 0 ? displayMs : DEFAULT_DISPLAY_MS;
  const stallGaps = gaps.filter((gap) => gap > STALL_MS);
  /** @type {FrameExperience} */
  const experience = {
    frames: gaps.length,
    displayMs: interval,
    lateFrames: gaps.filter((gap) => gap > interval * 1.5).length,
    droppedFrames: gaps.reduce(
      (sum, gap) => sum + Math.max(0, Math.round(gap / interval) - 1),
      0,
    ),
    stalls: stallGaps.length,
    worstGapMs: gaps.length ? Math.max(...gaps) : 0,
    longTasks: longTaskMs.length,
    blockingMs: longTaskMs.reduce((sum, ms) => sum + (ms - LONG_TASK_MS), 0),
  };
  if (renderMs.length) {
    experience.renderMs =
      renderMs.reduce((sum, ms) => sum + ms, 0) / renderMs.length;
    experience.renderP95Ms = percentile(renderMs, 0.95);
  }
  return experience;
}
