import VectorTileLayer from '../../../src/ol/layer/VectorTile.js';
import {
  createNavigationPhases,
  readFlightConfig,
  runFlight,
} from '../shared/flight.js';
import {
  createVersatilesMap,
  versatilesCenter,
  versatilesSourceMaxZoom,
  versatilesZoom,
} from '../shared/versatiles-map.js';

export const name = 'webgpu-vector-tiles';
export const title = 'WebGPU vector tiles';
export const order = 3;
export const fixture = 'versatiles';

/**
 * Offline VersaTiles navigation on a WebGPU vector tile layer.
 * @param {HTMLElement} target Map target.
 * @param {URLSearchParams} params Page query.
 * @return {Promise<Object>} Benchmark.
 */
export async function setup(target, params) {
  const prepared = await createVersatilesMap(target, VectorTileLayer, 'webgpu');
  if (prepared.unavailable) {
    return prepared;
  }
  const {map} = prepared;
  const config = {
    ...readFlightConfig(params),
    case: name,
    fixture,
    mode: 'animate',
    sourceMaxZoom: versatilesSourceMaxZoom,
    zoom: versatilesZoom,
  };
  const layer = map.getLayers().item(0);
  let firstRun = true;
  return {
    run: (signal) => {
      const phases = createNavigationPhases(
        map.getView(),
        versatilesCenter,
        versatilesZoom,
      );
      // At the start position before clearing, so the tiles of the previous
      // run's end position are not loaded and drawn again.
      phases[0].apply(0);
      if (firstRun) {
        firstRun = false;
      } else {
        layer.getSource().clear();
        layer.getRenderer()?.clearCache();
      }
      return runFlight({
        map,
        layer,
        phases,
        framesPerPhase: config.framesPerPhase,
        warmup: config.warmup,
        config,
        mode: 'animate',
        signal,
      });
    },
    dispose: () => map.setTarget(null),
  };
}
