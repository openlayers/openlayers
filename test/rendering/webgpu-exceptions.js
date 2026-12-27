/**
 * @typedef {Object} WebGPUException
 * @property {string} reason Why the cases cannot match.
 * @property {Array<string>} [skip] Cases that are not compared.
 * @property {Object<string, number>} [tolerance] Tolerance by case, replaces the one of the case.
 */

/**
 * Cases that --compare-webgpu skips or compares with a different tolerance.
 * @type {Array<WebGPUException>}
 */
export default [
  {
    reason: 'Needs a Canvas context in render events',
    skip: [
      'immediate-geographic',
      'immediate-geographic-feature',
      'immediate-pixel-ratio',
      'layer-clipping',
      'layer-tile-render-listener',
      'multilinestring-style-offset-immediate',
      'postrender-immediate',
      'text-style-offset',
    ],
  },
  {
    reason: 'Uses a CanvasPattern or CanvasGradient',
    skip: [
      'layer-vector-canvaspattern-rotation',
      'polygon-style-gradient-pattern',
    ],
  },
  {
    reason: 'Decluttering ignores the text stroke',
    skip: ['layer-vectortile-overlap-declutter'],
  },
  {
    reason: 'WebGL ignores the layer background',
    skip: ['cog-reproj-overflow', 'cog-reproj-overflow-styled'],
  },
  {
    reason: 'Needs a WebGL context in render events',
    skip: ['webgl-precompose-event'],
  },
  {
    reason: 'WebGL resamples reprojected tiles twice',
    tolerance: {
      'cog-modeltransformation-reproj': 0.079,
      'cog-rotation': 0.012,
      'webgl-data-tile-clip-extent-reproj': 0.008,
      'webgl-reproj': 0.007,
      'webgl-reproj-float': 0.007,
      'webgl-reproj-float-interpolate-false': 0.042,
      'webgl-reproj-interpolate-false': 0.042,
      'webgl-reproj-no-wrap': 0.008,
    },
  },
  {
    reason: 'Decluttering keeps other labels than Canvas',
    tolerance: {
      'deferred-render-order': 0.063,
      'layer-vector-declutter-view-rotation': 0.036,
      'layer-vector-decluttering-extended': 0.018,
      'layer-vector-decluttermode-image': 0.014,
      'layer-vector-multigeometry-decluttering': 0.032,
      'layer-vectortile-extent': 0.022,
      'layer-vectortile-icon-label': 0.064,
      'layer-vectortile-opacity-layergroup': 0.054,
      'layer-vectortile-opacity-layergroup-rendermode-vector': 0.054,
      'layer-vectortile-reprojected': 0.047,
    },
  },
  {
    reason: 'Uses source tiles from another zoom level',
    tolerance: {
      'reproj-tile-no-wrap': 0.07,
    },
  },
  {
    reason: 'Uses a font without a size',
    tolerance: {
      'text-style': 0.042,
    },
  },
  {
    reason: 'Canvas measures and draws em fonts with different sizes',
    tolerance: {
      'text-style-linestring-nice': 0.047,
    },
  },
  {
    reason: 'WebGPU draws dense vector tiles more accurately',
    tolerance: {
      'layer-vectortile-rendermode-vector': 0.065,
      'layer-vectortile-rotate': 0.182,
      'layer-vectortile-rotate-hidpi': 0.076,
      'layer-vectortile-rotate-vector': 0.181,
      'layer-vectortile-simple': 0.065,
    },
  },
  {
    reason: 'Canvas rounds tile positions to whole pixels',
    tolerance: {
      'geometry-geographic': 0.007,
      'icon-opacity': 0.007,
      'icon-symbol': 0.007,
      'icon-symbol-svg': 0.026,
      'icon-symbol-width-height': 0.007,
      'layer-tile-simple': 0.007,
      'layer-tile-stack-opacity': 0.014,
      'layer-tile-transition': 0.007,
      'layer-tile-two-layers': 0.023,
    },
  },
  {
    reason: 'Canvas rounds icon positions before rotating the map',
    tolerance: {
      'icon-repeat': 0.033,
    },
  },
  {
    reason: 'Different anti-aliasing and image resampling',
    tolerance: {
      'layer-vector-decluttering': 0.005,
      'layer-vector-extent-rotation': 0.013,
      'layer-vector-extent-rotation-declutter': 0.01,
      'layer-vectortile-no-renderbuffer': 0.011,
      'layer-vectortile-renderbuffer': 0.011,
      'layer-vectortile-setdeclutter': 0.007,
      'linestring-style-text-repeat': 0.038,
      'reproj-tile-dateline-merc': 0.018,
      'reproj-tile-none-square': 0.015,
      'reproj-tile-northpole': 0.016,
      'reproj-tile-retina': 0.007,
      'rich-text-justify-style': 0.105,
      'rich-text-multiline': 0.03,
      'rich-text-style': 0.099,
      'rotated-view': 0.01,
      'source-vectortile-declutter': 0.007,
      'webgl-mixed-layers': 0.011,
    },
  },
];
