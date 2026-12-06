import Feature from '../../../../src/ol/Feature.js';
import Map from '../../../../src/ol/Map.js';
import View from '../../../../src/ol/View.js';
import MultiLineString from '../../../../src/ol/geom/MultiLineString.js';
import VectorLayer from '../../../../src/ol/layer/Vector.js';
import VectorSource from '../../../../src/ol/source/Vector.js';
import Stroke from '../../../../src/ol/style/Stroke.js';
import Style from '../../../../src/ol/style/Style.js';

// The view spans 256 pixels at resolution 1, so the clip extent (with the
// default render buffer of 100) is [-228, -228, 228, 228] before the builder
// buffers it by about half the widest stroke. The thick stroke has its own
// z-index, so its builder's wider buffer does not reach the thin lines.

const thin = new Feature(
  new MultiLineString([
    // crossing the extent from left to right
    [
      [-300, -100],
      [300, 100],
    ],
    // cutting the top left corner, one point left and one point above
    [
      [-300, -220],
      [220, 300],
    ],
  ]),
);
thin.setStyle(new Style({stroke: new Stroke({color: '#f00', width: 3})}));

const thick = new Feature(
  new MultiLineString([
    // above and below the clip extent, but the strokes reach into the view
    [
      [-100, 230],
      [100, 230],
    ],
    [
      [-100, -230],
      [100, -230],
    ],
  ]),
);
thick.setStyle(
  new Style({
    stroke: new Stroke({color: 'rgba(0, 0, 255, 0.5)', width: 220}),
    zIndex: 1,
  }),
);

new Map({
  pixelRatio: 1,
  layers: [
    new VectorLayer({
      source: new VectorSource({features: [thin, thick]}),
    }),
  ],
  target: 'map',
  view: new View({
    center: [0, 0],
    resolution: 1,
  }),
});

render();
