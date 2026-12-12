/**
 * 仿色出 LUT（v1.132）：一对图 → 一支 `.cube`。
 *
 * 为什么要这条**秒级**的路，而不全靠 GradeMirror：
 *   - GradeMirror 从一对图里学「颜色 + 局部明暗」，而它的网络吃全图坐标 ——
 *     只对同一景别成立，换个镜头就错位，且一次 1–10 分钟；
 *   - 一集几十个镜头要的是「一个全场一致的颜色映射」，这本质上就是一支 3D LUT。
 *     拿一对图**拟一支表**，再套到所有镜头上，才是跨镜头统一色调的正解。
 *
 * 算法（不依赖任何图像库，只用 ffmpeg 解一次像素）：
 *   1. 两张图都缩到 384×384、解成 rgb24（ffmpeg 一条命令，384² 秒出）；
 *   2. 逐像素把「参考色」按**三线性权重**撒进源色的网格格点（点撒 + 计数）；
 *   3. 空着的格点用 6 邻域逐轮扩散补上（几何上等价于把稀疏采样平滑成连续场）；
 *   4. 再做两遍 3×3×3 的轻模糊，抹掉网格台阶（表的用处是「色调」不是「细节」）；
 *   5. 写成 `.cube`（B 外层、G 中层、R 内层），存进 LUT 库。
 *
 * 它学不到 GradeMirror 那种「局部的明暗修正」，这是有意的取舍：
 * 表是全场函数，学不了空间位置；换来的是秒级、可导出、可跨镜头复用。
 */
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createFfmpegRunner, type FfmpegRunner } from '../media/ffmpeg';
import type { MediaStore } from './mediaStore';
import { lutTempDir, saveLutText, type LutEntry } from './lutLibrary';
import { statisticalColorField, type LightnessMode } from './colorTransfer';

/** 采样边长：384² = 147k 像素，对 33³ 网格来说支持度足够，又不会让解码变慢。 */
const SAMPLE_EDGE = 384;
/** 扩散补洞的最大轮数（33³ 下通常 3–6 轮就补满）。 */
const FILL_PASSES = 64;
/** 平滑遍数：两遍就够抹掉台阶，再多会把冷暖关系糊掉。 */
const SMOOTH_PASSES = 2;

let runner: FfmpegRunner | null = null;

function ffmpegRunner(): FfmpegRunner {
  if (!runner) runner = createFfmpegRunner();
  return runner;
}

export interface FitLutInput {
  dataDir: string;
  mediaStore: MediaStore;
  sourceUrl: string;
  referenceUrl: string;
  /** 表边长（默认 33；65 的表约 6.6MB 文本，导入/导出都还撑得住）。 */
  size?: number;
  name?: string;
  /**
   * 拟合方式（v1.133）：
   *   - `stats`（默认）：只学全场颜色分布，**不要求两张图同构图**；
   *   - `pair`：逐像素配对（老算法），两张图同构图/同机位时更准，换构图会串色。
   */
  method?: 'pair' | 'stats';
  /** `stats` 下明暗怎么处理：`match` 按参考的均值方差对齐（默认），`keep` 保留原片明暗。 */
  lightness?: LightnessMode;
}

export type FitLutResult =
  | { entry: LutEntry }
  | { error: string; code: string; status: number };

/** 一张静态图 → rawvideo（rgb24，384×384）。不是静态图（视频/坏文件）就抛错。 */
async function decodeToRaw(inputPath: string, outputPath: string): Promise<void> {
  await ffmpegRunner().run(
    [
      '-y',
      '-v',
      'error',
      '-i',
      inputPath,
      '-vf',
      `scale=${SAMPLE_EDGE}:${SAMPLE_EDGE}:flags=area`,
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      outputPath,
    ],
    { timeoutMs: 60_000 },
  );
}

/**
 * 三线性点撒：每个像素的参考色按 8 个角点的权重摊进网格。
 *
 * 不用「颜色最近邻」：那等于把源图量化到网格上，格子少时同一格会收到互不相干的
 * 参考色；三线性摊开会自然做出过渡，也顺手把「同一源色对应多个参考色」平均掉。
 */
