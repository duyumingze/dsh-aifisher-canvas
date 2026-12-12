/**
 * 跨构图的「统计仿色」：一对图 → 一张 33³ 颜色映射场（v1.133）。
 *
 * 为什么需要它（2026-12-12 用户实测）：
 *   v1.132 的拟 LUT 是「逐像素配对」——把原片第 i 个像素的参考色撒进原片第 i 个
 *   像素的颜色格里。两张图**同构图**时这是对的；但用户拿「暖色站台少女」配「蓝色
 *   夜景少女」这种**不同构图**的参考，逐像素配对等于把天空的像素配给皮肤的像素，
 *   再靠扩散补洞 —— 出来的表在强度一高时整片偏色、出现色块。
 *
 * 所以这里换成不看位置的统计法：只学「颜色分布怎么搬」，与构图无关。
 *   - 色度（a,b）走 2D 切片最优传输：迭代随机方向上的 1D 分位数匹配（Pitié 2005
 *     那类切片传输），把原片的色度分布搬到参考的色度分布上；
 *   - 明暗（L）可选「保持」或「按均值/方差对齐」（Reinhard）：不整段搬分布，
 *     避免把亮部硬压成参考图的暗部、出现色阶断层；
 *   - 最后把整条映射在 33³ 网格上求值，得到一支可导出、可跨镜头复用的 LUT。
 *
 * 算法本身不受版权保护（照论文独立实现），不引任何第三方代码。
 */

/** 明暗处理：保持原片 / 按参考的均值方差对齐。 */
export type LightnessMode = 'keep' | 'match';

export interface StatisticalFitOptions {
  /** 表边长（17 / 33 / 65）。 */
  size: number;
  /** 明暗怎么处理；默认 match。 */
  lightness?: LightnessMode;
}

/** 迭代次数：16 次随机方向已经能把整体分布搬到位，再多只会让映射更弯。 */
const SLICE_ITERATIONS = 16;
/** 1D 直方图分箱数。512 对 384² 采样足够，也不至于被单个 bin 的抖动带偏。 */
const HIST_BINS = 512;
/** 映射平滑半径（bin）：抹掉分位数台阶，否则平滑渐变会出等高线。 */
const MAP_SMOOTH_RADIUS = 24;
/** 明暗方差比例限幅：参考图极暗/极亮时不把原片压爆。 */
const LIGHTNESS_SCALE_MIN = 0.6;
const LIGHTNESS_SCALE_MAX = 1.4;
/** 固定随机种子：同一对图重复「拟 LUT」必须得到同一支表。 */
const SEED = 0x9e3779b9;

const WHITE = [0.95047, 1.0, 1.08883] as const;

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

function linearToSrgb(value: number): number {
  const v = value < 0 ? 0 : value > 1 ? 1 : value;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** sRGB(0..1) → CIELAB（D65）。L 0..100，a/b 约 -128..127。 */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const linearR = srgbToLinear(r);
  const linearG = srgbToLinear(g);
  const linearB = srgbToLinear(b);
  const x = (0.4124564 * linearR + 0.3575761 * linearG + 0.1804375 * linearB) / WHITE[0];
  const y = (0.2126729 * linearR + 0.7151522 * linearG + 0.072175 * linearB) / WHITE[1];
  const z = (0.0193339 * linearR + 0.119192 * linearG + 0.9503041 * linearB) / WHITE[2];
  const f = (t: number): number => (t > 0.008856451679 ? Math.cbrt(t) : (903.296296296 * t + 16) / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIELAB → sRGB(0..1)。 */
export function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t: number): number => {
    const t3 = t * t * t;
    return t3 > 0.008856451679 ? t3 : (116 * t - 16) / 903.296296296;
  };
  const x = finv(fx) * WHITE[0];
  const y = finv(fy) * WHITE[1];
  const z = finv(fz) * WHITE[2];
  const linearR = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const linearG = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const linearB = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [linearToSrgb(linearR), linearToSrgb(linearG), linearToSrgb(linearB)];
}

/** 可复现的伪随机数（同一对图必须拟出同一支表）。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SliceMap {
  /** 切片方向（单位向量）。 */
  dir: [number, number];
  min: number;
  max: number;
  /** bin → 目标值。 */
  map: Float32Array;
}

function histogram(values: Float32Array, min: number, max: number, bins: number): Float64Array {
  const hist = new Float64Array(bins);
  const scale = (bins - 1) / (max - min || 1);
  for (let index = 0; index < values.length; index += 1) {
    let bin = Math.round((values[index] - min) * scale);
    if (bin < 0) bin = 0;
    else if (bin >= bins) bin = bins - 1;
    hist[bin] += 1;
  }
  return hist;
}

