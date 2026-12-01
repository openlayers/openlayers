/**
 * A worker that tessellates vector geometry and finds declutter candidates for
 * the WebGPU renderers.
 * @module ol/worker/webgpuvector
 */
import {collisionCandidates} from '../render/webgpu/collision.js';
import {buildGeometryBuffers} from '../render/webgpu/geometryBuffers.js';

/** @type {any} */
const worker = self;

/**
 * @param {Array<ArrayBuffer>} arrays Arrays of the records, in the order of
 * their properties.
 * @return {import("../render/webgpu/collision.js").CollisionRecords} Records.
 */
function recordsOf(arrays) {
  return {
    points: new Float64Array(arrays[0]),
    starts: new Uint32Array(arrays[1]),
    priorities: new Float64Array(arrays[2]),
    sequences: new Float64Array(arrays[3]),
    pairs: new Float64Array(arrays[4]),
    flags: new Uint8Array(arrays[5]),
  };
}

worker.onmessage = (/** @type {MessageEvent} */ event) => {
  const received = event.data;
  if (received.candidates) {
    const {records, resolutions} = received.candidates;
    const parsed = recordsOf(records);
    const masks = resolutions.map(
      (/** @type {number} */ resolution) =>
        collisionCandidates(parsed, resolution).buffer,
    );
    // The records go back, so the caller can use them for other resolutions.
    worker.postMessage({id: received.id, masks, records}, [
      ...masks,
      ...records,
    ]);
    return;
  }
  const request = received.request;
  request.coordinates = new Float64Array(request.coordinates);
  request.styles = new Float32Array(request.styles);
  const buffers = buildGeometryBuffers(request);
  worker.postMessage(
    {
      id: received.id,
      buffers: {
        fillPositions: buffers.fillPositions.buffer,
        fillStyles: buffers.fillStyles.buffer,
        fillIndices: buffers.fillIndices.buffer,
        fillExtrusions: buffers.fillExtrusions.buffer,
        strokePositions: buffers.strokePositions.buffer,
        strokeAttributes: buffers.strokeAttributes.buffer,
        strokeOffsets: buffers.strokeOffsets.buffer,
        strokeStyles: buffers.strokeStyles.buffer,
        strokeIndices: buffers.strokeIndices.buffer,
        styles: buffers.styles.buffer,
        grid: buffers.grid,
        ranges: buffers.ranges,
      },
    },
    [
      buffers.fillPositions.buffer,
      buffers.fillStyles.buffer,
      buffers.fillIndices.buffer,
      buffers.fillExtrusions.buffer,
      buffers.strokePositions.buffer,
      buffers.strokeAttributes.buffer,
      buffers.strokeOffsets.buffer,
      buffers.strokeStyles.buffer,
      buffers.strokeIndices.buffer,
      buffers.styles.buffer,
    ],
  );
};

/** @type {function(): Worker} */ export let create;
