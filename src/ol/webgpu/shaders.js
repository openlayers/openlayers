/**
 * @module ol/webgpu/shaders
 */

const VECTOR_CLIP_UNIFORMS = `
  clipInfo: vec4<u32>,
  clipExtents: array<vec4<f32>, 64>,
  layerExtentV: vec4<f32>,
`;

// Maps framebuffer pixels to the layer extent's unit square.
const LAYER_EXTENT_FUNCTION = `
fn insideLayerExtent(position: vec2<f32>) -> bool {
  let p = vec3(position, 1.0);
  let u = dot(uniforms.layerExtentU.xyz, p);
  let v = dot(uniforms.layerExtentV.xyz, p);
  return u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0;
}
`;

const VECTOR_CLIP_FUNCTION = `
${LAYER_EXTENT_FUNCTION}
fn insideRenderExtents(position: vec2<f32>) -> bool {
  for (var i = 0u; i < uniforms.clipInfo.x; i = i + 1u) {
    let extent = uniforms.clipExtents[i];
    if (
      position.x >= extent.x &&
      position.y >= extent.y &&
      position.x <= extent.z &&
      position.y <= extent.w
    ) {
      return true;
    }
  }
  return uniforms.clipInfo.x == 0u;
}
`;

/**
 * Turns a feature's hit color into the value a hit pass writes.
 *
 * `mode` is the frame uniform `hitDetection`. A mode of 1 writes the color
 * unchanged, which carries a 24 bit feature reference. A mode of 2 or more
 * stands for a batch of features, such as one tile, whose references only need
 * 16 bits: the blue channel then holds the batch index, `mode - 2`, so a
 * reference does not have to be unique across batches.
 */
const HIT_OUTPUT_FUNCTION = `
fn hitOutput(hitColor: vec4<f32>, mode: f32) -> vec4<f32> {
  if (mode > 1.5) {
    return vec4(hitColor.r, hitColor.g, (mode - 2.0) / 255.0, 1.0);
  }
  return hitColor;
}
`;

/**
 * Coverage of the dash pattern at a distance along the line, in CSS pixels,
 * with an antialiased edge one pixel wide. The pattern repeats as Canvas
 * repeats it, shifted by the dash offset. Square and round caps extend each
 * dash by half the line width.
 */
const DASH_COVERAGE_FUNCTION = `
fn dashCoverage(style: Style, distancePx: f32, across: f32) -> f32 {
  // Derivatives have to be taken before any branch on the style.
  let aa = max(fwidth(distancePx), 0.0001);
  let count = u32(style.dashParams.z);
  let total = style.dashParams.y;
  if (count == 0u || total <= 0.0) {
    return 1.0;
  }
  let cap = style.dashParams.w;
  let extension = abs(cap);
  let shifted = distancePx + style.dashParams.x;
  let pos = shifted - total * floor(shifted / total);
  // Signed distance to the nearest dash, negative inside it. Caps of dashes
  // in the neighbouring repeats can reach into this one.
  var nearest = 1e20;
  var start = 0.0;
  for (var i = 0u; i < count; i = i + 1u) {
    let lengths = select(style.dashB, style.dashA, i < 4u);
    let len = lengths[i % 4u];
    if (i % 2u == 0u) {
      for (var k = -1.0; k <= 1.0; k = k + 1.0) {
        let p = pos - k * total;
        nearest = min(nearest, max(start - p, p - start - len));
      }
    }
    start = start + len;
  }
  var outside = nearest;
  if (cap < 0.0 && nearest > 0.0) {
    outside = length(vec2(nearest, across * extension));
  }
  return clamp(0.5 - (outside - extension) / aa, 0.0, 1.0);
}
`;

/**
 * Anti-aliasing for the long edges of a stroke. The ribbon is widened by
 * `EDGE_FADE` device pixels on each side, and coverage ramps from zero at the
 * widened edge to one a pixel further in, so the stroke keeps its width. A
 * hard edge would land on pixel centres only now and then where the stroke
 * runs at a slight angle, and a thin casing showing from under a wider line
 * would look dashed.
 */
const STROKE_EDGE_FUNCTIONS = `
const EDGE_FADE = 0.5;

fn edgeCoverage(across: f32, halfWidth: f32) -> f32 {
  return clamp((1.0 - abs(across)) * halfWidth, 0.0, 1.0);
}

// Coverage across a butt or square cap. end is 0 on the body. A square cap
// interpolates it to ±1 across the cap extension, so the 50% point is half a
// width past the endpoint. A butt cap interpolates it to ±2 across the half
// pixel added past the endpoint; that vertex is shared with the opaque body,
// so the fade sits outside the endpoint.
fn capCoverage(end: f32, halfWidth: f32) -> f32 {
  let cap = abs(end);
  if (cap < 0.01) {
    return 1.0;
  }
  let square = cap < 1.5;
  let t = select(cap * 0.5, cap, square);
  let span = select(EDGE_FADE, halfWidth, square);
  let fade = select(EDGE_FADE, 1.0, square);
  return clamp((1.0 - t) * span / fade, 0.0, 1.0);
}
`;

const FILL_DISPLACEMENT_FUNCTION = `
fn fillDisplacement(
  displacement: vec2<f32>,
  mapAnchor: f32,
) -> vec2<f32> {
  if (displacement.x == 0.0 && displacement.y == 0.0) {
    return displacement;
  }
  var px = displacement;
  if (mapAnchor > 0.5 && uniforms.viewRotation != 0.0) {
    let angle = -uniforms.viewRotation;
    let sine = sin(angle);
    let cosine = cos(angle);
    px = vec2(
      displacement.x * cosine - displacement.y * sine,
      displacement.x * sine + displacement.y * cosine
    );
  }
  return px;
}

fn displaceFill(
  clip: vec4<f32>,
  displacement: vec2<f32>,
) -> vec4<f32> {
  return vec4(
    clip.x + displacement.x / (uniforms.viewportSizePx.x * 0.5) * clip.w,
    clip.y - displacement.y / (uniforms.viewportSizePx.y * 0.5) * clip.w,
    clip.z,
    clip.w
  );
}

// Moves a fill vertex out by its fringe extrusion. One unit is one pixel, and
// a zero extrusion leaves the vertex where the polygon put it.
fn offsetFill(clip: vec4<f32>, extrusion: vec2<f32>) -> vec4<f32> {
  let len = length(extrusion);
  if (len < 1e-6) {
    return clip;
  }
  let clipExtrusion = uniforms.projectionMatrix * vec4(extrusion, 0.0, 0.0);
  let extrusionPx = clipExtrusion.xy * uniforms.viewportSizePx;
  let offset = extrusionPx / max(length(extrusionPx), 1e-12) * len;
  return vec4(
    clip.xy + offset / (uniforms.viewportSizePx * 0.5) * clip.w,
    clip.z,
    clip.w
  );
}
`;

