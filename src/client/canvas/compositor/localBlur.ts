/**
 * 局部模糊（Local Blur）—— v1.144。
 *
 * OpenToonz 的 Local Blur（`localblurfx.cpp`）用一张**参照图**控制每个像素的模糊量
 * （黑 = 不模糊、白 = 全模糊）。画布的调整层只有一个输入口，所以这里用**画面自身的亮度**
 * 当那张参照图：暗部保持清晰、亮部虚化。夜景、霓虹、逆光轮廓这些「只要亮的地方糊」的
 * 场景正好吃这一口；要反向（亮部清晰、暗部虚化）就开「反相」。
 *
 * 实现：整幅做一次高斯（复用引擎的 gaussBlur），再按亮度权重在原图与模糊结果之间插值。
 * 不需要逐像素变半径的多重采样，成本与普通模糊同级。
 */

import type { CompositorParamValue } from './graph';

export interface LocalBlurParams {
  /** 全分辨率 σ（px）。 */
  radius: number;
  /** 线性亮度阈值 0..1。 */
  threshold: number;
  /** 阈值附近的软过渡 0..1。 */
  softness: number;
  /** 强度 0..1。 */
  strength: number;
  /** 反相：亮部清晰、暗部虚化。 */
  invert: boolean;
}

const numberOr = (value: CompositorParamValue | undefined, fallback: number): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function readLocalBlurParams(params: Record<string, CompositorParamValue>): LocalBlurParams {
  return {
    radius: Math.max(0, Math.min(120, numberOr(params.localBlurRadius, 24))),
    threshold: Math.max(0, Math.min(0.999, numberOr(params.localBlurThreshold, 0.6))),
    softness: Math.max(0, Math.min(1, numberOr(params.localBlurSoftness, 0.2))),
    strength: Math.max(0, Math.min(1, numberOr(params.localBlurStrength, 1))),
    invert: params.localBlurInvert === true,
  };
}

/** 半分辨率下的 σ（背景模糊在 1/2 分辨率做）。 */
export function localBlurSigma(radius: number): number {
  return Math.max(0.4, radius / 4);
}

/**
 * 合成：按亮度权重在原图与模糊之间插值。
 * u_p[0] 阈值 / u_p[1] 柔化 / u_p[2] 强度 / u_p[3] 反相（1 = 亮部清晰）
 * u_tex = 原图（线性、预乘）、u_tex2 = 模糊结果（半分辨率，双线性放大）
 */
export const LOCAL_BLUR_COMPOSITE_BODY = `
  vec4 base = texture(u_tex, v_uv);
  vec4 blurred = texture(u_tex2, v_uv);
  vec3 baseLinear = srgbToLinear(base.rgb);
  float luma = dot(baseLinear, vec3(0.2126, 0.7152, 0.0722));
  float knee = max(0.001, u_p[1]);
  float w = smoothstep(u_p[0] - knee, u_p[0] + knee, luma);
  if (u_p[3] > 0.5) w = 1.0 - w;
  w *= clamp(u_p[2], 0.0, 1.0);
  vec4 mixed = mix(vec4(baseLinear * base.a, base.a), blurred, w);
  fragColor = vec4(linearToSrgb(mixed.rgb / max(mixed.a, 1e-4)), mixed.a);
`;
