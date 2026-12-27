# Rendering Tests

The rendering tests use [Puppeteer](https://github.com/GoogleChrome/puppeteer) to take a screenshot of a map and compare it to an expected screenshot.  Each directory in the `cases` directory includes a single test case with the following files:

 * `main.js` - the script that sets up the map and calls the magic `render()` function
 * `expected.png` - the expected screenshot (this can be generated with the `--fix` flag)
 * `actual.png` - the screenshot generated when running the tests (ignored by git)
 * `pass` - a generated marker file that represents the last time the test passed (ignored by git)

## Running the tests

To run all the rendering tests:

```bash
node test/rendering/test.js
```

To run a single rendering test case:

```bash
node test/rendering/test.js --match your-test-case-name
```

If you want to leave the test server running (and the test browser open) after running a test, use the `--interactive` option.

```bash
node test/rendering/test.js --match your-test-case-name --interactive
```

## Running the tests in Docker

Fonts and anti-aliasing differ between platforms, so screenshots taken on your machine may not match the expected ones, which are made on GitHub CI. With [Docker](https://docs.docker.com/get-docker/) installed, you can run the tests in the same Linux environment as CI:

```bash
npm run test-rendering-docker
```

Options are passed on to the test script, e.g. to create the expected screenshot of a new test case:

```bash
npm run test-rendering-docker -- --match your-test-case-name --fix
```

The first run takes a while, because it builds the image. On ARM machines like Apple Silicon Macs, the tests run in x64 emulation, which is slower. The `--interactive` option does not work in Docker.

## Creating a new test

To create a new test case, add a directory under `cases` and add a `main.js` to it (copied from one of the other cases).  Then to generate the `expected.png` screenshot, run the test script with the `--fix` flag:

```bash
node test/rendering/test.js --match your-test-case-name --fix
```

Note that your `main.js` needs to call the magic `render()` function after setting up the map.  This triggers a snapshot.  The `render()` function can be called with an options object that includes a `tolerance` property.  The tolerance is related to the ratio of mismatched pixels to the total number of pixels in the actual screenshot.  With a `map` property, the snapshot is taken on that map's next `rendercomplete` event, which is useful when data loads or decodes asynchronously.

After creating a new test case, commit your `main.js` and `expected.png` files.

Test cases for the WebGPU renderer must be named with a `webgpu-` prefix (e.g. `webgpu-vector-z-index`). The WebGPU CI job runs only the cases matching `webgpu`, and stores screenshots only for `webgpu-*` directories.

These cases are skipped in Docker, which has no GPU. Create their `expected.png` on a Mac, or use the `actual.png` from the WebGPU Rendering CI job, which runs on macOS.

## Comparing WebGPU with Canvas and WebGL

To render the other test cases a second time with the WebGPU renderer, and compare the two screenshots:

```bash
node test/rendering/test.js --compare-webgpu
```

No `expected.png` is involved, so this also works where fonts differ from GitHub CI. Cases that use `ol/layer/WebGLTile` are compared with WebGL, and rendered with `ol/layer/Tile` for WebGPU. Other cases are compared with Canvas. Of these, cases with a `canvas-`, `webgl-` or `webgpu-` prefix, and cases that do not use the WebGPU renderer, are skipped.

Open `test/rendering/webgpu-comparison.html` to see the screenshots side by side, with the failed cases first. The WebGPU CI job stores the same page as an artifact of the workflow run.

Cases that cannot match are listed in `webgpu-exceptions.js`, grouped by the reason why they are skipped or compared with a different tolerance. The page shows these reasons too.
