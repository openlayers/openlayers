/**
 * @module ol/render/webgpu/glyphLayout
 */
import {asArray} from '../../color.js';
import {interpolatePoint} from '../../geom/flat/interpolate.js';
import {lineStringLength} from '../../geom/flat/length.js';
import {coordinates as reverseCoordinates} from '../../geom/flat/reverse.js';
import {drawTextOnPath, needsShaping} from '../../geom/flat/textpath.js';
import {
  measureAndCacheTextWidth,
  measureTextBaseline,
  measureTextHeight,
  measureWrappedLineHeight,
  registerFont,
} from '../canvas.js';
import {TEXT_ALIGN, horizontalTextAlign} from '../canvas/TextBuilder.js';

/**
 * Instance floats: position(2), offsetPx(2), sizePx(2), texCoord(4), fill(4),
 * stroke(4), hitColor(4), angle(1), rotateWithView(1), upright(2). Corner is a
 * separate vertex buffer of 4 corners.
 * Per-instance stride without corner: 26 floats.
 * @type {number}
 */
export const GLYPH_INSTANCE_STRIDE = 26;

/**
 * Text widths by font, then by text.
 * @type {Object<string, Object<string, number>>}
 */
const widthCaches = {};

/**
 * @param {string} font Font.
 * @return {Object<string, number>} Width cache for the font.
 */
function getWidthCache(font) {
  return (widthCaches[font] ??= {});
}

/**
 * Changes whenever measured widths are forgotten, so are layouts made with
 * them.
 * @type {number}
 */
let widthEpoch = 0;

/**
 * Forget measured text widths, e.g. after a font has loaded and widths
 * measured with a fallback font are stale.
 */
export function clearWidthCaches() {
  for (const font in widthCaches) {
    delete widthCaches[font];
  }
  ++widthEpoch;
}

/**
 * Point text layouts kept per atlas, at most.
 * @type {number}
 */
const MAX_POINT_LAYOUTS = 20000;

/**
 * @typedef {Object} PointLayout
 * @property {Array<GlyphInstance>} glyphs Glyphs of the first label laid out,
 * whose anchor and hit color are not used.
 * @property {PointLayoutBox} box Box, see `layoutPointLabel()`.
 */

/**
 * @typedef {Object} PointLayoutBox
 * @property {number} minX Min x of the glyph quads around the anchor.
 * @property {number} minY Min y.
 * @property {number} maxX Max x.
 * @property {number} maxY Max y.
 * @property {Array<number>} textBox The unrotated text box
 * `[minX, minY, maxX, maxY]` without halo and padding.
 * @property {PointLayout} [layout] The layout this box is shared with.
 */

/**
 * Create the glyphs of a label that reuses a layout, unless it has them.
 * @param {Array<GlyphInstance>} glyphs Glyphs the label indexes into.
 * @param {import("./declutter.js").Label} label Label.
 */
export function placeLabelGlyphs(glyphs, label) {
  const layout = label.layout;
  const start = label.glyphStart || 0;
  if (!layout || glyphs[start]) {
    return;
  }
  const anchor = /** @type {import("../../coordinate.js").Coordinate} */ (
    label.anchor
  );
  const hitColor = /** @type {Array<number>} */ (label.hitColor);
  for (let i = 0; i < layout.glyphs.length; ++i) {
    const glyph = layout.glyphs[i];
    glyphs[start + i] = {
      x: anchor[0],
      y: anchor[1],
      offsetX: glyph.offsetX,
      offsetY: glyph.offsetY,
      width: glyph.width,
      height: glyph.height,
      texX0: glyph.texX0,
      texY0: glyph.texY0,
      texX1: glyph.texX1,
      texY1: glyph.texY1,
      page: glyph.page,
      r: glyph.r,
      g: glyph.g,
      b: glyph.b,
      a: glyph.a,
      strokeR: glyph.strokeR,
      strokeG: glyph.strokeG,
      strokeB: glyph.strokeB,
      strokeA: glyph.strokeA,
      hasHalo: glyph.hasHalo,
      hitR: hitColor[0],
      hitG: hitColor[1],
      hitB: hitColor[2],
      hitA: hitColor[3],
      angle: glyph.angle,
      rotateWithView: glyph.rotateWithView,
    };
  }
}

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});
const wordSegmenter = new Intl.Segmenter(undefined, {granularity: 'word'});

/**
 * Characters a line may end on.
 * @type {Set<number>}
 */
const breakableAfter = new Set([
  0x20, 0x26, 0x29, 0x2b, 0x2d, 0x2f, 0xad, 0xb7, 0x200b, 0x2010, 0x2013,
  0x2027,
]);

/**
 * @param {string} text Text.
 * @return {string} Text without whitespace at a line edge.
 */
function trimLine(text) {
  return text.replace(/^[\s\u200b]+|[\s\u200b]+$/gu, '');
}

/**
 * @param {string} text Text.
 * @return {Array<number>} UTF-16 offsets at which a line may end.
 */
