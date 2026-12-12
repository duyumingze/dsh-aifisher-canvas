/**
 * `.cube` LUT 的解析 / 采样 / 写回 —— 纯函数，不碰 DOM / WebGL。
 *
 * 为什么单独一层：
 *   1. `.cube` 是跨软件的通用格式（PS / 达芬奇 / Resolve / Retouch4me 都用它），
 *      解析器必须能脱离浏览器单测（真机回归里没有 GL，只能验数学）；
 *   2. 定义域（DOMAIN_MIN/MAX）、1D 表、注释、TITLE 这些脏活在解析时就处理干净，
 *      shader 里只剩一句 `texture(u_lut3d, s)`，不给 GPU 留分支。
 *
 * 数据布局：RGBA8，长度 size³×4，下标 `((b*size)+g)*size+r` —— 与 WebGL 的
 * TEXTURE_3D 一致（x 最快），也与 `.cube` 文件的行序一致（R 最内层、B 最外层）。
 *
 * 定义域处理（v1.132）：`.cube` 允许 `DOMAIN_MIN/MAX` 把输入从 0..1 挪到别的区间
 * （Resolve 导出的 log 素材常见）。解析时**当场重采样归一到 0..1**，所以下游拿到的
 * LutCube 永远只认 0..1 输入，不需要额外的 uniform。
 */

/** 3D 表的边长上限：65³ 已是 274k 个采样点（约 1.1MB 显存），再大没有画质收益。 */
export const MAX_LUT_SIZE = 65;
/** 下限：2³ 是「能插值的最小表」，恒等 LUT 就建这么大。 */
export const MIN_LUT_SIZE = 2;
/** 1D 表展开成 3D 时的边长（逐通道映射在 33³ 网格上已经完全准确）。 */
const FLAT_GRID = 33;

