import Map from 'ol/Map.js';
import {preferRenderer} from 'ol/renderer.js';

/**
 * Imported by every case with --compare-webgpu. Pages loaded with
 * `?renderer=webgpu` prefer WebGPU, and call `render()` when all maps are complete.
 */
if (new URLSearchParams(location.search).get('renderer') === 'webgpu') {
  preferRenderer('webgpu');

  const maps = new Set();
  const renderMap = Map.prototype.render;
  Map.prototype.render = function () {
    maps.add(this);
    renderMap.call(this);
  };

  const renderCase = window.render;
  window.render = async ({map, ...config} = {}) => {
    if (!config.skip) {
      const targeted = [...maps].filter((map) => map.getTargetElement());
      await Promise.all(
        targeted.map((map) => {
          const complete = new Promise((resolve) => {
            map.once('rendercomplete', resolve);
          });
          map.render();
          return complete;
        }),
      );
    }
    renderCase(config);
  };
}
