import Map from '../../../../src/ol/Map.js';
import View from '../../../../src/ol/View.js';
import TileLayer from '../../../../src/ol/layer/WebGLTile.js';
import GeoTIFF from '../../../../src/ol/source/GeoTIFF.js';

const source = new GeoTIFF({
  sources: [{url: '/data/raster/elevation-f32.tif'}],
  normalize: false,
  transition: 0,
});

const slope = (dx, dy) => [
  '/',
  ['*', ['var', 'vert'], ['-', ['band', 1, dx, dy], ['band', 1, -dx, -dy]]],
  ['*', 2, ['tileResolution']],
];
const dzdx = slope(1, 0);
const dzdy = slope(0, 1);
const incline = ['atan', ['sqrt', ['+', ['^', dzdx, 2], ['^', dzdy, 2]]]];
const aspect = ['atan', ['*', -1, dzdx], dzdy];
const shade = [
  '+',
  ['*', ['sin', ['var', 'sunEl']], ['cos', incline]],
  [
    '*',
    ['cos', ['var', 'sunEl']],
    ['sin', incline],
    ['cos', ['-', ['var', 'sunAz'], aspect]],
  ],
];

const layer = new TileLayer({
  source,
  style: {
    variables: {vert: 0, sunEl: Math.PI / 2, sunAz: 0},
    color: ['color', ['*', 255, shade]],
  },
});

const map = new Map({
  layers: [layer],
  target: 'map',
  view: new View({
    projection: 'EPSG:4326',
    center: [30.041666667 + 219 * 0.05, 17.341666667 - 120 * 0.05],
    resolution: 0.05,
  }),
});

map.once('rendercomplete', () => {
  layer.updateStyleVariables({
    vert: 1e-4,
    sunEl: Math.PI / 4,
    sunAz: Math.PI / 4,
  });
  render({
    map,
    message: 'shades the relief with the updated style variables',
  });
});
