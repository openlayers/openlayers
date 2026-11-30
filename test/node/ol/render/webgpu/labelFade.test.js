import {assert} from 'chai';
import {
  fadeClock,
  LABEL_FADE_DURATION,
  LabelFade,
  writeGpuTransition,
} from '../../../../../src/ol/render/webgpu/labelFade.js';

describe('ol/render/webgpu/labelFade', () => {
  it('fades a new label from 0 to 1 over the duration', () => {
    const fade = new LabelFade(200);
    fade.setTarget(1, 1, 1000);
    assert.strictEqual(fade.opacity(1, 1000), 0);
    assert.strictEqual(fade.opacity(1, 1100), 0.5);
    assert.strictEqual(fade.opacity(1, 1200), 1);
  });

  it('sets one target from the current opacity and forgets pruned ids', () => {
    const fade = new LabelFade(200);
    fade.setTarget(1, 1, 0);
    fade.setTarget(2, 1, 0);
    fade.setTarget(1, 0, 100);
    assert.strictEqual(fade.opacity(1, 100), 0.5);
    assert.strictEqual(fade.opacity(1, 200), 0.25);
    assert.strictEqual(fade.opacity(2, 200), 1);
    fade.prune(new Set([1]));
    assert.deepEqual(fade.transition(2), [1, 1, 0]);
  });

  it('fades out and reverses continuously from the current opacity', () => {
    const fade = new LabelFade(200);
    fade.setTarget(1, 1, 0);
    fade.setTarget(1, 0, 100);
    assert.strictEqual(fade.opacity(1, 150), 0.375);
    fade.setTarget(1, 1, 150);
    assert.strictEqual(fade.opacity(1, 150), 0.375);
    assert.closeTo(fade.opacity(1, 250), 0.6875, 1e-9);
  });

  it('keeps the GPU transition while the target stays the same', () => {
    const fade = new LabelFade(200);
    fade.setTarget(1, 1, 1000);
    fade.setTarget(1, 1, 1100);
    assert.deepEqual(fade.transition(1), [0, 1, 1000]);
  });

  it('draws unknown identities at full opacity', () => {
    const fade = new LabelFade(200);
    assert.strictEqual(fade.opacity(undefined, 0), 1);
    assert.deepEqual(fade.transition(1), [1, 1, 0]);
  });

  it('stores the fade clock at a resolution float32 can fade with', () => {
    const now = Date.now();
    const clock = fadeClock(now);
    const later = fadeClock(now + LABEL_FADE_DURATION);
    // Epoch milliseconds collapse in float32; the session clock must not.
    assert.strictEqual(
      Math.fround(now),
      Math.fround(now + LABEL_FADE_DURATION),
    );
    assert.notStrictEqual(Math.fround(clock), Math.fround(later));
    const fade = new LabelFade(LABEL_FADE_DURATION);
    fade.setTarget(1, 1, now);
    const packed = new Float32Array(3);
    writeGpuTransition(packed, 0, fade.transition(1));
    assert.deepEqual(Array.from(packed), [0, 1, Math.fround(clock)]);
  });
});
