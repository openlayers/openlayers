/**
 * @module ol/render/webgpu/declutter
 */
import RBush from 'rbush';
import {orderByKeys} from '../../array.js';
import {DECLUTTER_SHADER} from '../../webgpu/shaders.js';

/**
 * @typedef {Object} Label
 * @property {number} minX Min x (screen pixels, or pixel offsets relative to `anchor`).
 * @property {number} minY Min y.
 * @property {number} maxX Max x.
 * @property {number} maxY Max y.
 * @property {number} priority Lower is higher priority.
 * @property {number} [zIndex] Style z-index. Higher paints later.
 * @property {number} [classRank] Canvas class order.
 * @property {number} [sequence] Render sequence. Same priority, the earlier sequence keeps the space.
 * @property {number} [featureRef] Feature ref for hit testing.
 * @property {number} [id] Stable id for tie-breaking when no sequence is set (feature uid).
 * @property {Array<number>} [padding] Collision padding `[top, right, bottom, left]`.
 * @property {import("../../style/Style.js").DeclutterMode} [mode='declutter'] Mode.
 * @property {number} [pairId] Image+text pair id; members hide together unless `optional`.
 * @property {boolean} [optional] The other pair member may be shown when this one is decluttered.
 * @property {number} [glyphStart] Glyph instance start.
 * @property {number} [glyphCount] Glyph instance count.
 * @property {import("./glyphLayout.js").PointLayout} [layout] Layout the glyphs
 * are created from when needed, see `placeLabelGlyphs()`.
 * @property {Array<number>} [hitColor] Hit color of those glyphs.
 * @property {number} [symbolIndex] Index into symbolInstances (stride `SYMBOL_STRIDE`).
 * @property {number} [iconIndex] Index into iconInstances (stride `ICON_STRIDE`).
 * @property {string} [text] Displayed text; used for fade continuity across tile zooms.
 * @property {import("../../coordinate.js").Coordinate} [anchor] World-space anchor for point labels.
 * @property {Array<number>} [corners] Icon or point text box corners relative to the anchor.
 * @property {number} [rotation] Icon or point text rotation.
 * @property {boolean} [rotateWithView] Whether the icon or point text rotates with the view.
 * @property {string} [identityKey] Symbol content/style key used for cross-tile matching.
 */

export const MODE_DECLUTTER = 0;
export const MODE_OBSTACLE = 1;
export const MODE_NONE = 2;

/**
 * @typedef {{minX: number, minY: number, maxX: number, maxY: number}} DeclutterBox
 */

/**
 * A layer that declutters with others in a group.
 * @typedef {Object} DeclutterMember
 * @property {function(import("../../Map.js").FrameState): boolean} wantsPlacement
 * Whether the layer's labels have to be placed again this frame.
 */

/**
 * @typedef {Object} GroupFrame
 * @property {import('rbush').default<DeclutterBox>} occupancy Collision tree.
 * @property {Array<DeclutterMember>} members Layers rendered this frame.
 * @property {boolean|undefined} place Whether the group places this frame.
 */

/**
 * State of the declutter groups, per frame. Keyed by the frame state, so
 * separate maps never share occupancy and a frame's state goes away with it.
 * @type {WeakMap<import("../../Map.js").FrameState, Map<string, GroupFrame>>}
 */
const groupFrames = new WeakMap();

/**
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {string} group Declutter group.
 * @return {GroupFrame} State of the group in this frame.
 */
function getGroupFrame(frameState, group) {
  let groups = groupFrames.get(frameState);
  if (!groups) {
    groups = new Map();
    groupFrames.set(frameState, groups);
  }
  let groupFrame = groups.get(group);
  if (!groupFrame) {
    groupFrame = {occupancy: new RBush(9), members: [], place: undefined};
    groups.set(group, groupFrame);
  }
  return groupFrame;
}

/**
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {string} group Declutter group.
 * @return {import('rbush').default<DeclutterBox>} Collision tree shared by the
 * layers of this group in this frame.
 */
export function getDeclutterOccupancy(frameState, group) {
  return getGroupFrame(frameState, group).occupancy;
}

/**
 * Add a layer to its declutter group for this frame. Layers join while they
 * render, before the first of them declutters.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {string} group Declutter group.
 * @param {DeclutterMember} member Layer.
 */
