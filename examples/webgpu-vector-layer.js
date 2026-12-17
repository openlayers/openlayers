import Map from '../src/ol/Map.js';
import View from '../src/ol/View.js';
import GeoJSON from '../src/ol/format/GeoJSON.js';
import VectorLayer from '../src/ol/layer/Vector.js';
import {preferRenderer} from '../src/ol/renderer.js';
import VectorSource from '../src/ol/source/Vector.js';

preferRenderer('webgpu');

const source = new VectorSource({
  url: 'https://openlayers.org/data/vector/ecoregions.json',
  format: new GeoJSON(),
});

const vectorLayer = new VectorLayer({
  source,
  style: {
    'fill-color': ['string', ['get', 'COLOR'], '#eee'],
  },
});

// Labels in their own layer are not hit when hovering the areas below them.
const labelLayer = new VectorLayer({
  source,
  style: {
    'text-value': ['coalesce', ['get', 'ECO_NAME'], ''],
    'text-font': 'bold 12px "Open Sans", "Arial Unicode MS", sans-serif',
    'text-max-width': 120,
    'text-fill-color': '#333',
    'text-stroke-color': 'rgba(255,255,255,0.8)',
    'text-stroke-width': 2,
    'text-overflow': true,
  },
  declutter: true,
});

const highlightSource = new VectorSource();
// ideally this could be provided to the constructor above
highlightSource.setProjection('EPSG:4326');

const highlightLayer = new VectorLayer({
  source: highlightSource,
  style: {
    'stroke-color': 'rgba(255,255,255,0.8)',
    'stroke-width': 2,
  },
});

const map = new Map({
  layers: [vectorLayer, highlightLayer, labelLayer],
  target: 'map',
  view: new View({
    center: [0, 0],
    zoom: 1,
  }),
});

let highlight;
const displayFeatureInfo = function (feature) {
  const info = document.getElementById('info');
  if (feature) {
    info.innerHTML = feature.get('ECO_NAME') || '&nbsp;';
  } else {
    info.innerHTML = '&nbsp;';
  }
  map.getTargetElement().style.cursor = feature ? 'pointer' : '';

  if (feature !== highlight) {
    if (highlight) {
      highlightSource.removeFeature(highlight);
    }
    if (feature) {
      highlightSource.addFeature(feature);
    }
    highlight = feature;
  }
};

vectorLayer.on('featurehover', function (evt) {
  displayFeatureInfo(evt.feature);
});

vectorLayer.on('featureclick', function (evt) {
  displayFeatureInfo(evt.feature);
});
