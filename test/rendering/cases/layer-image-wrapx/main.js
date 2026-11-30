import Map from '../../../../src/ol/Map.js';
import View from '../../../../src/ol/View.js';
import ImageLayer from '../../../../src/ol/layer/Image.js';
import {
  get as getProjection,
  transform,
  transformExtent,
} from '../../../../src/ol/proj.js';
import Static from '../../../../src/ol/source/ImageStatic.js';
// The image is shown one world to the east
const center = transform([237.583333, 37.783333], 'EPSG:4326', 'EPSG:3857');

new Map({
  pixelRatio: 1,
  target: 'map',
  layers: [
    new ImageLayer({
      source: new Static({
        url: '/data/tiles/osm/5/5/12.png',
        imageExtent: transformExtent(
          [-123, 37, -122, 38],
          'EPSG:4326',
          'EPSG:3857',
        ),
        projection: getProjection('EPSG:3857'),
        wrapX: true,
      }),
    }),
  ],
  view: new View({
    center,
    zoom: 8,
  }),
});

render();