function getLineBreakCandidates(text) {
  const candidates = new Set();
  const graphemes = Array.from(graphemeSegmenter.segment(text));
  for (let i = 0; i < graphemes.length - 1; ++i) {
    const current = graphemes[i];
    const next = graphemes[i + 1];
    const codePoint = current.segment.codePointAt(0);
    const nextCodePoint = next.segment.codePointAt(0);
    if (
      /^\s+$/u.test(current.segment) ||
      breakableAfter.has(codePoint ?? 0) ||
      nextCodePoint === 0x28 ||
      /\p{Ideographic}/u.test(current.segment)
    ) {
      candidates.add(next.index);
    }
  }

  const words = Array.from(wordSegmenter.segment(text));
  for (let i = 0; i < words.length - 1; ++i) {
    const current = words[i];
    const next = words[i + 1];
    if (
      current.isWordLike &&
      next.isWordLike &&
      current.index + current.segment.length === next.index
    ) {
      candidates.add(next.index);
    }
  }

  return Array.from(candidates).sort((a, b) => a - b);
}

/**
 * Strings stored as separate font-atlas cells.
 *
 * Simple text is split into graphemes so repeated letters share a cell and
 * combining marks stay with their base character. A line that needs shaping,
 * e.g. Arabic or Devanagari, is kept intact. Its joining forms, conjuncts and
 * visual order come from shaping the whole line, as canvas `fillText` does.
 *
 * @param {string} line Line of text.
 * @return {Array<string>} Atlas strings in logical order.
 */
function atlasSegments(line) {
  if (needsShaping(line)) {
    return [line];
  }
  return Array.from(graphemeSegmenter.segment(line), (part) => part.segment);
}

/**
 * @param {string} font Font.
 * @param {string} segment Atlas string.
 * @param {string|undefined} next Atlas string that follows on the same line.
 * @return {number} Distance to the start of the next string, with kerning.
 */
function measureAdvance(font, segment, next = '') {
  const widthCache = getWidthCache(font);
  return (
    measureAndCacheTextWidth(font, segment + next, widthCache) -
    measureAndCacheTextWidth(font, next, widthCache)
  );
}

/**
 * @param {string} text Text without explicit line breaks.
 * @param {string} font Font.
 * @param {number} maxWidth Maximum scaled width.
 * @param {number} scaleX Horizontal scale.
 * @return {Array<string>} Wrapped lines.
 */
function wrapParagraph(text, font, maxWidth, scaleX) {
  const trimmed = trimLine(text);
  if (!trimmed || maxWidth <= 0) {
    return [trimmed];
  }
  const widthCache = getWidthCache(font);
  /**
   * @param {string} value Text.
   * @return {number} Scaled width.
   */
  const measure = (value) =>
    measureAndCacheTextWidth(font, trimLine(value), widthCache) *
    Math.abs(scaleX);
  const totalWidth = measure(trimmed);
  if (totalWidth <= maxWidth) {
    return [trimmed];
  }

  const candidates = getLineBreakCandidates(trimmed);
  if (!candidates.length) {
    return [trimmed];
  }
  candidates.push(trimmed.length);
  const lineCount = Math.max(1, Math.ceil(totalWidth / maxWidth));
  const targetWidth = totalWidth / lineCount;
  const offsets = [0, ...candidates];
  const costs = new Array(offsets.length).fill(Infinity);
  const prior = new Array(offsets.length).fill(-1);
  costs[0] = 0;

  for (let i = 1; i < offsets.length; ++i) {
    const last = i === offsets.length - 1;
    for (let j = 0; j < i; ++j) {
      if (!isFinite(costs[j])) {
        continue;
      }
      const width = measure(trimmed.slice(offsets[j], offsets[i]));
      const difference = width - targetWidth;
      let badness = difference * difference;
      if (last) {
        badness *= width < targetWidth ? 0.5 : 2;
      }
      const overflow = Math.max(0, width - maxWidth);
      badness += overflow * overflow;
      const cost = costs[j] + badness;
      if (cost <= costs[i]) {
        costs[i] = cost;
        prior[i] = j;
      }
    }
  }

  const lines = [];
  let index = offsets.length - 1;
  while (index > 0) {
    const previous = prior[index];
    if (previous < 0) {
      return [trimmed];
    }
    lines.push(trimLine(trimmed.slice(offsets[previous], offsets[index])));
    index = previous;
  }
  return lines.reverse();
}

/**
 * @param {string} text Text.
 * @param {string} font Font.
 * @param {number|undefined} maxWidth Maximum scaled width.
 * @param {number} scaleX Horizontal scale.
 * @return {Array<string>} Explicit and automatically wrapped lines.
 */
function wrapText(text, font, maxWidth, scaleX) {
  const paragraphs = text.split('\n');
  if (maxWidth === undefined) {
    return paragraphs;
  }
  const lines = [];
  for (const paragraph of paragraphs) {
    lines.push(...wrapParagraph(paragraph, font, maxWidth, scaleX));
  }
  return lines;
}

