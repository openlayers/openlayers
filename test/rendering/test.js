#! /usr/bin/env node
import esMain from 'es-main';
import express from 'express';
import fs from 'fs';
import fse from 'fs-extra';
import {globby} from 'globby';
import {LogLevel} from 'loglevelnext';
import path, {dirname} from 'path';
import pixelmatch from 'pixelmatch';
import png from 'pngjs';
import {launch} from 'puppeteer';
import serveStatic from 'serve-static';
import {fileURLToPath} from 'url';
import {createServer} from 'vite';
import yargs from 'yargs';
import {hideBin} from 'yargs/helpers';
import viteConfig from './vite.config.mjs';
import webgpuExceptions from './webgpu-exceptions.js';
import {writeReport} from './webgpu-report.js';

const baseDir = dirname(fileURLToPath(import.meta.url));

const staticHandler = serveStatic(baseDir);

const defaultHandler = serveStatic(path.join(baseDir, 'default'));

const srcHandler = serveStatic(path.join(baseDir, '..', '..', 'src'));

function indexHandler(req, res) {
  const casesDir = path.join(baseDir, 'cases');
  const items = [];
  const caseDirs = fs.readdirSync(casesDir).filter((name) => {
    try {
      fs.accessSync(path.join(casesDir, name, 'main.js'));
      return true;
    } catch {
      return false;
    }
  });
  caseDirs.forEach((c) => {
    const href = `/cases/${c}/`;
    items.push(`<li><a href="${href}">${href}</a></li>`);
  });
  const markup = `<!DOCTYPE html><body><ul>${items.join('')}</ul></body>`;

  res.writeHead(404, {
    'Content-Type': 'text/html',
  });
  res.end(markup);
}

function notFound(req, res) {
  return () => {
    // first, try the default directory
    if (/^\/cases\/[^\/]+\/(index.html)?(\?.*)?$/.test(req.url)) {
      // request for a case index file, and file not found, use default
      req.url = '/index.html';
      return defaultHandler(req, res, () => indexHandler(req, res));
    }

    // next try the src directory (only needed for ol/ol.css)
    return srcHandler(req, res, () => indexHandler(req, res));
  };
}

const preferWebGPU = {
  name: 'prefer-webgpu',
  enforce: 'pre',
  transform(code, id) {
    if (/\/cases\/[^/]+\/main\.js$/.test(id)) {
      return `import '/prefer-webgpu.js';${code}`;
    }
  },
};

async function serve(options) {
  const vite = await createServer({
    ...viteConfig,
    configFile: false,
    plugins: options.compareWebgpu
      ? [preferWebGPU, ...viteConfig.plugins]
      : viteConfig.plugins,
    appType: 'custom',
    server: {middlewareMode: true},
  });

  return new Promise((resolve, reject) => {
    const app = express();
    app.use(serveStatic(path.join(baseDir, '..', '..', 'build', 'full')));
    app.use(vite.middlewares);
    app.use((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      staticHandler(req, res, notFound(req, res));
    });

    const server = app.listen(options.port, options.host, (err) => {
      if (err) {
        return reject(err);
      }
      const address = server.address();
      options.log.info(
        `test server listening http://${address.address}:${address.port}/`,
      );
      resolve(async () => {
        await vite.close();
        server.close(() => process.exit(0));
      });
    });
  });
}

function getActualScreenshotPath(entry, renderer) {
  const name = renderer ? `actual-${renderer}.png` : 'actual.png';
  return path.join(baseDir, path.dirname(entry), name);
}

function getExpectedScreenshotPath(entry) {
  return path.join(baseDir, path.dirname(entry), 'expected.png');
}

function getPassFilePath(entry) {
  return path.join(baseDir, path.dirname(entry), 'pass');
}

function parsePNG(filepath) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filepath);
    stream.on('error', (err) => {
      if (err.code === 'ENOENT') {
        return reject(new Error(`File not found: ${filepath}`));
      }
      reject(err);
    });

    const image = stream.pipe(new png.PNG());
    image.on('parsed', () => resolve(image));
    image.on('error', reject);
  });
}

