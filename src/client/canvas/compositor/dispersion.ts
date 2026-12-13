/**
 * 色散（v1.141）：把 Blender 合成器组「Dispersion」（合成器色散 v1.0）的迭代位移
 * 炼成一张「位置 + 每通道权重」的采样表，单 pass 按表加权采样。
 *
 * 源组的每一轮都是
 *
 *     Img ← Displace(Img × w, s(j)·F) + Img
 *
 * 位移作用在**整张累积图**上，展开就是「输入的一次线性组合」——每个采样点的位置是
 * 步长的子集和 Σ_{j∈J} s(j)、权重是 Π_{j∈J} w(j)。子集和把 2^N 个落点摊成一条连续的
 * 钟形色带，所以单 pass 只要按同一条钟形加权采样，观感就与 N 轮递归一致；
 * 这也是为什么**轮数一低色带就出台阶**（落点稀疏），轮数高了才平滑。
 *
 * 形状不是估的：用 Blender 5.4 直接渲 5.4 那个文件（Repeat Zone 组能跑），
 * 打 256px 冲激图、位移 60px、逐个轮数量冲激响应，得到下面这张实测表
 * （位置/重心/标准差都以「位移场长度」为单位，跨分辨率通用）：
 *
 *   轮数  跨度                红重心/标准差        绿重心/标准差        蓝重心/标准差
 *    1   −0.500..−0.200     −0.500 / 0.000      −0.350 / 0.150     −0.200 / 0.000
 *    2   −0.500..−0.017     −0.451 / 0.081      −0.258 / 0.135     −0.066 / 0.081
 *    4   −0.483..+0.200     −0.353 / 0.107      −0.142 / 0.139     +0.070 / 0.107
 *    8   −0.483..+0.383     −0.265 / 0.117      −0.050 / 0.145     +0.165 / 0.117
 *   12   −0.483..+0.467     −0.224 / 0.120      −0.008 / 0.147     +0.207 / 0.120
 *   16   −0.483..+0.517     −0.199 / 0.120      +0.017 / 0.147     +0.232 / 0.120
 *   24   −0.450..+0.550     −0.165 / 0.120      +0.050 / 0.147     +0.265 / 0.120
 *   48   −0.433..+0.567     −0.149 / 0.120      +0.067 / 0.147     +0.282 / 0.120
 *
 * 读出来的三件事：①跨度在 16 轮就饱和到 1.0（再多轮只加密不加长），而且**左右不对称**
 * （左边顶死在 −0.48，右边一路长到 +0.57）；②钟形宽度 8 轮以后基本不动（0.120/0.147）；
 * ③重心随轮数往外挪、最后顶在 ∓0.15／+0.28——低轮数时红贴得很靠内、蓝很靠外，
 * 多轮后三个通道都被摊开、重心往中心收。所以这张表直接照抄实测值，轮数之间线性插值。
 *
 * 拖影以**原位为中心向两侧摊开**，不是单向甩出去——源组进循环前先按 −F·Σs/2 预位移了一次。
 * 轮数同时决定采样点数（3N+1，封顶 72）：轮数低就稀疏（看得见台阶），高了才平滑。
 */

/** 单 pass 里最多采多少个点（uniform 数组长度，进 shader 的常量）。 */
export const DISPERSION_MAX_TAPS = 72;

/** 源组的步长底数：s(j) = 0.3^√(j+1)。（跨度的来历：累计 0.3^√(j+1)，16 轮吃满） */
const STEP_BASE = 0.3;

/**
 * 实测剖面表（Blender 5.4 渲「合成器色散 v1.0」的 Dispersion 组，冲激图 + 位移 60px）。
 * 字段：轮数 / 左界 / 右界 / 红重心 / 绿重心 / 蓝重心 / 红标准差（蓝同红）/ 绿标准差。
 */
const PROFILES: ReadonlyArray<readonly [number, number, number, number, number, number, number, number]> = [
  [1, -0.5, -0.2, -0.5, -0.35, -0.2, 0, 0.15],
  [2, -0.5, -0.017, -0.451, -0.258, -0.066, 0.081, 0.135],
  [4, -0.483, 0.2, -0.353, -0.142, 0.07, 0.107, 0.139],
  [8, -0.483, 0.383, -0.265, -0.05, 0.165, 0.117, 0.145],
  [12, -0.483, 0.467, -0.224, -0.008, 0.207, 0.12, 0.147],
  [16, -0.483, 0.517, -0.199, 0.017, 0.232, 0.12, 0.147],
  [24, -0.45, 0.55, -0.165, 0.05, 0.265, 0.12, 0.147],
  [48, -0.433, 0.567, -0.149, 0.067, 0.282, 0.12, 0.147],
];

/** 标准差下限：1 轮时源组就是一根线（σ=0），别让权重算成 NaN。 */
const MIN_SIGMA = 0.004;

interface DispersionProfile {
  lo: number;
  hi: number;
  mean: [number, number, number];
  sigma: [number, number];
}

