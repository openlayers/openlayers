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

export const name = 'canvas-vector-tiles';
export const title = 'Canvas vector tiles';
export const order = 2;
export const fixture = 'versatiles';

/**
 * Offline VersaTiles navigation on a Canvas vector tile layer.
 * This is the Canvas counterpart of the WebGPU vector tiles case.
 * @param {HTMLElement} target Map target.
 * @param {URLSearchParams} params Page query.
 * @return {Promise<Object>} Benchmark.
 */
export async function setup(target, params) {
  const prepared = await createVersatilesMap(target, VectorTileLayer, 'canvas');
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
        // A new source revision clears the renderer's tile caches.
        layer.getSource().refresh();
      }
      return runFlight({
        map,
        layer,
        phases,
        framesPerPhase: config.framesPerPhase,
        warmup: config.warmup,
        config,
        mode: 'animate',
        ready: (candidate) => !!candidate.getRenderer(),
        signal,
      });
    },
    dispose: () => map.setTarget(null),
  };
}
