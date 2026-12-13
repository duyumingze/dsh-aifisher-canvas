/**
 * 多 pass 效果的公共 shader（v1.142）。
 *
 * 为什么需要这一层：引擎一直是「一个节点一次 draw」，而模糊 / 眩光这类效果不可能一次画完 ——
 * 半径 64px 的高斯在单个 fragment 里要采几十个点，4K 预抖一拖就卡死。专业合成器（Blender 的
 * Glare、Nuke 的 Blur）都是「降采样 → 小图上做高斯 → 放大合成」，这里照同一套来：
 *
 *   ① `PASS_TO_LINEAR`  贴图 sRGB → 线性，并**预乘 alpha**（模糊颜色 × 不透明度的乘积，
 *      否则透明边缘会漏出黑边）；
 *   ② `PASS_DOWN`       2×2 盒式降采样（四次双线性采样），小图上做模糊便宜 4 倍；
 *   ③ `PASS_GAUSS`      可分离高斯，循环上限 24 级，σ 大就多跑几遍（σ_total = √n × σ）；
 *   ④ `PASS_FROM_LINEAR` 解除预乘 + 线性 → sRGB，放大回原尺寸（双线性放大本身就是一次插值）。
 *
 * 参数一律走 `u_p`（引擎统一上传 16 个 float），所以这些 pass 不需要额外的 uniform 声明。
 */

/** 原样拷贝（半径 0 / 没接上游时的兜底）。 */
export const PASS_IDENTITY = `
  fragColor = texture(u_tex, v_uv);
`;

/** sRGB → 线性，并按 alpha 预乘。 */
export const PASS_TO_LINEAR = `
  vec4 t = texture(u_tex, v_uv);
  fragColor = vec4(srgbToLinear(t.rgb) * t.a, t.a);
`;

/** 解除预乘 + 线性 → sRGB。放大回原尺寸也走这一趟。 */
export const PASS_FROM_LINEAR = `
  vec4 t = texture(u_tex, v_uv);
  vec3 c = t.rgb / max(t.a, 1e-4);
  fragColor = vec4(linearToSrgb(c), t.a);
`;

/**
 * 2×2 盒式降采样。
 * u_p[0]、u_p[1] = 目的像素在**源 UV 里**的半边长（= 0.5 / 目的宽高）。
 */
export const PASS_DOWN = `
  vec2 s = vec2(u_p[0], u_p[1]);
  vec4 sum =
    texture(u_tex, v_uv + vec2(-s.x, -s.y)) +
    texture(u_tex, v_uv + vec2( s.x, -s.y)) +
    texture(u_tex, v_uv + vec2(-s.x,  s.y)) +
    texture(u_tex, v_uv + vec2( s.x,  s.y));
  fragColor = sum * 0.25;
`;

/**
 * 按系数缩放（多级辉光叠加时给每一级配权重）。u_p[0] = 系数。
 */
export const PASS_SCALE = `
  fragColor = texture(u_tex, v_uv) * u_p[0];
`;

/**
 * 可分离高斯（一次只走一个方向）。
 *
 * u_p[0] σ（以**源纹理像素**为单位，不是 UV）
 * u_p[1..2] 方向（1,0 = 横 / 0,1 = 竖）
 * u_p[3] 最多采到第几级（引擎按 σ 算，上限 24）
 * u_p[4..5] 源纹理的 1/宽、1/高
 */
export const PASS_GAUSS = `
  vec2 texel = vec2(u_p[4], u_p[5]);
  vec2 stepUv = vec2(u_p[1], u_p[2]) * texel;
  float sigma = max(u_p[0], 0.05);
  vec4 sum = texture(u_tex, v_uv);
  float wsum = 1.0;
  for (int i = 1; i <= 24; i++) {
    if (float(i) > u_p[3]) break;
    float x = float(i) / sigma;
    float w = exp(-0.5 * x * x);
    sum += (texture(u_tex, v_uv + stepUv * float(i)) +
            texture(u_tex, v_uv - stepUv * float(i))) * w;
    wsum += 2.0 * w;
  }
  fragColor = sum / wsum;
`;

/** 高斯级数：σ 越大分几遍跑（每遍 ≤ 8 级刻度，总 σ = √n × 单遍 σ）。 */
export function gaussPasses(sigma: number): { passes: number; perPass: number } {
  const total = Math.max(0.2, sigma);
  const passes = Math.max(1, Math.ceil(total / 8));
  return { passes, perPass: total / Math.sqrt(passes) };
}

/** 单遍高斯最多采几级（3σ 覆盖 99.7% 能量；24 级够 σ=8）。 */
export function gaussTaps(sigma: number): number {
  return Math.max(1, Math.min(24, Math.ceil(sigma * 3)));
}
