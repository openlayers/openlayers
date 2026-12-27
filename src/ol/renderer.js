/**
 * @module ol/renderer
 */
import {warn} from './console.js';
import {webgpuSupported} from './has.js';

/**
 * The renderer used by {@link module:ol/layer/Image~ImageLayer},
 * {@link module:ol/layer/Tile~TileLayer},
 * {@link module:ol/layer/Vector~VectorLayer} and
 * {@link module:ol/layer/VectorTile~VectorTileLayer}.
 * @typedef {'canvas'|'webgpu'} RendererName
 */

/**
 * @type {RendererName}
 */
let preferredRenderer = 'canvas';

/**
 * Set the preferred renderer for image, tile, vector and vector tile layers
 * created after this call. A layer's `renderer` option takes precedence.
 * Where WebGPU is not available, a preferred `'webgpu'` falls back to
 * `'canvas'`, see {@link module:ol/layer/Layer~Layer#getRendererName}.
 *
 * WebGPU can only use images from other origins when they are requested with
 * CORS. For tile layers and icons, this is the default. For image sources, set
 * the `crossOrigin` option.
 *
 * Call it once in the application, before creating layers. Libraries should
 * not call it, and only set the `renderer` option where they need a specific
 * renderer.
 * @param {RendererName} renderer The renderer.
 * @api
 */
export function preferRenderer(renderer) {
  preferredRenderer = renderer;
  if (renderer === 'webgpu') {
    probeWebGPU();
  }
}

/**
 * Get the preferred renderer for layers created from now on.
 * @return {RendererName} The renderer.
 * @api
 */
export function getPreferredRenderer() {
  return preferredRenderer;
}

/**
 * @type {Promise<RendererName>|undefined}
 */
let webgpuProbe;

/**
 * @type {RendererName|undefined}
 */
let webgpuRenderer;

/**
 * Warns once if WebGPU is not available.
 * @return {Promise<RendererName>} The renderer for a preferred `'webgpu'`.
 */
function probeWebGPU() {
  if (!webgpuProbe) {
    webgpuProbe = webgpuSupported().then((supported) => {
      webgpuRenderer = supported ? 'webgpu' : 'canvas';
      if (!supported) {
        warn('WebGPU is not available');
      }
      return webgpuRenderer;
    });
  }
  return webgpuProbe;
}

/**
 * The renderer a layer can use.
 * @param {RendererName} renderer Requested renderer.
 * @return {Promise<RendererName>} `'canvas'` instead of `'webgpu'` where
 * WebGPU cannot render.
 */
export function resolveRenderer(renderer) {
  return renderer === 'webgpu' ? probeWebGPU() : Promise.resolve(renderer);
}

/**
 * The renderer a layer can use, if already known.
 * @param {RendererName} renderer Requested renderer.
 * @return {RendererName|undefined} `'canvas'` instead of `'webgpu'` where
 * WebGPU cannot render, or `undefined` while that is not known yet.
 */
export function getResolvedRenderer(renderer) {
  return renderer === 'webgpu' ? webgpuRenderer : renderer;
}

/**
 * Wraps a dynamic import of a renderer module, so the module is loaded on
 * first use and returned synchronously once it is loaded.
 * @template T
 * @param {function(): Promise<{default: T}>} load Imports the module.
 * @return {function(): (T|Promise<T>)} Returns the default export, or a
 * promise for it while the module is loading.
 */
export function lazyRenderer(load) {
  /** @type {T|undefined} */
  let loaded;
  /** @type {Promise<T>|undefined} */
  let loading;
  return () => {
    if (loaded) {
      return loaded;
    }
    if (!loading) {
      loading = load().then((module) => {
        loaded = module.default;
        return loaded;
      });
    }
    return loading;
  };
}

/**
 * Creates a renderer with a lazily loaded renderer class.
 * @template T, R
 * @param {function(): (T|Promise<T>)} getClass Lazy renderer class, see
 * {@link lazyRenderer}.
 * @param {function(T): R} create Creates the renderer from the class.
 * @return {R|Promise<R>} The renderer, or a promise for it while the renderer
 * class is loading.
 */
export function createLazyRenderer(getClass, create) {
  const RendererClass = getClass();
  if (RendererClass instanceof Promise) {
    return RendererClass.then(create);
  }
  return create(RendererClass);
}
