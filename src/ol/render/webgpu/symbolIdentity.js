/**
 * @module ol/render/webgpu/symbolIdentity
 */

/**
 * Distance in CSS pixels within which a replacement symbol can inherit an id.
 * @type {number}
 */
export const SYMBOL_IDENTITY_MATCH_PIXELS = 32;

/**
 * Distance in CSS pixels within which simultaneous copies of a symbol, e.g.
 * from a parent and a child tile, are the same symbol. Copies this close
 * would collide anyway, so only one of them could be shown.
 * @type {number}
 */
export const SYMBOL_IDENTITY_MERGE_PIXELS = 4;

/**
 * A label that was shown or still fades out when a new label set arrives.
 * @typedef {Object} Survivor
 * @property {number} id Identity.
 * @property {string|undefined} key Content key.
 * @property {number} x World x, including the world offset.
 * @property {number} y World y.
 * @property {number} priority Priority.
 * @property {number} sequence Render sequence.
 * @property {boolean} visible Shown, not only fading out.
 * @property {number} [index] Label of the new set that took the identity.
 */

/**
 * Label indices in square cells, so a search within the cell size only visits
 * the 3x3 cells around a point. Keys of far apart cells can collide, which
 * only adds candidates.
 */
class PointGrid {
  /**
   * @param {number} cellSize Cell size, at least the search distance.
   */
  constructor(cellSize) {
    /**
     * @type {number}
     */
    this.cellSize = cellSize;

    /**
     * @type {Map<number, Array<number>>}
     */
    this.cells = new Map();
  }

  /**
   * @param {number} x X.
   * @param {number} y Y.
   * @param {number} index Label index.
   */
  add(x, y, index) {
    const key =
      Math.floor(x / this.cellSize) * 0x4000000 + Math.floor(y / this.cellSize);
    const cell = this.cells.get(key);
    if (cell) {
      cell.push(index);
    } else {
      this.cells.set(key, [index]);
    }
  }

  /**
   * The nearest label with the given key and without an identity.
   * @param {Array<import("./declutter.js").Label>} labels Labels.
   * @param {Float64Array} xs World x of the labels.
   * @param {Float64Array} ys World y of the labels.
   * @param {Array<number|undefined>} identities Identities.
   * @param {number} x X.
   * @param {number} y Y.
   * @param {string|undefined} key Content key.
   * @param {number} maxDistanceSq Squared search distance.
   * @return {number} Label index, -1 for none.
   */
  nearest(labels, xs, ys, identities, x, y, key, maxDistanceSq) {
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    let best = -1;
    let bestDistance = maxDistanceSq;
    for (let i = cx - 1; i <= cx + 1; ++i) {
      for (let j = cy - 1; j <= cy + 1; ++j) {
        const cell = this.cells.get(i * 0x4000000 + j);
        if (!cell) {
          continue;
        }
        for (let n = 0; n < cell.length; ++n) {
          const index = cell[n];
          if (
            identities[index] !== undefined ||
            labels[index].identityKey !== key
          ) {
            continue;
          }
          const dx = xs[index] - x;
          const dy = ys[index] - y;
          const distance = dx * dx + dy * dy;
          if (
            distance < bestDistance ||
            (distance === bestDistance && (best < 0 || index < best))
          ) {
            best = index;
            bestDistance = distance;
          }
        }
      }
    }
    return best;
  }

  /**
   * The first label with the given key within the search distance.
   * @param {Array<import("./declutter.js").Label>} labels Labels.
   * @param {Float64Array} xs World x of the labels.
   * @param {Float64Array} ys World y of the labels.
   * @param {number} x X.
   * @param {number} y Y.
   * @param {string|undefined} key Content key.
   * @param {number} maxDistanceSq Squared search distance.
   * @return {number} Label index, -1 for none.
   */
  first(labels, xs, ys, x, y, key, maxDistanceSq) {
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    let first = -1;
    for (let i = cx - 1; i <= cx + 1; ++i) {
      for (let j = cy - 1; j <= cy + 1; ++j) {
        const cell = this.cells.get(i * 0x4000000 + j);
        if (!cell) {
          continue;
        }
        for (let n = 0; n < cell.length; ++n) {
          const index = cell[n];
          if (
            (first >= 0 && index > first) ||
            labels[index].identityKey !== key
          ) {
            continue;
          }
          const dx = xs[index] - x;
          const dy = ys[index] - y;
          if (dx * dx + dy * dy <= maxDistanceSq) {
            first = index;
          }
        }
      }
    }
    return first;
  }
}

