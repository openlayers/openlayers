/**
 * @module ol/renderer/webgpu/LabelFades
 */
import {containsXY} from '../../extent.js';
import {LabelFade, writeGpuTransition} from '../../render/webgpu/labelFade.js';
import {
  assignIdentities,
  SYMBOL_IDENTITY_MATCH_PIXELS,
} from '../../render/webgpu/symbolIdentity.js';

/**
 * What labels of a new label set keep from the previous one, e.g. because
 * their tile stays. All aligned with the labels of the view.
 * @typedef {Object} Carried
 * @property {Array<number|undefined>} identities Identities.
 * @property {Array<boolean>} visibility Visibility.
 * @property {Uint8Array} drawn Labels drawn, i.e. shown or fading out.
 */

/**
 * @classdesc
 * Identities and opacity transitions of the labels of a label view. A new
 * label set takes the identities of the labels that were shown or fading out
 * in the previous one, so they keep their opacity. Later placements only
 * rewrite the transitions of the identities whose visibility changed.
 */
class LabelFades {
  /**
   * @param {boolean} keepDeparted Identities that leave the label view fade
   * out, because the labels of the previous set are still drawn, e.g. by tiles
   * that just left.
   */
  constructor(keepDeparted) {
    /**
     * GPU transitions, three per label.
     * @type {Float32Array}
     */
    this.opacities = new Float32Array(0);

    /**
     * Labels whose transition changed with the last update. Null means all.
     * @type {Array<number>|null}
     */
    this.dirty = null;

    /**
     * Labels drawn, i.e. shown or fading out.
     * @type {Uint8Array}
     */
    this.drawn = new Uint8Array(0);

    /**
     * End of the last fade that started.
     * @type {number}
     */
    this.fadeUntil = 0;

    /**
     * @private
     * @type {boolean}
     */
    this.keepDeparted_ = keepDeparted;

    /**
     * @private
     * @type {LabelFade}
     */
    this.fade_ = new LabelFade();

    /**
     * @private
     * @type {number}
     */
    this.nextId_ = 1;

    /**
     * End of the fade-out of identities that are not shown anymore.
     * @private
     * @type {Map<number, number>}
     */
    this.fadingOut_ = new Map();

    /**
     * Identities fading out without a label in the view, by identity.
     * @private
     * @type {Map<number, import("../../render/webgpu/symbolIdentity.js").Survivor>}
     */
    this.departed_ = new Map();

    /**
     * Label indices by identity.
     * @private
     * @type {Map<number, Array<number>>}
     */
    this.byIdentity_ = new Map();

    /**
     * Visibility of the label set before its first placement.
     * @private
     * @type {Array<boolean>}
     */
    this.initialVisibility_ = [];

    /**
     * Labels that continue the fade-out of their identity.
     * @private
     * @type {Uint8Array}
     */
    this.continued_ = new Uint8Array(0);

    /**
     * The transitions of the label set are set up.
     * @private
     * @type {boolean}
     */
    this.installed_ = true;
  }

  /**
   * The labels of the view that are shown or still fading out, and the
   * identities still fading out from earlier sets, with world positions.
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<boolean>|null} visibility Visibility.
   * @param {number} now Frame time.
   * @return {Array<import("../../render/webgpu/symbolIdentity.js").Survivor>} Survivors, in priority order.
   */
  collectSurvivors(view, visibility, now) {
    const labels = view.labels;
    const drawn = this.drawn;
    /** @type {Array<import("../../render/webgpu/symbolIdentity.js").Survivor>} */
    const survivors = [];
    /** @type {Set<number>} */
    const seen = new Set();
    if (
      visibility &&
      visibility.length === labels.length &&
      drawn.length === labels.length
    ) {
      for (let i = 0; i < labels.length; ++i) {
        const id = view.identities[i];
        const label = labels[i];
        const anchor = label.anchor;
        if (id === undefined || !anchor) {
          continue;
        }
        const visible = visibility[i] === true;
        if (!visible && !(drawn[i] && (this.fadingOut_.get(id) ?? 0) > now)) {
          continue;
        }
        seen.add(id);
        survivors.push({
          id,
          key: label.identityKey,
          x: anchor[0] + (view.worldOffsets[i] || 0),
          y: anchor[1],
          priority: label.priority,
          sequence: label.sequence ?? i,
          visible,
        });
      }
    }
    for (const survivor of this.departed_.values()) {
      if (
        !seen.has(survivor.id) &&
        (this.fadingOut_.get(survivor.id) ?? 0) > now
      ) {
        survivor.visible = false;
        survivors.push(survivor);
      }
    }
    return survivors.sort(
      (a, b) => a.priority - b.priority || a.sequence - b.sequence,
    );
  }

