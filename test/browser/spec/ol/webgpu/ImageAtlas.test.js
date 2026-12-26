import {assert} from 'chai';
import {requestDevice} from '../../../../../src/ol/webgpu/Device.js';
import ImageAtlas from '../../../../../src/ol/webgpu/ImageAtlas.js';

/**
 * @param {HTMLCanvasElement} image Source image.
 * @param {number} x Source x.
 * @param {number} y Source y.
 * @param {number} width Width.
 * @param {number} height Height.
 * @return {import("../../../../../src/ol/render/ImageStyle.js").ImageStyleData} Image style data.
 */
function imageData(image, x, y, width, height) {
  return /** @type {any} */ ({
    image,
    sourceX: x,
    sourceY: y,
    sourceWidth: width,
    sourceHeight: height,
  });
}

/**
 * @param {GPUDevice} device Device.
 * @param {GPUTexture} texture Atlas texture.
 * @param {number} x Left texel.
 * @param {number} y Top texel.
 * @return {Promise<Array<number>>} RGBA of one texel.
 */
async function readTexel(device, texture, x, y) {
  const buffer = device.createBuffer({
    size: 256,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    {texture, origin: {x, y}},
    {buffer, bytesPerRow: 256},
    [1, 1],
  );
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const texel = Array.from(new Uint8Array(buffer.getMappedRange(), 0, 4));
  buffer.destroy();
  return texel;
}

/**
 * @return {HTMLCanvasElement} Red square left of a green square.
 */
function createSprite() {
  const source = document.createElement('canvas');
  source.width = 8;
  source.height = 4;
  const context = source.getContext('2d');
  context.fillStyle = '#f00';
  context.fillRect(0, 0, 4, 4);
  context.fillStyle = '#0f0';
  context.fillRect(4, 0, 4, 4);
  return source;
}

describe('ol/webgpu/ImageAtlas', () => {
  it('packs and deduplicates sprite rectangles', () => {
    const source = createSprite();
    const atlas = new ImageAtlas();
    const red = atlas.add(imageData(source, 0, 0, 4, 4));
    const green = atlas.add(imageData(source, 4, 0, 4, 4));
    assert.strictEqual(atlas.add(imageData(source, 0, 0, 4, 4)), red);
    assert.notDeepEqual(red, green);
  });

  it('keeps entries stable when the atlas grows', () => {
    const source = document.createElement('canvas');
    source.width = 300;
    source.height = 300;
    source.getContext('2d').fillRect(0, 0, 300, 300);
    const atlas = new ImageAtlas();
    const first = atlas.add(imageData(source, 0, 0, 300, 300));
    const before = {...first};
    const initialSize = atlas.getSize();
    atlas.add(imageData(source, 1, 0, 299, 300));
    assert.strictEqual(atlas.getSize(), initialSize * 2);
    assert.deepEqual(first, before);
  });

  it('forgets entries when cleared', () => {
    const source = createSprite();
    const atlas = new ImageAtlas();
    const red = atlas.add(imageData(source, 0, 0, 4, 4));
    atlas.clear();
    assert.notStrictEqual(atlas.add(imageData(source, 0, 0, 4, 4)), red);
  });

  it('is full instead of growing past 4096', () => {
    const source = document.createElement('canvas');
    source.width = 1100;
    source.height = 1000;
    const atlas = new ImageAtlas();
    let entry;
    for (let i = 0; !atlas.isFull(); ++i) {
      assert.isBelow(i, 17);
      entry = atlas.add(imageData(source, i, 0, 1000, 1000));
    }
    assert.strictEqual(atlas.getSize(), 4096);
    assert.strictEqual(entry.texX1 - entry.texX0, 0);
    atlas.clear();
    assert.isFalse(atlas.isFull());
    assert.strictEqual(atlas.getSize(), 512);
  });

  it('scales images down that are larger than the atlas', () => {
    const source = document.createElement('canvas');
    source.width = 5000;
    source.height = 1000;
    const atlas = new ImageAtlas();
    const entry = atlas.add(imageData(source, 0, 0, 5000, 1000));
    assert.isFalse(atlas.isFull());
    assert.strictEqual(atlas.getSize(), 4096);
    assert.strictEqual(entry.texX1 - entry.texX0, 4094);
    assert.strictEqual(entry.texY1 - entry.texY0, 818);
  });

  it('enlarges SVG images to the size they are drawn at', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"/>';
    const png = createSprite().toDataURL();
    const atlas = new ImageAtlas();
    const getSize = async (src, size, drawScale) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const entry = atlas.add(imageData(image, 0, 0, ...size), drawScale);
      return [entry.texX1 - entry.texX0, entry.texY1 - entry.texY0];
    };
    const svgUrl = 'data:image/svg+xml,' + encodeURIComponent(svg);
    assert.deepEqual(await getSize(svgUrl, [20, 10], 1), [20, 10]);
    assert.deepEqual(await getSize(svgUrl, [20, 10], 0.5), [20, 10]);
    assert.deepEqual(await getSize(svgUrl, [20, 10], 1.7), [40, 20]);
    assert.deepEqual(await getSize(svgUrl, [20, 10], 999), [1024, 512]);
    assert.deepEqual(await getSize(png, [8, 4], 2), [8, 4]);
  });

  it('stores premultiplied colors', async ({skip}) => {
    const device = await requestDevice().then(
      (handle) => handle.device,
      () => null,
    );
    if (!device) {
      skip();
    }
    const source = document.createElement('canvas');
    source.width = 4;
    source.height = 4;
    const context = source.getContext('2d');
    context.fillStyle = 'rgba(255, 255, 255, 0.2)';
    context.fillRect(0, 0, 4, 4);
    const atlas = new ImageAtlas();
    const entry = atlas.add(imageData(source, 0, 0, 4, 4));
    const texture = atlas.upload(/** @type {*} */ ({getDevice: () => device}));
    assert.deepEqual(
      await readTexel(device, texture, entry.texX0, entry.texY0),
      [51, 51, 51, 51],
    );
    atlas.clear();
  });

  it('copies sprite rectangles and keeps them when the texture grows', async ({
    skip,
  }) => {
    const device = await requestDevice().then(
      (handle) => handle.device,
      () => null,
    );
    if (!device) {
      skip();
    }
    const helper = /** @type {*} */ ({getDevice: () => device});
    const source = createSprite();
    const atlas = new ImageAtlas();
    const red = atlas.add(imageData(source, 0, 0, 4, 4));
    // Fractional rectangles are drawn to a canvas first.
    const green = atlas.add(imageData(source, 4.5, 0, 3.5, 4));
    const texture = atlas.upload(helper);
    assert.deepEqual(
      await readTexel(device, texture, red.texX0, red.texY0),
      [255, 0, 0, 255],
    );
    assert.deepEqual(
      await readTexel(device, texture, green.texX0, green.texY0),
      [0, 255, 0, 255],
    );
    assert.strictEqual(atlas.upload(helper), texture);

    const large = document.createElement('canvas');
    large.width = 600;
    large.height = 600;
    large.getContext('2d').fillRect(0, 0, 600, 600);
    atlas.add(imageData(large, 0, 0, 600, 600));
    const grown = atlas.upload(helper);
    assert.notStrictEqual(grown, texture);
    assert.strictEqual(grown.width, 1024);
    assert.deepEqual(
      await readTexel(device, grown, red.texX0, red.texY0),
      [255, 0, 0, 255],
    );
  });
});
