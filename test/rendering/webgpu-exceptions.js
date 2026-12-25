/**
 * @typedef {Object} WebGPUException
 * @property {string} [skip] Why the case is not compared.
 * @property {number} [tolerance] Tolerance that replaces the one of the case.
 */

/**
 * Cases that --compare-webgpu skips or compares with a different tolerance.
 * @type {Object<string, WebGPUException>}
 */
export default {
  'immediate-geographic': {
    skip: 'Needs a Canvas context in render events',
  },
  'immediate-geographic-feature': {
    skip: 'Needs a Canvas context in render events',
  },
  'immediate-pixel-ratio': {
    skip: 'Needs a Canvas context in render events',
  },
  'layer-clipping': {
    skip: 'Needs a Canvas context in render events',
  },
  'layer-tile-render-listener': {
    skip: 'Needs a Canvas context in render events',
  },
  'multilinestring-style-offset-immediate': {
    skip: 'Needs a Canvas context in render events',
  },
  'postrender-immediate': {
    skip: 'Needs a Canvas context in render events',
  },
  'text-style-offset': {
    skip: 'Needs a Canvas context in render events',
  },

  'layer-vector-canvaspattern-rotation': {
    skip: 'Uses a CanvasPattern or CanvasGradient',
  },
  'polygon-style-gradient-pattern': {
    skip: 'Uses a CanvasPattern or CanvasGradient',
  },

  'layer-image-wrapx': {
    skip: 'TODO Wrap images around the world',
  },
  'reproj-image-wrapx': {
    skip: 'TODO Wrap images around the world',
  },

  'reproj-tile-dateline-merc': {
    skip: 'TODO Reproject raster tiles across the dateline',
  },
  'reproj-tile-no-wrap': {
    skip: 'TODO Reproject raster tiles across the dateline',
  },

  'text-style-linestring-nice': {
    skip: 'TODO Scale text along lines',
  },
  'text-style-linestring-ugly': {
    skip: 'TODO Scale text along lines',
  },

  'text-style': {
    skip: 'TODO Size of text backgrounds with a negative scale',
  },

  'icon-symbol-svg': {
    skip: 'TODO Sharp SVG icons when scaled up',
  },

  'layer-vectortile-overlap-declutter': {
    skip: 'Decluttering ignores the text stroke',
  },

  // Decluttering keeps other labels than Canvas
  'deferred-render-order': {tolerance: 0.072},
  'layer-vector-declutter-view-rotation': {tolerance: 0.036},
  'layer-vector-decluttering-extended': {tolerance: 0.018},
  'layer-vector-decluttermode-image': {tolerance: 0.014},
  'layer-vector-multigeometry-decluttering': {tolerance: 0.032},
  'layer-vectortile-extent': {tolerance: 0.024},
  'layer-vectortile-icon-label': {tolerance: 0.073},
  'layer-vectortile-opacity-layergroup': {tolerance: 0.059},
  'layer-vectortile-opacity-layergroup-rendermode-vector': {tolerance: 0.059},
  'layer-vectortile-reprojected': {tolerance: 0.047},
  'layer-vectortile-rotate-text': {tolerance: 0.019},

  // Different anti-aliasing and image resampling
  'geometry-geographic': {tolerance: 0.007},
  'icon-opacity': {tolerance: 0.007},
  'icon-repeat': {tolerance: 0.027},
  'icon-scale': {tolerance: 0.019},
  'icon-symbol': {tolerance: 0.007},
  'icon-symbol-width-height': {tolerance: 0.008},
  'layer-tile-simple': {tolerance: 0.007},
  'layer-tile-stack-opacity': {tolerance: 0.014},
  'layer-tile-transition': {tolerance: 0.007},
  'layer-tile-two-layers': {tolerance: 0.023},
  'layer-vector-decluttering': {tolerance: 0.009},
  'layer-vector-extent-rotation': {tolerance: 0.013},
  'layer-vector-extent-rotation-declutter': {tolerance: 0.01},
  'layer-vector-multipoint-decluttering': {tolerance: 0.019},
  'layer-vectortile-no-renderbuffer': {tolerance: 0.011},
  'layer-vectortile-overlap-no-declutter': {tolerance: 0.009},
  'layer-vectortile-renderbuffer': {tolerance: 0.011},
  'layer-vectortile-rendermode-vector': {tolerance: 0.065},
  'layer-vectortile-rotate': {tolerance: 0.182},
  'layer-vectortile-rotate-hidpi': {tolerance: 0.076},
  'layer-vectortile-rotate-vector': {tolerance: 0.181},
  'layer-vectortile-setdeclutter': {tolerance: 0.007},
  'layer-vectortile-simple': {tolerance: 0.065},
  'linestring-style-text-repeat': {tolerance: 0.044},
  'regularshape-style': {tolerance: 0.017},
  'reproj-tile-none-square': {tolerance: 0.015},
  'reproj-tile-northpole': {tolerance: 0.016},
  'reproj-tile-retina': {tolerance: 0.007},
  'rich-text-justify-style': {tolerance: 0.133},
  'rich-text-multiline': {tolerance: 0.033},
  'rich-text-style': {tolerance: 0.134},
  'rotated-view': {tolerance: 0.01},
  'rtl-text-align': {tolerance: 0.019},
  'source-vectortile-declutter': {tolerance: 0.007},
};