/**
 * Samples a tile or image. Styles expect values that are not premultiplied.
 * Each texture layer holds four bands.
 */
const SAMPLE_TILE_FUNCTION = `
fn sampleTile(texCoord: vec2<f32>, layer: i32) -> vec4<f32> {
  let texel = textureSample(tileTexture, tileSampler, texCoord, layer);
  if (uniforms.validAlpha == 0.0) {
    return texel;
  }
  let alphaBand = select(3, i32(uniforms.nodataBand) - 1, uniforms.nodataBand > 0.0);
  let alphaLayer = alphaBand / 4;
  var alpha = texel[alphaBand % 4];
  if (alphaLayer > 0) {
    alpha = textureSample(tileTexture, tileSampler, texCoord, alphaLayer)[alphaBand % 4];
  }
  if (alpha == 0.0) {
    return texel;
  }
  var values = texel / (alpha / uniforms.validAlpha);
  if (layer == alphaLayer) {
    values[alphaBand % 4] = alpha;
  }
  return values;
}

// How much of the sample is covered by valid data.
fn dataCoverage(texCoord: vec2<f32>, values: vec4<f32>) -> f32 {
  if (uniforms.nodataBand == 0.0) {
    return 1.0;
  }
  let band = i32(uniforms.nodataBand) - 1;
  var coverage = values[band % 4];
  if (band > 3) {
    coverage = textureSample(tileTexture, tileSampler, texCoord, band / 4)[band % 4];
  }
  return min(coverage / max(uniforms.validAlpha, 1.0), 1.0);
}

// One band is gray, two are gray and alpha.
fn toColor(values: vec4<f32>) -> vec4<f32> {
  let gray = uniforms.bandCount == 1.0 || uniforms.bandCount == 2.0;
  let alpha = select(values.a, values.g, uniforms.bandCount == 2.0);
  return vec4(
    select(values.rgb, values.rrr, gray),
    select(alpha, 1.0, uniforms.nodataBand > 0.0)
  );
}
`;

export const TILE_SHADER = `
struct TileUniforms {
  tileTransform: mat4x4<f32>,
  renderExtent: vec4<f32>,
  depth: f32,
  transitionAlpha: f32,
  texturePixelWidth: f32,
  texturePixelHeight: f32,
  textureResolution: f32,
  globalAlpha: f32,
  validAlpha: f32,
  nodataBand: f32,
  bandCount: f32,
  resolution: f32,
  zoom: f32,
  time: f32,
}

@group(0) @binding(0) var<uniform> uniforms: TileUniforms;
@group(0) @binding(1) var tileSampler: sampler;
@group(0) @binding(2) var tileTexture: texture_2d_array<f32>;
${SAMPLE_TILE_FUNCTION}
struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) texCoord: vec2<f32>,
  @location(1) localMapCoord: vec2<f32>,
}

@vertex
fn vs_main(@location(0) texCoord: vec2<f32>) -> VertexOut {
  var out: VertexOut;
  out.texCoord = texCoord;
  out.localMapCoord = vec2(
    uniforms.texturePixelWidth * uniforms.textureResolution * texCoord.x,
    -uniforms.texturePixelHeight * uniforms.textureResolution * texCoord.y
  );
  out.position = uniforms.tileTransform * vec4(texCoord, uniforms.depth, 1.0);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    in.localMapCoord.x < uniforms.renderExtent[0] ||
    in.localMapCoord.y < uniforms.renderExtent[1] ||
    in.localMapCoord.x > uniforms.renderExtent[2] ||
    in.localMapCoord.y > uniforms.renderExtent[3]
  ) {
    discard;
  }
  var color = sampleTile(in.texCoord, 0);
  let coverage = dataCoverage(in.texCoord, color);
  color = toColor(color);
  // color pipeline
  let alpha = color.a * coverage * uniforms.transitionAlpha * uniforms.globalAlpha;
  return vec4(color.rgb * alpha, alpha);
}
`;

export const REPROJ_TILE_SHADER = `
struct ReprojUniforms {
  projectionMatrix: mat4x4<f32>,
  renderExtent: vec4<f32>,
  depth: f32,
  transitionAlpha: f32,
  globalAlpha: f32,
  texturePixelWidth: f32,
  texturePixelHeight: f32,
  textureResolution: f32,
  validAlpha: f32,
  nodataBand: f32,
  bandCount: f32,
  resolution: f32,
  zoom: f32,
  time: f32,
}

@group(0) @binding(0) var<uniform> uniforms: ReprojUniforms;
@group(0) @binding(1) var tileSampler: sampler;
@group(0) @binding(2) var tileTexture: texture_2d_array<f32>;
${SAMPLE_TILE_FUNCTION}
struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) texCoord: vec2<f32>,
  @location(1) worldPos: vec2<f32>,
}

@vertex
fn vs_main(@location(0) targetPos: vec2<f32>, @location(1) texCoord: vec2<f32>) -> VertexOut {
  var out: VertexOut;
  out.texCoord = texCoord;
  out.worldPos = targetPos;
  out.position = uniforms.projectionMatrix * vec4(targetPos, uniforms.depth, 1.0);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    in.worldPos.x < uniforms.renderExtent[0] ||
    in.worldPos.y < uniforms.renderExtent[1] ||
    in.worldPos.x > uniforms.renderExtent[2] ||
    in.worldPos.y > uniforms.renderExtent[3]
  ) {
    discard;
  }
  var color = sampleTile(in.texCoord, 0);
  let coverage = dataCoverage(in.texCoord, color);
  color = toColor(color);
  // color pipeline
  let alpha = color.a * coverage * uniforms.transitionAlpha * uniforms.globalAlpha;
  return vec4(color.rgb * alpha, alpha);
}
`;

export const VECTOR_FILL_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  viewRotation: f32,
  pixelRatio: f32,
  // Where fill patterns start, in framebuffer pixels.
  patternOrigin: vec2<f32>,
  ${VECTOR_CLIP_UNIFORMS}
}

struct Style {
  color: vec4<f32>,
  hitColor: vec4<f32>,
  // A fill has no dashes, so dashA holds its pattern's atlas rectangle in
  // texels instead, with a zero width when there is none, and dashB.x holds
  // the pattern's scale.
  dashA: vec4<f32>,
  dashB: vec4<f32>,
  // Dash offset, pattern length, dash count, padding; all lengths in CSS pixels.
  dashParams: vec4<f32>,
}

// Positions arrive in the batch's local grid; projectionMatrix maps that grid
// straight to clip space.
@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
@group(0) @binding(1) var<storage, read> styles: array<Style>;
@group(0) @binding(2) var patternTexture: texture_2d<f32>;