function splat(
  source: Uint8Array,
  reference: Uint8Array,
  size: number,
): { sum: Float32Array; weight: Float32Array } {
  const cells = size * size * size;
  const sum = new Float32Array(cells * 3);
  const weight = new Float32Array(cells);
  const edge = size - 1;
  const pixels = Math.min(source.length, reference.length) / 3;
  for (let index = 0; index < pixels; index += 1) {
    const sr = source[index * 3] / 255;
    const sg = source[index * 3 + 1] / 255;
    const sb = source[index * 3 + 2] / 255;
    const rr = reference[index * 3] / 255;
    const rg = reference[index * 3 + 1] / 255;
    const rb = reference[index * 3 + 2] / 255;

    const fx = sr * edge;
    const fy = sg * edge;
    const fz = sb * edge;
    const x0 = Math.min(edge, Math.floor(fx));
    const y0 = Math.min(edge, Math.floor(fy));
    const z0 = Math.min(edge, Math.floor(fz));
    const tx = fx - x0;
    const ty = fy - y0;
    const tz = fz - z0;
    for (let dz = 0; dz < 2; dz += 1) {
      const z = Math.min(edge, z0 + dz);
      const wz = dz === 0 ? 1 - tz : tz;
      if (wz <= 0) continue;
      for (let dy = 0; dy < 2; dy += 1) {
        const y = Math.min(edge, y0 + dy);
        const wy = dy === 0 ? 1 - ty : ty;
        if (wy <= 0) continue;
        for (let dx = 0; dx < 2; dx += 1) {
          const x = Math.min(edge, x0 + dx);
          const wx = dx === 0 ? 1 - tx : tx;
          if (wx <= 0) continue;
          const w = wx * wy * wz;
          const cell = (z * size + y) * size + x;
          sum[cell * 3] += rr * w;
          sum[cell * 3 + 1] += rg * w;
          sum[cell * 3 + 2] += rb * w;
          weight[cell] += w;
        }
      }
    }
  }
  return { sum, weight };
}

const NEIGHBOUR_OFFSETS: Array<[number, number, number]> = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
];

/** 归一化成颜色场，并把没有采样的格点逐轮扩散补上（最后兜底恒等映射）。 */
function fillField(sum: Float32Array, weight: Float32Array, size: number): Float32Array {
  const cells = size * size * size;
  const field = new Float32Array(cells * 3);
  const filled = new Uint8Array(cells);
  let empty = 0;
  for (let cell = 0; cell < cells; cell += 1) {
    const total = weight[cell];
    if (total > 1e-6) {
      field[cell * 3] = sum[cell * 3] / total;
      field[cell * 3 + 1] = sum[cell * 3 + 1] / total;
      field[cell * 3 + 2] = sum[cell * 3 + 2] / total;
      filled[cell] = 1;
    } else {
      empty += 1;
    }
  }
  for (let pass = 0; pass < FILL_PASSES && empty > 0; pass += 1) {
    const additions: number[] = [];
    for (let z = 0; z < size; z += 1) {
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const cell = (z * size + y) * size + x;
          if (filled[cell]) continue;
          let red = 0;
          let green = 0;
          let blue = 0;
          let count = 0;
          for (const [dx, dy, dz] of NEIGHBOUR_OFFSETS) {
            const nx = x + dx;
            const ny = y + dy;
            const nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size || ny >= size || nz >= size) continue;
            const neighbour = (nz * size + ny) * size + nx;
            if (!filled[neighbour]) continue;
            red += field[neighbour * 3];
            green += field[neighbour * 3 + 1];
            blue += field[neighbour * 3 + 2];
            count += 1;
          }
          if (count > 0) additions.push(cell, red / count, green / count, blue / count);
        }
      }
    }
    if (!additions.length) break;
    for (let index = 0; index < additions.length; index += 4) {
      const cell = additions[index];
      field[cell * 3] = additions[index + 1];
      field[cell * 3 + 1] = additions[index + 2];
      field[cell * 3 + 2] = additions[index + 3];
      filled[cell] = 1;
      empty -= 1;
    }
  }
  if (empty > 0) {
    // 极端情况（源图颜色极度集中，比如纯色图）：剩下的格点走恒等，至少不会全黑。
    const edge = size - 1;
    for (let z = 0; z < size; z += 1) {
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const cell = (z * size + y) * size + x;
          if (filled[cell]) continue;
          field[cell * 3] = x / edge;
          field[cell * 3 + 1] = y / edge;
          field[cell * 3 + 2] = z / edge;
        }
      }
    }
  }
  return field;
}

/** 3×3×3 均值模糊（中心权重 2）：抹掉网格台阶，保住冷暖方向。 */
function smoothField(field: Float32Array, size: number, passes: number): void {
  const cells = size * size * size;
  const copy = new Float32Array(cells * 3);
  for (let pass = 0; pass < passes; pass += 1) {
    copy.set(field);
    for (let z = 0; z < size; z += 1) {
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const cell = (z * size + y) * size + x;
          let red = copy[cell * 3] * 2;
          let green = copy[cell * 3 + 1] * 2;
          let blue = copy[cell * 3 + 2] * 2;
          let weight = 2;
          for (let dz = -1; dz <= 1; dz += 1) {
            const nz = z + dz;
            if (nz < 0 || nz >= size) continue;
            for (let dy = -1; dy <= 1; dy += 1) {
              const ny = y + dy;
              if (ny < 0 || ny >= size) continue;
              for (let dx = -1; dx <= 1; dx += 1) {
                const nx = x + dx;
                if (nx < 0 || nx >= size) continue;
                if (dx === 0 && dy === 0 && dz === 0) continue;
                const neighbour = (nz * size + ny) * size + nx;
                red += copy[neighbour * 3];
                green += copy[neighbour * 3 + 1];
                blue += copy[neighbour * 3 + 2];
                weight += 1;
              }
            }
          }
          field[cell * 3] = red / weight;
          field[cell * 3 + 1] = green / weight;
          field[cell * 3 + 2] = blue / weight;
        }
      }
    }
  }
}