export interface LutCube {
  /** 3D 表边长（≥2）。 */
  size: number;
  /** RGBA8 数据，长度 size³×4，下标 ((b*size)+g)*size+r。 */
  data: Uint8Array;
  /** 文件里的 TITLE（没有就是空串）。 */
  title: string;
  /** 源文件声明的定义域（只用于显示；data 已按它归一到 0..1）。 */
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** 源文件是 1D 表（逐通道曲线）—— 解析时已展开成 3D。 */
  flat: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function toByte(value: number): number {
  return Math.round(clamp01(value) * 255);
}

function cubeData(size: number): Uint8Array {
  return new Uint8Array(size * size * size * 4);
}

function parseTriple(text: string): [number, number, number] | null {
  const parts = text.trim().split(/\s+/).map(Number);
  if (parts.length < 3) return null;
  if (!parts.slice(0, 3).every((value) => Number.isFinite(value))) return null;
  return [parts[0], parts[1], parts[2]];
}

/** 采样一条一维曲线（0..1 输入，返回该通道输出）。 */
function sampleCurve(table: readonly number[], t: number): number {
  const count = table.length;
  if (!count) return clamp01(t);
  const position = Math.min(count - 1, Math.max(0, clamp01(t) * (count - 1)));
  const low = Math.floor(position);
  const high = Math.min(count - 1, low + 1);
  return table[low] + (table[high] - table[low]) * (position - low);
}

/**
 * 三线性采样：参数是**表格坐标**（0..1，0 = 第 0 格、1 = 最后一格），
 * 不碰定义域换算（那是 applyCube 的事）。
 */
export function sampleCubeGrid(
  cube: LutCube,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  const size = cube.size;
  const max = size - 1;
  const fx = Math.min(max, Math.max(0, x * max));
  const fy = Math.min(max, Math.max(0, y * max));
  const fz = Math.min(max, Math.max(0, z * max));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const z0 = Math.floor(fz);
  const x1 = Math.min(max, x0 + 1);
  const y1 = Math.min(max, y0 + 1);
  const z1 = Math.min(max, z0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const tz = fz - z0;
  const at = (r: number, g: number, b: number, channel: number): number =>
    cube.data[(((b * size + g) * size + r) << 2) + channel] / 255;
  const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
  const out: [number, number, number] = [0, 0, 0];
  for (let channel = 0; channel < 3; channel += 1) {
    const c00 = lerp(at(x0, y0, z0, channel), at(x1, y0, z0, channel), tx);
    const c10 = lerp(at(x0, y1, z0, channel), at(x1, y1, z0, channel), tx);
    const c01 = lerp(at(x0, y0, z1, channel), at(x1, y0, z1, channel), tx);
    const c11 = lerp(at(x0, y1, z1, channel), at(x1, y1, z1, channel), tx);
    out[channel] = lerp(lerp(c00, c10, ty), lerp(c01, c11, ty), tz);
  }
  return out;
}

/** 把**输入颜色**（0..1）灌进 LUT，按文件声明的定义域换算——给「应用」与自检用。 */
export function applyCube(cube: LutCube, r: number, g: number, b: number): [number, number, number] {
  const toGrid = (value: number, index: 0 | 1 | 2): number => {
    const range = cube.domainMax[index] - cube.domainMin[index];
    return range === 0 ? 0 : (value - cube.domainMin[index]) / range;
  };
  return sampleCubeGrid(cube, toGrid(r, 0), toGrid(g, 1), toGrid(b, 2));
}

/** 恒等 LUT（2³：黑到白线性、无交叉项）。引擎在「没选 LUT / 还在下载」时用它当占位。 */
export function identityCube(size = MIN_LUT_SIZE): LutCube {
  const edge = Math.max(MIN_LUT_SIZE, Math.min(MAX_LUT_SIZE, Math.round(size)));
  const data = cubeData(edge);
  const max = edge - 1;
  for (let b = 0; b < edge; b += 1) {
    for (let g = 0; g < edge; g += 1) {
      for (let r = 0; r < edge; r += 1) {
        const offset = ((b * edge + g) * edge + r) << 2;
        data[offset] = Math.round((r / max) * 255);
        data[offset + 1] = Math.round((g / max) * 255);
        data[offset + 2] = Math.round((b / max) * 255);
        data[offset + 3] = 255;
      }
    }
  }
  return {
    size: edge,
    data,
    title: 'Identity',
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    flat: false,
  };
}

/**
 * 逐通道 1D 表展开成 3D 表。
 *
 * `.cube` 的 1D 语义是「每个通道各有一条曲线」：out.r = curveR(in.r) …… 所以展开时
 * 一个格点 (r,g,b) 的三通道分别查三条曲线，而不是把 (r,g,b) 当成表下标。
 */
function expandFlatCurves(
  curves: readonly [readonly number[], readonly number[], readonly number[]],
): LutCube {
  const size = FLAT_GRID;
  const data = cubeData(size);
  const max = size - 1;
  for (let b = 0; b < size; b += 1) {
    for (let g = 0; g < size; g += 1) {
      for (let r = 0; r < size; r += 1) {
        const offset = ((b * size + g) * size + r) << 2;
        data[offset] = toByte(sampleCurve(curves[0], r / max));
        data[offset + 1] = toByte(sampleCurve(curves[1], g / max));
        data[offset + 2] = toByte(sampleCurve(curves[2], b / max));
        data[offset + 3] = 255;
      }
    }
  }
  return {
    size,
    data,
    title: '1D LUT',
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    flat: true,
  };
}

/** 定义域不是 0..1 时，把表重采样成「输入 0..1」的等价表。 */
function normalizeDomain(cube: LutCube): LutCube {
  const identity =
    cube.domainMin[0] === 0 &&
    cube.domainMin[1] === 0 &&
    cube.domainMin[2] === 0 &&
    cube.domainMax[0] === 1 &&
    cube.domainMax[1] === 1 &&
    cube.domainMax[2] === 1;
  if (identity) return cube;
  const size = cube.size;
  const data = cubeData(size);
  const max = size - 1;
  for (let b = 0; b < size; b += 1) {
    for (let g = 0; g < size; g += 1) {
      for (let r = 0; r < size; r += 1) {
        const mapped = applyCube(cube, r / max, g / max, b / max);
        const offset = ((b * size + g) * size + r) << 2;
        data[offset] = toByte(mapped[0]);
        data[offset + 1] = toByte(mapped[1]);
        data[offset + 2] = toByte(mapped[2]);
        data[offset + 3] = 255;
      }
    }
  }
  return {
    size,
    data,
    title: cube.title,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    flat: cube.flat,
  };
}

const UNKNOWN_KEYWORD = /^[A-Z_][A-Z0-9_]*\b/;

/** 解析 `.cube` 文本；认不出来（尺寸不对/行数不够/空文件）返回 null，不抛。 */
export function parseCubeText(text: string): LutCube | null {
  if (typeof text !== 'string' || !text) return null;
  let title = '';
  let declared = 0;
  let oneD = false;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('TITLE')) {
      title = line.slice(5).trim().replace(/^"|"$/g, '');
      continue;
    }
    if (upper.startsWith('LUT_3D_INPUT_RANGE')) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        domainMin = [parts[0], parts[0], parts[0]];
        domainMax = [parts[1], parts[1], parts[1]];
      }
      continue;
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      const size = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(size) && size > 0) declared = size;
      oneD = false;
      continue;
    }
    if (upper.startsWith('LUT_1D_SIZE')) {
      const size = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(size) && size > 0) declared = size;
      oneD = true;
      continue;
    }
    if (upper.startsWith('DOMAIN_MIN')) {
      const triple = parseTriple(line.slice('DOMAIN_MIN'.length));
      if (triple) domainMin = triple;
      continue;
    }
    if (upper.startsWith('DOMAIN_MAX')) {
      const triple = parseTriple(line.slice('DOMAIN_MAX'.length));
      if (triple) domainMax = triple;
      continue;
    }
    if (UNKNOWN_KEYWORD.test(upper)) continue;
    const parts = line.split(/\s+/).slice(0, 3).map(Number);
    if (parts.length < 3 || !parts.every((value) => Number.isFinite(value))) continue;
    values.push(parts[0], parts[1], parts[2]);
  }

  if (oneD) {
    // 1D 表：每个输入值一行 (r, g, b) 三条曲线的采样。表长上限按「常用 4096」留够。
    if (declared < 2 || declared > 65536) return null;
    if (values.length < declared * 3) return null;
    const red: number[] = [];
    const green: number[] = [];
    const blue: number[] = [];
    for (let index = 0; index < declared; index += 1) {
      red.push(clamp01(values[index * 3]));
      green.push(clamp01(values[index * 3 + 1]));
      blue.push(clamp01(values[index * 3 + 2]));
    }
    return expandFlatCurves([red, green, blue]);
  }

  if (declared < MIN_LUT_SIZE || declared > MAX_LUT_SIZE) return null;
  const expected = declared * declared * declared * 3;
  if (values.length < expected) return null;

  const size = declared;
  const data = cubeData(size);
  for (let index = 0; index < size * size * size; index += 1) {
    const offset = index << 2;
    data[offset] = toByte(values[index * 3]);
    data[offset + 1] = toByte(values[index * 3 + 1]);
    data[offset + 2] = toByte(values[index * 3 + 2]);
    data[offset + 3] = 255;
  }
  const cube: LutCube = { size, data, title, domainMin, domainMax, flat: false };
  return normalizeDomain(cube);
}