${VECTOR_CLIP_FUNCTION}
${FILL_DISPLACEMENT_FUNCTION}

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) @interpolate(flat) pattern: vec4<f32>,
  @location(3) @interpolate(flat) patternScale: f32,
  @location(4) localPosition: vec2<f32>,
  @location(5) @interpolate(flat) displacement: vec2<f32>,
  @location(6) coverage: f32,
}

@vertex
fn vs_main(
  @location(0) position: vec2<i32>,
  @location(1) styleIndex: u32,
  @location(2) fringe: vec3<f32>,
) -> VertexOut {
  return fillVertex(position, styleIndex, fringe);
}

// For batches without fringes, which leave out the fringe buffer.
@vertex
fn vs_unfringed(
  @location(0) position: vec2<i32>,
  @location(1) styleIndex: u32,
) -> VertexOut {
  return fillVertex(position, styleIndex, vec3(0.0, 0.0, 1.0));
}

fn fillVertex(
  position: vec2<i32>,
  styleIndex: u32,
  fringe: vec3<f32>,
) -> VertexOut {
  var out: VertexOut;
  let style = styles[styleIndex];
  let clip =
    uniforms.projectionMatrix * vec4(vec2<f32>(position), 0.0, 1.0);
  out.displacement = fillDisplacement(
    style.dashParams.xy,
    style.dashParams.z
  );
  out.position = displaceFill(offsetFill(clip, fringe.xy), out.displacement);
  out.coverage = fringe.z;
  out.color = style.color;
  out.hitColor = style.hitColor;
  out.pattern = style.dashA;
  out.patternScale = style.dashB.x;
  out.localPosition = vec2<f32>(position);
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    !insideRenderExtents(in.localPosition) ||
    !insideLayerExtent(in.position.xy)
  ) {
    discard;
  }
  if (uniforms.hitDetection > 0.5) {
    if (in.coverage < 0.5) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = vec4(in.color.rgb * in.color.a, in.color.a);
  if (in.pattern.z > 0.0) {
    // Repeat the pattern at CSS pixel size times its scale, as Canvas does.
    let px =
      (in.position.xy - in.displacement - uniforms.patternOrigin) /
      uniforms.pixelRatio;
    let texel = in.pattern.xy +
      floor(fract(px / (in.pattern.zw * in.patternScale)) * in.pattern.zw);
    color = textureLoad(patternTexture, vec2<i32>(texel), 0);
  }
  return color * uniforms.globalAlpha * in.coverage;
}
`;

/**
 * Warps geometry from a source projection into the view projection by
 * interpolating a coarse grid of proj4 samples, so no proj4 call happens per
 * vertex. Runs once per batch per projection, not once per frame.
 */
export const VECTOR_WARP_SHADER = `
struct WarpUniforms {
  cells: u32,
  vertexCount: u32,
  strokeMode: u32,
  // Floats per attribute vertex. Stroke vertices carry the cap end as a fifth
  // float; a fill fringe uses three.
  attributeStride: u32,
  cellSize: f32,
  maxEdge: f32,
  // Source map units spanned by one cell on each axis. The local grid is
  // normalized per axis, so these differ whenever the batch is not square.
  unitsPerCell: vec2<f32>,
}

@group(0) @binding(0) var<uniform> warp: WarpUniforms;
@group(0) @binding(1) var<storage, read> nodes: array<vec4<f32>>;
// Two int16 grid coordinates packed into each u32, as uploaded for drawing.
@group(0) @binding(2) var<storage, read> localPositions: array<u32>;
@group(0) @binding(3) var<storage, read_write> outPositions: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> inAttributes: array<f32>;
@group(0) @binding(5) var<storage, read_write> outAttributes: array<f32>;