/** 颜色场 → `.cube` 文本（8bit 量化；B 外层、G 中层、R 内层）。 */
export function writeCubeText(size: number, field: Float32Array, title: string): string {
  const lines: string[] = [];
  lines.push(`TITLE "${String(title).replace(/"/g, "'").slice(0, 80)}"`);
  lines.push(`LUT_3D_SIZE ${size}`);
  lines.push('DOMAIN_MIN 0.000000 0.000000 0.000000');
  lines.push('DOMAIN_MAX 1.000000 1.000000 1.000000');
  for (let z = 0; z < size; z += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const cell = (z * size + y) * size + x;
        const red = clamp01(field[cell * 3]);
        const green = clamp01(field[cell * 3 + 1]);
        const blue = clamp01(field[cell * 3 + 2]);
        lines.push(`${red.toFixed(6)} ${green.toFixed(6)} ${blue.toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function defaultName(sourceFilename: string): string {
  const base = sourceFilename.replace(/\.[a-z0-9]+$/i, '');
  const stamp = new Date().toISOString().slice(5, 16).replace('T', ' ').replace(':', '');
  return `仿色 ${base} ${stamp}`.slice(0, 80);
}

/** 一对图 → 一支存进库的 LUT。失败时返回画布能读懂的错误码。 */
export async function fitLutFromPair(input: FitLutInput): Promise<FitLutResult> {
  const source = input.mediaStore.localPathForUrl(input.sourceUrl);
  if (!source) {
    return {
      error: '原片必须是本机素材（画布里已出图/已上传的图），远程链接不行。',
      code: 'LUT_LOCAL_ONLY',
      status: 422,
    };
  }
  const reference = input.mediaStore.localPathForUrl(input.referenceUrl);
  if (!reference) {
    return {
      error: '调色参考必须是本机素材（画布里已出图/已上传的图），远程链接不行。',
      code: 'LUT_LOCAL_ONLY',
      status: 422,
    };
  }
  if (source.path === reference.path) {
    return { error: '原片和参考是同一张图，拟 LUT 没有意义。', code: 'LUT_SAME_IMAGE', status: 422 };
  }
  const size = Math.max(2, Math.min(65, Math.round(input.size ?? 33)));
  const tempDir = lutTempDir(input.dataDir);
  await mkdir(tempDir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sourceRaw = join(tempDir, `src-${stamp}.raw`);
  const referenceRaw = join(tempDir, `ref-${stamp}.raw`);
  try {
    await decodeToRaw(source.path, sourceRaw);
    await decodeToRaw(reference.path, referenceRaw);
    const [sourceBytes, referenceBytes] = await Promise.all([
      readFile(sourceRaw),
      readFile(referenceRaw),
    ]);
    const needed = SAMPLE_EDGE * SAMPLE_EDGE * 3;
    if (sourceBytes.length < needed || referenceBytes.length < needed) {
      return {
        error: '解码出来的像素不够（可能不是静态图，或者文件坏了）。',
        code: 'LUT_DECODE_FAILED',
        status: 422,
      };
    }
    const method = input.method ?? 'stats';
    let field: Float32Array;
    if (method === 'pair') {
      const { sum, weight } = splat(sourceBytes, referenceBytes, size);
      field = fillField(sum, weight, size);
      smoothField(field, size, SMOOTH_PASSES);
    } else {
      field = statisticalColorField(sourceBytes, referenceBytes, {
        size,
        lightness: input.lightness ?? 'match',
      });
    }
    const text = writeCubeText(size, field, defaultName(source.filename));
    const saved = await saveLutText(input.dataDir, {
      name: input.name || defaultName(source.filename),
      text,
      generated: true,
      meta: {
        sourceUrl: input.sourceUrl,
        referenceUrl: input.referenceUrl,
        method,
        ...(method === 'stats' ? { lightness: input.lightness ?? 'match' } : {}),
      },
    });
    if ('error' in saved) return { error: saved.error, code: saved.code, status: 422 };
    return { entry: saved.entry };
  } catch (error) {
    return {
      error: `拟 LUT 失败：${error instanceof Error ? error.message : String(error)}`,
      code: 'LUT_FIT_FAILED',
      status: 502,
    };
  } finally {
    await unlink(sourceRaw).catch(() => undefined);
    await unlink(referenceRaw).catch(() => undefined);
  }
}
