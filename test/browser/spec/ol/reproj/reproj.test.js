import {assert} from 'chai';
import {getWorldOffsets} from '../../../../../src/ol/extent.js';
import {get as getProjection, transform} from '../../../../../src/ol/proj.js';
import {
  calculateSourceResolution,
  render,
} from '../../../../../src/ol/reproj.js';
import Triangulation from '../../../../../src/ol/reproj/Triangulation.js';

describe('ol.reproj', function () {
  describe('#calculateSourceResolution', function () {
    const proj3857 = getProjection('EPSG:3857');
    const proj4326 = getProjection('EPSG:4326');
    const origin = [0, 0];
    const point3857 = [50, 40];
    const point4326 = transform(point3857, proj3857, proj4326);

    it('is identity for identical projection', function () {
      let result;
      const resolution = 500;
      result = calculateSourceResolution(
        proj3857,
        proj3857,
        origin,
        resolution,
      );
      assert.strictEqual(result, resolution);

      result = calculateSourceResolution(
        proj3857,
        proj3857,
        point3857,
        resolution,
      );
      assert.strictEqual(result, resolution);

      result = calculateSourceResolution(
        proj4326,
        proj4326,
        point4326,
        resolution,
      );
      assert.strictEqual(result, resolution);
    });

    it('calculates correctly', function () {
      const resolution4326 = 5;

      const resolution3857 = calculateSourceResolution(
        proj3857,
        proj4326,
        point4326,
        resolution4326,
      );
      assert.notEqual(resolution3857, resolution4326);
      assert.approximately(
        resolution3857,
        5 * proj4326.getMetersPerUnit(),
        1e-4,
      );

      const result = calculateSourceResolution(
        proj4326,
        proj3857,
        point3857,
        resolution3857,
      );
      assert.strictEqual(result, resolution4326);
    });
  });

  describe('#render', function () {
    it('draws copies of one image without stitching', function () {
      const proj3857 = getProjection('EPSG:3857');
      const proj4326 = getProjection('EPSG:4326');
      const x = proj3857.getExtent()[2];
      const targetExtent = [x - 1e6, -1e6, x + 1e6, 1e6];
      const maxSourceExtent = [-Infinity, -90, Infinity, 90];
      const triangulation = new Triangulation(
        proj4326,
        proj3857,
        targetExtent,
        maxSourceExtent,
        0.5,
        1e4,
      );
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 170;
      const context = canvas.getContext('2d');
      context.fillStyle = 'red';
      context.fillRect(0, 0, 360, 170);
      const imageExtent = [-180, -85, 180, 85];
      const sources = getWorldOffsets(
        imageExtent,
        triangulation.calculateSourceExtent(),
        360,
      ).map((offset) => ({
        extent: [imageExtent[0] + offset, -85, imageExtent[2] + offset, 85],
        image: canvas,
      }));
      assert.lengthOf(sources, 2);
      const drawImage = vi.spyOn(
        CanvasRenderingContext2D.prototype,
        'drawImage',
      );

      const result = render(
        200,
        200,
        1,
        1,
        maxSourceExtent,
        1e4,
        targetExtent,
        triangulation,
        sources,
        0,
        undefined,
        true,
        true,
      );

      const images = drawImage.mock.calls.map((call) => call[0]);
      drawImage.mockRestore();
      assert.isNotEmpty(images);
      for (const image of images) {
        assert.strictEqual(image, canvas);
      }
      const data = result.getContext('2d').getImageData(0, 0, 200, 200).data;
      for (let i = 3; i < data.length; i += 4) {
        assert.strictEqual(data[i], 255);
      }
    });
  });
});