fn nodeAt(ix: u32, iy: u32) -> vec4<f32> {
  let stride = warp.cells + 1u;
  return nodes[iy * stride + ix];
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let index = id.x;
  if (index >= warp.vertexCount) {
    return;
  }

  let packed = localPositions[index];
  let localX = f32(i32(packed << 16u) >> 16u);
  let localY = f32(i32(packed) >> 16u);

  let maxCell = f32(warp.cells);
  let gx = clamp(localX / warp.cellSize, 0.0, maxCell - 0.0001);
  let gy = clamp(localY / warp.cellSize, 0.0, maxCell - 0.0001);
  let ix = u32(floor(gx));
  let iy = u32(floor(gy));
  let fx = gx - f32(ix);
  let fy = gy - f32(iy);

  let n00 = nodeAt(ix, iy);
  let n10 = nodeAt(ix + 1u, iy);
  let n01 = nodeAt(ix, iy + 1u);
  let n11 = nodeAt(ix + 1u, iy + 1u);

  // A cell is unusable when a corner failed to project, or when it stretches
  // across a projection cut such as the antimeridian.
  var ok = n00.z * n10.z * n01.z * n11.z > 0.5;
  if (ok && warp.maxEdge > 0.0) {
    let spread = max(
      max(distance(n00.xy, n10.xy), distance(n01.xy, n11.xy)),
      max(distance(n00.xy, n01.xy), distance(n10.xy, n11.xy))
    );
    ok = spread <= warp.maxEdge;
  }

  let bottom = mix(n00.xy, n10.xy, fx);
  let top = mix(n01.xy, n11.xy, fx);
  let projected = mix(bottom, top, fy);
  outPositions[index] = vec4(projected, select(0.0, 1.0, ok), 0.0);

  if (warp.strokeMode == 1u) {
    // Rotate the normal by the local Jacobian so the stroke stays
    // perpendicular to the warped line. Normals arrive in source map units, so
    // the derivatives have to be per source unit as well, not per grid step.
    let dx = (mix(n10.xy, n11.xy, fy) - mix(n00.xy, n01.xy, fy)) / warp.unitsPerCell.x;
    let dy = (top - bottom) / warp.unitsPerCell.y;
    let stride = warp.attributeStride;
    let base = index * stride;
    let extrusion = vec2(inAttributes[base], inAttributes[base + 1u]);
    let warped = dx * extrusion.x + dy * extrusion.y;
    let scale = max(length(warped), 1e-12);
    let extrusionLength = length(extrusion);
    outAttributes[base] = warped.x / scale * extrusionLength;
    outAttributes[base + 1u] = warped.y / scale * extrusionLength;
    for (var component = 2u; component < stride; component = component + 1u) {
      outAttributes[base + component] = inAttributes[base + component];
    }
  }
}
`;

export const VECTOR_FILL_WARPED_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  viewRotation: f32,
  pixelRatio: f32,
  // Where fill patterns start, in framebuffer pixels.
  patternOrigin: vec2<f32>,
  ${VECTOR_CLIP_UNIFORMS}
}

struct Style {
  color: vec4<f32>,
  hitColor: vec4<f32>,
  // A fill has no dashes, so dashA holds its pattern's atlas rectangle in
  // texels instead, with a zero width when there is none, and dashB.x holds
  // the pattern's scale.
  dashA: vec4<f32>,
  dashB: vec4<f32>,
  // Dash offset, pattern length, dash count, padding; all lengths in CSS pixels.
  dashParams: vec4<f32>,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
@group(0) @binding(1) var<storage, read> styles: array<Style>;
@group(0) @binding(2) var patternTexture: texture_2d<f32>;

${VECTOR_CLIP_FUNCTION}
${FILL_DISPLACEMENT_FUNCTION}

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) @interpolate(flat) pattern: vec4<f32>,
  @location(3) @interpolate(flat) patternScale: f32,
  @location(4) localPosition: vec2<f32>,
  @location(5) @interpolate(flat) displacement: vec2<f32>,
  @location(6) coverage: f32,
}

@vertex
fn vs_main(
  @location(0) warped: vec3<f32>,
  @location(1) styleIndex: u32,
  @location(2) fringe: vec3<f32>,
) -> VertexOut {
  return fillVertex(warped, styleIndex, fringe);
}

// For batches without fringes, which leave out the fringe buffer.
@vertex
fn vs_unfringed(
  @location(0) warped: vec3<f32>,
  @location(1) styleIndex: u32,
) -> VertexOut {
  return fillVertex(warped, styleIndex, vec3(0.0, 0.0, 1.0));
}

fn fillVertex(
  warped: vec3<f32>,
  styleIndex: u32,
  fringe: vec3<f32>,
) -> VertexOut {
  var out: VertexOut;
  if (warped.z < 0.5) {
    // Behind the near plane, so the whole triangle is clipped away.
    out.position = vec4(0.0, 0.0, 2.0, 1.0);
    out.color = vec4(0.0);
    out.hitColor = vec4(0.0);
    out.localPosition = vec2(0.0);
    out.displacement = vec2(0.0);
    out.coverage = 0.0;
    return out;
  }
  let style = styles[styleIndex];
  let clip = uniforms.projectionMatrix * vec4(warped.xy, 0.0, 1.0);
  out.displacement = fillDisplacement(
    style.dashParams.xy,
    style.dashParams.z
  );
  out.position = displaceFill(offsetFill(clip, fringe.xy), out.displacement);
  out.coverage = fringe.z;
  out.color = style.color;
  out.hitColor = style.hitColor;
  out.pattern = style.dashA;
  out.patternScale = style.dashB.x;
  out.localPosition = warped.xy;
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    !insideRenderExtents(in.localPosition) ||
    !insideLayerExtent(in.position.xy)
  ) {
    discard;
  }
  if (uniforms.hitDetection > 0.5) {
    if (in.coverage < 0.5) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = vec4(in.color.rgb * in.color.a, in.color.a);
  if (in.pattern.z > 0.0) {
    // Repeat the pattern at CSS pixel size times its scale, as Canvas does.
    let px =
      (in.position.xy - in.displacement - uniforms.patternOrigin) /
      uniforms.pixelRatio;
    let texel = in.pattern.xy +
      floor(fract(px / (in.pattern.zw * in.patternScale)) * in.pattern.zw);
    color = textureLoad(patternTexture, vec2<i32>(texel), 0);
  }
  return color * uniforms.globalAlpha * in.coverage;
}
`;

export const VECTOR_STROKE_WARPED_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  viewRotation: f32,
  pixelRatio: f32,
  patternOrigin: vec2<f32>,
  ${VECTOR_CLIP_UNIFORMS}
}

struct Style {
  color: vec4<f32>,
  hitColor: vec4<f32>,
  dashA: vec4<f32>,
  dashB: vec4<f32>,
  // Dash offset, pattern length, dash count, dash cap; all lengths in CSS pixels.
  dashParams: vec4<f32>,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
@group(0) @binding(1) var<storage, read> styles: array<Style>;

${VECTOR_CLIP_FUNCTION}

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) distance: f32,
  @location(3) @interpolate(flat) styleIndex: u32,
  @location(4) localPosition: vec2<f32>,
  // Position across the line, from -1 on the right to 1 on the left edge.
  @location(5) across: f32,
  // Half the width in device pixels, including the edge fade.
  @location(6) @interpolate(flat) halfWidth: f32,
  // 0 on the body, ±1 at a square cap's outer edge, ±2 at a butt's.
  @location(7) end: f32,
}

${STROKE_EDGE_FUNCTIONS}

${DASH_COVERAGE_FUNCTION}

// A vector along map directions, turned like the view, keeping its length in
// pixels.
fn screenDirection(vector: vec2<f32>) -> vec2<f32> {
  let length2 = dot(vector, vector);
  if (length2 == 0.0) {
    return vector;
  }
  let clip = uniforms.projectionMatrix * vec4(vector, 0.0, 0.0);
  let px = clip.xy * uniforms.viewportSizePx;
  return px / max(length(px), 1e-12) * sqrt(length2);
}
// Coverage for a stroke of the given width in device pixels.
//
// A ribbon thinner than a pixel lands only on the pixel centres it happens to
// cross, so a hairline draws as a dotted line. Those strokes are widened to a
// whole pixel and the width they lost is taken back out of the alpha, which is
// the coverage a rasteriser with subpixel precision would have given them.
fn hairlineFade(width: f32) -> f32 {
  return clamp(width, 0.0, 1.0);
}

@vertex
fn vs_main(
  @location(0) warped: vec3<f32>,
  @location(1) normalWidth: vec4<f32>,
  @location(2) styleIndex: u32,
  @location(3) endAttr: f32,
) -> VertexOut {
  return strokeVertex(warped, normalWidth, styleIndex, endAttr, vec3(0.0));
}

@vertex
fn vs_offset(
  @location(0) warped: vec3<f32>,
  @location(1) normalWidth: vec4<f32>,
  @location(2) styleIndex: u32,
  @location(3) endAttr: f32,
  @location(4) lineOffset: vec3<f32>,
) -> VertexOut {
  return strokeVertex(warped, normalWidth, styleIndex, endAttr, lineOffset);
}