export function joinDeclutterGroup(frameState, group, member) {
  getGroupFrame(frameState, group).members.push(member);
}

/**
 * Whether the layers of a group place their labels this frame. They all do if
 * any one of them has to.
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {string} group Declutter group.
 * @return {boolean} The group places this frame.
 */
export function groupPlaces(frameState, group) {
  const groupFrame = getGroupFrame(frameState, group);
  if (groupFrame.place === undefined) {
    groupFrame.place = groupFrame.members.some((member) =>
      member.wantsPlacement(frameState),
    );
  }
  return groupFrame.place;
}

/**
 * Collision work extends beyond the viewport so accepted labels finish their
 * transition before panning into view.
 * @type {number}
 */
export const VIEWPORT_PADDING = 100;

/**
 * Placement units in priority order, cached for each reused LabelView box
 * array together with the fields the order depends on.
 * @type {WeakMap<Array<Label>, {
 *   priorities: Array<number>,
 *   ids: Array<number|undefined>,
 *   sequences: Array<number|undefined>,
 *   pairs: Array<number|undefined>,
 *   modes: Array<import("../../style/Style.js").DeclutterMode|undefined>,
 *   units: Array<DeclutterItem>
 * }>}
 */
const orderCache = new WeakMap();

/**
 * Whether cached ordering fields still match mutable screen boxes.
 * @param {NonNullable<ReturnType<typeof orderCache.get>>} cached Cache.
 * @param {Array<Label>} labels Labels.
 * @return {boolean} The cached order is valid.
 */
