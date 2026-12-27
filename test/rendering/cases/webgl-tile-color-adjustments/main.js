import Map from '../../../../src/ol/Map.js';
import View from '../../../../src/ol/View.js';
import TileLayer from '../../../../src/ol/layer/WebGLTile.js';
import XYZ from '../../../../src/ol/source/XYZ.js';

const source = new XYZ({
  url: '/data/tiles/satellite/{z}/{x}/{y}.jpg',
  transition: 0,
});

const size = 1e7;
const styles = [
  {},
  {brightness: 0.3},
  {contrast: 0.5},
  {exposure: 0.5},
  {saturation: -0.7},
  {saturation: 0.7},
  {gamma: 0.5},
  {gamma: 2},
  {brightness: 0.2, contrast: 0.3, exposure: 0.2, saturation: 0.5, gamma: 1.5},
];

new Map({
  layers: styles.map((style, i) => {
    const minX = ((i % 3) - 1.5) * size;
    const minY = (0.5 - Math.floor(i / 3)) * size;
    return new TileLayer({
      source,
      style,
      extent: [minX, minY, minX + size, minY + size],
    });
  }),
  target: 'map',
  view: new View({
    center: [0, 0],
    zoom: 0,
  }),
});

render({
  message: 'adjusts brightness, contrast, exposure, saturation and gamma',
});