fn strokeVertex(
  warped: vec3<f32>,
  normalWidth: vec4<f32>,
  styleIndex: u32,
  endAttr: f32,
  lineOffset: vec3<f32>,
) -> VertexOut {
  var out: VertexOut;
  if (warped.z < 0.5) {
    out.position = vec4(0.0, 0.0, 2.0, 1.0);
    out.color = vec4(0.0);
    out.hitColor = vec4(0.0);
    out.distance = 0.0;
    out.styleIndex = styleIndex;
    out.localPosition = vec2(0.0);
    out.across = 0.0;
    out.halfWidth = 0.0;
    out.end = 0.0;
    return out;
  }
  var clip = uniforms.projectionMatrix * vec4(warped.xy, 0.0, 1.0);
  let width = max(abs(normalWidth.z), 1.0);
  // The centerline is rotated by projectionMatrix, so its extrusion must be
  // rotated as well. Its direction is normalized in pixel space while its
  // magnitude, which carries miter and cap extension, is preserved.
  let clipExtrusion = uniforms.projectionMatrix * vec4(normalWidth.xy, 0.0, 0.0);
  let extrusionPx = clipExtrusion.xy * uniforms.viewportSizePx;
  let screenExtrusion =
    extrusionPx / max(length(extrusionPx), 1e-12) *
    length(normalWidth.xy);
  let halfWidth = width * 0.5 + EDGE_FADE;
  var offset = screenExtrusion * halfWidth;
  // A butt cap's outer vertices carry the side normal and an end of ±2. Push
  // both sides the same way along the line, half a pixel past the endpoint.
  // Square caps are already extended by the extrusion.
  if (abs(endAttr) > 1.5) {
    let tangent =
      vec2(screenExtrusion.y, -screenExtrusion.x) * sign(normalWidth.z);
    let tangentLen = length(tangent);
    if (tangentLen > 1e-6) {
      offset += tangent / tangentLen * EDGE_FADE * sign(endAttr);
    }
  }
  offset += screenDirection(lineOffset.xy);
  clip = vec4(
    clip.xy + offset / (uniforms.viewportSizePx * 0.5) * clip.w,
    clip.z,
    clip.w
  );
  out.position = clip;
  let style = styles[styleIndex];
  out.color = vec4(
    style.color.rgb,
    style.color.a * hairlineFade(abs(normalWidth.z))
  );
  out.across = sign(normalWidth.z) * min(length(normalWidth.xy), 1.0);
  out.halfWidth = halfWidth;
  out.end = endAttr;
  out.hitColor = style.hitColor;
  // Dashes follow the offset line, which is longer or shorter at joins.
  out.distance = normalWidth.w + lineOffset.z / uniforms.pixelsPerUnit;
  out.styleIndex = styleIndex;
  out.localPosition = warped.xy;
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    !insideRenderExtents(in.localPosition) ||
    !insideLayerExtent(in.position.xy)
  ) {
    discard;
  }
  let dash = dashCoverage(
    styles[in.styleIndex],
    in.distance * uniforms.pixelsPerUnit,
    in.across
  );
  if (dash <= 0.0) {
    discard;
  }
  let edge = edgeCoverage(in.across, in.halfWidth);
  let cap = capCoverage(in.end, in.halfWidth);
  if (uniforms.hitDetection > 0.5) {
    if (edge < 0.5 || cap < 0.5) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = in.color;
  color.a = color.a * uniforms.globalAlpha * dash * edge * cap;
  return vec4(color.rgb * color.a, color.a);
}
`;

export const VECTOR_STROKE_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  viewRotation: f32,
  pixelRatio: f32,
  patternOrigin: vec2<f32>,
  ${VECTOR_CLIP_UNIFORMS}
}

struct Style {
  color: vec4<f32>,
  hitColor: vec4<f32>,
  dashA: vec4<f32>,
  dashB: vec4<f32>,
  // Dash offset, pattern length, dash count, dash cap; all lengths in CSS pixels.
  dashParams: vec4<f32>,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
@group(0) @binding(1) var<storage, read> styles: array<Style>;

${VECTOR_CLIP_FUNCTION}

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) distance: f32,
  @location(3) @interpolate(flat) styleIndex: u32,
  @location(4) localPosition: vec2<f32>,
  // Position across the line, from -1 on the right to 1 on the left edge.
  @location(5) across: f32,
  // Half the width in device pixels, including the edge fade.
  @location(6) @interpolate(flat) halfWidth: f32,
  // 0 on the body, ±1 at a square cap's outer edge, ±2 at a butt's.
  @location(7) end: f32,
}

${STROKE_EDGE_FUNCTIONS}

${DASH_COVERAGE_FUNCTION}

// A vector along map directions, turned like the view, keeping its length in
// pixels.
fn screenDirection(vector: vec2<f32>) -> vec2<f32> {
  let length2 = dot(vector, vector);
  if (length2 == 0.0) {
    return vector;
  }
  let clip = uniforms.projectionMatrix * vec4(vector, 0.0, 0.0);
  let px = clip.xy * uniforms.viewportSizePx;
  return px / max(length(px), 1e-12) * sqrt(length2);
}
// Coverage for a stroke of the given width in device pixels.
//
// A ribbon thinner than a pixel lands only on the pixel centres it happens to
// cross, so a hairline draws as a dotted line. Those strokes are widened to a
// whole pixel and the width they lost is taken back out of the alpha, which is
// the coverage a rasteriser with subpixel precision would have given them.
fn hairlineFade(width: f32) -> f32 {
  return clamp(width, 0.0, 1.0);
}

@vertex
fn vs_main(
  @location(0) position: vec2<i32>,
  @location(1) normalWidth: vec4<f32>,
  @location(2) styleIndex: u32,
  @location(3) endAttr: f32,
) -> VertexOut {
  return strokeVertex(position, normalWidth, styleIndex, endAttr, vec3(0.0));
}

@vertex
fn vs_offset(
  @location(0) position: vec2<i32>,
  @location(1) normalWidth: vec4<f32>,
  @location(2) styleIndex: u32,
  @location(3) endAttr: f32,
  @location(4) lineOffset: vec3<f32>,
) -> VertexOut {
  return strokeVertex(position, normalWidth, styleIndex, endAttr, lineOffset);
}

fn strokeVertex(
  position: vec2<i32>,
  normalWidth: vec4<f32>,
  styleIndex: u32,
  endAttr: f32,
  lineOffset: vec3<f32>,
) -> VertexOut {
  var out: VertexOut;
  var clip = uniforms.projectionMatrix * vec4(vec2<f32>(position), 0.0, 1.0);
  let width = max(abs(normalWidth.z), 1.0);
  // The centerline is rotated by projectionMatrix, so its extrusion must be
  // rotated as well. Its direction is normalized in pixel space while its
  // magnitude, which carries miter and cap extension, is preserved.
  let clipExtrusion = uniforms.projectionMatrix * vec4(normalWidth.xy, 0.0, 0.0);
  let extrusionPx = clipExtrusion.xy * uniforms.viewportSizePx;
  let screenExtrusion =
    extrusionPx / max(length(extrusionPx), 1e-12) *
    length(normalWidth.xy);
  let halfWidth = width * 0.5 + EDGE_FADE;
  var offset = screenExtrusion * halfWidth;
  // A butt cap's outer vertices carry the side normal and an end of ±2. Push
  // both sides the same way along the line, half a pixel past the endpoint.
  // Square caps are already extended by the extrusion.
  if (abs(endAttr) > 1.5) {
    let tangent =
      vec2(screenExtrusion.y, -screenExtrusion.x) * sign(normalWidth.z);
    let tangentLen = length(tangent);
    if (tangentLen > 1e-6) {
      offset += tangent / tangentLen * EDGE_FADE * sign(endAttr);
    }
  }
  offset += screenDirection(lineOffset.xy);
  clip = vec4(
    clip.xy + offset / (uniforms.viewportSizePx * 0.5) * clip.w,
    clip.z,
    clip.w
  );
  out.position = clip;
  let style = styles[styleIndex];
  out.color = vec4(
    style.color.rgb,
    style.color.a * hairlineFade(abs(normalWidth.z))
  );
  out.across = sign(normalWidth.z) * min(length(normalWidth.xy), 1.0);
  out.halfWidth = halfWidth;
  out.end = endAttr;
  out.hitColor = style.hitColor;
  // Dashes follow the offset line, which is longer or shorter at joins.
  out.distance = normalWidth.w + lineOffset.z / uniforms.pixelsPerUnit;
  out.styleIndex = styleIndex;
  out.localPosition = vec2<f32>(position);
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  if (
    !insideRenderExtents(in.localPosition) ||
    !insideLayerExtent(in.position.xy)
  ) {
    discard;
  }
  let dash = dashCoverage(
    styles[in.styleIndex],
    in.distance * uniforms.pixelsPerUnit,
    in.across
  );
  if (dash <= 0.0) {
    discard;
  }
  let edge = edgeCoverage(in.across, in.halfWidth);
  let cap = capCoverage(in.end, in.halfWidth);
  if (uniforms.hitDetection > 0.5) {
    if (edge < 0.5 || cap < 0.5) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = in.color;
  color.a = color.a * uniforms.globalAlpha * dash * edge * cap;
  return vec4(color.rgb * color.a, color.a);
}
`;