  /**
   * Start a new label set. Its labels keep what is carried, and the others
   * take the identities of the survivors, of copies, or new ones. A label that
   * took a shown identity is shown, one that took a fading identity keeps
   * fading, and survivors without a label fade out.
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<import("../../render/webgpu/symbolIdentity.js").Survivor>} survivors Survivors.
   * @param {Carried|null} carried Carried state, if any.
   * @param {number} resolution View resolution.
   * @param {number} mergeDistance Copy distance in world units, 0 for none.
   * @param {number|undefined} worldWidth Width of a wrapped world.
   * @param {number} now Frame time.
   * @param {Uint8Array|null} [mask] Only the labels set here can take the
   * identity of a survivor, e.g. because only they can be shown.
   * @return {Array<boolean>} Visibility before the first placement.
   */
  assign(
    view,
    survivors,
    carried,
    resolution,
    mergeDistance,
    worldWidth,
    now,
    mask = null,
  ) {
    const count = view.getCount();
    const identities = carried ? carried.identities : new Array(count);
    assignIdentities(
      view.labels,
      view.worldOffsets,
      view.pairOffsets,
      survivors,
      resolution * SYMBOL_IDENTITY_MATCH_PIXELS,
      mergeDistance,
      worldWidth,
      identities,
      () => this.nextId_++,
      mask,
    );
    const assigned = /** @type {Array<number>} */ (identities);
    view.setIdentities(assigned);
    const visibility = carried
      ? carried.visibility.slice()
      : new Array(count).fill(false);
    const continued = carried ? carried.drawn.slice() : new Uint8Array(count);
    /** @type {Set<number>} */
    const shownPairs = new Set();
    /** @type {Set<number>} */
    const fadingPairs = new Set();
    for (const survivor of survivors) {
      const index = survivor.index ?? -1;
      if (index < 0) {
        continue;
      }
      const pairId = view.labels[index].pairId;
      const pairs = survivor.visible ? shownPairs : fadingPairs;
      if (survivor.visible) {
        visibility[index] = true;
      } else {
        continued[index] = 1;
      }
      if (pairId !== undefined) {
        pairs.add(pairId + view.pairOffsets[index]);
      }
    }
    for (const index of this.shownCopies_(
      view,
      survivors,
      assigned,
      visibility,
    )) {
      visibility[index] = true;
      const pairId = view.labels[index].pairId;
      if (pairId !== undefined) {
        shownPairs.add(pairId + view.pairOffsets[index]);
      }
    }
    if (shownPairs.size || fadingPairs.size) {
      for (let i = 0; i < count; ++i) {
        const pairId = view.labels[i].pairId;
        if (pairId === undefined) {
          continue;
        }
        const pair = pairId + view.pairOffsets[i];
        if (shownPairs.has(pair)) {
          visibility[i] = true;
        } else if (fadingPairs.has(pair)) {
          continued[i] = 1;
        }
      }
    }

    this.departed_.clear();
    const present = this.keepDeparted_ ? new Set(assigned) : null;
    const duration = this.fade_.getDuration();
    for (const survivor of survivors) {
      const id = survivor.id;
      if (!present || present.has(id)) {
        continue;
      }
      if (survivor.visible) {
        this.fade_.setTarget(id, 0, now);
        this.fadingOut_.set(id, now + duration);
        this.fadeUntil = now + duration;
      }
      this.departed_.set(id, survivor);
    }

    this.opacities = new Float32Array(count * 3);
    this.drawn = new Uint8Array(count);
    this.dirty = null;
    this.initialVisibility_ = visibility.slice();
    this.continued_ = continued;
    this.installed_ = false;
    return visibility;
  }

  /**
   * A shown survivor whose label left, but whose identity is kept by copies,
   * e.g. of a tile that stays, is shown by the nearest copy.
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<import("../../render/webgpu/symbolIdentity.js").Survivor>} survivors Survivors.
   * @param {Array<number>} identities Identities.
   * @param {Array<boolean>} visibility Visibility.
   * @return {Iterable<number>} Copies to show.
   * @private
   */
  shownCopies_(view, survivors, identities, visibility) {
    /** @type {Map<number, import("../../render/webgpu/symbolIdentity.js").Survivor>} */
    const wanted = new Map();
    for (const survivor of survivors) {
      if (survivor.visible && (survivor.index ?? -1) < 0) {
        wanted.set(survivor.id, survivor);
      }
    }
    /** @type {Map<number, number>} */
    const copies = new Map();
    if (!wanted.size) {
      return copies.values();
    }
    /** @type {Map<number, number>} */
    const distances = new Map();
    for (let i = 0; i < identities.length; ++i) {
      const id = identities[i];
      const survivor = wanted.get(id);
      if (!survivor) {
        continue;
      }
      if (visibility[i]) {
        wanted.delete(id);
        copies.delete(id);
        continue;
      }
      const label = view.labels[i];
      const anchor = label.anchor;
      if (!anchor || label.identityKey !== survivor.key) {
        continue;
      }
      const clipExtents = view.clipExtents[i];
      if (
        clipExtents &&
        !clipExtents.some((extent) => containsXY(extent, anchor[0], anchor[1]))
      ) {
        continue;
      }
      const dx = anchor[0] + (view.worldOffsets[i] || 0) - survivor.x;
      const dy = anchor[1] - survivor.y;
      const distance = dx * dx + dy * dy;
      if (distance < (distances.get(id) ?? Infinity)) {
        distances.set(id, distance);
        copies.set(id, i);
      }
    }
    return copies.values();
  }

