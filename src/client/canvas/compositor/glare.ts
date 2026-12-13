/**
 * 眩光（Glare）—— v1.142，照 Blender 5.x 合成器 Glare 节点的四种类型炼化。
 *
 * 为什么单开一个文件：眩光不是一个 fragment 能算完的（阈值 → 降采样 → 高斯/光带/鬼影 →
 * 合成），它跟「模糊」共用 passes.ts 里的降采样与可分离高斯。这里只放：
 *   ① 参数口径（类型 / 质量 / 阈值 / 平滑 / 大小 / 混合 + 光带 / 鬼影的专属参数）；
 *   ② 纯函数 `glarePlan()`：把参数换算成 pass 计划（除数、σ、级数、方向数），可在 node 里测；
 *   ③ 四段 shader body（阈值 / 光带 / 鬼影 / 合成）。
 *
 * 口径对齐 Blender（用户 2026-12-13 的验收尺子：参数面要齐）：
 *   类型     Bloom 辉光 / Fog Glow 雾状 / Streaks 光带 / Ghosts 鬼影
 *   质量     高 / 中 / 低 —— 决定降采样倍率（2× / 3× / 4×），也就是「糊得多细」
 *   阈值     超过它的亮度才算光源（线性亮度，界面按 0–100%）
 *   平滑     阈值附近的软过渡（0 = 硬切会出现色阶台阶）
 *   大小     辉光半径（全分辨率下的 σ，px）
 *   混合     -100% = 只有原图 / 0 = 各一半 / +100% = 辉光全叠上去
 *   Streaks  光带条数 1–16、角度、衰减（每级递减，越大光带越短）
 *   Ghosts   迭代 2–5、色彩调制（每圈副本的色偏强度）
 */

import type { CompositorParamValue } from './graph';

export const GLARE_TYPES = ['bloom', 'fog', 'streaks', 'ghosts'] as const;
export type GlareType = (typeof GLARE_TYPES)[number];

export const GLARE_TYPE_LABELS: Record<GlareType, string> = {
  bloom: '辉光 · Bloom',
  fog: '雾状 · Fog Glow',
  streaks: '光带 · Streaks',
  ghosts: '鬼影 · Ghosts',
};

export const GLARE_QUALITIES = ['low', 'medium', 'high'] as const;
export type GlareQuality = (typeof GLARE_QUALITIES)[number];

export const GLARE_QUALITY_LABELS: Record<GlareQuality, string> = {
  low: '低 · 快',
  medium: '中',
  high: '高 · 细',
};

/** 质量 → 降采样倍率：小图上做模糊，倍率越大越便宜也越糊。 */
const QUALITY_DIVISOR: Record<GlareQuality, number> = { low: 4, medium: 3, high: 2 };

export interface GlareParams {
  type: GlareType;
  quality: GlareQuality;
  /** 线性亮度阈值 0..1。 */
  threshold: number;
  /** 阈值软过渡 0..1。 */
  smoothness: number;
  /** 全分辨率 σ（px）。 */
  size: number;
  /** 混合 -1..1。 */
  mix: number;
  /** 光带条数 1..16。 */
  streaks: number;
  /** 光带角度（度）。 */
  angle: number;
  /** 每级衰减 0..1（越大光带越长）。 */
  fade: number;
  /** 鬼影轮数 2..5。 */
  iterations: number;
  /** 鬼影色彩调制 0..1。 */
  colorMod: number;
}

const numberOr = (value: CompositorParamValue | undefined, fallback: number): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const asType = (value: CompositorParamValue | undefined): GlareType =>
  typeof value === 'string' && (GLARE_TYPES as readonly string[]).includes(value)
    ? (value as GlareType)
    : 'bloom';

const asQuality = (value: CompositorParamValue | undefined): GlareQuality =>
  typeof value === 'string' && (GLARE_QUALITIES as readonly string[]).includes(value)
    ? (value as GlareQuality)
    : 'medium';

/** 节点参数 → 眩光参数（缺字段按默认补，坏值不抛）。 */
export function readGlareParams(params: Record<string, CompositorParamValue>): GlareParams {
  return {
    type: asType(params.glareType),
    quality: asQuality(params.glareQuality),
    threshold: Math.min(0.999, Math.max(0, numberOr(params.glareThreshold, 0.75))),
    smoothness: Math.min(1, Math.max(0, numberOr(params.glareSmoothness, 0.1))),
    size: Math.max(0, numberOr(params.glareSize, 32)),
    mix: Math.max(-1, Math.min(1, numberOr(params.glareMix, 0))),
    streaks: Math.round(Math.max(1, Math.min(16, numberOr(params.glareStreaks, 4)))),
    angle: numberOr(params.glareAngle, 0),
    fade: Math.max(0.05, Math.min(1, numberOr(params.glareFade, 0.85))),
    iterations: Math.round(Math.max(2, Math.min(5, numberOr(params.glareIterations, 4)))),
    colorMod: Math.min(1, Math.max(0, numberOr(params.glareColorMod, 0.33))),
  };
}

export interface GlarePlan {
  divisor: number;
  /** 低分辨率下的 σ。 */
  sigmaLow: number;
  /** 单遍高斯采几级。 */
  taps: number;
  /** 光带条数（只有 streaks 用）。 */
  streakCount: number;
  /** 鬼影轮数（只有 ghosts 用）。 */
  ghostIterations: number;
  /** 合成时的总增益：0 = 只有原图，1 = 辉光全加。 */
  gain: number;
}