async function match(actual, expected) {
  const actualImage = await parsePNG(actual);
  const expectedImage = await parsePNG(expected);
  const width = expectedImage.width;
  const height = expectedImage.height;
  if (actualImage.width != width) {
    throw new Error(
      `Unexpected width for ${actual}: expected ${width}, got ${actualImage.width}`,
    );
  }
  if (actualImage.height != height) {
    throw new Error(
      `Unexpected height for ${actual}: expected ${height}, got ${actualImage.height}`,
    );
  }
  const count = pixelmatch(
    actualImage.data,
    expectedImage.data,
    null,
    width,
    height,
  );
  return count / (width * height);
}

async function getScreenshotsMismatch(entry) {
  const actual = getActualScreenshotPath(entry);
  const expected = getExpectedScreenshotPath(entry);
  let mismatch, error;
  try {
    mismatch = await match(actual, expected);
  } catch (err) {
    error = err;
  }
  return {error, mismatch};
}

let handleRender;
async function exposeRender(page) {
  await page.exposeFunction('renderScreenshot', (config) => {
    if (!handleRender) {
      throw new Error('No render handler set for current page');
    }
    handleRender(config);
  });
  await page.evaluateOnNewDocument(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      window.usesWebGPU ||= type === 'webgpu';
      return getContext.call(this, type, ...args);
    };
    window.render = (options = {}) => {
      const {map, ...config} = options;
      if (!map) {
        return window.renderScreenshot(config);
      }
      map.once('rendercomplete', () => window.renderScreenshot(config));
    };
  });
}

async function renderPage(page, entry, options, renderer) {
  const renderCalled = new Promise((resolve) => {
    handleRender = (config) => {
      handleRender = null;
      resolve(config || {});
    };
  });
  const query = renderer ? `?renderer=${renderer}` : '';
  const href = `/${path.dirname(entry)}/${query}`;
  options.log.debug('navigating', entry);
  await page.goto(`http://${options.host}:${options.port}${href}`, {
    waitUntil: 'networkidle0',
  });
  // A case that never calls render() fails on its own instead of stalling the
  // whole run.
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`render() not called within ${options.timeout} ms`)),
      options.timeout,
    );
  });
  let config;
  try {
    config = await Promise.race([renderCalled, timedOut]);
  } finally {
    clearTimeout(timer);
  }
  options.log.debug('screenshot', entry);
  await screenshotPage(page, getActualScreenshotPath(entry, renderer));
  return config;
}

/**
 * Page.captureScreenshot does not return for a WebGPU canvas on current
 * Chrome. A screencast frame is the same viewport image and does return.
 * @param {import('puppeteer').Page} page The page to capture.
 * @param {string} filePath Destination PNG.
 */
async function screenshotPage(page, filePath) {
  const webgpu = await page.evaluate(() => !!window.usesWebGPU);
  if (!webgpu) {
    await page.screenshot({path: filePath});
    return;
  }

  const client = await page.createCDPSession();
  try {
    const frame = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('screencast timed out')),
        10000,
      );
      client.once('Page.screencastFrame', (params) => {
        clearTimeout(timer);
        resolve(params);
      });
    });
    // On a high-DPI display a headed browser casts at device pixels.
    const viewport = page.viewport();
    await client.send('Page.startScreencast', {
      format: 'png',
      everyNthFrame: 1,
      maxWidth: viewport.width,
      maxHeight: viewport.height,
    });
    const params = await frame;
    await client.send('Page.screencastFrameAck', {sessionId: params.sessionId});
    await client.send('Page.stopScreencast');
    await fse.writeFile(filePath, Buffer.from(params.data, 'base64'));
  } finally {
    await client.detach();
  }
}

async function touch(filepath) {
  const fd = await fse.open(filepath, 'w');
  await fse.close(fd);
}

async function copyActualToExpected(entry) {
  const actual = getActualScreenshotPath(entry);
  const expected = getExpectedScreenshotPath(entry);
  await fse.copy(actual, expected);
  await touch(getPassFilePath(entry));
}

