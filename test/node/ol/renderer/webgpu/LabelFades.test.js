import {assert} from 'chai';
import LabelFades from '../../../../../src/ol/renderer/webgpu/LabelFades.js';
import LabelView from '../../../../../src/ol/renderer/webgpu/LabelView.js';

/**
 * @param {Array<number>} xs Anchor x of each label.
 * @return {LabelView} View over labels with one content key.
 */
function viewOf(xs) {
  const labels = xs.map((x) => ({
    identityKey: 'a',
    anchor: [x, 0],
    priority: 0,
  }));
  const view = new LabelView();
  view.update([
    {buffers: /** @type {any} */ ({labels, glyphs: []}), worldOffset: 0},
  ]);
  return view;
}

/**
 * @param {LabelFades} fades Fades.
 * @return {LabelView} View with one label, shown and done fading in.
 */
function showOne(fades) {
  const view = viewOf([0]);
  fades.assign(view, [], null, 1, 0, undefined, 0);
  fades.update(view, [true], null, 0);
  return view;
}

describe('ol/renderer/webgpu/LabelFades', () => {
  it('fades out a label that took a shown identity when placement hides it', () => {
    const fades = new LabelFades(false);
    const before = showOne(fades);
    const survivors = fades.collectSurvivors(before, [true], 1000);
    const view = viewOf([1]);
    const visibility = fades.assign(
      view,
      survivors,
      null,
      1,
      0,
      undefined,
      1000,
    );
    assert.deepEqual(visibility, [true]);
    assert.strictEqual(view.identities[0], before.identities[0]);
    fades.update(view, [false], visibility, 1000);
    assert.deepEqual(fades.transition(view.identities[0]), [1, 0, 1000]);
    assert.strictEqual(fades.drawn[0], 1);
  });

  it('shows a copy that kept the identity of a shown label that left', () => {
    const fades = new LabelFades(true);
    const before = showOne(fades);
    const id = before.identities[0];
    const survivors = fades.collectSurvivors(before, [true], 1000);
    const view = viewOf([0, 0]);
    const carried = {
      identities: [id, undefined],
      visibility: [false, false],
      drawn: new Uint8Array(2),
    };
    const visibility = fades.assign(
      view,
      survivors,
      carried,
      1,
      1,
      undefined,
      1000,
    );
    assert.deepEqual(view.identities, [id, id]);
    assert.deepEqual(visibility, [true, false]);
    assert.isFalse(fades.isFadingOut(id));
  });

  it('fades out identities that leave the view only when asked to', () => {
    for (const keepDeparted of [true, false]) {
      const fades = new LabelFades(keepDeparted);
      const before = showOne(fades);
      const survivors = fades.collectSurvivors(before, [true], 1000);
      fades.assign(viewOf([]), survivors, null, 1, 0, undefined, 1000);
      assert.strictEqual(fades.isFadingOut(before.identities[0]), keepDeparted);
    }
  });
});
