import {assert} from 'chai';
import {assignIdentities} from '../../../../../src/ol/render/webgpu/symbolIdentity.js';

/**
 * @param {string} key Content key.
 * @param {number} x Anchor x.
 * @param {number} y Anchor y.
 * @param {number} [pairId] Pair id.
 * @return {Object} Label.
 */
function label(key, x, y, pairId) {
  return {identityKey: key, anchor: [x, y], pairId};
}

/**
 * @param {number} id Identity.
 * @param {string} key Content key.
 * @param {number} x X.
 * @param {number} y Y.
 * @return {Object} Survivor.
 */
function survivor(id, key, x, y) {
  return {id, key, x, y, priority: 0, sequence: 0, visible: true};
}

/**
 * @param {Array<Object>} labels Labels.
 * @param {Array<Object>} survivors Survivors.
 * @param {Object} [options] Options.
 * @return {Array<number>} Identities.
 */
function assign(labels, survivors, options = {}) {
  const identities = options.identities || new Array(labels.length);
  let next = 100;
  assignIdentities(
    labels,
    options.worldOffsets || labels.map(() => 0),
    null,
    survivors,
    10,
    options.merge ?? 1,
    options.worldWidth,
    identities,
    () => next++,
    options.mask,
  );
  return identities;
}

describe('ol/render/webgpu/symbolIdentity', () => {
  it('gives a survivor identity to the nearest label with its key', () => {
    const labels = [label('city', 105, 100), label('city', 102, 99)];
    const survivors = [survivor(1, 'city', 100, 100)];
    assert.deepEqual(assign(labels, survivors), [100, 1]);
    assert.strictEqual(survivors[0].index, 1);
  });

  it('matches one label per survivor', () => {
    const labels = [label('road', 19, 0), label('road', 1, 0)];
    const survivors = [survivor(1, 'road', 0, 0), survivor(2, 'road', 20, 0)];
    assert.deepEqual(assign(labels, survivors), [2, 1]);
  });

  it('does not match other keys or labels beyond the tolerance', () => {
    const labels = [label('a', 0, 0), label('b', 30, 0)];
    const survivors = [survivor(1, 'b', 0, 0), survivor(2, 'b', 0, 0)];
    assert.deepEqual(assign(labels, survivors), [100, 101]);
  });

  it('keeps identities and shares them with nearby copies', () => {
    const labels = [label('road', 0, 0), label('road', 0.5, 0)];
    const survivors = [survivor(1, 'road', 0.5, 0)];
    const ids = assign(labels, survivors, {identities: [1, undefined]});
    assert.deepEqual(ids, [1, 1]);
    assert.strictEqual(survivors[0].index, -1);
  });

  it('gives survivor identities only to labels in the mask', () => {
    const labels = [label('city', 0, 0), label('city', 1, 0)];
    const ids = assign(labels, [survivor(1, 'city', 0, 0)], {
      mask: new Uint8Array([0, 1]),
      merge: 0,
    });
    assert.deepEqual(ids, [100, 1]);
  });

  it('gives both halves of a pair one identity', () => {
    const labels = [label('icon', 0, 0, 1), label('text', 0, 0, 1)];
    assert.deepEqual(assign(labels, [survivor(1, 'text', 0, 0)]), [1, 1]);
  });

  it('matches across a wrapped-world jump, preferring the same world', () => {
    const labels = [label('place', 2, 0), label('place', 2, 0)];
    const ids = assign(labels, [survivor(1, 'place', 2, 0)], {
      worldOffsets: [-100, 0],
      worldWidth: 100,
    });
    assert.deepEqual(ids, [100, 1]);
    const wrapped = assign(
      [label('place', 2, 0)],
      [survivor(1, 'place', 2, 0)],
      {
        worldOffsets: [100],
        worldWidth: 100,
      },
    );
    assert.deepEqual(wrapped, [1]);
  });
});
