import TileLayer from 'ol/layer/Tile.js';
import WebGLTileLayer from 'ol/layer/WebGLTile.js';

/**
 * Replaces `ol/layer/WebGLTile.js` in every case with --compare-webgpu. Pages
 * loaded with `?renderer=webgpu` get a tile layer that prefers WebGPU.
 */
export default new URLSearchParams(location.search).get('renderer') === 'webgpu'
  ? TileLayer
  : WebGLTileLayer;