/** 把 LutCube 写回 `.cube` 文本（值按 6 位小数、行序 B 外 G 中 R 内）。 */
export function cubeToText(cube: LutCube, title = cube.title || 'LUT'): string {
  const lines: string[] = [];
  lines.push(`TITLE "${title.replace(/"/g, "'")}"`);
  lines.push(`LUT_3D_SIZE ${cube.size}`);
  lines.push('DOMAIN_MIN 0.000000 0.000000 0.000000');
  lines.push('DOMAIN_MAX 1.000000 1.000000 1.000000');
  const size = cube.size;
  for (let b = 0; b < size; b += 1) {
    for (let g = 0; g < size; g += 1) {
      for (let r = 0; r < size; r += 1) {
        const offset = ((b * size + g) * size + r) << 2;
        const red = cube.data[offset] / 255;
        const green = cube.data[offset + 1] / 255;
        const blue = cube.data[offset + 2] / 255;
        lines.push(`${red.toFixed(6)} ${green.toFixed(6)} ${blue.toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** 换个边长重建（只在需要统一尺寸时用；三线性插值）。 */
export function resampleCube(cube: LutCube, size: number): LutCube {
  const edge = Math.max(MIN_LUT_SIZE, Math.min(MAX_LUT_SIZE, Math.round(size)));
  if (edge === cube.size) return cube;
  const data = cubeData(edge);
  const max = edge - 1;
  for (let b = 0; b < edge; b += 1) {
    for (let g = 0; g < edge; g += 1) {
      for (let r = 0; r < edge; r += 1) {
        const mapped = sampleCubeGrid(cube, r / max, g / max, b / max);
        const offset = ((b * edge + g) * edge + r) << 2;
        data[offset] = toByte(mapped[0]);
        data[offset + 1] = toByte(mapped[1]);
        data[offset + 2] = toByte(mapped[2]);
        data[offset + 3] = 255;
      }
    }
  }
  return {
    size: edge,
    data,
    title: cube.title,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    flat: cube.flat,
  };
}