async function renderEach(page, entries, options) {
  let fail = false;
  for (const entry of entries) {
    let config;
    try {
      config = await renderPage(page, entry, options);
    } catch (error) {
      options.log.error(`case ${entry}: ${error.message}`);
      fail = true;
      continue;
    }
    const {tolerance = 0.005, message = '', skip = false} = config;

    if (skip) {
      options.log.info('skipping', entry, message || '');
      continue;
    }

    if (options.fix) {
      await copyActualToExpected(entry);
      continue;
    }

    // WebGPU cases skip until expected.png is generated with --fix on a GPU machine.
    if (
      /webgpu-/.test(entry) &&
      !fs.existsSync(getExpectedScreenshotPath(entry))
    ) {
      options.log.info('skipping (no expected screenshot)', entry);
      continue;
    }

    const {error, mismatch} = await getScreenshotsMismatch(entry);
    if (error) {
      options.log.error(error);
      fail = true;
      continue;
    }

    let detail = `case ${entry}`;
    if (message) {
      detail = `${detail} (${message})`;
    }

    if (mismatch > tolerance) {
      options.log.error(`${detail}': mismatch ${mismatch}`);
      fail = true;
    } else {
      options.log.info(`${detail}': ok`);
      await touch(getPassFilePath(entry));
    }
  }
  return fail;
}

/**
 * Renders a case with Canvas and with WebGPU, and compares the screenshots.
 * @param {import('puppeteer').Page} page Page.
 * @param {string} entry Entry.
 * @param {Object} options Options.
 * @return {Promise<import('./webgpu-report.js').ComparisonResult>} Result.
 */
async function compare(page, entry, options) {
  const name = path.basename(path.dirname(entry));
  const exception = webgpuExceptions[name];
  if (exception?.skip) {
    return {name, message: exception.skip};
  }
  try {
    const config = await renderPage(page, entry, options, 'canvas');
    if (config.skip) {
      return {name, message: config.message || 'Skipped by the case'};
    }
    await renderPage(page, entry, options, 'webgpu');
    if (!(await page.evaluate(() => window.usesWebGPU))) {
      return {name, message: 'Does not use WebGPU'};
    }
    const canvas = getActualScreenshotPath(entry, 'canvas');
    const webgpu = getActualScreenshotPath(entry, 'webgpu');
    const mismatch = await match(webgpu, canvas);
    const tolerance = exception?.tolerance ?? config.tolerance ?? 0.005;
    return {
      name,
      fail: mismatch > tolerance,
      message: `Mismatch ${mismatch.toFixed(4)}, tolerance ${tolerance}`,
      mismatch,
      canvas,
      webgpu,
    };
  } catch (error) {
    return {name, fail: true, message: error.message};
  }
}

/**
 * Compares WebGPU with Canvas for all entries, and writes the comparison page.
 * @param {import('puppeteer').Page} page Page.
 * @param {Array<string>} entries Entries.
 * @param {Object} options Options.
 * @return {Promise<boolean>} A case failed.
 */
async function compareEach(page, entries, options) {
  const results = [];
  for (const entry of entries) {
    const result = await compare(page, entry, options);
    results.push(result);
    const detail = `case ${entry}: ${result.message}`;
    if (result.fail) {
      options.log.error(detail);
    } else {
      options.log.info(detail);
    }
  }
  const reportPath = path.join(baseDir, 'webgpu-comparison.html');
  await writeReport(reportPath, results);
  options.log.info('comparison page', reportPath);
  return results.some(({fail}) => fail);
}

/**
 * WebGPU cases skip without an adapter. Where they are expected to run, a
 * missing or software adapter has to fail instead.
 * @param {import('puppeteer').Page} page Page.
 * @param {Object} options Options.
 */
async function checkWebGPU(page, options) {
  await page.goto(`http://${options.host}:${options.port}/`);
  const adapter = await page.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    return adapter
      ? {
          architecture: adapter.info.architecture,
          fallback: adapter.info.isFallbackAdapter,
        }
      : null;
  });
  if (!adapter) {
    throw new Error('No WebGPU adapter');
  }
  if (adapter.fallback) {
    throw new Error(`Software WebGPU adapter: ${adapter.architecture}`);
  }
  options.log.info('WebGPU adapter', adapter.architecture);
}

async function render(entries, options) {
  const browser = await launch({
    args: options.puppeteerArgs,
    headless: options.headless ? 'new' : false,
  });

  let fail = false;

  try {
    const page = await browser.newPage();
    page.on('error', (err) => {
      options.log.error('page crash', err);
    });
    page.on('pageerror', (err) => {
      options.log.error('uncaught exception', err);
    });
    page.on('console', (message) => {
      const type = message.type();
      if (options.log[type]) {
        options.log[type](`console: ${message.text()}`);
      }
    });

    page.setDefaultNavigationTimeout(options.timeout);
    await exposeRender(page);
    await page.setViewport({width: 256, height: 256});
    if (options.requireWebgpu) {
      await checkWebGPU(page, options);
    }
    fail = options.compareWebgpu
      ? await compareEach(page, entries, options)
      : await renderEach(page, entries, options);
  } finally {
    if (options.interactive) {
      options.log.info('🐛 you have thirty minutes to debug, go!');
      await sleep(30 * 60 * 1000);
    }
    browser.close();
  }

  if (fail) {
    throw new Error('RENDERING TESTS FAILED');
  }
}