function cumulative(hist: Float64Array): Float64Array {
  const cdf = new Float64Array(hist.length);
  let total = 0;
  for (let index = 0; index < hist.length; index += 1) {
    total += hist[index];
    cdf[index] = total;
  }
  const count = total || 1;
  for (let index = 0; index < cdf.length; index += 1) cdf[index] /= count;
  return cdf;
}

/** 源分位数 → 目标值：把 1D 分布搬过去。 */
function quantileMap(
  cdfSource: Float64Array,
  cdfTarget: Float64Array,
  min: number,
  max: number,
): Float32Array {
  const bins = cdfSource.length;
  const map = new Float32Array(bins);
  let cursor = 0;
  for (let index = 0; index < bins; index += 1) {
    const q = cdfSource[index];
    while (cursor + 1 < bins && cdfTarget[cursor + 1] < q) cursor += 1;
    const low = cdfTarget[cursor];
    const high = cursor + 1 < bins ? cdfTarget[cursor + 1] : 1;
    const fraction = high > low ? Math.min(1, Math.max(0, (q - low) / (high - low))) : 0;
    map[index] = min + ((cursor + fraction) / (bins - 1)) * (max - min);
  }
  return map;
}

/** 移动平均 + 强制单调：分位数映射在采样稀疏处是台阶状的，直接烘表会出等高线。 */
function smoothMap(map: Float32Array, radius: number): Float32Array {
  const size = map.length;
  const out = new Float32Array(size);
  for (let index = 0; index < size; index += 1) {
    let sum = 0;
    let count = 0;
    for (let offset = -radius; offset <= radius; offset += 1) {
      const cursor = index + offset;
      if (cursor < 0 || cursor >= size) continue;
      sum += map[cursor];
      count += 1;
    }
    out[index] = sum / count;
  }
  for (let index = 1; index < size; index += 1) {
    if (out[index] < out[index - 1]) out[index] = out[index - 1];
  }
  return out;
}

function sampleMap(map: Float32Array, min: number, max: number, value: number): number {
  const size = map.length;
  const position = ((value - min) / (max - min || 1)) * (size - 1);
  const low = Math.min(size - 1, Math.max(0, Math.floor(position)));
  const high = Math.min(size - 1, low + 1);
  const t = Math.min(1, Math.max(0, position - low));
  return map[low] * (1 - t) + map[high] * t;
}

interface ChromaStats {
  mean: number;
  std: number;
}

function statsOf(values: Float32Array): ChromaStats {
  let sum = 0;
  let square = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index];
    square += values[index] * values[index];
  }
  const mean = sum / (values.length || 1);
  return { mean, std: Math.sqrt(Math.max(1e-6, square / (values.length || 1) - mean * mean)) };
}

/**
 * 2D 切片最优传输：随机方向 → 两边的 1D 分位数对齐 → 把点搬过去，重复若干次。
 * 只处理 a、b 两个通道，明暗另算。
 */
function fitChromaMaps(sourceAB: Float32Array, referenceAB: Float32Array): SliceMap[] {
  const count = sourceAB.length / 2;
  const work = new Float32Array(sourceAB);
  const random = mulberry32(SEED);
  const maps: SliceMap[] = [];
  for (let iteration = 0; iteration < SLICE_ITERATIONS; iteration += 1) {
    let x = 0;
    let y = 0;
    let length = 0;
    do {
      x = random() * 2 - 1;
      y = random() * 2 - 1;
      length = Math.hypot(x, y);
    } while (length < 1e-6 || length > 1);
    const dir: [number, number] = [x / length, y / length];

    const sourceProjection = new Float32Array(count);
    const referenceProjection = new Float32Array(referenceAB.length / 2);
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < count; index += 1) {
      const value = work[index * 2] * dir[0] + work[index * 2 + 1] * dir[1];
      sourceProjection[index] = value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    for (let index = 0; index < referenceProjection.length; index += 1) {
      const value = referenceAB[index * 2] * dir[0] + referenceAB[index * 2 + 1] * dir[1];
      referenceProjection[index] = value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 1e-6) {
      maps.push({ dir, min: 0, max: 1, map: new Float32Array(HIST_BINS).fill(0) });
      continue;
    }
    const map = smoothMap(
      quantileMap(
        cumulative(histogram(sourceProjection, min, max, HIST_BINS)),
        cumulative(histogram(referenceProjection, min, max, HIST_BINS)),
        min,
        max,
      ),
      MAP_SMOOTH_RADIUS,
    );
    maps.push({ dir, min, max, map });
    for (let index = 0; index < count; index += 1) {
      const delta = sampleMap(map, min, max, sourceProjection[index]) - sourceProjection[index];
      work[index * 2] += delta * dir[0];
      work[index * 2 + 1] += delta * dir[1];
    }
  }
  return maps;
}