/**
 * @typedef {Object} GlyphInstance
 * @property {number} x Anchor x.
 * @property {number} y Anchor y.
 * @property {number} offsetX Pixel offset x.
 * @property {number} offsetY Pixel offset y.
 * @property {number} width Glyph width.
 * @property {number} height Glyph height.
 * @property {number} texX0 Left atlas texel.
 * @property {number} texY0 Top atlas texel.
 * @property {number} texX1 Right atlas texel.
 * @property {number} texY1 Bottom atlas texel.
 * @property {number} page Atlas page. Texel coordinates are local to that page.
 * @property {number} r Fill color.
 * @property {number} g Fill color.
 * @property {number} b Fill color.
 * @property {number} a Fill color.
 * @property {number} strokeR Stroke color.
 * @property {number} strokeG Stroke color.
 * @property {number} strokeB Stroke color.
 * @property {number} strokeA Stroke color.
 * @property {boolean} hasHalo Whether the glyph has visible halo coverage.
 * @property {number} hitR Hit.
 * @property {number} hitG Hit.
 * @property {number} hitB Hit.
 * @property {number} hitA Hit.
 * @property {number} angle Angle.
 * @property {boolean} [rotateWithView] Add the view rotation to `angle`.
 * @property {number} [uprightX] Reading direction x of this glyph's line-label
 * variant, in unrotated Y-down pixels. With `uprightY` zero too, the glyph is
 * always drawn.
 * @property {number} [uprightY] Reading direction y.
 */

/**
 * Whether a glyph is drawn at a view rotation. A kept-upright line label has
 * one variant per reading direction, and only the one that reads left to right
 * on screen is drawn. Must match the glyph shader.
 * @param {GlyphInstance} glyph Glyph.
 * @param {number} viewRotation View rotation.
 * @return {boolean} The glyph is drawn.
 */
export function isGlyphDrawn(glyph, viewRotation) {
  const x = glyph.uprightX || 0;
  const y = glyph.uprightY || 0;
  if (!x && !y) {
    return true;
  }
  const c = Math.cos(viewRotation);
  const s = Math.sin(viewRotation);
  const dx = c * x - s * y;
  return dx > 0 || (dx === 0 && s * x + c * y >= 0);
}

/**
 * Grow `bounds` by a glyph quad drawn at a pixel position, with the same
 * rotation the glyph shader applies. Glyphs the shader hides at this view
 * rotation leave `bounds` alone.
 * @param {Array<number>} bounds `[minX, minY, maxX, maxY]`, updated in place.
 * @param {GlyphInstance} glyph Glyph.
 * @param {number} pixelX Pixel x of the glyph anchor.
 * @param {number} pixelY Pixel y of the glyph anchor.
 * @param {number} [viewRotation] View rotation.
 */
