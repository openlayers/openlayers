import {assert} from 'chai';
import {
  CollisionRecorder,
  collisionCandidates,
} from '../../../../../src/ol/render/webgpu/collision.js';

describe('ol/render/webgpu/collision', () => {
  it('finds the labels that survive decluttering at a resolution', () => {
    const label = (x, sequence) => ({
      anchor: [x, 0],
      minX: -4,
      minY: -4,
      maxX: 4,
      maxY: 4,
      priority: 0,
      sequence,
    });
    const recorder = new CollisionRecorder(0);
    recorder.add([label(0, 0), label(10, 1)], []);
    const records = recorder.finish();
    assert.deepEqual(Array.from(collisionCandidates(records, 1)), [1, 1]);
    assert.deepEqual(Array.from(collisionCandidates(records, 2)), [1, 0]);
  });
});