/** 按轮数取剖面：表内线性插值，两头夹住。 */
function profileFor(iterations: number): DispersionProfile {
  const n = Math.min(64, Math.max(1, iterations));
  let index = 0;
  while (index + 1 < PROFILES.length && PROFILES[index + 1][0] <= n) index += 1;
  const current = PROFILES[index];
  const next = PROFILES[Math.min(index + 1, PROFILES.length - 1)];
  const span = next[0] - current[0];
  const t = span > 0 ? Math.min(1, Math.max(0, (n - current[0]) / span)) : 0;
  const mix = (from: number, to: number): number => from + (to - from) * t;
  return {
    lo: mix(current[1], next[1]),
    hi: mix(current[2], next[2]),
    mean: [mix(current[3], next[3]), mix(current[4], next[4]), mix(current[5], next[5])],
    sigma: [Math.max(MIN_SIGMA, mix(current[6], next[6])), Math.max(MIN_SIGMA, mix(current[7], next[7]))],
  };
}

/**
 * 噪声函数（置换模式用）：单倍频 2D value noise，对应源文件里 Detail 2 / Roughness 0 的噪声场。
 * 注意这是**函数定义**，必须由引擎拼在 `void main()` 外面（body 只放 main 里的语句）。
 */
export function dispersionPrelude(): string {
  return `
float dispHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float dispNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = dispHash(i);
  float b = dispHash(i + vec2(1.0, 0.0));
  float c = dispHash(i + vec2(0.0, 1.0));
  float d = dispHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
`;
}

/** 一种采样点的权重表：位置（以场长为单位）+ 三通道权重。 */
export interface DispersionTaps {
  count: number;
  /** 每个点 4 个数：[位置, wR, wG, wB]，长度 = count × 4。 */
  data: Float32Array;
}

const tapCache = new Map<number, DispersionTaps>();

/** 迭代轮数收敛到 1..64 的整数。 */
export function normalizeIterations(value: unknown): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : 12;
  return Math.min(64, Math.max(1, Math.round(raw)));
}

/** 源组的步长序列：第 j 轮位移 = 场 × 0.3^√(j+1)。 */
export function dispersionSteps(iterations: number): number[] {
  const n = normalizeIterations(iterations);
  const steps: number[] = [];
  for (let j = 0; j < n; j += 1) steps.push(Math.pow(STEP_BASE, Math.sqrt(j + 1)));
  return steps;
}

/** 拖影跨度（以场长为单位）：实测表里右界减左界，16 轮后饱和在 1.0。 */
export function dispersionSpan(iterations: number): number {
  const profile = profileFor(normalizeIterations(iterations));
  return profile.hi - profile.lo;
}

/**
 * 给定轮数，算出采样表（带缓存）。
 *
 * 采样点在实测的 [左界, 右界] 上等距铺开，每通道按钟形取权——宽度不是直接抄表里的
 * 标准差，而是**反解**：表里那个标准差是在实测网格上量出来的，这里要在自己这套
 * 等距采样点上复现同一个标准差（钟形被采样点和边界截掉一截会变窄），所以对每个通道
 * 二分一个 σ，使离散权重的标准差等于实测值。重心取表里的实测重心。
 * 每通道各自归一化到 1 —— 场 = 0 时逐像素恒等。
 * 采样点数跟着轮数走（3N+1，封顶 72）：轮数低就稀疏（看得出台阶），高了才平滑。
 */
export function dispersionTaps(iterations: number): DispersionTaps {
  const n = normalizeIterations(iterations);
  const cached = tapCache.get(n);
  if (cached) return cached;

  const profile = profileFor(n);
  const count = Math.min(DISPERSION_MAX_TAPS, Math.max(7, n * 3 + 1));
  const data = new Float32Array(count * 4);
  const positions: number[] = [];
  for (let k = 0; k < count; k += 1) {
    const u = count === 1 ? 0 : profile.lo + ((profile.hi - profile.lo) * k) / (count - 1);
    positions.push(u);
    data[k * 4] = u;
  }

  const targets = [profile.mean[0], profile.mean[1], profile.mean[2]];
  const widths = [profile.sigma[0], profile.sigma[1], profile.sigma[0]];
  for (let c = 0; c < 3; c += 1) {
    const mean = targets[c];
    const target = widths[c];
    const sigma = solveSigma(positions, mean, target);
    let total = 0;
    for (let k = 0; k < count; k += 1) {
      const offset = (positions[k] - mean) / sigma;
      const weight = Math.exp(-0.5 * offset * offset);
      data[k * 4 + 1 + c] = weight;
      total += weight;
    }
    for (let k = 0; k < count; k += 1) {
      data[k * 4 + 1 + c] = data[k * 4 + 1 + c] / (total || 1);
    }
  }

  const result: DispersionTaps = { count, data };
  tapCache.set(n, result);
  return result;
}

