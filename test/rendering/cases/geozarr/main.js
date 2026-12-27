import Map from '../../../../src/ol/Map.js';
import TileLayer from '../../../../src/ol/layer/WebGLTile.js';
import GeoZarr from '../../../../src/ol/source/GeoZarr.js';

const source = new GeoZarr({
  url: new URL('/data/zarr/sentinel.zarr', location.href).href,
  bands: ['b04', 'b08'],
  transition: 0,
});

const map = new Map({
  layers: [
    new TileLayer({
      source,
      style: {
        color: [
          'interpolate',
          ['linear'],
          [
            '/',
            ['-', ['band', 2], ['band', 1]],
            ['+', ['band', 2], ['band', 1]],
          ],
          -0.2,
          [200, 0, 0],
          1,
          [0, 255, 0],
        ],
      },
    }),
  ],
  target: 'map',
  view: source.getView(),
});

render({
  map,
  message: 'renders bands of a multiscale GeoZarr store',
});
