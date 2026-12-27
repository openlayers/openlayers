import fse from 'fs-extra';

/**
 * @typedef {Object} ComparisonResult
 * @property {string} name Name of the case.
 * @property {boolean} [fail] The case failed.
 * @property {string} message Mismatch, error or reason for skipping.
 * @property {string} [exception] Reason for a different tolerance.
 * @property {number} [mismatch] Mismatch, for cases with screenshots.
 * @property {string} [reference] Renderer that WebGPU is compared with.
 * @property {string} [canvas] Path of the screenshot to compare with.
 * @property {string} [webgpu] Path of the WebGPU screenshot.
 */

const style = `
  body { font: 14px system-ui; margin: 20px; background: #eee; color: #222; --size: 256px; }
  body:has(#double:checked) { --size: 512px; }
  section { background: #fff; padding: 12px; margin: 12px 0; border-radius: 6px; }
  section.fail { border-left: 6px solid #c00; }
  h2 { font-size: 15px; margin: 0 0 4px; }
  h3 { font-size: 14px; margin: 12px 0 4px; }
  p { margin: 0 0 8px; }
  .images { display: flex; flex-wrap: wrap; gap: 12px; }
  figure { margin: 0; }
  figure div { width: var(--size); height: var(--size); border: 1px solid #ccc; background: center / contain no-repeat; image-rendering: pixelated; }
  .canvas, .hover { background-image: var(--canvas) !important; }
  .webgpu, .hover:hover { background-image: var(--webgpu) !important; }
  .difference { background-image: var(--webgpu), var(--canvas) !important; background-blend-mode: difference !important; }
`;

/**
 * @param {string} reference Renderer that WebGPU is compared with.
 * @return {string} Markup.
 */
function createFigures(reference) {
  return [
    ['canvas', reference],
    ['webgpu', 'WebGPU'],
    ['difference', 'Difference (black = same)'],
    ['hover', `${reference}, hover for WebGPU`],
  ]
    .map(
      ([name, caption]) =>
        `<figure><figcaption>${caption}</figcaption><div class="${name}"></div></figure>`,
    )
    .join('');
}

/**
 * @param {string} text Text.
 * @return {string} Escaped text.
 */
function escapeHTML(text) {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * @param {string} filepath Path of a PNG file.
 * @return {Promise<string>} CSS image.
 */
async function toCSSImage(filepath) {
  return `url(data:image/png;base64,${await fse.readFile(filepath, 'base64')})`;
}

/**
 * @param {ComparisonResult} result Result.
 * @return {Promise<string>} Markup.
 */
async function createSection(result) {
  let images = '';
  if (result.canvas && result.webgpu) {
    const canvas = await toCSSImage(result.canvas);
    const webgpu = await toCSSImage(result.webgpu);
    images = `<div class="images" style="--canvas: ${canvas}; --webgpu: ${webgpu}">${createFigures(result.reference)}</div>`;
  }
  const exception = result.exception
    ? `<p>Exception: ${escapeHTML(result.exception)}</p>`
    : '';
  return `<section id="${result.name}" class="${result.fail ? 'fail' : ''}"><h2>${result.name}</h2><p>${escapeHTML(result.message)}</p>${exception}${images}</section>`;
}

/**
 * @param {Array<ComparisonResult>} results Results with an exception.
 * @return {string} Markup, grouped by exception.
 */
function createExceptions(results) {
  const reasons = [...new Set(results.map(({exception}) => exception))].sort();
  return reasons
    .map((reason) => {
      const items = results
        .filter(({exception}) => exception === reason)
        .map(
          ({name, message}) =>
            `<li><a href="#${name}">${name}</a>: ${escapeHTML(message)}</li>`,
        );
      return `<h3>${escapeHTML(reason)}</h3><ul>${items.join('')}</ul>`;
    })
    .join('');
}

/**
 * Writes a page that shows the screenshots side by side, failed cases first.
 * @param {string} filepath Path of the HTML file.
 * @param {Array<ComparisonResult>} results Results.
 */
export async function writeReport(filepath, results) {
  const failed = results.filter(({fail}) => fail);
  const matching = results.filter(
    ({fail, mismatch}) => !fail && mismatch !== undefined,
  );
  const skipped = results.filter(
    ({fail, mismatch}) => !fail && mismatch === undefined,
  );
  const exceptions = results.filter(({exception}) => exception);
  const byMismatch = (a, b) => (b.mismatch ?? 1) - (a.mismatch ?? 1);
  const sections = [];
  for (const result of [
    ...failed.sort(byMismatch),
    ...matching.sort(byMismatch),
  ]) {
    sections.push(await createSection(result));
  }
  const skippedItems = skipped.map(
    ({name, message}) => `<li>${name}: ${escapeHTML(message)}</li>`,
  );

  await fse.writeFile(
    filepath,
    `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>WebGPU compared with Canvas and WebGL</title><style>${style}</style></head>
<body>
<h1>WebGPU compared with Canvas and WebGL</h1>
<p>${failed.length} failed, ${matching.length} ok, <a href="#exceptions">${exceptions.length} with a different tolerance</a>, <a href="#skipped">${skipped.length} skipped</a></p>
<label><input type="checkbox" id="double"> Double size</label>
${sections.join('\n')}
<section id="exceptions"><h2>Different tolerance</h2>${createExceptions(exceptions)}</section>
<section id="skipped"><h2>Skipped</h2><ul>${skippedItems.join('')}</ul></section>
</body>
</html>
`,
  );
}