/** 一条钟形在给定采样点上的标准差（权重归一后）。 */
function sigmaOf(positions: readonly number[], mean: number, sigma: number): number {
  let total = 0;
  let moment = 0;
  let square = 0;
  for (const u of positions) {
    const offset = (u - mean) / sigma;
    const weight = Math.exp(-0.5 * offset * offset);
    total += weight;
    moment += u * weight;
    square += u * u * weight;
  }
  if (total <= 0) return 0;
  const average = moment / total;
  return Math.sqrt(Math.max(0, square / total - average * average));
}

/**
 * 二分 σ，让「采样点上的钟形」的标准差等于实测值。
 * 标准差随 σ 单调增（σ→0 时退化成一个点、σ→大时趋于均匀），所以二分能收敛；
 * 目标超出这套采样点能表达的范围（低轮数时实测是「两端各一个尖」的 U 形）就取端点。
 */
function solveSigma(positions: readonly number[], mean: number, target: number): number {
  if (!(target > 1e-6)) return MIN_SIGMA;
  let low = 1e-3;
  let high = 4;
  if (sigmaOf(positions, mean, low) >= target) return low;
  if (sigmaOf(positions, mean, high) <= target) return high;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (sigmaOf(positions, mean, mid) < target) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}



/**
 * 色散效果的 shader body。参数按 PARAM_ORDER：
 *   0 强度 / 1 中心X / 2 中心Y / 3 无色散圈 / 4 缩放X / 5 缩放Y / 6 旋转 /
 *   7 红蓝互换 / 8 抖动 / 9 抖动幅度 / 10 畸变 / 11 模式（0 镜头 1 置换）/ 12 置换尺度。
 * 采样表走 u_disp（引擎按节点的迭代数上传）。
 */
export function dispersionShaderBody(): string {
  return `
    float strength = u_p[0];
    float centerX = u_p[1];
    float centerY = u_p[2];
    float clearR = u_p[3];
    float scaleX = u_p[4];
    float scaleY = u_p[5];
    float rotDeg = u_p[6];
    float swap = u_p[7];
    float jitter = u_p[8];
    vec2 jitterUv = u_texel * u_p[9];
    float distort = 1.0 - clamp(u_p[10], 0.0, 1.0);
    float useNoise = step(0.5, u_p[11]);
    float noiseScale = max(u_p[12], 0.05);
    // 位移场：镜头畸变走径向（中心为 0、越靠边缘越长），置换走噪声场。
    // 置换的幅度是实测的：Blender 5.4 原文件那张噪声场（Noise Texture scale 2.2 / detail 2，
    // 经 Relative To Pixel × Distortion 的 −0.5）换算成归一化位移后 sd ≈ 0.043、峰谷 ±0.12；
    // 本实现是单倍频 value noise（sd 0.29），所以系数取 0.043/0.29 ≈ 0.145，100% 时对齐原文件。
    vec2 raw;
    if (useNoise > 0.5) {
      vec2 np = v_uv * noiseScale;
      raw = (vec2(dispNoise(np), dispNoise(np + vec2(37.1, 11.7))) - 0.5) * 0.145 * max(strength, 0.0);
    } else {
      vec2 p = (v_uv * 2.0 - 1.0) - vec2(centerX, centerY);
      float D = max(strength, 0.0);
      float radial = 0.5 - 1.0 / (1.0 + sqrt(1.0 + sqrt(D) * (dot(p, p) - clearR)));
      raw = p * (radial * sqrt(D));
    }
    float ang = rotDeg * 0.0174532925;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 field = vec2(raw.x * cs - raw.y * sn, raw.x * sn + raw.y * cs) * vec2(scaleX, scaleY) * distort;

    float sw = step(0.5, swap);
    vec3 accR = vec3(0.0);
    vec3 accG = vec3(0.0);
    vec3 accB = vec3(0.0);
    for (int k = 0; k < ${DISPERSION_MAX_TAPS}; k++) {
      if (k >= u_dispCount) break;
      vec4 tap = u_disp[k];
      vec2 uv = v_uv + field * tap.x;
      if (jitter > 0.5) {
        vec2 hp = v_uv * 719.0 + vec2(float(k) * 13.7, float(k) * 7.3);
        float h1 = fract(sin(dot(hp, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
        float h2 = fract(sin(dot(hp, vec2(39.3468, 11.135))) * 24634.6345) - 0.5;
        uv += vec2(h1, h2) * jitterUv * 2.0;
      }
      // Extend（夹边）：源组的默认 Extension，画外的取样点贴边取，不丢样本、不变暗
      vec3 c = texture(u_tex, clamp(uv, vec2(0.0), vec2(1.0))).rgb;
      accR += c * mix(tap.y, tap.w, sw);
      accG += c * tap.z;
      accB += c * mix(tap.w, tap.y, sw);
    }
    fragColor = vec4(clamp(vec3(accR.r, accG.g, accB.b), 0.0, 1.0), texture(u_tex, v_uv).a);
  `;
}