  /**
   * Draw every label at full opacity, without identities or fades.
   * @param {number} count Label count.
   */
  showAll(count) {
    this.opacities = new Float32Array(count * 3).fill(1);
    this.drawn = new Uint8Array(count).fill(1);
    this.dirty = null;
    this.installed_ = true;
  }

  /**
   * Turn the visibility of the labels into transitions. The first update of a
   * label set writes all of them, later ones those of the identities whose
   * visibility changed.
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<boolean>} visibility Visibility.
   * @param {Array<boolean>|null} previousVisibility Visibility of the last
   * update, if it may have changed.
   * @param {number} now Frame time.
   */
  update(view, visibility, previousVisibility, now) {
    if (!this.installed_) {
      this.install_(view, visibility, now);
      return;
    }
    if (
      !previousVisibility ||
      previousVisibility === visibility ||
      previousVisibility.length !== visibility.length
    ) {
      this.dirty = [];
      return;
    }
    this.updateChanged_(view, visibility, previousVisibility, now, false);
  }

  /**
   * @param {number} id Identity.
   * @return {boolean} The identity is fading out.
   */
  isFadingOut(id) {
    return this.fadingOut_.has(id);
  }

  /**
   * @param {number} id Identity.
   * @return {Array<number>} Start opacity, target opacity, and start time.
   */
  transition(id) {
    return this.fade_.transition(id);
  }

  /**
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<boolean>} visibility Visibility.
   * @param {number} now Frame time.
   * @private
   */
  install_(view, visibility, now) {
    this.installed_ = true;
    const byIdentity = this.byIdentity_;
    byIdentity.clear();
    for (let i = 0; i < view.identities.length; ++i) {
      const id = view.identities[i];
      const indices = byIdentity.get(id);
      if (indices) {
        indices.push(i);
      } else {
        byIdentity.set(id, [i]);
      }
    }
    for (const [id, end] of this.fadingOut_) {
      if (end <= now) {
        this.fadingOut_.delete(id);
      }
    }
    this.fade_.prune({
      has: (id) => byIdentity.has(id) || this.fadingOut_.has(id),
    });
    const continued = this.continued_;
    for (let i = 0; i < continued.length; ++i) {
      const id = view.identities[i];
      if (!continued[i] || !this.fadingOut_.has(id)) {
        continue;
      }
      writeGpuTransition(this.opacities, i * 3, this.fade_.transition(id));
      this.drawn[i] = 1;
    }
    this.updateChanged_(view, visibility, this.initialVisibility_, now, true);
    this.dirty = null;
  }

  /**
   * Fade the labels of the identities whose visibility changed. The shown
   * labels of an identity, e.g. both halves of a pair, get its transition and
   * its other labels none, and without a shown label the ones shown before
   * fade out.
   * @param {import("./LabelView.js").default} view Label view.
   * @param {Array<boolean>} visibility Visibility.
   * @param {Array<boolean>} previousVisibility Previous visibility.
   * @param {number} now Frame time.
   * @param {boolean} all Also the identities whose labels stay shown.
   * @private
   */
  updateChanged_(view, visibility, previousVisibility, now, all) {
    /** @type {Array<number>} */
    const dirty = [];
    /** @type {Set<number>} */
    const changed = new Set();
    for (let i = 0; i < visibility.length; ++i) {
      const visible = visibility[i] === true;
      const before = previousVisibility[i] === true;
      if (all ? visible || before : visible !== before) {
        changed.add(view.identities[i]);
      }
    }
    const duration = this.fade_.getDuration();
    for (const id of changed) {
      const indices = /** @type {Array<number>} */ (this.byIdentity_.get(id));
      const shown = indices.some((i) => visibility[i]);
      const active = shown ? visibility : previousVisibility;
      this.fade_.setTarget(id, shown ? 1 : 0, now);
      if (shown) {
        this.fadingOut_.delete(id);
      } else {
        this.fadingOut_.set(id, now + duration);
      }
      const transition = this.fade_.transition(id);
      for (const i of indices) {
        writeGpuTransition(
          this.opacities,
          i * 3,
          active[i] ? transition : [0, 0, 0],
        );
        this.drawn[i] = active[i] ? 1 : 0;
        dirty.push(i);
      }
    }
    if (changed.size) {
      this.fadeUntil = now + duration;
    }
    this.dirty = dirty;
  }
}

export default LabelFades;