function sameOrder(cached, labels) {
  if (cached.priorities.length !== labels.length) {
    return false;
  }
  for (let i = 0; i < labels.length; ++i) {
    const label = labels[i];
    if (
      cached.priorities[i] !== label.priority ||
      cached.ids[i] !== label.id ||
      cached.sequences[i] !== label.sequence ||
      cached.pairs[i] !== label.pairId ||
      cached.modes[i] !== label.mode
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {import("../../style/Style.js").DeclutterMode|undefined} mode Mode.
 * @return {number} Numeric mode.
 */
export function modeToInt(mode) {
  if (mode === 'obstacle') {
    return MODE_OBSTACLE;
  }
  if (mode === 'none') {
    return MODE_NONE;
  }
  return MODE_DECLUTTER;
}

/**
 * @typedef {Object} DeclutterItem
 * @property {Label} label Label to place, or the union of a pair's labels.
 * @property {number} index Index of the (first) label in the input.
 * @property {Array<number>} [members] Indices of every label placed with this one.
 * @property {boolean} [sticky] Was visible in the previous placement.
 * @property {boolean} [pair] The unit is an image and text pair.
 */

/**
 * Place image and text of a pair with their own boxes. A member is shown when
 * it fits and every member that is not optional fits too.
 * @param {Array<Label>} labels Labels.
 * @param {Array<number>} members Member indices.
 * @param {import('rbush').default<DeclutterBox>} tree Collision tree.
 * @param {Array<boolean>} visible Visibility.
 * @return {boolean} A member was shown.
 */
function placePair(labels, members, tree, visible) {
  let shown = false;
  for (const index of members) {
    const label = labels[index];
    const fits =
      label.mode === 'obstacle' ||
      label.mode === 'none' ||
      !tree.collides(label);
    visible[index] = fits;
    if (!fits && !label.optional) {
      for (const member of members) {
        visible[member] = false;
      }
      return false;
    }
    shown ||= fits;
  }
  for (const index of members) {
    const label = labels[index];
    if (!visible[index] || label.mode === 'none') {
      continue;
    }
    tree.insert({
      minX: label.minX,
      minY: label.minY,
      maxX: label.maxX,
      maxY: label.maxY,
    });
  }
  return shown;
}

/**
 * @param {Set<number>|undefined} stickyIds Previously visible label ids.
 * @return {function(DeclutterItem, DeclutterItem): number} Compare.
 */
function createCompare(stickyIds) {
  const sticky = stickyIds && stickyIds.size ? stickyIds : undefined;
  return (a, b) => {
    if (sticky) {
      const stickyA =
        a.sticky === true ||
        (a.label.id !== undefined && sticky.has(a.label.id));
      const stickyB =
        b.sticky === true ||
        (b.label.id !== undefined && sticky.has(b.label.id));
      if (stickyA !== stickyB) {
        return stickyA ? -1 : 1;
      }
    }
    if (a.label.priority !== b.label.priority) {
      return a.label.priority - b.label.priority;
    }
    if (a.label.sequence !== undefined || b.label.sequence !== undefined) {
      const seqA = a.label.sequence ?? a.index;
      const seqB = b.label.sequence ?? b.index;
      if (seqA !== seqB) {
        return seqA - seqB;
      }
      return a.index - b.index;
    }
    const idA = a.label.id ?? a.index;
    const idB = b.label.id ?? b.index;
    if (idA !== idB) {
      return idA - idB;
    }
    return a.index - b.index;
  };
}

/**
 * Collect ids of visible labels so later frames can prefer them.
 *
 * @param {Array<Label>} labels Labels.
 * @param {Array<boolean>} visibility Visibility aligned with `labels`.
 * @return {Set<number>} Visible ids.
 */
export function collectStickyIds(labels, visibility) {
  /** @type {Set<number>} */
  const ids = new Set();
  for (let i = 0; i < labels.length; ++i) {
    if (!visibility[i]) {
      continue;
    }
    const id = labels[i].id;
    if (id !== undefined) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * Keep a label visible when the copy that won placement has left.
 *
 * Neighboring tiles store their own copy as hidden, because only one may
 * draw. While placement is deferred, losing the winning tile would fade the
 * label out even though another copy is still in the same place. One surviving
 * copy, preferring the unwrapped world, stands in until placement runs.
 *
 * @param {Array<boolean>} visibility Visibility aligned with `identities`.
 * @param {Array<number>} identities Persistent ids aligned with `visibility`.
 * @param {Set<number>} stickyIds Ids visible after the last placement.
 * @param {Array<number>} [worldOffsets] World x offsets aligned with `visibility`.
 * @return {boolean} Whether a surviving copy was made visible.
 */
export function retainVisibleIdentities(
  visibility,
  identities,
  stickyIds,
  worldOffsets,
) {
  if (!stickyIds?.size) {
    return false;
  }
  const seen = new Set();
  for (let i = 0; i < visibility.length; ++i) {
    if (visibility[i]) {
      seen.add(identities[i]);
    }
  }
  /** @type {Map<number, number>} */
  const chosen = new Map();
  for (let i = 0; i < visibility.length; ++i) {
    const id = identities[i];
    if (id === undefined || seen.has(id) || !stickyIds.has(id)) {
      continue;
    }
    const current = chosen.get(id);
    const unwrapped = !worldOffsets?.[i];
    if (current === undefined || (unwrapped && worldOffsets?.[current])) {
      chosen.set(id, i);
    }
  }
  for (const index of chosen.values()) {
    visibility[index] = true;
  }
  return chosen.size > 0;
}

/**
 * Group the labels into placement units, in priority order. The image and
 * text of a pair form one unit, which carries the order fields of its members.
 * Its box is the union of their boxes, taken when it is placed.
 * @param {Array<Label>} labels Labels.
 * @return {Array<DeclutterItem>} Units.
 */
function createUnits(labels) {
  const order = inPlacementOrder(
    labels.map((label, index) => ({label, index})),
  );

  // Group the image and text halves of a pair up front. Searching the whole
  // list per item instead would be quadratic in the label count, which a busy
  // vector tile view reaches easily.
  /** @type {Map<number, Array<{label: Label, index: number}>>} */
  const byPair = new Map();
  for (const item of order) {
    const pairId = item.label.pairId;
    if (pairId === undefined) {
      continue;
    }
    const members = byPair.get(pairId);
    if (members) {
      members.push(item);
    } else {
      byPair.set(pairId, [item]);
    }
  }

  /** @type {Array<DeclutterItem>} */
  const units = [];
  const consumed = new Set();
  for (const item of order) {
    if (consumed.has(item.index)) {
      continue;
    }
    const pairId = item.label.pairId;
    if (pairId === undefined) {
      consumed.add(item.index);
      units.push({label: item.label, index: item.index, members: [item.index]});
      continue;
    }
    const members = byPair.get(pairId) || [item];
    /** @type {Label} */
    const union = {
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      priority: Infinity,
      id: Infinity,
    };
    let sequence;
    for (const member of members) {
      consumed.add(member.index);
      union.priority = Math.min(union.priority, member.label.priority);
      union.id = Math.min(
        union.id ?? Infinity,
        member.label.id ?? member.index,
      );
      if (member.label.sequence !== undefined) {
        sequence =
          sequence === undefined
            ? member.label.sequence
            : Math.min(sequence, member.label.sequence);
      }
    }
    if (sequence !== undefined) {
      union.sequence = sequence;
    }
    units.push({
      label: union,
      index: item.index,
      members: members.map((m) => m.index),
      pair: true,
    });
  }
  return inPlacementOrder(units);
}

/**
 * Items in placement order, see `createCompare`. Items with a render sequence
 * that are already in that order are returned as is, others are sorted by
 * keys read once.
 * @param {Array<DeclutterItem>} items Items.
 * @return {Array<DeclutterItem>} Items in placement order.
 */
function inPlacementOrder(items) {
  const count = items.length;
  const priorities = new Float64Array(count);
  const sequences = new Float64Array(count);
  const indices = new Float64Array(count);
  for (let i = 0; i < count; ++i) {
    const label = items[i].label;
    if (label.sequence === undefined) {
      return items.sort(createCompare(undefined));
    }
    priorities[i] = label.priority;
    sequences[i] = label.sequence;
    indices[i] = items[i].index;
  }
  return orderByKeys(items, [priorities, sequences, indices]);
}

/**
 * @param {DeclutterItem} unit Unit.
 * @param {Array<Label>} labels Labels.
 * @param {Set<number>} stickyIds Previously visible ids.
 * @return {boolean} A label of the unit was visible.
 */
function isSticky(unit, labels, stickyIds) {
  for (const index of /** @type {Array<number>} */ (unit.members)) {
    const id = labels[index].id;
    if (id !== undefined && stickyIds.has(id)) {
      return true;
    }
  }
  return false;
}

/**
 * CPU declutter matching Canvas greedy semantics: higher-priority labels
 * claim space first (exact AABB, same as the Canvas RBush). Hidden labels do
 * not occupy space. When labels carry a render sequence, the earlier one
 * keeps the space. Otherwise a stable `id` (feature uid) is the tie-breaker
 * so query order cannot flip winners while panning.
 *
 * When `stickyIds` is set, previously visible labels claim space before
 * newcomers, so a neighbor that just became unblocked, or a copy from a tile
 * that replaced another, cannot evict a label that was already shown. This
 * holds while zooming out too: a label then only disappears when another
 * label that was already shown takes its space.
 *
 * @param {Array<Label>} labels Labels (not necessarily sorted).
 * @param {number} [width] Viewport width; farther labels than the padding are skipped.
 * @param {number} [height] Viewport height; farther labels than the padding are skipped.
 * @param {import('rbush').default<DeclutterBox>} [occupancy] Collision tree
 * shared with other layers of the declutter group, from `getDeclutterOccupancy()`.
 * @param {Set<number>} [stickyIds] Previously visible ids; prefer these first.
 * @return {Array<boolean>} Visibility, aligned with the input array.
 */
export function resolveDeclutter(
  labels,
  width = 2048,
  height = 2048,
  occupancy,
  stickyIds,
) {
  let cached = orderCache.get(labels);
  if (!cached || !sameOrder(cached, labels)) {
    cached = {
      priorities: labels.map((label) => label.priority),
      ids: labels.map((label) => label.id),
      sequences: labels.map((label) => label.sequence),
      pairs: labels.map((label) => label.pairId),
      modes: labels.map((label) => label.mode),
      units: createUnits(labels),
    };
    orderCache.set(labels, cached);
  }
  const units = cached.units;
  const sticky = stickyIds && stickyIds.size ? stickyIds : undefined;
  const tree = occupancy ?? new RBush(9);
  const visible = new Array(labels.length).fill(false);
  const seenIdentities = new Set();

  // Previously visible labels claim their space first, then the others, each
  // in priority order.
  for (let pass = sticky ? 0 : 1; pass < 2; ++pass) {
    for (const unit of units) {
      if (sticky && isSticky(unit, labels, sticky) !== (pass === 0)) {
        continue;
      }
      const members = /** @type {Array<number>} */ (unit.members);
      let label;
      if (unit.pair) {
        label = unit.label;
        label.minX = Infinity;
        label.minY = Infinity;
        label.maxX = -Infinity;
        label.maxY = -Infinity;
        for (const index of members) {
          const member = labels[index];
          label.minX = Math.min(label.minX, member.minX);
          label.minY = Math.min(label.minY, member.minY);
          label.maxX = Math.max(label.maxX, member.maxX);
          label.maxY = Math.max(label.maxY, member.maxY);
        }
      } else {
        label = labels[unit.index];
      }
      if (
        label.maxX < -VIEWPORT_PADDING ||
        label.minX > width + VIEWPORT_PADDING ||
        label.maxY < -VIEWPORT_PADDING ||
        label.minY > height + VIEWPORT_PADDING
      ) {
        continue;
      }
      if (label.id !== undefined && seenIdentities.has(label.id)) {
        continue;
      }
      if (unit.pair) {
        const shown = placePair(labels, members, tree, visible);
        if (shown && label.id !== undefined) {
          seenIdentities.add(label.id);
        }
        continue;
      }
      if (label.mode === 'none') {
        visible[unit.index] = true;
        if (label.id !== undefined) {
          seenIdentities.add(label.id);
        }
        continue;
      }
      const box = {
        minX: label.minX,
        minY: label.minY,
        maxX: label.maxX,
        maxY: label.maxY,
      };
      if (label.mode !== 'obstacle' && tree.collides(box)) {
        continue;
      }
      visible[unit.index] = true;
      if (label.id !== undefined) {
        seenIdentities.add(label.id);
      }
      tree.insert(box);
    }
  }
  return visible;
}

/**
 * Dispatch the GPU declutter compute pass. Labels must already be sorted by
 * priority. Pair merging and shared occupancy groups are handled on the CPU
 * (`resolveDeclutter`) so Canvas image+text pairing semantics hold;
 * this shader implements the occupancy-grid claim for a single sorted list.
 *
 * @param {import("../../webgpu/Helper.js").default} helper Helper.
 * @param {Array<Label>} labels Sorted labels.
 * @param {number} width Viewport width.
 * @param {number} height Viewport height.
 * @param {number} [cellSize] Cell size.
 * @return {GPUBuffer} Visibility buffer (u32 per label).
 */
export function dispatchDeclutterCompute(
  helper,
  labels,
  width,
  height,
  cellSize = 8,
) {
  const device = helper.getDevice();
  const count = labels.length;
  const gridWidth = Math.max(1, Math.ceil(width / cellSize));
  const gridHeight = Math.max(1, Math.ceil(height / cellSize));
  const labelStride = 8; // 4 f32 aabb + 4 u32
  const labelData = new ArrayBuffer(Math.max(count, 1) * labelStride * 4);
  const f32 = new Float32Array(labelData);
  const u32 = new Uint32Array(labelData);
  for (let i = 0; i < count; ++i) {
    const label = labels[i];
    const o = i * labelStride;
    f32[o] = label.minX;
    f32[o + 1] = label.minY;
    f32[o + 2] = label.maxX;
    f32[o + 3] = label.maxY;
    u32[o + 4] = label.priority >>> 0;
    u32[o + 5] = modeToInt(label.mode);
    u32[o + 6] = label.pairId ?? 0;
  }

  const labelBuffer = helper.createBuffer(
    labelData,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  );
  const occupancyBuffer = helper.createBuffer(
    new Uint32Array(Math.max(1, gridWidth * gridHeight)),
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  );
  const visibilityBuffer = device.createBuffer({
    size: Math.max(4, count * 4),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const paramsData = new Uint32Array([count, gridWidth, gridHeight, 0]);
  const paramsF32 = new Float32Array(paramsData.buffer);
  paramsF32[3] = cellSize;
  const paramsBuffer = helper.createBuffer(
    paramsData,
    GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  );

  const pipeline = helper.getComputePipeline('declutter', {
    layout: 'auto',
    compute: {
      module: helper.createShaderModule(DECLUTTER_SHADER),
      entryPoint: 'cs_main',
    },
  });
  const encoder = helper.getEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: labelBuffer}},
        {binding: 1, resource: {buffer: occupancyBuffer}},
        {binding: 2, resource: {buffer: visibilityBuffer}},
        {binding: 3, resource: {buffer: paramsBuffer}},
      ],
    }),
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  return visibilityBuffer;
}
