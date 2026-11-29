import VectorLayer from '../../../src/ol/layer/Vector.js';
import {
  createVectorBenchmark,
  labeledVectorStyle,
} from '../shared/synthetic-cases.js';

export const name = 'webgpu-vector-declutter';
export const title = 'WebGPU vector layer (decluttered)';
export const order = 5;

/**
 * The WebGPU vector layer case with a name label for every feature, decluttered.
 * @param {HTMLElement} target Map target.
 * @param {URLSearchParams} params Page query.
 * @return {{run: function(): Promise<Object>, dispose: function(): void}} Benchmark.
 */
export function setup(target, params) {
  return createVectorBenchmark(target, params, name, VectorLayer, {
    renderer: 'webgpu',
    declutter: true,
    style: labeledVectorStyle,
  });
}