function applyChromaMaps(a: number, b: number, maps: SliceMap[]): [number, number] {
  let chromaA = a;
  let chromaB = b;
  for (const slice of maps) {
    const projection = chromaA * slice.dir[0] + chromaB * slice.dir[1];
    const delta = sampleMap(slice.map, slice.min, slice.max, projection) - projection;
    chromaA += delta * slice.dir[0];
    chromaB += delta * slice.dir[1];
  }
  return [chromaA, chromaB];
}

/** 一张 rgb24 字节流 → Lab 三个 Float32Array（拆开存，后面按通道算）。 */
function splitLab(raw: Uint8Array): { l: Float32Array; a: Float32Array; b: Float32Array } {
  const pixels = Math.floor(raw.length / 3);
  const l = new Float32Array(pixels);
  const a = new Float32Array(pixels);
  const b = new Float32Array(pixels);
  for (let index = 0; index < pixels; index += 1) {
    const [labL, labA, labB] = rgbToLab(
      raw[index * 3] / 255,
      raw[index * 3 + 1] / 255,
      raw[index * 3 + 2] / 255,
    );
    l[index] = labL;
    a[index] = labA;
    b[index] = labB;
  }
  return { l, a, b };
}

/**
 * 一对（**不需要同构图**的）图 → 33³ 颜色场。
 *
 * 入参是 ffmpeg 解出来的 rgb24 字节流，两张图必须解成同样尺寸（调用方保证）。
 * 返回 Float32Array，长度 size³×3，按 `.cube` 的顺序（B 外层、G 中层、R 内层）。
 */
export function statisticalColorField(
  source: Uint8Array,
  reference: Uint8Array,
  options: StatisticalFitOptions,
): Float32Array {
  const size = Math.max(2, Math.min(65, Math.round(options.size)));
  const pixels = Math.min(Math.floor(source.length / 3), Math.floor(reference.length / 3));
  if (pixels < 16) {
    return identityField(size);
  }
  const sourceLab = splitLab(source.subarray(0, pixels * 3));
  const referenceLab = splitLab(reference.subarray(0, pixels * 3));

  const sourceAB = new Float32Array(pixels * 2);
  const referenceAB = new Float32Array(pixels * 2);
  for (let index = 0; index < pixels; index += 1) {
    sourceAB[index * 2] = sourceLab.a[index];
    sourceAB[index * 2 + 1] = sourceLab.b[index];
    referenceAB[index * 2] = referenceLab.a[index];
    referenceAB[index * 2 + 1] = referenceLab.b[index];
  }
  const chromaMaps = fitChromaMaps(sourceAB, referenceAB);

  const lightness = options.lightness ?? 'match';
  const sourceLightness = statsOf(sourceLab.l);
  const referenceLightness = statsOf(referenceLab.l);
  const lightnessScale = Math.min(
    LIGHTNESS_SCALE_MAX,
    Math.max(LIGHTNESS_SCALE_MIN, referenceLightness.std / sourceLightness.std),
  );

  const field = new Float32Array(size * size * size * 3);
  const edge = size - 1;
  let cursor = 0;
  for (let z = 0; z < size; z += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const [labL, labA, labB] = rgbToLab(x / edge, y / edge, z / edge);
        const [mappedA, mappedB] = applyChromaMaps(labA, labB, chromaMaps);
        const mappedL =
          lightness === 'match'
            ? (labL - sourceLightness.mean) * lightnessScale + referenceLightness.mean
            : labL;
        const [r, g, b] = labToRgb(mappedL, mappedA, mappedB);
        field[cursor * 3] = r;
        field[cursor * 3 + 1] = g;
        field[cursor * 3 + 2] = b;
        cursor += 1;
      }
    }
  }
  return field;
}

/** 恒等表（采样太少时的兜底：套上等于没套）。 */
export function identityField(size: number): Float32Array {
  const field = new Float32Array(size * size * size * 3);
  const edge = size - 1;
  let cursor = 0;
  for (let z = 0; z < size; z += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        field[cursor * 3] = x / edge;
        field[cursor * 3 + 1] = y / edge;
        field[cursor * 3 + 2] = z / edge;
        cursor += 1;
      }
    }
  }
  return field;
}
