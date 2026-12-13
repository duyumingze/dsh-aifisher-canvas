/**
 * 散景（Bokeh）—— v1.143。
 *
 * 摄影里的散景是「失焦的高光变成光圈形状的光斑」。OpenToonz 的 Bokeh Fx（iwa_bokehfx.cpp）
 * 是**参照图驱动**的（用一张黑白图当深度/模糊量）；合画布没有 Z 通道也没有第二输入口，
 * 所以这里走「镜头模型」：整幅按半径高斯柔化（背景失焦），再把阈值以上的高光压成圆形/
 * 六边形/八边形的光斑叠回去（点光源的孔径形状）。观感等价，不需要景深信息。
 *
 * 两段：
 *   - `BOKEH_DISC_BODY`：低分辨率上按黄金角螺旋采样「光圈」内的 48 个点求平均；
 *     多边形形状把采样点裁进正多边形（六边形/八边形光斑的边缘就是直的）。
 *   - `BOKEH_COMPOSITE_BODY`：背景模糊（线性、预乘）+ 光斑 × 强度。
 *
 * 柔化那一级复用引擎的 `gaussBlur`（passes.ts），所以散景也是多 pass 节点。
 */

import type { CompositorParamValue } from './graph';

/** 光圈形状：0 = 圆（全开），1 = 六边形（6 叶），2 = 八边形（8 叶）。 */
export const BOKEH_SHAPES = [0, 1, 2] as const;
export type BokehShape = (typeof BOKEH_SHAPES)[number];

export const BOKEH_SHAPE_LABELS: Record<BokehShape, string> = {
  0: '圆形 · 全开光圈',
  1: '六边形 · 6 叶光圈',
  2: '八边形 · 8 叶光圈',
};

/** 形状 → 光圈叶片数（0 = 圆）。 */
export const BOKEH_BLADES: Record<BokehShape, number> = { 0: 0, 1: 6, 2: 8 };

export interface BokehParams {
  /** 全分辨率下的模糊 σ（px）与光斑半径同源。 */
  radius: number;
  /** 线性亮度阈值 0..1：超过才当点光源。 */
  threshold: number;
  /** 光斑强度 0..3（界面 0–300%）。 */
  gain: number;
  shape: BokehShape;
  /** 光斑旋转（度）。 */
  rotation: number;
}

const numberOr = (value: CompositorParamValue | undefined, fallback: number): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function readBokehParams(params: Record<string, CompositorParamValue>): BokehParams {
  const rawShape = Math.round(numberOr(params.bokehShape, 0));
  const shape = (rawShape >= 0 && rawShape <= 2 ? rawShape : 0) as BokehShape;
  return {
    radius: Math.max(0, Math.min(120, numberOr(params.bokehRadius, 24))),
    threshold: Math.max(0, Math.min(0.999, numberOr(params.bokehThreshold, 0.7))),
    gain: Math.max(0, Math.min(3, numberOr(params.bokehGain, 1))),
    shape,
    rotation: numberOr(params.bokehRotation, 0),
  };
}

export interface BokehPlan {
  /** 光斑/高光这一级的降采样倍率。 */
  divisor: number;
  /** 低分辨率下的光斑半径（px）。 */
  radiusLow: number;
  /** 背景柔化的 σ（半分辨率下）。 */
  sigmaHalf: number;
  /** 光圈采样点数（固定 48，够平滑又不至于在 1/3 分辨率上打爆）。 */
  taps: number;
}

/**
 * 参数 → pass 计划（纯函数，回归直接断言数字）。
 *
 * 换算口径：用户给的「半径」是全分辨率下的 σ；背景模糊在半分辨率做，所以 σ 减半；
 * 光斑在 1/3 分辨率做，半径按 1/3 缩。下限 0.6 —— 小图上一级采样没有意义。
 */
export function bokehPlan(params: BokehParams, width: number, height: number): BokehPlan {
  const divisor = 3;
  const limit = Math.max(1, Math.min(width, height) / divisor);
  const radiusLow = Math.max(0.6, Math.min(limit / 2.5, params.radius / divisor));
  return {
    divisor,
    radiusLow,
    sigmaHalf: Math.max(0.4, params.radius / 4),
    taps: 48,
  };
}

/**
 * 光圈采样（散景光斑）。
 * u_p[0] 低分辨率半径 / u_p[1] 叶片数（0 = 圆）/ u_p[2] 旋转（弧度）/
 * u_p[3] 采样点数 / u_p[4..5] 源纹理 1/宽高
 */
export const BOKEH_DISC_BODY = `
  float radius = max(0.5, u_p[0]);
  float blades = u_p[1];
  float rot = u_p[2];
  float taps = clamp(u_p[3], 4.0, 64.0);
  vec2 texel = vec2(u_p[4], u_p[5]);
  vec4 sum = vec4(0.0);
  for (int i = 0; i < 64; i++) {
    if (float(i) >= taps) break;
    // 黄金角螺旋：低点数也不会出现放射状条纹
    float t = (float(i) + 0.5) / taps;
    float r = sqrt(t) * radius;
    float a = float(i) * 2.39996323 + rot;
    if (blades > 2.5) {
      // 把采样点裁进正多边形（内切圆 / 外接圆的比例随角度变化）
      float seg = 6.2831853 / blades;
      float m = mod(a, seg) - seg * 0.5;
      r = min(r, radius * cos(seg * 0.5) / max(cos(m), 0.05));
    }
    sum += texture(u_tex, clamp(v_uv + vec2(cos(a), sin(a)) * r * texel, 0.0, 1.0));
  }
  fragColor = sum / max(taps, 1.0);
`;

/**
 * 合成：背景模糊（线性、预乘）+ 光斑 × 强度。
 * u_p[0] 光斑强度；u_tex = 背景（低分辨率，双线性放大），u_tex2 = 光斑
 */
export const BOKEH_COMPOSITE_BODY = `
  vec4 base = texture(u_tex, v_uv);
  vec3 spots = texture(u_tex2, v_uv).rgb;
  fragColor = vec4(linearToSrgb(base.rgb + spots * u_p[0]), base.a);
`;