export const SYMBOL_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  layerExtentV: vec4<f32>,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
${LAYER_EXTENT_FUNCTION}

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) fillColor: vec4<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) localPx: vec2<f32>,
  @location(3) strokeColor: vec4<f32>,
  @location(4) @interpolate(flat) strokeRadius: vec2<f32>,
  @location(5) @interpolate(flat) opacity: f32,
}

// A circle: the fill covers the disc inside the stroke, and the stroke is
// centred on the radius, as Canvas draws an ol/style/Circle.
@vertex
fn vs_main(
  @location(0) position: vec2<f32>,
  @location(1) offsetPx: vec2<f32>,
  @location(2) sizePx: vec2<f32>,
  @location(3) fillColor: vec4<f32>,
  @location(4) hitColor: vec4<f32>,
  @location(5) corner: vec2<f32>,
  @location(6) opacityTransition: vec3<f32>,
  @location(7) strokeColor: vec4<f32>,
  @location(8) strokeRadius: vec2<f32>,
) -> VertexOut {
  var out: VertexOut;
  let fadeProgress = clamp(
    (uniforms.time - opacityTransition.z) / max(uniforms.fadeDuration, 0.0001),
    0.0,
    1.0
  );
  let opacity = mix(opacityTransition.x, opacityTransition.y, fadeProgress);
  if (opacity <= 0.0) {
    // Decluttered away this frame: collapse the quad instead of re-uploading
    // the instance buffer without it.
    out.position = vec4(0.0, 0.0, 2.0, 1.0);
    out.fillColor = vec4(0.0);
    out.hitColor = vec4(0.0);
    out.localPx = vec2(0.0);
    out.strokeColor = vec4(0.0);
    out.strokeRadius = vec2(0.0);
    out.opacity = 0.0;
    return out;
  }
  var clip = uniforms.projectionMatrix * vec4(position, 0.0, 1.0);
  // One pixel of room on each side for the antialiased edge.
  let quadPx = sizePx + vec2(2.0, 2.0);
  let localPx = (corner - vec2(0.5, 0.5)) * quadPx;
  let px = offsetPx + localPx;
  // CSS pixels are Y-down; clip space is Y-up.
  clip = vec4(
    clip.x + px.x / (uniforms.viewportSizePx.x * 0.5) * clip.w,
    clip.y - px.y / (uniforms.viewportSizePx.y * 0.5) * clip.w,
    clip.z,
    clip.w
  );
  out.position = clip;
  out.fillColor = fillColor;
  out.hitColor = hitColor;
  // Measured along x, so different scales give an oval.
  out.localPx = localPx * vec2(1.0, sizePx.x / sizePx.y);
  out.strokeColor = strokeColor;
  out.strokeRadius = strokeRadius;
  out.opacity = opacity;
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let dist = length(in.localPx);
  let aa = max(fwidth(dist), 0.0001);
  let halfStroke = in.strokeRadius.x * 0.5;
  let outer = in.strokeRadius.y + halfStroke;
  let coverage = clamp((outer - dist) / aa + 0.5, 0.0, 1.0);
  if (coverage <= 0.0) {
    discard;
  }
  if (!insideLayerExtent(in.position.xy)) {
    discard;
  }
  if (uniforms.hitDetection > 0.5) {
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  let fill = vec4(in.fillColor.rgb * in.fillColor.a, in.fillColor.a);
  var color = fill;
  if (halfStroke > 0.0) {
    let inner = in.strokeRadius.y - halfStroke;
    let fillCoverage = clamp((inner - dist) / aa + 0.5, 0.0, 1.0);
    let stroke = vec4(in.strokeColor.rgb * in.strokeColor.a, in.strokeColor.a);
    color = mix(stroke, fill, fillCoverage);
  }
  color = color * (coverage * in.opacity * uniforms.globalAlpha);
  if (color.a <= 0.0) {
    discard;
  }
  return color;
}
`;

export const ICON_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  pixelsPerUnit: f32,
  viewRotation: f32,
  layerExtentV: vec4<f32>,
  // Device pixel ratio while icons snap to device pixels, otherwise 0.
  snapPixelRatio: f32,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
${LAYER_EXTENT_FUNCTION}
@group(0) @binding(1) var atlasSampler: sampler;
@group(0) @binding(2) var atlasTexture: texture_2d<f32>;

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) texCoord: vec2<f32>,
  @location(1) hitColor: vec4<f32>,
  @location(2) @interpolate(flat) opacity: f32,
}

@vertex
fn vs_main(
  @location(0) position: vec2<f32>,
  @location(1) offsetPx: vec2<f32>,
  @location(2) sizePx: vec2<f32>,
  @location(3) atlasPx: vec4<f32>,
  @location(4) hitColor: vec4<f32>,
  @location(5) styleOpacity: f32,
  @location(6) angle: f32,
  @location(7) rotateWithView: f32,
  @location(8) corner: vec2<f32>,
  @location(9) opacityTransition: vec3<f32>,
) -> VertexOut {
  var out: VertexOut;
  let fadeProgress = clamp(
    (uniforms.time - opacityTransition.z) / max(uniforms.fadeDuration, 0.0001),
    0.0,
    1.0
  );
  let opacity = mix(opacityTransition.x, opacityTransition.y, fadeProgress);
  if (opacity <= 0.0 || styleOpacity <= 0.0) {
    out.position = vec4(0.0, 0.0, 2.0, 1.0);
    out.texCoord = vec2(0.0);
    out.hitColor = vec4(0.0);
    out.opacity = 0.0;
    return out;
  }
  var clip = uniforms.projectionMatrix * vec4(position, 0.0, 1.0);
  var local = corner * sizePx + offsetPx;
  let rotation = angle + rotateWithView * uniforms.viewRotation;
  if (uniforms.snapPixelRatio > 0.0) {
    let anchorPx = vec2(1.0 + clip.x, 1.0 - clip.y) * uniforms.viewportSizePx * 0.5;
    let start = (anchorPx + offsetPx) * uniforms.snapPixelRatio;
    local += (floor(start + 0.5) - start) / uniforms.snapPixelRatio;
  }
  let c = cos(rotation);
  let s = sin(rotation);
  let rotated = vec2(c * local.x - s * local.y, s * local.x + c * local.y);
  clip = vec4(
    clip.x + rotated.x / (uniforms.viewportSizePx.x * 0.5) * clip.w,
    clip.y - rotated.y / (uniforms.viewportSizePx.y * 0.5) * clip.w,
    clip.z,
    clip.w
  );
  out.position = clip;
  out.texCoord = mix(atlasPx.xy, atlasPx.zw, corner);
  out.hitColor = hitColor;
  out.opacity = opacity * styleOpacity;
  return out;
}

${HIT_OUTPUT_FUNCTION}
@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let atlasSize = vec2<f32>(textureDimensions(atlasTexture));
  let sample = textureSample(
    atlasTexture,
    atlasSampler,
    in.texCoord / atlasSize
  );
  if (sample.a < 0.01) {
    discard;
  }
  if (!insideLayerExtent(in.position.xy)) {
    discard;
  }
  if (uniforms.hitDetection > 0.5) {
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  let color = sample * in.opacity * uniforms.globalAlpha;
  if (color.a < 0.01) {
    discard;
  }
  return color;
}
`;

export const GLYPH_SHADER = `
struct FrameUniforms {
  projectionMatrix: mat4x4<f32>,
  layerExtentU: vec4<f32>,
  viewportSizePx: vec2<f32>,
  globalAlpha: f32,
  hitDetection: f32,
  time: f32,
  fadeDuration: f32,
  // CSS pixels per map unit, for measuring dashes along a line.
  pixelsPerUnit: f32,
  viewRotation: f32,
  layerExtentV: vec4<f32>,
  // Device pixel ratio while labels snap to device pixels, otherwise 0.
  snapPixelRatio: f32,
}

@group(0) @binding(0) var<uniform> uniforms: FrameUniforms;
${LAYER_EXTENT_FUNCTION}
${HIT_OUTPUT_FUNCTION}
@group(0) @binding(1) var atlasSampler: sampler;
@group(0) @binding(2) var atlasTexture: texture_2d<f32>;

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) fillColor: vec4<f32>,
  @location(1) strokeColor: vec4<f32>,
  @location(2) hitColor: vec4<f32>,
  @location(3) texCoord: vec2<f32>,
}

@vertex
fn vs_main(
  @location(0) position: vec2<f32>,
  @location(1) offsetPx: vec2<f32>,
  @location(2) sizePx: vec2<f32>,
  @location(3) atlasPx: vec4<f32>,
  @location(4) fillColor: vec4<f32>,
  @location(5) strokeColor: vec4<f32>,
  @location(6) hitColor: vec4<f32>,
  @location(7) angle: f32,
  @location(8) corner: vec2<f32>,
  @location(9) opacityTransition: vec3<f32>,
  @location(10) rotateWithView: f32,
  @location(11) upright: vec2<f32>,
) -> VertexOut {
  var out: VertexOut;
  let fadeProgress = clamp(
    (uniforms.time - opacityTransition.z) / max(uniforms.fadeDuration, 0.0001),
    0.0,
    1.0
  );
  let opacity = mix(opacityTransition.x, opacityTransition.y, fadeProgress);
  let viewC = cos(uniforms.viewRotation);
  let viewS = sin(uniforms.viewRotation);
  // Same rule as isGlyphDrawn(): of a kept-upright line label's two reading
  // directions, only the one reading left to right on screen is drawn.
  let readingX = viewC * upright.x - viewS * upright.y;
  let readingY = viewS * upright.x + viewC * upright.y;
  let upsideDown = (upright.x != 0.0 || upright.y != 0.0) &&
    (readingX < 0.0 || (readingX == 0.0 && readingY < 0.0));
  if (opacity <= 0.0 || upsideDown) {
    // Decluttered away this frame: collapse the quad instead of re-uploading
    // the instance buffer without it.
    out.position = vec4(0.0, 0.0, 2.0, 1.0);
    out.fillColor = vec4(0.0);
    out.strokeColor = vec4(0.0);
    out.hitColor = vec4(0.0);
    out.texCoord = vec2(0.0);
    return out;
  }
  var clip = uniforms.projectionMatrix * vec4(position, 0.0, 1.0);
  var local = corner * sizePx + offsetPx;
  let rotation = angle + rotateWithView * uniforms.viewRotation;
  // Line labels, which have a reading direction, stay on their line.
  if (uniforms.snapPixelRatio > 0.0 && rotation == 0.0 &&
      upright.x == 0.0 && upright.y == 0.0) {
    let halfSize = uniforms.viewportSizePx * uniforms.snapPixelRatio * 0.5;
    clip = vec4(round((clip.xy + 1.0) * halfSize) / halfSize - 1.0, clip.zw);
  }
  let c = cos(rotation);
  let s = sin(rotation);
  let rotated = vec2(c * local.x - s * local.y, s * local.x + c * local.y);
  // CSS pixels are Y-down; clip space is Y-up.
  clip = vec4(
    clip.x + rotated.x / (uniforms.viewportSizePx.x * 0.5) * clip.w,
    clip.y - rotated.y / (uniforms.viewportSizePx.y * 0.5) * clip.w,
    clip.z,
    clip.w
  );
  out.position = clip;
  out.fillColor = vec4(fillColor.rgb, fillColor.a * opacity);
  out.strokeColor = vec4(strokeColor.rgb, strokeColor.a * opacity);
  out.hitColor = hitColor;
  // Atlas pixels; vertex and fragment stage must not both use the texture, so
  // defer normalizing by the atlas size to the fragment stage.
  out.texCoord = mix(atlasPx.xy, atlasPx.zw, corner);
  return out;
}

fn luminance(color: vec3<f32>) -> f32 {
  return dot(color, vec3(0.2126, 0.7152, 0.0722));
}

// Makes glyph edges heavier (positive weight) or lighter (negative weight).
fn weightCoverage(coverage: f32, weight: f32) -> f32 {
  return coverage + weight * coverage * (1.0 - coverage);
}

@fragment
fn fs_halo(in: VertexOut) -> @location(0) vec4<f32> {
  let atlasSize = vec2<f32>(textureDimensions(atlasTexture));
  let atlas = textureSample(atlasTexture, atlasSampler, in.texCoord / atlasSize);
  if (max(atlas.r, atlas.g) < 0.01) {
    discard;
  }
  if (!insideLayerExtent(in.position.xy)) {
    discard;
  }
  // Atlas green stores halo coverage.
  if (uniforms.hitDetection > 0.5) {
    if (atlas.g < 0.01) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = in.strokeColor;
  // Atlas coverage is for a green halo. Light colors draw heavier.
  let coverage = weightCoverage(atlas.g, 0.4 * (luminance(color.rgb) - 0.7));
  color.a = color.a * coverage * uniforms.globalAlpha;
  if (color.a < 0.01) {
    discard;
  }
  return vec4(color.rgb * color.a, color.a);
}

@fragment
fn fs_fill(in: VertexOut) -> @location(0) vec4<f32> {
  let atlasSize = vec2<f32>(textureDimensions(atlasTexture));
  let atlas = textureSample(atlasTexture, atlasSampler, in.texCoord / atlasSize);
  if (max(atlas.r, atlas.g) < 0.01) {
    discard;
  }
  if (!insideLayerExtent(in.position.xy)) {
    discard;
  }
  // Atlas red stores fill coverage.
  if (uniforms.hitDetection > 0.5) {
    if (atlas.r < 0.01) {
      discard;
    }
    return hitOutput(in.hitColor, uniforms.hitDetection);
  }
  var color = in.fillColor;
  // Atlas coverage is for a red fill. Light colors draw heavier.
  let coverage = weightCoverage(atlas.r, max(luminance(color.rgb) - 0.2, 0.0));
  color.a = color.a * coverage * uniforms.globalAlpha;
  if (color.a < 0.01) {
    discard;
  }
  return vec4(color.rgb * color.a, color.a);
}
`;

export const DECLUTTER_SHADER = `
struct Label {
  aabb: vec4<f32>,
  priority: u32,
  mode: u32,
  pairId: u32,
  _pad: u32,
}

struct Params {
  count: u32,
  gridWidth: u32,
  gridHeight: u32,
  cellSize: f32,
}

@group(0) @binding(0) var<storage, read> labels: array<Label>;
@group(0) @binding(1) var<storage, read_write> occupancy: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> visibility: array<u32>;
@group(0) @binding(3) var<uniform> params: Params;

const MODE_DECLUTTER: u32 = 0u;
const MODE_OBSTACLE: u32 = 1u;
const MODE_NONE: u32 = 2u;

fn cellIndex(x: i32, y: i32) -> u32 {
  let gx = clamp(x, 0, i32(params.gridWidth) - 1);
  let gy = clamp(y, 0, i32(params.gridHeight) - 1);
  return u32(gy) * params.gridWidth + u32(gx);
}

@compute @workgroup_size(1)
fn cs_main() {
  for (var i = 0u; i < params.count; i = i + 1u) {
    let label = labels[i];
    if (label.mode == MODE_NONE) {
      visibility[i] = 1u;
      continue;
    }
    let minX = i32(floor(label.aabb[0] / params.cellSize));
    let minY = i32(floor(label.aabb[1] / params.cellSize));
    let maxX = i32(floor(label.aabb[2] / params.cellSize));
    let maxY = i32(floor(label.aabb[3] / params.cellSize));
    var blocked = false;
    if (label.mode == MODE_DECLUTTER) {
      for (var y = minY; y <= maxY; y = y + 1) {
        for (var x = minX; x <= maxX; x = x + 1) {
          let idx = cellIndex(x, y);
          if (atomicLoad(&occupancy[idx]) != 0u) {
            blocked = true;
          }
        }
      }
    }
    if (blocked) {
      visibility[i] = 0u;
      continue;
    }
    visibility[i] = 1u;
    for (var y = minY; y <= maxY; y = y + 1) {
      for (var x = minX; x <= maxX; x = x + 1) {
        atomicStore(&occupancy[cellIndex(x, y)], 1u);
      }
    }
  }
}
`;

/**
 * Inject a compiled color pipeline after the texture sample.
 *
 * Style variables are appended to the uniform struct. Both tile shaders name
 * the last fixed field `time`, so the same insertion applies to each.
 *
 * @param {string} shader Base shader.
 * @param {string} [fragmentBody] WGSL statements.
 * @param {string} [functions] Helper functions.
 * @param {Array<string>} [variableNames] Style variable names, in uniform order.
 * @return {string} Shader.
 */
export function withTileColorPipeline(
  shader,
  fragmentBody,
  functions,
  variableNames,
) {
  let result = shader;
  if (variableNames && variableNames.length) {
    const fields = variableNames
      .map((name) => `  u_var_${name}: f32,`)
      .join('\n');
    result = result.replace('time: f32,\n}', `time: f32,\n${fields}\n}`);
  }
  if (!fragmentBody) {
    return result;
  }
  const prefix = functions ? functions + '\n' : '';
  return prefix + result.replace('// color pipeline', fragmentBody);
}

/**
 * Sample unfilterable float tiles with textureLoad. `textureSample` is only
 * valid for filterable formats. One- and two-band values are stored as
 * `r32float` and `rg32float`; wider tiles use `rgba32float`. `textureLoad`
 * still returns a vec4, with unused channels 0 and alpha 1.
 *
 * @param {string} shader Shader that samples `tileTexture`.
 * @return {string} Shader.
 */
export function withUnfilterableTileSampling(shader) {
  return (
    `fn sampleTileUnfilterable(uv: vec2<f32>, layer: i32) -> vec4<f32> {
  let size = vec2<f32>(textureDimensions(tileTexture, 0));
  let coord = vec2<i32>(clamp(uv * size, vec2<f32>(0.0), size - vec2<f32>(1.0)));
  return textureLoad(tileTexture, coord, layer, 0);
}
` +
    shader
      .replace('@group(0) @binding(1) var tileSampler: sampler;\n', '')
      .replaceAll(
        'textureSample(tileTexture, tileSampler, ',
        'sampleTileUnfilterable(',
      )
  );
}
