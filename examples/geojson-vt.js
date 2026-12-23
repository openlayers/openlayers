import geojsonvt from 'geojson-vt';
import Map from '../src/ol/Map.js';
import View from '../src/ol/View.js';
import {getWidth} from '../src/ol/extent.js';
import VectorTileLayer from '../src/ol/layer/VectorTile.js';
import RenderFeature from '../src/ol/render/Feature.js';
import VectorTileSource from '../src/ol/source/VectorTile.js';

const tileSize = 4096;
const geometryTypes = {1: 'MultiPoint', 2: 'MultiLineString', 3: 'Polygon'};

// Converts a geojson-vt feature to a render feature
function createFeature(feature, extent) {
  const scale = getWidth(extent) / tileSize;
  const parts = feature.type === 1 ? [feature.geometry] : feature.geometry;
  const flatCoordinates = [];
  const ends = [];
  for (const part of parts) {
    for (const [x, y] of part) {
      flatCoordinates.push(extent[0] + x * scale, extent[3] - y * scale);
    }
    ends.push(flatCoordinates.length);
  }
  return new RenderFeature(
    geometryTypes[feature.type],
    flatCoordinates,
    ends,
    2,
    feature.tags,
  );
}

const layer = new VectorTileLayer({
  background: '#1a2b39',
  style: {
    'fill-color': ['string', ['get', 'COLOR'], '#eee'],
  },
});

const map = new Map({
  layers: [layer],
  target: 'map',
  view: new View({
    center: [0, 0],
    zoom: 2,
  }),
});

const url = 'https://openlayers.org/data/vector/ecoregions.json';
fetch(url)
  .then(function (response) {
    return response.json();
  })
  .then(function (json) {
    const tileIndex = geojsonvt(json, {
      extent: tileSize,
      debug: 1,
    });
    const vectorSource = new VectorTileSource({
      tileUrlFunction: function (tileCoord) {
        // Use the tile coordinate as a pseudo URL for caching purposes
        return JSON.stringify(tileCoord);
      },
      tileLoadFunction: function (tile, url) {
        const tileCoord = JSON.parse(url);
        const data = tileIndex.getTile(
          tileCoord[0],
          tileCoord[1],
          tileCoord[2],
        );
        const extent = vectorSource.getTileGrid().getTileCoordExtent(tileCoord);
        const features = data ? data.features : [];
        tile.setFeatures(
          features.map((feature) => createFeature(feature, extent)),
        );
      },
    });
    layer.setSource(vectorSource);
  });
