import Feature from '../../../../src/ol/Feature.js';
import Map from '../../../../src/ol/Map.js';
import View from '../../../../src/ol/View.js';
import MultiLineString from '../../../../src/ol/geom/MultiLineString.js';
import VectorLayer from '../../../../src/ol/layer/Vector.js';
import VectorSource from '../../../../src/ol/source/Vector.js';
import Stroke from '../../../../src/ol/style/Stroke.js';
import Style from '../../../../src/ol/style/Style.js';

// Many short parts spread far beyond the view, most of them outside it.
const grid = [];
for (let x = -1000; x <= 1000; x += 50) {
  for (let y = -1000; y <= 1000; y += 50) {
    grid.push([
      [x, y],
      [x + 30, y + 15],
      [x + 10, y + 40],
    ]);
  }
}

/**
 * @param {Array<Array<Array<number>>>} coordinates Coordinates.
 * @param {Style} style Style.
 * @return {Feature} Feature.
 */
function createFeature(coordinates, style) {
  const feature = new Feature(new MultiLineString(coordinates));
  feature.setStyle(style);
  return feature;
}

const vectorSource = new VectorSource({
  features: [
    new Feature(new MultiLineString(grid)),
    createFeature(
      [
        // crossing the view
        [
          [-600, -500],
          [500, 600],
        ],
        // leaving the view and coming back
        [
          [-100, 100],
          [-400, 50],
          [-500, -50],
          [-100, -100],
        ],
        // cutting a corner, all points outside
        [
          [-300, 0],
          [0, 300],
        ],
        // outside only, on one side and in a corner zone
        [
          [-800, 0],
          [-600, 20],
          [-700, 400],
        ],
        [
          [500, 500],
          [800, 600],
        ],
      ],
      new Style({
        stroke: new Stroke({
          color: '#f00',
          width: 3,
          lineDash: [12, 6],
        }),
      }),
    ),
    createFeature(
      [
        // beyond the render buffer, but the stroke reaches into the view
        [
          [-200, 235],
          [200, 240],
        ],
        [
          [-1000, -235],
          [1000, -235],
        ],
        // far outside
        [
          [-600, 800],
          [600, 800],
        ],
      ],
      new Style({
        stroke: new Stroke({
          color: 'rgba(0, 0, 255, 0.5)',
          width: 220,
        }),
      }),
    ),
  ],
});

new Map({
  pixelRatio: 1,
  layers: [
    new VectorLayer({
      source: vectorSource,
      style: new Style({
        stroke: new Stroke({color: '#000', width: 1}),
      }),
    }),
  ],
  target: 'map',
  view: new View({
    center: [0, 0],
    resolution: 1,
  }),
});

render();
