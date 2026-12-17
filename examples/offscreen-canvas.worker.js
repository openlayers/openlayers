import {apply} from 'ol-mapbox-style';
import Map from '../src/ol/Map.js';
import View from '../src/ol/View.js';

const key = 'get_your_own_D6rA4zTHduk6KOKTXzGB';

/** @type {any} */
const worker = self;

const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext('2d');
const map = new Map({
  target: canvas,
  view: new View(),
});
apply(map, 'https://api.maptiler.com/maps/streets-v2/style.json?key=' + key);

map.on('postrender', (event) => {
  if (!event.frameState) {
    return;
  }
  const viewState = event.frameState.viewState;
  const imageData = canvas.transferToImageBitmap();
  worker.postMessage(
    {
      action: 'rendered',
      imageData,
      viewState: {
        center: viewState.center,
        resolution: viewState.resolution,
        rotation: viewState.rotation,
      },
    },
    [imageData],
  );
});

worker.addEventListener('message', ({data}) => {
  if (data.action === 'requestFeatures') {
    worker.postMessage({
      action: 'getFeatures',
      features: map
        .getFeaturesAtPixel(data.pixel)
        .map((feature) => feature.getProperties()),
    });
    return;
  }
  if (data.action !== 'render') {
    return;
  }
  const {size, pixelRatio, viewState} = data;
  const width = size[0] * pixelRatio;
  const height = size[1] * pixelRatio;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    context.scale(pixelRatio, pixelRatio);
    map.setPixelRatio(pixelRatio);
    map.updateSize();
  }
  const view = map.getView();
  view.setCenter(viewState.center);
  view.setResolution(viewState.resolution);
  view.setRotation(viewState.rotation);
});