/**
 * Give the labels of a new set their identities. Labels that have one keep
 * it. Labels have fixed world anchors, so a survivor's label is at its old
 * position, or near it where it was placed anew, like a line label. In
 * priority order, each survivor whose identity is not taken gives it to the
 * nearest label without one with the same content key, within `tolerance`.
 * The other labels share the identity of a copy within `mergeDistance`, then
 * of their pair, or get a new one.
 *
 * @param {Array<import("./declutter.js").Label>} labels Labels.
 * @param {Array<number>} worldOffsets World x offsets aligned with labels.
 * @param {Array<number>|null} pairOffsets Added to the pair ids, aligned with
 * labels.
 * @param {Array<Survivor>} survivors Survivors of the previous set, in
 * priority order. Their `index` is set.
 * @param {number} tolerance Match distance in world units.
 * @param {number} mergeDistance Copy distance in world units, 0 for none.
 * @param {number|undefined} worldWidth Width of a wrapped world.
 * @param {Array<number|undefined>} identities Kept identities, filled in.
 * @param {function(): number} nextId Creates a new identity.
 * @param {Uint8Array|null} [mask] Only the labels set here can take the
 * identity of a survivor, e.g. because only they can be shown.
 */
export function assignIdentities(
  labels,
  worldOffsets,
  pairOffsets,
  survivors,
  tolerance,
  mergeDistance,
  worldWidth,
  identities,
  nextId,
  mask = null,
) {
  const count = labels.length;
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  /** @type {Set<number|undefined>} */
  const taken = new Set();
  const grid = new PointGrid(tolerance);
  let pending = 0;
  for (let i = 0; i < count; ++i) {
    const anchor = labels[i].anchor;
    xs[i] = anchor ? anchor[0] + (worldOffsets[i] || 0) : NaN;
    ys[i] = anchor ? anchor[1] : NaN;
    if (identities[i] !== undefined) {
      taken.add(identities[i]);
      continue;
    }
    ++pending;
    if (anchor && (!mask || mask[i])) {
      grid.add(xs[i], ys[i], i);
    }
  }
  for (const survivor of survivors) {
    survivor.index = -1;
  }
  if (!pending) {
    return;
  }
  const kept = count - pending;

  const toleranceSq = tolerance * tolerance;
  const shifts = worldWidth ? [0, worldWidth, -worldWidth] : [0];
  for (const survivor of survivors) {
    if (taken.has(survivor.id)) {
      continue;
    }
    let best = -1;
    for (let s = 0; s < shifts.length && best < 0; ++s) {
      best = grid.nearest(
        labels,
        xs,
        ys,
        identities,
        survivor.x + shifts[s],
        survivor.y,
        survivor.key,
        toleranceSq,
      );
    }
    if (best >= 0) {
      identities[best] = survivor.id;
      taken.add(survivor.id);
      survivor.index = best;
    }
  }

  // With kept identities, e.g. of tiles that stay, only those of the copies
  // and pairs of the labels still without one matter.
  /** @type {Set<string|undefined>|null} */
  const pendingKeys = kept && mergeDistance > 0 ? new Set() : null;
  /** @type {Set<number>|null} */
  const pendingPairs = kept ? new Set() : null;
  if (kept) {
    for (let i = 0; i < count; ++i) {
      if (identities[i] !== undefined) {
        continue;
      }
      pendingKeys?.add(labels[i].identityKey);
      const pairId = labels[i].pairId;
      if (pairId !== undefined) {
        pendingPairs?.add(pairId + (pairOffsets?.[i] || 0));
      }
    }
  }
  const copies = mergeDistance > 0 ? new PointGrid(mergeDistance) : null;
  const mergeDistanceSq = mergeDistance * mergeDistance;
  /** @type {Map<number, number>} */
  const pairs = new Map();
  for (let i = 0; i < count; ++i) {
    const id = identities[i];
    if (id === undefined) {
      continue;
    }
    if (
      copies &&
      !isNaN(xs[i]) &&
      (!pendingKeys || pendingKeys.has(labels[i].identityKey))
    ) {
      copies.add(xs[i], ys[i], i);
    }
    const pairId = labels[i].pairId;
    if (pairId === undefined) {
      continue;
    }
    const pair = pairId + (pairOffsets?.[i] || 0);
    if (!pendingPairs || pendingPairs.has(pair)) {
      pairs.set(pair, id);
    }
  }
  for (let i = 0; i < count; ++i) {
    if (identities[i] !== undefined) {
      continue;
    }
    const label = labels[i];
    let id;
    if (copies && !isNaN(xs[i])) {
      const copy = copies.first(
        labels,
        xs,
        ys,
        xs[i],
        ys[i],
        label.identityKey,
        mergeDistanceSq,
      );
      id = copy >= 0 ? identities[copy] : undefined;
    }
    const pairId = label.pairId;
    const pair =
      pairId === undefined ? undefined : pairId + (pairOffsets?.[i] || 0);
    if (id === undefined && pair !== undefined) {
      id = pairs.get(pair);
    }
    if (id === undefined) {
      id = nextId();
    }
    identities[i] = id;
    if (pair !== undefined && !pairs.has(pair)) {
      pairs.set(pair, id);
    }
    if (copies && !isNaN(xs[i])) {
      copies.add(xs[i], ys[i], i);
    }
  }
}
