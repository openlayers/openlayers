/**
 * @module ol/geom/flat/segmentindex
 */

/**
 * Vertices per run.
 * @type {number}
 */
const RUN_LENGTH = 64;

/**
 * Moves the ends after the flat offset by delta. An end at the offset moves
 * when vertices are inserted, so the part before takes them.
 * @param {Array<number>} ends Ends.
 * @param {number} offset Flat offset.
 * @param {number} delta Delta.
 */
export function shiftEnds(ends, offset, delta) {
  for (let i = 0, ii = ends.length; i < ii; ++i) {
    if (ends[i] > offset || (ends[i] === offset && delta > 0)) {
      ends[i] += delta;
    }
  }
}

/**
 * Called with the flat offsets of a segment's first and second vertex, and of
 * the start and end of its part.
 * @template T
 * @typedef {(start: number, end: number, partStart: number, partEnd: number) => T} SegmentCallback
 */

/**
 * Values per run: offsets of its first and last vertex, its part, and its
 * extent.
 * @type {number}
 */
const RUN_SIZE = 7;

/**
 * Builds extents of runs of consecutive vertices, for finding segments by
 * extent without visiting all of them.
 * @param {Array<number>} flatCoordinates Flat coordinates.
 * @param {Array<number>} ends Ends of the parts.
 * @param {number} stride Stride.
 * @return {Float64Array} Segment index.
 */
export function buildSegmentIndex(flatCoordinates, ends, stride) {
  const runStep = RUN_LENGTH * stride;
  /** @type {Array<number>} */
  const runs = [];
  let offset = 0;
  for (let p = 0, pp = ends.length; p < pp; ++p) {
    const last = ends[p] - stride;
    for (let start = offset; start < last; start += runStep) {
      const stop = Math.min(start + runStep, last);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = start; i <= stop; i += stride) {
        const x = flatCoordinates[i];
        const y = flatCoordinates[i + 1];
        if (x < minX) {
          minX = x;
        }
        if (x > maxX) {
          maxX = x;
        }
        if (y < minY) {
          minY = y;
        }
        if (y > maxY) {
          maxY = y;
        }
      }
      runs.push(start, stop, p, minX, minY, maxX, maxY);
    }
    offset = ends[p];
  }
  return Float64Array.from(runs);
}

/**
 * Calls the callback for each segment whose extent intersects the given
 * extent. A truthy return value stops the iteration and is returned.
 * @param {Array<number>} flatCoordinates Flat coordinates.
 * @param {Array<number>} ends Ends of the parts.
 * @param {number} stride Stride.
 * @param {Float64Array} index Segment index.
 * @param {import("../../extent.js").Extent} extent Extent.
 * @param {SegmentCallback<T>} callback Callback.
 * @return {T|undefined} The callback's first truthy return value.
 * @template T
 */
export function forEachSegmentInExtent(
  flatCoordinates,
  ends,
  stride,
  index,
  extent,
  callback,
) {
  const [minX, minY, maxX, maxY] = extent;
  for (let r = 0, rr = index.length; r < rr; r += RUN_SIZE) {
    if (
      index[r + 3] > maxX ||
      index[r + 4] > maxY ||
      index[r + 5] < minX ||
      index[r + 6] < minY
    ) {
      continue;
    }
    const part = index[r + 2];
    const partStart = part ? ends[part - 1] : 0;
    const partEnd = ends[part];
    for (let i = index[r], ii = index[r + 1]; i < ii; i += stride) {
      const x1 = flatCoordinates[i];
      const y1 = flatCoordinates[i + 1];
      const x2 = flatCoordinates[i + stride];
      const y2 = flatCoordinates[i + stride + 1];
      if (
        (x1 < minX && x2 < minX) ||
        (x1 > maxX && x2 > maxX) ||
        (y1 < minY && y2 < minY) ||
        (y1 > maxY && y2 > maxY)
      ) {
        continue;
      }
      const result = callback(i, i + stride, partStart, partEnd);
      if (result) {
        return result;
      }
    }
  }
  return undefined;
}