export function extendGlyphBounds(
  bounds,
  glyph,
  pixelX,
  pixelY,
  viewRotation = 0,
) {
  if (!isGlyphDrawn(glyph, viewRotation)) {
    return;
  }
  const x0 = glyph.offsetX;
  const y0 = glyph.offsetY;
  const x1 = x0 + glyph.width;
  const y1 = y0 + glyph.height;
  const angle = glyph.angle + (glyph.rotateWithView ? viewRotation : 0);
  if (!angle) {
    // Mirrored glyphs have a negative width or height.
    bounds[0] = Math.min(bounds[0], pixelX + x0, pixelX + x1);
    bounds[1] = Math.min(bounds[1], pixelY + y0, pixelY + y1);
    bounds[2] = Math.max(bounds[2], pixelX + x0, pixelX + x1);
    bounds[3] = Math.max(bounds[3], pixelY + y0, pixelY + y1);
    return;
  }
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  for (let i = 0; i < 4; ++i) {
    const lx = i & 1 ? x1 : x0;
    const ly = i & 2 ? y1 : y0;
    const x = pixelX + c * lx - s * ly;
    const y = pixelY + s * lx + c * ly;
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
}

/**
 * @param {string|Array<string>} text Text or rich text.
 * @return {string} Plain text, without the fonts of rich text.
 */
function plainText(text) {
  if (Array.isArray(text)) {
    return text.filter((part, i) => i % 2 === 0).join('');
  }
  return text || '';
}

/**
 * @typedef {Object} TextRun
 * @property {string} text Text.
 * @property {string} font Font.
 */

/**
 * Lines of text runs. Rich text is not wrapped, as in Canvas 2D.
 * @param {string|Array<string>} text Text or rich text.
 * @param {string} font Font of plain text and of rich text without one.
 * @param {number|undefined} maxWidth Maximum scaled width.
 * @param {number} scaleX Horizontal scale.
 * @return {Array<Array<TextRun>>} Lines.
 */
function textLines(text, font, maxWidth, scaleX) {
  if (!Array.isArray(text)) {
    return wrapText(text, font, maxWidth, scaleX).map((line) => [
      {text: line, font},
    ]);
  }
  /** @type {Array<Array<TextRun>>} */
  const lines = [[]];
  for (let i = 0; i < text.length; i += 2) {
    if (text[i] === '\n') {
      lines.push([]);
      continue;
    }
    const runFont = text[i + 1] ? quantizeFont(text[i + 1]) : font;
    watchFont(runFont);
    lines[lines.length - 1].push({text: text[i], font: runFont});
  }
  return lines;
}

/**
 * @param {string|Array<number>|undefined} color Color.
 * @param {Array<number>} fallback RGBA 0-1.
 * @return {Array<number>} RGBA 0-1.
 */
function toRgba(color, fallback) {
  if (!color || (typeof color === 'object' && !Array.isArray(color))) {
    return fallback;
  }
  const array = asArray(/** @type {string|Array<number>} */ (color));
  return [array[0] / 255, array[1] / 255, array[2] / 255, array[3] ?? 1];
}

/**
 * @param {import("../../style/Text.js").default} textStyle Style.
 * @return {Array<number>} RGBA 0-1.
 */
function fillColor(textStyle) {
  const fill = textStyle.getFill();
  const color = fill ? fill.getColor() : '#333';
  return toRgba(
    /** @type {string|Array<number>|undefined} */ (color),
    [0.2, 0.2, 0.2, 1],
  );
}

/**
 * @param {import("../../style/Text.js").default} textStyle Style.
 * @return {Array<number>} RGBA 0-1. Transparent if there is no stroke.
 */
function strokeColor(textStyle) {
  const stroke = textStyle.getStroke();
  if (!stroke) {
    return [0, 0, 0, 0];
  }
  return toRgba(
    /** @type {string|Array<number>|undefined} */ (stroke.getColor()),
    [0, 0, 0, 1],
  );
}

/**
 * Fonts quantized so far. Zooming evaluates many fractional sizes.
 * @type {Map<string, string>}
 */
const quantizedFonts = new Map();

/**
 * Fonts kept in `quantizedFonts`, at most.
 * @type {number}
 */
const MAX_QUANTIZED_FONTS = 1000;

/**
 * Nearest whole px/pt size.
 *
 * Styles evaluate text size at the view zoom, so a zoom animation would
 * otherwise rasterize a new atlas cell for every fractional size. Snapping
 * here keeps measurement, wrapping, and the atlas cell on one font.
 * @param {string} font CSS font.
 * @return {string} Font with sizes snapped to whole pixels.
 */
function quantizeFont(font) {
  let quantized = quantizedFonts.get(font);
  if (quantized === undefined) {
    if (quantizedFonts.size >= MAX_QUANTIZED_FONTS) {
      quantizedFonts.clear();
    }
    quantized = font.replace(/([\d.]+)(px|pt)/g, (_, value, unit) => {
      const size = Math.round(Number(value));
      return `${size > 0 ? size : 1}${unit}`;
    });
    quantizedFonts.set(font, quantized);
  }
  return quantized;
}

/**
 * Fonts registered so far.
 * @type {Set<string>}
 */
const watchedFonts = new Set();

/**
 * Register a font once, so labels are rebuilt when it loads.
 * @param {string} font CSS font.
 */
function watchFont(font) {
  if (watchedFonts.has(font)) {
    return;
  }
  watchedFonts.add(font);
  registerFont(font);
}

/**
 * @param {number} width Stroke width in CSS pixels.
 * @return {number} Width snapped to a whole CSS pixel.
 */
function quantizeStrokeWidth(width) {
  const snapped = Math.round(width);
  return snapped > 0 ? snapped : 0;
}

/**
 * Quads for a label's `backgroundFill` and `backgroundStroke`, sampling the
 * solid atlas cell. They draw in the halo pass, so the text goes on top.
 *
 * @param {import("../../style/Text.js").default} textStyle Style.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {GlyphInstance} glyph A glyph of the label, for its anchor and rotation.
 * @param {Array<number>} box Box `[minX, minY, maxX, maxY]` around the anchor.
 * @return {Array<GlyphInstance>} Quads, fill first.
 */
function layoutBackground(textStyle, atlas, glyph, box) {
  const fill = textStyle.getBackgroundFill();
  const stroke = textStyle.getBackgroundStroke();
  const solid = atlas.getSolid();
  if (!solid) {
    return [];
  }
  const [minX, minY, maxX, maxY] = box;
  /** @type {Array<GlyphInstance>} */
  const quads = [];
  /**
   * @param {Array<number>} color RGBA 0-1.
   * @param {number} x0 Left.
   * @param {number} y0 Top.
   * @param {number} x1 Right.
   * @param {number} y1 Bottom.
   */
  const push = (color, x0, y0, x1, y1) => {
    quads.push({
      ...glyph,
      offsetX: x0,
      offsetY: y0,
      width: x1 - x0,
      height: y1 - y0,
      texX0: solid.texX0,
      texY0: solid.texY0,
      texX1: solid.texX1,
      texY1: solid.texY1,
      page: solid.page,
      r: 0,
      g: 0,
      b: 0,
      a: 0,
      strokeR: color[0],
      strokeG: color[1],
      strokeB: color[2],
      strokeA: color[3],
      hasHalo: true,
    });
  };
  if (fill) {
    const color = toRgba(
      /** @type {string|Array<number>|undefined} */ (fill.getColor()),
      [0, 0, 0, 0],
    );
    push(color, minX, minY, maxX, maxY);
  }
  if (stroke) {
    const color = toRgba(
      /** @type {string|Array<number>|undefined} */ (stroke.getColor()),
      [0, 0, 0, 1],
    );
    const half = (stroke.getWidth() ?? 1) / 2;
    push(color, minX - half, minY - half, maxX + half, minY + half);
    push(color, minX - half, maxY - half, maxX + half, maxY + half);
    push(color, minX - half, minY + half, minX + half, maxY - half);
    push(color, maxX - half, minY + half, maxX + half, maxY - half);
  }
  return quads;
}

/**
 * Largest scale that glyphs and SVG icons are rasterized for.
 * @type {number}
 */
export const MAX_RASTER_SCALE = 4;

/**
 * Enlarged text needs more texels. Steps of 0.5 limit the number of cells.
 * @param {number} pixelRatio Device pixel ratio.
 * @param {number} scaleX Horizontal text scale.
 * @param {number} scaleY Vertical text scale.
 * @return {number} Texels per unscaled CSS pixel.
 */
function getRasterRatio(pixelRatio, scaleX, scaleY) {
  const scale = Math.max(Math.abs(scaleX), Math.abs(scaleY));
  const steps = Math.ceil(2 * scale) / 2;
  return (
    (pixelRatio > 0 ? pixelRatio : 1) *
    Math.min(Math.max(1, steps), MAX_RASTER_SCALE)
  );
}

/**
 * Layout a point (or polygon-interior) label.
 *
 * @param {Array<GlyphInstance>} out Instances.
 * @param {import("../../style/Text.js").default} textStyle Style.
 * @param {import("../../coordinate.js").Coordinate} anchor Anchor.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {Array<number>} hitColor Hit color 0-1.
 * @param {number} [pixelRatio] Device pixel ratio for glyph rasterization.
 * @return {PointLayoutBox|null} Box, or null. Shared by the labels with the
 *     same layout, so not to be changed. A label that reuses a layout only
 *     gets room in `out`, see `placeLabelGlyphs()`.
 */
export function layoutPointLabel(
  out,
  textStyle,
  anchor,
  atlas,
  hitColor,
  pixelRatio = 1,
) {
  const richText = textStyle.getText() || '';
  const text = plainText(richText);
  if (!text) {
    return null;
  }
  const font = quantizeFont(textStyle.getFont() || '10px sans-serif');
  watchFont(font);
  const scale = textStyle.getScaleArray?.() || [1, 1];
  const scaleX = Array.isArray(scale) ? scale[0] : 1;
  const scaleY = Array.isArray(scale) ? scale[1] : 1;
  const maxWidth =
    textStyle.getPlacement() === 'point' ? textStyle.getMaxWidth() : undefined;
  const textAlign = textStyle.getTextAlign() || 'center';
  const justifyKey = textStyle.getJustify();
  const baselineKey = textStyle.getTextBaseline() || 'middle';
  const offsetX = textStyle.getOffsetX() || 0;
  const offsetY = textStyle.getOffsetY() || 0;
  const rotation = textStyle.getRotation() || 0;
  const rotateWithView = !!textStyle.getRotateWithView();
  const stroke = textStyle.getStroke();
  const strokeWidth = quantizeStrokeWidth(
    stroke ? (stroke.getWidth() ?? 1) : 0,
  );
  const color = fillColor(textStyle);
  const halo = strokeColor(textStyle);
  const padding = textStyle.getPadding() || [0, 0, 0, 0];
  // Only the anchor and the hit color of a label are not part of its layout,
  // so the next build, or another feature with the same text, reuses it.
  const cacheable =
    !textStyle.getBackgroundFill() && !textStyle.getBackgroundStroke();
  const textKey = Array.isArray(richText) ? JSON.stringify(richText) : richText;
  const key = cacheable
    ? `${textKey}\n${font}\n${scaleX},${scaleY},${maxWidth},${textAlign},${justifyKey},${baselineKey},${offsetX},${offsetY},${rotation},${rotateWithView},${strokeWidth},${color},${halo},${padding},${pixelRatio},${widthEpoch}`
    : '';
  const cached = cacheable ? atlas.layouts.get(key) : undefined;
  if (cached) {
    out.length += cached.glyphs.length;
    return cached.box;
  }
  const lines = textLines(richText, font, maxWidth, scaleX);
  const align =
    horizontalTextAlign(
      Array.isArray(richText) ? richText[0] : text,
      textAlign,
    ) ?? 0.5;
  const justify = justifyKey ? TEXT_ALIGN[justifyKey] : align;
  const baseline = /** @type {number} */ (
    /** @type {any} */ (TEXT_ALIGN)[baselineKey] ?? 0.5
  );
  const hasHalo = strokeWidth > 0 && halo[3] > 0;
  // Glyphs drawn at their size start on whole device pixels.
  const dpr = pixelRatio > 0 ? pixelRatio : 1;
  const rasterRatio = getRasterRatio(pixelRatio, scaleX, scaleY);
  const aligned =
    scaleX === scaleY && rasterRatio === dpr * scaleX && !rotation;
  // Half pixels keep the letter spacing even on low resolution screens.
  const steps = dpr < 2 ? 2 : 1;

  // Atlas cells include halo padding, so they are not the line height.
  // An explicit line-height is the CSS line box; the default `normal` is
  // the font's ink extent, without the empty lead some faces add.
  const lineWidths = [];
  const lineHeights = [];
  let maxLineWidth = 0;
  let totalHeight = 0;
  for (const line of lines) {
    let lineWidth = 0;
    let lineHeight = 0;
    for (const run of line) {
      lineWidth += measureAndCacheTextWidth(
        run.font,
        run.text,
        getWidthCache(run.font),
      );
      lineHeight = Math.max(lineHeight, measureWrappedLineHeight(run.font));
    }
    maxLineWidth = Math.max(maxLineWidth, lineWidth);
    lineWidths.push(lineWidth * scaleX);
    lineHeights.push(lineHeight * scaleY);
    totalHeight += lineHeight * scaleY;
  }

  const top = -totalHeight * baseline + offsetY;
  let lineTop = top;
  const blockWidth = maxLineWidth * scaleX;
  const blockLeft = -blockWidth * align + offsetX;
  const start = out.length;
  for (let i = 0; i < lines.length; ++i) {
    let x = blockLeft + (blockWidth - lineWidths[i]) * justify;
    // runs of a line share their middle, like Canvas 2D's `middle` baseline
    const lineCenter = lineTop + lineHeights[i] / 2;
    for (const run of lines[i]) {
      const alphabetic = lineCenter + measureTextBaseline(run.font) * scaleY;
      const segments = atlasSegments(run.text);
      for (let j = 0; j < segments.length; ++j) {
        let left = x;
        let shift = 0;
        if (aligned) {
          const texel = Math.round(x * dpr * steps) / steps;
          left = Math.floor(texel) / dpr;
          shift = texel - Math.floor(texel);
        }
        const glyph = atlas.getGlyph(
          run.font,
          segments[j],
          strokeWidth,
          rasterRatio,
          shift,
        );
        const cellTop = alphabetic - glyph.ascent * scaleY;
        out.push({
          x: anchor[0],
          y: anchor[1],
          // the cell starts `pad` before the advance origin
          offsetX: left - glyph.pad * scaleX,
          offsetY: aligned ? Math.round(cellTop * dpr) / dpr : cellTop,
          width: glyph.width * scaleX,
          height: glyph.height * scaleY,
          texX0: glyph.texX0,
          texY0: glyph.texY0,
          texX1: glyph.texX1,
          texY1: glyph.texY1,
          page: glyph.page,
          r: color[0],
          g: color[1],
          b: color[2],
          a: color[3],
          strokeR: halo[0],
          strokeG: halo[1],
          strokeB: halo[2],
          strokeA: halo[3],
          hasHalo,
          hitR: hitColor[0],
          hitG: hitColor[1],
          hitB: hitColor[2],
          hitA: hitColor[3],
          angle: rotation,
          rotateWithView,
        });
        x += measureAdvance(run.font, segments[j], segments[j + 1]) * scaleX;
      }
    }
    lineTop += lineHeights[i];
  }
  if (out.length === start) {
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = start; i < out.length; ++i) {
    const glyph = out[i];
    const right = glyph.offsetX + glyph.width;
    const bottom = glyph.offsetY + glyph.height;
    minX = Math.min(minX, glyph.offsetX, right);
    minY = Math.min(minY, glyph.offsetY, bottom);
    maxX = Math.max(maxX, glyph.offsetX, right);
    maxY = Math.max(maxY, glyph.offsetY, bottom);
  }
  // The padding is mirrored with the text.
  const [padLeft, padRight] =
    scaleX < 0 ? [padding[1], padding[3]] : [padding[3], padding[1]];
  const [padTop, padBottom] =
    scaleY < 0 ? [padding[2], padding[0]] : [padding[0], padding[2]];
  // The line boxes, without the halo: it may overlap other labels, as in the
  // Mapbox style spec. Canvas 2D declutters the whole label image instead.
  if (textStyle.getBackgroundFill() || textStyle.getBackgroundStroke()) {
    // the label image of Canvas 2D: the text box with the halo, 2 pixels wider
    const x0 = blockLeft - (strokeWidth / 2) * scaleX;
    const y0 = top - (strokeWidth / 2) * scaleY;
    const x1 = blockLeft + blockWidth + (strokeWidth / 2 + 2) * scaleX;
    const y1 = top + totalHeight + (strokeWidth / 2) * scaleY;
    const background = layoutBackground(textStyle, atlas, out[start], [
      Math.min(x0, x1) - padLeft,
      Math.min(y0, y1) - padTop,
      Math.max(x0, x1) + padRight,
      Math.max(y0, y1) + padBottom,
    ]);
    out.splice(start, 0, ...background);
  }
  /** @type {PointLayoutBox} */
  const box = {
    minX: minX - padLeft,
    minY: minY - padTop,
    maxX: maxX + padRight,
    maxY: maxY + padBottom,
    textBox: [blockLeft, top, blockLeft + blockWidth, top + totalHeight],
  };
  if (cacheable) {
    if (atlas.layouts.size >= MAX_POINT_LAYOUTS) {
      atlas.layouts.clear();
    }
    box.layout = {glyphs: out.slice(start), box};
    atlas.layouts.set(key, box.layout);
  }
  return box;
}

/**
 * Layout text along a linestring. Coordinates are already in pixels along the path helper.
 *
 * @param {Array<GlyphInstance>} out Instances.
 * @param {import("../../style/Text.js").default} textStyle Style.
 * @param {Array<number>} flatCoords Flat path in map units.
 * @param {number} resolution Resolution.
 * @param {import("../../webgpu/FontAtlas.js").default} atlas Atlas.
 * @param {Array<number>} hitColor Hit color.
 * @param {number} [pixelRatio] Device pixel ratio for glyph rasterization.
 * @return {{minX: number, minY: number, maxX: number, maxY: number}|null} Pixel AABB around the
 *     shared label anchor, or null.
 */
export function layoutLineLabel(
  out,
  textStyle,
  flatCoords,
  resolution,
  atlas,
  hitColor,
  pixelRatio = 1,
) {
  // rich text along lines is plain text in the label font, as in Canvas 2D
  const text = plainText(textStyle.getText() || '');
  if (!text) {
    return null;
  }
  const font = quantizeFont(textStyle.getFont() || '10px sans-serif');
  watchFont(font);
  const pixelCoords = new Array(flatCoords.length);
  for (let i = 0; i < flatCoords.length; i += 2) {
    pixelCoords[i] = flatCoords[i] / resolution;
    pixelCoords[i + 1] = -flatCoords[i + 1] / resolution;
  }
  const length = lineStringLength(pixelCoords, 0, pixelCoords.length, 2);
  const widthCache = getWidthCache(font);
  const [scaleX, scaleY] = textStyle.getScaleArray();
  const pathScale = Math.abs(scaleX);
  if (!pathScale || !scaleY) {
    return null;
  }
  const width = pathScale * measureAndCacheTextWidth(font, text, widthCache);
  const startM =
    (length - width) *
    (horizontalTextAlign(text, textStyle.getTextAlign() || 'center') ?? 0.5);
  const maxAngle = textStyle.getMaxAngle
    ? textStyle.getMaxAngle()
    : Math.PI / 4;
  const overflow = textStyle.getOverflow ? textStyle.getOverflow() : false;
  if (!overflow && width > length) {
    return null;
  }
  /**
   * @param {Array<number>} path Pixel path.
   * @param {number} start Distance along `path` where the text starts.
   * @return {Array<Array<*>>|null} Chunks reading along `path`.
   */
  const placeOnPath = (path, start) =>
    drawTextOnPath(
      path,
      0,
      path.length,
      2,
      text,
      start,
      maxAngle,
      pathScale,
      measureAndCacheTextWidth,
      font,
      widthCache,
      0,
      false,
    );
  const forward = placeOnPath(pixelCoords, startM);
  if (!forward) {
    return null;
  }
  // A tile's layout outlives view rotations, so a kept-upright label carries
  // both reading directions and the shader draws the one that reads left to
  // right on screen.
  const variants = [{parts: forward, uprightX: 0, uprightY: 0}];
  if (textStyle.getKeepUpright() ?? true) {
    const first = forward[0];
    const last = forward[forward.length - 1];
    const directionX =
      last[0] +
      Math.cos(last[3]) * last[2] -
      (first[0] - Math.cos(first[3]) * first[2]);
    const directionY =
      last[1] +
      Math.sin(last[3]) * last[2] -
      (first[1] - Math.sin(first[3]) * first[2]);
    const directionLength = Math.hypot(directionX, directionY);
    const reversedCoords = pixelCoords.slice();
    reverseCoordinates(reversedCoords, 0, reversedCoords.length, 2);
    // the same stretch of the line, read from its other end
    const reversed = directionLength
      ? placeOnPath(reversedCoords, length - width - startM)
      : null;
    if (reversed) {
      const uprightX = directionX / directionLength;
      const uprightY = directionY / directionLength;
      variants[0].uprightX = uprightX;
      variants[0].uprightY = uprightY;
      variants.push({
        parts: reversed,
        uprightX: -uprightX,
        uprightY: -uprightY,
      });
    }
  }
  const stroke = textStyle.getStroke();
  const strokeWidth = quantizeStrokeWidth(
    stroke ? (stroke.getWidth() ?? 1) : 0,
  );
  const color = fillColor(textStyle);
  const halo = strokeColor(textStyle);
  const hasHalo = strokeWidth > 0 && halo[3] > 0;
  const baselineKey = textStyle.getTextBaseline() || 'middle';
  const baseline = /** @type {number} */ (
    /** @type {any} */ (TEXT_ALIGN)[baselineKey] ?? 0.5
  );
  const baselineOffset =
    measureTextBaseline(font) + (0.5 - baseline) * measureTextHeight(font);
  const offsetY = textStyle.getOffsetY() || 0;
  // along each chunk's reading direction
  const offsetX = textStyle.getOffsetX() || 0;
  // All chunks share the label's middle as their map anchor and keep their
  // place along the path as a pixel offset. The label then stays in one piece
  // when the view resolution drifts from the layout resolution.
  const middle = interpolatePoint(pixelCoords, 0, pixelCoords.length, 2, 0.5);
  const anchorPixelX = middle[0];
  const anchorPixelY = middle[1];
  // Chunks depend on the path, so atlas cells for them would pile up with
  // every street name and bend. Unless the text needs shaping, it is drawn
  // from grapheme cells, as point labels are. Shaped text is rasterized once,
  // and the cell is cut where the chunks meet on the path, so joining forms
  // continue across chunks. Cuts fall between characters, except in text that
  // mixes reading directions.
  const shaped = needsShaping(text);
  const rasterRatio = getRasterRatio(pixelRatio, scaleX, scaleY);
  const whole = shaped
    ? atlas.getGlyph(font, text, strokeWidth, rasterRatio)
    : null;
  const startIndex = out.length;
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const {parts, uprightX, uprightY} of variants) {
    // Chunks come in path order, so their lengths add up to positions in
    // `whole`, from its left edge.
    let beforeWidth = 0;
    for (let p = 0; p < parts.length; ++p) {
      const entry = parts[p];
      const gx = /** @type {number} */ (entry[0]);
      const gy = /** @type {number} */ (entry[1]);
      // The path point is the center of this chunk's advance, not its left edge.
      const anchorX = /** @type {number} */ (entry[2]) / pathScale;
      const angle = /** @type {number} */ (entry[3]);
      const chunk = /** @type {string} */ (entry[4]);
      // The shader rotates the offset by `angle`, so unrotate the shift from
      // the shared anchor to this chunk's path point.
      const dx = gx - anchorPixelX;
      const dy = gy - anchorPixelY;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      /** @type {Array<{glyph: import("../../webgpu/FontAtlas.js").GlyphMetrics, left: number, width: number, texX0: number, texX1: number}>} */
      const cells = [];
      if (whole) {
        const beforeEnd = beforeWidth + 2 * anchorX;
        // Slices meet at the chunk boundary. Ink that crosses it is part of the
        // neighboring slice, so only the label's ends include the cell padding
        // for the halo.
        const first = p === 0;
        const last = p === parts.length - 1;
        const texX0 = first
          ? whole.texX0
          : whole.texX0 + (beforeWidth + whole.pad) * rasterRatio;
        const texX1 = last
          ? whole.texX1
          : whole.texX0 + (beforeEnd + whole.pad) * rasterRatio;
        cells.push({
          glyph: whole,
          left: -(beforeEnd - beforeWidth) / 2 - (first ? whole.pad : 0),
          width: (texX1 - texX0) / rasterRatio,
          texX0,
          texX1,
        });
        beforeWidth = beforeEnd;
      } else {
        // Advance origin of the next cell, relative to the chunk's path point.
        let left = -anchorX;
        const segments = atlasSegments(chunk);
        for (let j = 0; j < segments.length; ++j) {
          const glyph = atlas.getGlyph(
            font,
            segments[j],
            strokeWidth,
            rasterRatio,
          );
          cells.push({
            glyph,
            left: left - glyph.pad,
            width: glyph.width,
            texX0: glyph.texX0,
            texX1: glyph.texX1,
          });
          left += measureAdvance(font, segments[j], segments[j + 1]);
        }
      }
      for (const {glyph, left, width, texX0, texX1} of cells) {
        const instance = {
          x: anchorPixelX * resolution,
          y: -anchorPixelY * resolution,
          offsetX: c * dx + s * dy + left * scaleX + offsetX,
          offsetY:
            -s * dx +
            c * dy +
            (baselineOffset - glyph.ascent) * scaleY +
            offsetY,
          width: width * scaleX,
          height: glyph.height * scaleY,
          texX0,
          texY0: glyph.texY0,
          texX1,
          texY1: glyph.texY1,
          page: glyph.page,
          r: color[0],
          g: color[1],
          b: color[2],
          a: color[3],
          strokeR: halo[0],
          strokeG: halo[1],
          strokeB: halo[2],
          strokeA: halo[3],
          hasHalo,
          hitR: hitColor[0],
          hitG: hitColor[1],
          hitB: hitColor[2],
          hitA: hitColor[3],
          angle,
          rotateWithView: true,
          uprightX,
          uprightY,
        };
        out.push(instance);
        extendGlyphBounds(bounds, instance, 0, 0);
      }
    }
  }
  if (out.length === startIndex) {
    return null;
  }
  const padding = textStyle.getPadding() || [0, 0, 0, 0];
  return {
    minX: bounds[0] - padding[3],
    minY: bounds[1] - padding[0],
    maxX: bounds[2] + padding[1],
    maxY: bounds[3] + padding[2],
  };
}

