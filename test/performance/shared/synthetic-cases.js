import Map from '../../../src/ol/Map.js';
import View from '../../../src/ol/View.js';
import {get as getProjection} from '../../../src/ol/proj.js';
import VectorSource from '../../../src/ol/source/Vector.js';
import {createVectorFeatures} from './data.js';
import {createFlightPhases, readFlightConfig, runFlight} from './flight.js';

const vectorStyle = {
  'fill-color': 'rgba(32, 32, 32, 0.45)',
  'stroke-color': '#222',
  'stroke-width': 1,
  'circle-radius': 3.5,
  'circle-fill-color': '#222',
  'circle-stroke-color': '#fff',
  'circle-stroke-width': 1,
};

/**
 * The vector style with a name label for every feature.
 */
export const labeledVectorStyle = {
  ...vectorStyle,
  'text-value': ['get', 'name'],
  'text-font': '12px sans-serif',
  // Above the circle instead of covering it.
  'text-offset-y': -12,
  'text-fill-color': '#334',
  'text-stroke-color': '#fff',
  'text-stroke-width': 2,
};

/**
 * Creates one side of a Canvas/WebGPU vector layer pair.
 * @param {HTMLElement} target Map target.
 * @param {URLSearchParams} params Page query.
 * @param {string} name Stable case name.
 * @param {Function} LayerClass Vector layer constructor.
 * @param {{renderer: import('../../../src/ol/renderer.js').RendererName, declutter?: boolean, style?: Object}} layerOptions Layer options.
 * @param {function(import('../../../src/ol/layer/Layer.js').default): boolean} [ready] Canvas renderer readiness check.
 * @return {{run: function(AbortSignal): Promise<Object>, dispose: function(): void}} Benchmark.
 */
export function createVectorBenchmark(
  target,
  params,
  name,
  LayerClass,
  layerOptions,
  ready,
) {
  const config = {...readFlightConfig(params), case: name};
  const source = new VectorSource();
  source.addFeatures(
    createVectorFeatures(config.features, config.vertices, config.projection),
  );
  const layer = new LayerClass({style: vectorStyle, ...layerOptions, source});
  const projection = getProjection(config.projection);
  const view = new View({
    projection: projection || 'EPSG:3857',
    center: [0, 0],
    zoom: 2,
  });
  const map = new Map({layers: [layer], target, view});
  const phases = createFlightPhases(view, 1, 7);
  return {
    run: (signal) =>
      runFlight({
        map,
        layer,
        phases,
        framesPerPhase: config.framesPerPhase,
        warmup: config.warmup,
        config,
        ready,
        signal,
      }),
    dispose: () => map.setTarget(null),
  };
}