async function getLatest(patterns) {
  const infoList = await globby(patterns, {stats: true});
  let latest = 0;
  for (const info of infoList) {
    if (info.stats.mtime > latest) {
      latest = info.stats.mtime;
    }
  }
  return latest;
}

async function getOutdated(entries, options) {
  const libTime = await getLatest(
    path.join(baseDir, '..', 'src', 'ol', '**', '*'),
  );
  options.log.debug('library time', libTime);
  const outdated = [];
  for (const entry of entries) {
    const passPath = getPassFilePath(entry);
    const passTime = await getLatest(passPath);
    options.log.debug('pass time', entry, passTime);
    if (passTime < libTime) {
      outdated.push(entry);
      continue;
    }

    const caseTime = await getLatest(
      path.join(baseDir, path.dirname(entry), '**', '*'),
    );
    options.log.debug('case time', entry, caseTime);
    if (passTime < caseTime) {
      outdated.push(entry);
      continue;
    }

    options.log.info('skipping', entry);
  }
  return outdated;
}

async function main(entries, options) {
  if (options.compareWebgpu) {
    entries = entries.filter(
      (entry) => !/\/(canvas|webgl|webgpu)-/.test(entry),
    );
  } else if (!options.force && !options.match) {
    entries = await getOutdated(entries, options);
  }
  if (options.match) {
    const exp = new RegExp(options.match);
    entries = entries.filter((entry) => exp.test(entry));
  }
  if (!options.interactive && entries.length === 0) {
    return;
  }

  const done = await serve(options);
  try {
    await render(entries, options);
  } finally {
    done();
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

if (esMain(import.meta)) {
  const options = yargs(hideBin(process.argv))
    .option('fix', {
      describe: 'Accept all screenshots as accepted',
      type: 'boolean',
      default: false,
    })
    .option('host', {
      describe: 'The host for serving rendering cases',
      default: '127.0.0.1',
    })
    .option('port', {
      describe: 'The port for serving rendering cases',
      type: 'number',
      default: 3000,
    })
    .option('match', {
      describe: 'Only run tests matching the provided string RegExp pattern',
      type: 'string',
    })
    .option('force', {
      describe: 'Run all tests (instead of just outdated tests)',
      type: 'boolean',
      default: false,
    })
    .option('interactive', {
      describe: 'Run all tests and keep the test server running for 30 minutes',
      type: 'boolean',
      default: false,
    })
    .option('log-level', {
      describe: 'The level for logging',
      choices: ['trace', 'debug', 'info', 'warn', 'error', 'silent'],
      default: 'error',
    })
    .option('timeout', {
      describe: 'The timeout for loading pages (in milliseconds)',
      type: 'number',
      default: 60000,
    })
    .option('compare-webgpu', {
      describe:
        'Render the cases with Canvas and with WebGPU, and compare the two',
      type: 'boolean',
      default: false,
    })
    .option('require-webgpu', {
      describe:
        'Fail instead of skipping WebGPU cases without a hardware WebGPU adapter',
      type: 'boolean',
      default: !!process.env.REQUIRE_WEBGPU,
    })
    .option('headless', {
      describe: 'Launch Puppeteer in headless mode',
      type: 'boolean',
      default: !!process.env.CI,
    })
    .option('puppeteer-args', {
      describe: 'Additional args for Puppeteer',
      type: 'array',
      default: process.env.CI
        ? [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
          ]
        : [],
    })
    .parse();

  const casesDir = path.join(baseDir, 'cases');
  const caseDirs = fs.readdirSync(casesDir).filter((name) => {
    try {
      fs.accessSync(path.join(casesDir, name, 'main.js'));
      return true;
    } catch {
      return false;
    }
  });
  const entries = caseDirs.map((c) => `cases/${c}/main.js`);

  options.log = new LogLevel({name: 'rendering', level: options.logLevel});

  main(entries, options).catch((err) => {
    options.log.error(err.message);
    process.exit(1);
  });
}