/**
 * Pack glyph instances into a float array (without per-vertex corners).
 *
 * `originX` and `originY` are subtracted in float64 before the values are
 * stored. The instances themselves stay in map coordinates for declutter.
 * @param {Array<GlyphInstance>} instances Instances.
 * @param {Array<number>} [opacities] Per-instance fade in `[0, 1]`.
 * @param {number} [originX] Origin x subtracted from each anchor.
 * @param {number} [originY] Origin y subtracted from each anchor.
 * @return {Float32Array} Packed instances.
 */
export function packGlyphInstances(
  instances,
  opacities,
  originX = 0,
  originY = 0,
) {
  const data = new Float32Array(instances.length * GLYPH_INSTANCE_STRIDE);
  let o = 0;
  for (let i = 0; i < instances.length; ++i) {
    const inst = instances[i];
    const fade = opacities ? opacities[i] : 1;
    data[o++] = inst.x - originX;
    data[o++] = inst.y - originY;
    data[o++] = inst.offsetX;
    data[o++] = inst.offsetY;
    data[o++] = inst.width;
    data[o++] = inst.height;
    data[o++] = inst.texX0;
    data[o++] = inst.texY0;
    data[o++] = inst.texX1;
    data[o++] = inst.texY1;
    data[o++] = inst.r;
    data[o++] = inst.g;
    data[o++] = inst.b;
    data[o++] = inst.a * fade;
    data[o++] = inst.strokeR;
    data[o++] = inst.strokeG;
    data[o++] = inst.strokeB;
    data[o++] = inst.strokeA * fade;
    data[o++] = inst.hitR;
    data[o++] = inst.hitG;
    data[o++] = inst.hitB;
    data[o++] = inst.hitA;
    data[o++] = inst.angle;
    data[o++] = inst.rotateWithView ? 1 : 0;
    data[o++] = inst.uprightX || 0;
    data[o++] = inst.uprightY || 0;
  }
  return data;
}
