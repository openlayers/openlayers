import {assert} from 'chai';

// The tessellation worker script reads `self` as it is imported. Node has no
// worker global, and this test never starts a worker.
globalThis.self = globalThis;

const {default: VectorLayer} =
  await import('../../../../../src/ol/layer/Vector.js');
const {preferRenderer} = await import('../../../../../src/ol/renderer.js');

/**
 * Font atlas construction wants a canvas. Node has neither `document` nor
 * `OffscreenCanvas`, and this test never draws.
 */
function installDocument() {
  const context = {
    clearRect() {},
    fillStyle: '',
    strokeStyle: '',
  };
  globalThis.document = /** @type {Document} */ (
    /** @type {unknown} */ ({
      createElement(tag) {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext() {
              return context;
            },
          };
        }
        return {};
      },
    })
  );
}

/**
 * @param {number} count Label count.
 * @return {Object} Buffers the label view can read.
 */
function labelBuffers(count) {
  const labels = [];
  for (let i = 0; i < count; ++i) {
    labels.push({
      minX: 0,
      minY: 0,
      maxX: 10,
      maxY: 10,
      priority: i,
    });
  }
  return {labels, glyphs: []};
}

/**
 * @param {import('../../../../../src/ol/layer/Vector.js').default} layer Layer.
 * @return {Promise<*>} A WebGPU renderer for the layer.
 */
async function loadRenderer(layer) {
  // not getRenderer(), which uses Canvas where WebGPU is not available
  return layer.createRenderer();
}

beforeAll(() => preferRenderer('webgpu'));
afterAll(() => preferRenderer('canvas'));

/**
 * A settled view: not animating, and not translated since the last pass.
 * @return {import('../../../../../src/ol/Map.js').FrameState} Frame.
 */
function settledFrame() {
  return /** @type {import('../../../../../src/ol/Map.js').FrameState} */ ({
    coordinateToPixelTransform: [0.001, 0, 0, -0.001, 400, 300],
    viewState: {resolution: 1000, rotation: 0},
    viewHints: [0, 0],
    time: 5000,
  });
}

describe('ol/renderer/webgpu/VectorLayer placement', () => {
  const previousDocument = globalThis.document;

  beforeEach(() => {
    installDocument();
  });

  afterEach(() => {
    if (previousDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = previousDocument;
    }
  });

  it('places again when a zoom rebuild installs new labels on a settled view', async () => {
    const layer = new VectorLayer({
      style: {'text-value': 'name'},
      declutter: true,
    });
    const renderer = await loadRenderer(layer);
    const frame = settledFrame();

    // The labels built at the previous zoom are already placed, and the view
    // has stopped on the final resolution.
    renderer.updateLabelView_(labelBuffers(2), frame);
    const placed = renderer.labelPlacementKey_(frame);
    renderer.placement_.commit(placed, frame.time, 0, frame);
    assert.strictEqual(
      renderer.placement_.shouldRun(placed, frame.time + 1, frame),
      false,
    );

    // The rebuild is scheduled before the worker returns, so the generation
    // moves while the old labels are still installed. That must not count as
    // a new placement.
    renderer.buildGeneration_ += 1;
    assert.strictEqual(renderer.labelPlacementKey_(frame), placed);
    assert.strictEqual(
      renderer.placement_.shouldRun(
        renderer.labelPlacementKey_(frame),
        frame.time + 1,
        frame,
      ),
      false,
    );

    // A slow pass would defer the next one. The labels that then arrive still
    // have to be placed, or every one of them stays visible.
    renderer.placement_.commit(placed, frame.time + 1, 50, frame);
    renderer.updateLabelView_(labelBuffers(8), frame);
    const installed = renderer.labelPlacementKey_(frame);
    assert.notStrictEqual(installed, placed);
    assert.strictEqual(
      renderer.placement_.shouldRun(installed, frame.time + 2, frame),
      true,
    );

    layer.dispose();
  });

  it('keeps replacement labels hidden until placement accepts them', async () => {
    const layer = new VectorLayer({
      style: {'text-value': 'name'},
      declutter: true,
    });
    const renderer = await loadRenderer(layer);
    renderer.updateLabelView_(labelBuffers(3), settledFrame());
    assert.deepEqual(renderer.visibility_, [false, false, false]);
    layer.dispose();
  });
});