/**
 * 参数 → pass 计划（纯函数，回归直接断言数字）。
 *
 * σ 换算：用户给的「大小」是全分辨率下的 σ；降采样 divisor 倍后 σ 等比缩小，
 * 但下限 0.6 —— 小图上一级高斯采不出区别，硬做只会白白多一次 pass。
 */
export function glarePlan(params: GlareParams, width: number, height: number): GlarePlan {
  const divisor = QUALITY_DIVISOR[params.quality];
  const limit = Math.max(1, Math.min(width, height) / divisor);
  // 半径最多到低分辨率短边的 1/4，再大整张图都糊成一片（Blender 的 Size 上限同理）
  const sigmaLow = Math.max(0.6, Math.min(limit / 4, params.size / divisor));
  const taps = Math.max(1, Math.min(24, Math.ceil(sigmaLow * 3)));
  return {
    divisor,
    sigmaLow,
    taps,
    streakCount: params.streaks,
    ghostIterations: params.iterations,
    gain: (params.mix + 1) / 2,
  };
}

/* ------------------------------------------------------------------ */
/* shader body（u_p 的槽位见每段注释；参数顺序由引擎的 pass 调用决定）    */
/* ------------------------------------------------------------------ */

/**
 * 阈值：线性亮度超过阈值的那部分单独拎出来（保持色相）。
 * u_p[0] 阈值 / u_p[1] 软过渡
 */
export const GLARE_THRESHOLD_BODY = `
  vec4 t = texture(u_tex, v_uv);
  vec3 c = srgbToLinear(t.rgb);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float knee = max(0.001, u_p[1]);
  float weight = smoothstep(u_p[0], u_p[0] + knee, luma);
  float excess = max(luma - u_p[0], 0.0) / max(luma, 0.0001);
  fragColor = vec4(c * excess * weight, 1.0);
`;

/**
 * 单方向光带。
 * u_p[0] 每级位移（源纹理像素）/ u_p[1] 衰减 / u_p[2] 最大级数 /
 * u_p[3] 角度（度）/ u_p[4..5] 源纹理 1/宽高
 */
export const GLARE_STREAK_BODY = `
  vec2 texel = vec2(u_p[4], u_p[5]);
  float a = u_p[3] * 0.0174532925;
  vec2 stepUv = vec2(cos(a), sin(a)) * texel * max(1.0, u_p[0]);
  float w = 1.0;
  vec4 sum = texture(u_tex, v_uv);
  float wsum = 1.0;
  for (int i = 1; i <= 24; i++) {
    if (float(i) > u_p[2]) break;
    w *= u_p[1];
    sum += (texture(u_tex, clamp(v_uv + stepUv * float(i), 0.0, 1.0)) +
            texture(u_tex, clamp(v_uv - stepUv * float(i), 0.0, 1.0))) * w;
    wsum += 2.0 * w;
  }
  fragColor = sum / max(wsum, 0.0001);
`;

/**
 * 鬼影：把高光按「逐圈缩小 + 旋转偏移」叠几层，每层带一点色偏。
 * u_p[0] 轮数 / u_p[1] 色彩调制 / u_p[2] 角度（度）/ u_p[3] 偏移（源纹理像素）/
 * u_p[4..5] 源纹理 1/宽高
 */
export const GLARE_GHOSTS_BODY = `
  vec2 texel = vec2(u_p[4], u_p[5]);
  float count = max(1.0, u_p[0]);
  float modA = u_p[1];
  float base = u_p[2] * 0.0174532925;
  float dist = max(1.0, u_p[3]);
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  float scale = 1.0;
  for (int i = 0; i < 5; i++) {
    if (float(i) >= count) break;
    float k = float(i) + 1.0;
    vec2 off = vec2(cos(base * k), sin(base * k)) * texel * dist * k;
    vec2 uv = clamp((v_uv - 0.5) / max(0.05, scale) + 0.5 + off, 0.0, 1.0);
    vec3 c = texture(u_tex, uv).rgb;
    // 每圈色偏：第一圈偏暖、第二圈偏冷，交替开（0 = 不上色）
    vec3 tint = vec3(1.0 + modA * 0.6, 1.0 - modA * 0.2, 1.0 + modA * 0.15);
    sum += c * tint;
    wsum += 1.0;
    scale *= 0.82;
  }
  fragColor = vec4(sum / max(wsum, 1.0), 1.0);
`;

/**
 * 合成：原图（线性）+ 眩光 × 增益，最后编码回 sRGB。
 * u_p[0] 增益（0..1，已含混合与光带归一化）
 * u_tex = 原图；u_tex2 = 眩光（低分辨率纹理，双线性放大）
 */
export const GLARE_COMPOSITE_BODY = `
  vec4 base = texture(u_tex, v_uv);
  vec3 baseLinear = srgbToLinear(base.rgb);
  vec3 glare = texture(u_tex2, v_uv).rgb;
  vec3 outColor = baseLinear + glare * clamp(u_p[0], 0.0, 1.0);
  fragColor = vec4(linearToSrgb(outColor), base.a);
`;
