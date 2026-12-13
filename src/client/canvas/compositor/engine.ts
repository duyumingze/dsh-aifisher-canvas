/**
 * 合成器求值引擎（WebGL2）—— 一个效果一个 fragment shader，节点结果落在 FBO 上。
 *
 * 三条硬约束（决定了「像不像专业调色软件」）：
 *   1. **中间纹理用 RGBA16F**（有 EXT_color_buffer_float 时）：8bit 下 lift/gamma/gain
 *      一叠就 banding，高光也会被截断；
 *   2. **计算在 linear**：贴图是 sRGB 编码，进 shader 先转线性，出结果再编码回 sRGB
 *      （唯一例外是「色彩平衡」：它按亮度分区、数字是百分数，必须留在显示域，
 *      见 compositor/colorBalance.ts 里的说明）；
 *   3. **按节点缓存**：key = 参数 + 上游版本。拖滑块只重算该节点及其下游，
 *      否则 4K 图一拖就卡死（Composite 现在就是全量重画）。
 *
 * 参数传递用统一 `u_p[16]` 数组：效果作者只写 shader 和 PARAM_ORDER，
 * 绑定逻辑不用逐个效果手写。
 *
 * 上游引用是 `{node, port}` 而不是裸 nodeId：输入节点有 N 个输出口，
 * 每口一张不同的图，光靠 nodeId 分不出来。
 */

import {
  evaluationOrder,
  inputSlots,
  isAlphaInputPort,
  paramsOf,
  slotOfInputPort,
  specOf,
  type CompositorGraph,
  type CompositorInputImage,
  type CompositorInputSlot,
  type CompositorKind,
  type CompositorNode,
} from './graph';
import { buildCurveLut, curvesAreIdentity, type CurveParams } from './curves';
import { colorBalanceShaderBody } from './colorBalance';
import {
  BOKEH_COMPOSITE_BODY,
  BOKEH_DISC_BODY,
  BOKEH_BLADES,
  bokehPlan,
  readBokehParams,
} from './bokeh';
import {
  LOCAL_BLUR_COMPOSITE_BODY,
  localBlurSigma,
  readLocalBlurParams,
} from './localBlur';
import { DISPERSION_MAX_TAPS, dispersionPrelude, dispersionShaderBody, dispersionTaps } from './dispersion';
import {
  GLARE_COMPOSITE_BODY,
  GLARE_GHOSTS_BODY,
  GLARE_STREAK_BODY,
  GLARE_THRESHOLD_BODY,
  glarePlan,
  readGlareParams,
} from './glare';
import {
  PASS_DOWN,
  PASS_FROM_LINEAR,
  PASS_GAUSS,
  PASS_IDENTITY,
  PASS_SCALE,
  PASS_TO_LINEAR,
  gaussPasses,
  gaussTaps,
} from './passes';
import { identityCube, type LutCube } from './lutCube';
import { loadLutCube } from './lutClient';
import type { ScopeImage } from './scopes';

const MAX_PARAMS = 16;

/** 上游引用：哪个节点的哪个输出口。 */
export interface UpstreamRef {
  node: string;
  port: number;
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/** 每个效果的 shader 头；效果 body 只写 main 里的计算。 */
const FRAGMENT_HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform float u_p[${MAX_PARAMS}];

float srgbToLinear1(float c) {
  return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}
vec3 srgbToLinear(vec3 c) {
  return vec3(srgbToLinear1(c.r), srgbToLinear1(c.g), srgbToLinear1(c.b));
}
vec3 linearToSrgb(vec3 c) {
  c = max(c, 0.0);
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}
`;

/** 参数顺序：决定 node.params 的哪个字段进 u_p 的哪个槽。 */
const PARAM_ORDER: Partial<Record<CompositorKind, string[]>> = {
  brightnessContrast: ['brightness', 'contrast'],
  colorBalance: [
    'liftR',
    'liftG',
    'liftB',
    'gammaR',
    'gammaG',
    'gammaB',
    'gainR',
    'gainG',
    'gainB',
    'offsetR',
    'offsetG',
    'offsetB',
  ],
  whiteBalance: ['temperature', 'tint'],
  exposure: ['exposure'],
  gamma: ['gamma'],
  hueSaturation: ['hue', 'saturation', 'lightness'],
  // LUT（v1.132）：强度是唯一进 u_p 的数字（lutId 是字符串，靠纹理绑定传）
  lut3d: ['lutStrength'],
  vignette: ['amount', 'softness', 'roundness'],
  grain: ['amount'],
  // 色散（v1.141）：两个节点参数表完全一致，采样表见 compositor/dispersion.ts。
  // 迭代数不进 u_p（它只决定采样表的密度，引擎按它上传 u_disp）；dispType 是枚举，
  // paramFloats 把 'noise' 写成 1、'lens' 写成 0。
  lensDispersion: [
    'dispersion',
    'centerX',
    'centerY',
    'dispRadius',
    'dispScaleX',
    'dispScaleY',
    'rotation',
    'redBlue',
    'jitter',
    'jitterAmount',
    'distortion',
    'dispType',
    'noiseScale',
  ],
  prismDispersion: [
    'dispersion',
    'centerX',
    'centerY',
    'dispRadius',
    'dispScaleX',
    'dispScaleY',
    'rotation',
    'redBlue',
    'jitter',
    'jitterAmount',
    'distortion',
    'dispType',
    'noiseScale',
  ],
  sharpen: ['amount'],
  blur: ['radius'],
  // 方向模糊 / 镜头畸变（v1.143）：单 pass，参数顺序即 u_p 槽位。
  directionalBlur: ['angle', 'blurLength', 'bidirectional', 'blurFilter'],
  lensDistortion: ['barrelAmount', 'barrelCenterX', 'barrelCenterY', 'barrelScale'],
  // 光斑 / 流动模糊（v1.145）：都是单 pass。
  lightSpot: ['spotX', 'spotY', 'spotRadius', 'spotIntensity', 'spotSoftness'],
  flowBlur: ['angle', 'blurLength', 'flowJitter', 'flowSeed'],
  transform: ['translateX', 'translateY', 'scale', 'rotation', 'coords'],
  // 放置（v1.101）：x / y / 宽 / 高 都是**归一化**的（0..1，相对文档画布，y 为左下原点）
  place: ['placeX', 'placeY', 'placeWidth', 'placeHeight'],
  mix: ['factor'],
  alphaOver: ['factor'],
  ellipseMask: ['width', 'height', 'softness', 'invert'],
  boxMask: ['width', 'height', 'softness', 'invert'],
  gradientMask: ['angle', 'offset', 'softness', 'invert'],
  paintMask: ['invert'],
};

/** 混合模式 → shader 里的整数 id（W3C Compositing Level 1 的顺序）。 */
export const MIX_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'colorDodge',
  'colorBurn',
  'hardLight',
  'softLight',
  'difference',
  'exclusion',
  'add',
  'subtract',
] as const;

export const MIX_MODE_LABELS: Record<(typeof MIX_MODES)[number], string> = {
  normal: '正常',
  multiply: '正片叠底',
  screen: '滤色',
  overlay: '叠加',
  darken: '变暗',
  lighten: '变亮',
  colorDodge: '颜色减淡',
  colorBurn: '颜色加深',
  hardLight: '强光',
  softLight: '柔光',
  difference: '差值',
  exclusion: '排除',
  add: '相加',
  subtract: '相减',
};

/**
 * 色散的采样表与 shader body 在 compositor/dispersion.ts（v1.141 起）。
 */
/** 各效果的 body。参数按 PARAM_ORDER 取。 */
const EFFECT_BODIES: Partial<Record<CompositorKind, string>> = {
  brightnessContrast: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    c = c * (1.0 + u_p[0]);
    c = (c - 0.5) * (1.0 + u_p[1]) + 0.5;
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  // 四轮调色：暗部 / 中灰 / 亮部 / 偏移 各管一段亮度（用户 2026-11-12：
  // 「调暗部会动全局，调高光会动别的」→ 改成显示域 + 亮度分区，公式与常数在
  // compositor/colorBalance.ts，jsdom 回归验的是那里的参考实现）。
  colorBalance: colorBalanceShaderBody(),
  whiteBalance: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    // 以 5600K 为中性：色温每翻一倍，红/蓝增益按对数各走一段（近似 Planckian 轴）
    float kelvin = clamp(u_p[0], 1000.0, 20000.0);
    float stops = log2(kelvin / 5600.0);
    vec3 gain = vec3(exp2(stops * 0.25), 1.0, exp2(-stops * 0.30));
    // 色调：绿→洋红（负 = 偏绿，正 = 偏洋红）
    float tint = clamp(u_p[1], -1.0, 1.0);
    gain.g *= exp2(-tint * 0.32);
    gain.r *= exp2(tint * 0.10);
    gain.b *= exp2(tint * 0.10);
    c *= gain;
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  curves: `
    vec4 texel = texture(u_tex, v_uv);
    // 曲线在 sRGB 域逐通道查表（8bit 在暗部的精度比 scene-linear 好，和 PS/达芬奇一致）
    vec3 s = clamp(texel.rgb, 0.0, 1.0);
    vec3 mapped;
    mapped.r = texture(u_lut, vec2((s.r * 255.0 + 0.5) / 256.0, 0.5)).r;
    mapped.g = texture(u_lut, vec2((s.g * 255.0 + 0.5) / 256.0, 0.5)).g;
    mapped.b = texture(u_lut, vec2((s.b * 255.0 + 0.5) / 256.0, 0.5)).b;
    fragColor = vec4(mapped, texel.a);
  `,
  exposure: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb) * exp2(u_p[0]);
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  // LUT（v1.132）：`.cube` 的语义是「显示域信号进、显示域信号出」（PS / 达芬奇 / Resolve
  // 都这么用），所以**不**转线性，直接拿 8bit 编码值查 3D 表（三线性过滤交给 GPU）。
  // 强度 k：mix(原值, LUT 结果, k)，k>1 时是外插（参照插件演示里的 120%）。
  lut3d: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 s = clamp(texel.rgb, 0.0, 1.0);
    vec3 mapped = texture(u_lut3d, s).rgb;
    vec3 outC = s + (mapped - s) * u_p[0];
    fragColor = vec4(clamp(outC, 0.0, 1.0), texel.a);
  `,
  gamma: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    c = pow(max(c, 0.0), vec3(1.0 / max(0.05, u_p[0])));
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  hueSaturation: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    // 色相旋转用 YIQ 近似，够用且不像 HSV 往返那样在低饱和处抖动
    float angle = u_p[0] * 6.2831853;
    float cosA = cos(angle), sinA = sin(angle);
    mat3 hue = mat3(
      0.299 + 0.701 * cosA + 0.168 * sinA, 0.587 - 0.587 * cosA + 0.330 * sinA, 0.114 - 0.114 * cosA - 0.497 * sinA,
      0.299 - 0.299 * cosA - 0.328 * sinA, 0.587 + 0.413 * cosA + 0.035 * sinA, 0.114 - 0.114 * cosA + 0.292 * sinA,
      0.299 - 0.300 * cosA + 1.250 * sinA, 0.587 - 0.588 * cosA - 1.050 * sinA, 0.114 + 0.886 * cosA - 0.203 * sinA
    );
    c = hue * c;
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(luma), c, 1.0 + u_p[1]);
    c = c * (1.0 + u_p[2]);
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  vignette: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    vec2 d = (v_uv - 0.5) * vec2(1.0, mix(1.0, 0.6, u_p[2]));
    float r = length(d) * 1.41421356;
    float edge = smoothstep(0.0, max(0.001, 1.0 - u_p[1]), r);
    c *= 1.0 - u_p[0] * edge;
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  grain: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    float n = fract(sin(dot(v_uv * 1024.0, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    c += n * u_p[0];
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  lensDispersion: dispersionShaderBody(),
  prismDispersion: dispersionShaderBody(),
  /**
   * 方向模糊（OpenToonz Directional Blur 口径）：沿 angle 方向、长 blurLength 像素采样。
   * u_p[2] 双向（1 = 以中心向两头摊），u_p[3] 滤镜类型（0 线性 / 1 高斯 / 2 平坦）。
   */
  directionalBlur: `
    float a = u_p[0] * 0.0174532925;
    vec2 dir = vec2(cos(a), sin(a)) * u_texel * max(0.0, u_p[1]);
    bool bi = u_p[2] > 0.5;
    float start = bi ? -0.5 : 0.0;
    float end = bi ? 0.5 : 1.0;
    vec4 sum = vec4(0.0);
    float wsum = 0.0;
    for (int i = 0; i <= 24; i++) {
      float t = float(i) / 24.0;
      float x = mix(start, end, t);
      float w = 1.0;
      if (u_p[3] < 0.5) w = max(0.0, 1.0 - abs(x) * 2.0);
      else if (u_p[3] < 1.5) w = exp(-(x * x) / 0.125);
      vec4 s = texture(u_tex, clamp(v_uv + dir * x, 0.0, 1.0));
      sum += s * w;
      wsum += w;
    }
    fragColor = sum / max(wsum, 0.0001);
  `,
  /**
   * 光斑（v1.145）：以中心为原点加一团光，软边按半径百分比收。
   * 加色叠在线性域，所以叠在夜景上就是灯晕，不会把黑位提灰。
   */
  lightSpot: `
    float aspect = max(0.0001, u_texel.y / u_texel.x);
    vec2 p = v_uv - (vec2(u_p[0], u_p[1]) + 0.5);
    p.x *= aspect;
    float radius = max(0.01, u_p[2] * 0.5);
    float soft = clamp(u_p[4], 0.0, 1.0) * radius;
    float d = length(p);
    float core = 1.0 - smoothstep(radius - soft, radius, d);
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    vec3 glow = vec3(1.0, 0.96, 0.88) * core * max(0.0, u_p[3]);
    fragColor = vec4(linearToSrgb(c + glow), texel.a);
  `,
  /**
   * 流动模糊（v1.145）：沿方向拖影，每一级偏移按确定性噪声横向抖一点，
   * 拖影边缘会散成「流动」的丝，而不是方向模糊那种干净的一条。
   */
  flowBlur: `
    float a = u_p[0] * 0.0174532925;
    vec2 dir = vec2(cos(a), sin(a)) * u_texel * max(0.0, u_p[1]);
    float jitter = max(0.0, u_p[2]) * 0.08;
    float seed = u_p[3];
    vec4 sum = texture(u_tex, v_uv);
    float wsum = 1.0;
    for (int i = 1; i <= 16; i++) {
      float t = float(i) / 16.0;
      float n = fract(sin(float(i) * 12.9898 + seed * 78.233) * 43758.5453) - 0.5;
      vec2 off = dir * (t - 0.5) + vec2(n, -n) * u_texel * jitter * float(i);
      sum += texture(u_tex, clamp(v_uv + off, 0.0, 1.0));
      wsum += 1.0;
    }
    fragColor = sum / wsum;
  `,
  /**
   * 镜头畸变（OpenToonz Barrel Distortion 口径）：以中心为原点按 r² 缩放。
   * 正值 = 桶形（边缘外凸）、负值 = 枕形；barrelScale 用于裁掉畸变后的空边。
   */
  lensDistortion: `
    float aspect = max(0.0001, u_texel.y / u_texel.x);
    vec2 center = vec2(u_p[1], u_p[2]) + 0.5;
    vec2 p = v_uv - center;
    p.x *= aspect;
    float r2 = dot(p, p);
    float k = clamp(u_p[0], -0.95, 0.95);
    vec2 uv = p * (1.0 + k * r2) / max(0.2, u_p[3]);
    uv.x /= aspect;
    uv += center;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      fragColor = vec4(0.0);
    } else {
      fragColor = texture(u_tex, uv);
    }
  `,
  sharpen: `
    vec4 texel = texture(u_tex, v_uv);
    vec3 c = srgbToLinear(texel.rgb);
    vec2 o = u_texel * 1.5;
    vec3 blur =
      srgbToLinear(texture(u_tex, v_uv + vec2(-o.x, 0.0)).rgb) +
      srgbToLinear(texture(u_tex, v_uv + vec2(o.x, 0.0)).rgb) +
      srgbToLinear(texture(u_tex, v_uv + vec2(0.0, -o.y)).rgb) +
      srgbToLinear(texture(u_tex, v_uv + vec2(0.0, o.y)).rgb);
    blur *= 0.25;
    c = c + (c - blur) * u_p[0] * 2.0;
    fragColor = vec4(linearToSrgb(c), texel.a);
  `,
  transform: `
    vec2 uv = v_uv - 0.5;
    float a = -u_p[3] * 0.0174532925;
    uv = mat2(cos(a), sin(a), -sin(a), cos(a)) * uv;
    // 平移：global 沿画面轴；local 沿图层自己旋转后的轴（Blender 的 Local）。
    // u_p[4] 是 coords 的布尔位（engine.paramFloats 把 'local' 写成 1）。
    // 符号（v1.137 修）：translate 走「画面 y 向上」口径（和 place / 指针 / 参数面板一致），
    // 采样位置是 v - shift，所以 shift 直接用 +translate。以前写成 -u_p[1]，
    // 结果预览里按 G 往上拖、画面反而往下走（用户 2026-12-13 报「上下是反着的」）。
    vec2 shift = vec2(u_p[0], u_p[1]);
    if (u_p[4] > 0.5) {
      float b = u_p[3] * 0.0174532925;
      shift = mat2(cos(b), sin(b), -sin(b), cos(b)) * shift;
    }
    uv = uv / max(0.01, u_p[2]) + 0.5 - shift;
    vec4 texel = (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) ? vec4(0.0) : texture(u_tex, uv);
    fragColor = texel;
  `,
  // 放置（v1.101）：把一张裁片贴回文档里的矩形，矩形之外一律**透明**（不是黑）。
  // 参数：x / y / width / height 归一化到文档（0..1），且 y 是**左下角原点**（v_uv 同向，
  // 底边 = 0、顶边 = 1）。host 下发的 bbox 是左上角原点的像素坐标，换算在 graph.ts 里做。
  place: `
    vec2 size = max(vec2(u_p[2], u_p[3]), vec2(0.0001));
    vec2 uv = (v_uv - vec2(u_p[0], u_p[1])) / size;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      fragColor = vec4(0.0);
    } else {
      fragColor = texture(u_tex, uv);
    }
  `,
  ellipseMask: `
    vec2 d = (v_uv - 0.5) / vec2(max(0.01, u_p[0]) * 0.5, max(0.01, u_p[1]) * 0.5);
    float inside = 1.0 - smoothstep(1.0 - u_p[2], 1.0, length(d));
    float a = u_p[3] > 0.5 ? 1.0 - inside : inside;
    fragColor = vec4(vec3(a), a);
  `,
  boxMask: `
    vec2 half_ = vec2(max(0.01, u_p[0]), max(0.01, u_p[1])) * 0.5;
    vec2 q = abs(v_uv - 0.5);
    float inside = (1.0 - smoothstep(half_.x - u_p[2] * 0.5, half_.x, q.x)) *
                   (1.0 - smoothstep(half_.y - u_p[2] * 0.5, half_.y, q.y));
    float a = u_p[3] > 0.5 ? 1.0 - inside : inside;
    fragColor = vec4(vec3(a), a);
  `,
  gradientMask: `
    float a = -u_p[0] * 0.0174532925;
    vec2 dir = vec2(cos(a), sin(a));
    float t = dot(v_uv - 0.5, dir) + 0.5 + u_p[1];
    float edge = max(0.001, u_p[2]);
    float v = smoothstep(0.0, edge, t) * (1.0 - smoothstep(1.0 - edge, 1.0, t));
    if (u_p[3] > 0.5) v = 1.0 - v;
    fragColor = vec4(vec3(v), v);
  `,
  // 手绘蒙版：u_tex 绑的不是上游图像，而是节点里那张**黑白蒙版图**（见 ensureMask），
  // 上游只用来当绘制时的底图。输出是灰度遮罩，接「混合」的系数口按像素控混合量。
  paintMask: `
    float v = clamp(texture(u_tex, v_uv).r, 0.0, 1.0);
    if (u_p[0] > 0.5) v = 1.0 - v;
    fragColor = vec4(vec3(v), v);
  `,
};

/**
 * 双输入节点的 body（mix / alphaOver）。
 *
 * 混合节点的 A / B 与系数口径按 Blender 的 Mix 定（用户 2026-11-12：「系数默认是 1
 * 也就是白色时输出的是 b 端口，系数为 0 也就是黑色的时候输出的是 a 端口」）：
 *   A 口 = 基底（系数 0 时原样输出），B 口 = 混合层（系数 1 时输出混合结果，正常模式下就是 B）。
 * 所以混合公式一律以 A 为 backdrop、B 为 source；最后再按系数在 A 与混合结果之间插值。
 * alphaOver 是「A 盖在 B 上」的合成语义，不参与这套翻转。
 */
const DUAL_BODIES: Partial<Record<CompositorKind, string>> = {
  mix: `
    vec4 inA = texture(u_tex, v_uv);      // A 口（基底）
    vec4 inB = texture(u_tex2, v_uv);     // B 口（混合层）
    // 系数口（toPort=2）：接灰度/蒙版时按像素控混合量，乘在数值系数上（数值=1 时整张图接管）；
    // 没接线时绑的是一张全白 1×1，等价于只用数值系数。
    float f = clamp(u_p[0], 0.0, 1.0) * clamp(texture(u_tex3, v_uv).r, 0.0, 1.0);
    int mode = int(u_p[1] + 0.5);
    vec3 a = srgbToLinear(inA.rgb);
    vec3 b = srgbToLinear(inB.rgb);
    vec3 r = b;                                     // 正常：直接取 B
    if (mode == 1) r = a * b;                       // 正片叠底
    else if (mode == 2) r = 1.0 - (1.0 - a) * (1.0 - b);                    // 滤色
    else if (mode == 3) r = mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, a)); // 叠加（按基底 A 分界）
    else if (mode == 4) r = min(a, b);              // 变暗
    else if (mode == 5) r = max(a, b);              // 变亮
    else if (mode == 6) r = a / max(1.0 - b, 0.0001);                        // 颜色减淡
    else if (mode == 7) r = 1.0 - (1.0 - a) / max(b, 0.0001);                // 颜色加深
    else if (mode == 8) r = mix(2.0 * a * b, 1.0 - (1.0 - a) * (2.0 - 2.0 * b), step(0.5, b)); // 强光（按混合层 B 分界）
    else if (mode == 9) {                           // 柔光
      vec3 d = mix(((16.0 * a - 12.0) * a + 4.0) * a, sqrt(max(a, 0.0)), step(0.25, a));
      r = mix(a - (1.0 - 2.0 * b) * a * (1.0 - a), a + (2.0 * b - 1.0) * (d - a), step(0.5, b));
    }
    else if (mode == 10) r = abs(a - b);            // 差值
    else if (mode == 11) r = a + b - 2.0 * a * b;   // 排除
    else if (mode == 12) r = a + b;                 // 相加
    else if (mode == 13) r = a - b;                 // 相减
    // 系数 0 = A 口原样，系数 1 = 完整混合（正常模式下即 B 口）。
    vec3 outColor = mix(a, r, f);
    float alpha = mix(inA.a, inB.a, f);
    fragColor = vec4(linearToSrgb(outColor), alpha);
  `,
  alphaOver: `
    vec4 top = texture(u_tex, v_uv);
    vec4 bottom = texture(u_tex2, v_uv);
    float f = clamp(u_p[0], 0.0, 1.0);
    float topAlpha = top.a * f;
    vec3 c = mix(bottom.rgb, top.rgb, topAlpha);
    float a = topAlpha + bottom.a * (1.0 - topAlpha);
    fragColor = vec4(c, a);
  `,
};

/**
 * 三输入节点：mix 的 A / B / 系数。第三个 sampler 只在 tri 编译时声明，
 * 单/双输入节点不背这份 uniform。
 */
const TRIPLE_INPUTS = new Set<CompositorKind>(['mix']);

interface ProgramBundle {
  program: WebGLProgram;
  uTex: WebGLUniformLocation | null;
  uTex2: WebGLUniformLocation | null;
  uTex3: WebGLUniformLocation | null;
  uLut: WebGLUniformLocation | null;
  /** 3D LUT（v1.132）：只有 LUT 节点的 program 才声明它。 */
  uLut3d: WebGLUniformLocation | null;
  uTexel: WebGLUniformLocation | null;
  uParams: WebGLUniformLocation | null;
  /**
   * 色散（v1.141）的采样表：每个点 4 个数（位置 + R/G/B 权重），只有两个色散节点
   * 的 program 才声明这两个 uniform。迭代数按 CPU 侧算好的表上传，不再烘进 shader。
   */
  uDisp: WebGLUniformLocation | null;
  uDispCount: WebGLUniformLocation | null;
}

interface RenderTarget {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  width: number;
  height: number;
}

interface TargetCache {
  key: string;
  target: RenderTarget;
  version: number;
}

interface InputCache {
  url: string;
  texture: WebGLTexture;
  version: number;
  loading: boolean;
  /** 图片原始像素尺寸：α 遮罩通道按它建渲染目标（占位期是 0）。 */
  width?: number;
  height?: number;
}

/** α 遮罩通道的缓存：跟着输入图的版本走，图换了就整张重做。 */
interface AlphaCache {
  url: string;
  version: number;
  target: RenderTarget;
}

/** 手绘蒙版的黑白图缓存：一张 dataURL 只上传一次，改一笔（maskRev 变）才换。 */
interface MaskCache {
  data: string;
  texture: WebGLTexture;
  loading: boolean;
}

export class CompositorEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositorEngineError';
  }
}

/**
 * 一个合成器实例对应编辑器里的一块画布。
 * 生命周期跟随编辑器：close 时必须 destroy()，否则 GL 上下文与纹理不会释放。
 */
export class CompositorEngine {
  private gl: WebGL2RenderingContext;
  private canvas: HTMLCanvasElement;
  private vao: WebGLVertexArrayObject | null = null;
  private programs = new Map<string, ProgramBundle>();
  /**
   * 多 pass 效果（模糊 / 眩光）的中间结果（v1.142）。
   *
   * 与 `targets` 分开存：targets 是「节点 id → 输出」，这里是「blur.a / glare.small …」，
   * 不参与缓存判据（每次重算都整块覆盖），但尺寸一变必须重做成新的。
   */
  private scratch = new Map<string, RenderTarget>();
  /** 多 pass 用的 pass program（key 是 'pass.gaussH' 这类内部名，不是节点种类）。 */
  private passPrograms = new Map<string, ProgramBundle>();
  private targets = new Map<string, TargetCache>();
  private inputs = new Map<number, InputCache>();
  /** 手绘蒙版节点的黑白图（key = 节点 id）。 */
  private masks = new Map<string, MaskCache>();
  /**
   * 输入图 α 遮罩通道（key = 槽位序号）：把每张图的透明通道渲染成一张黑白遮罩。
   * 用户 2026-11-22：「加上阿尔法透明输出端口，输出来的是遮罩图」。
   */
  private alphas = new Map<number, AlphaCache>();
  /** 1×1 全白纹理：mix 的系数口没接线时用它，shader 里乘出来就等于「只用滑块」。 */
  private white: WebGLTexture | null = null;
  /** 1×1 全黑纹理：α 口在底图还没 decode 完时先用它（黑 = 没有不透明区域）。 */
  private black: WebGLTexture | null = null;
  /** 曲线 LUT：key = 四组控制点，最多留 12 张（拖滑块时每条曲线一张，够用）。 */
  private curveLuts = new Map<string, WebGLTexture>();
  /**
   * LUT 库的 3D 纹理（v1.132）：key = 库里的文件名（节点参数 params.lutId 存的就是它）。
   * 一支 33³ 表约 143KB 显存（RGBA8），65³ 约 1.1MB，按需加载、不预取整库。
   */
  private lut3dTextures = new Map<string, { texture: WebGLTexture; loading: boolean }>();
  /** 正在拉的 LUT（避免每帧都 fetch 一次）。 */
  private pendingLuts = new Set<string>();
  /** 恒等 3D 表：没选 LUT / 还在下载时绑它（原样输出）。 */
  private identityLut: WebGLTexture | null = null;
  /** 输入图的 decode promise（缩略图画廊要等它到位才能渲染，不然拿到占位纹理）。 */
  private inputPromises = new Map<number, Promise<void>>();
  /** 示波器降采样目标（固定 RGBA8，readPixels 读 UNSIGNED_BYTE 才是合法组合）。 */
  private scopeTarget: RenderTarget | null = null;
  private version = 0;
  private halfFloat = false;
  private width = 1;
  private height = 1;
  private graph: CompositorGraph;
  /**
   * 上游端口（不是「上游图片」）：图层文档会把一张输入展开成「一层一个口」，
   * 所以端口序号 → 图 / 图层矩形的映射统一走 `inputSlots`（与编辑器同一份算法）。
   */
  private slots: CompositorInputSlot[] = [];
  private disposed = false;
  /** 输入图加载完 / 加载失败时通知编辑器重绘。 */
  onInvalidate: (() => void) | null = null;
  /** 求值过程中的错误（shader 编译失败 / 环），供编辑器顶栏显示。 */
  lastError = '';

  constructor(canvas: HTMLCanvasElement, graph: CompositorGraph) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new CompositorEngineError('这个环境不支持 WebGL2，无法运行合成器。');
    this.gl = gl;
    this.canvas = canvas;
    this.graph = graph;
    this.halfFloat = !!gl.getExtension('EXT_color_buffer_float');
    this.setupGeometry();
  }

  private setupGeometry(): void {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    if (!vao) throw new CompositorEngineError('WebGL2 顶点数组创建失败。');
    gl.bindVertexArray(vao);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.vao = vao;
  }

  setGraph(graph: CompositorGraph): void {
    this.graph = graph;
  }

  setImages(images: CompositorInputImage[]): void {
    // 端口 = 展开后的槽位（图层文档一层一个口），不是「一张图一个口」
    this.slots = inputSlots(images);
  }

  /**
   * 直接用编辑器算好的槽位表（v1.106）。
   *
   * 为什么还要这个入口：拖缩略图换顺序只改**槽位顺序**（图层文档已在编辑器里展开过），
   * 拿不回原来的 `CompositorInputImage[]`；两边必须共用同一份数组，否则端口号对不上图。
   */
  setSlots(slots: readonly CompositorInputSlot[]): void {
    this.slots = [...slots];
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.targets.clear();
    this.dropScratch();
  }

  getSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** 换图后调用：只丢渲染缓存，输入纹理按 URL 命中会复用。 */
  invalidate(): void {
    this.targets.clear();
  }

  private compile(
    body: string,
    dual: boolean,
    lut = false,
    tri = false,
    lut3d = false,
    dispersion = false,
  ): ProgramBundle {
    const gl = this.gl;
    const source =
      FRAGMENT_HEADER +
      (dual ? 'uniform sampler2D u_tex2;\n' : '') +
      (tri ? 'uniform sampler2D u_tex3;\n' : '') +
      (lut ? 'uniform sampler2D u_lut;\n' : '') +
      (lut3d ? 'precision highp sampler3D;\nuniform sampler3D u_lut3d;\n' : '') +
      (dispersion ? `uniform vec4 u_disp[${DISPERSION_MAX_TAPS}];\nuniform int u_dispCount;\n` : '') +
      (dispersion ? dispersionPrelude() : '') +
      'void main() {' +
      body +
      '}';
    const vertex = gl.createShader(gl.VERTEX_SHADER);
    const fragment = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vertex || !fragment) throw new CompositorEngineError('shader 创建失败。');
    gl.shaderSource(vertex, VERTEX_SHADER);
    gl.compileShader(vertex);
    if (!gl.getShaderParameter(vertex, gl.COMPILE_STATUS)) {
      throw new CompositorEngineError(`顶点 shader 编译失败：${gl.getShaderInfoLog(vertex) || ''}`);
    }
    gl.shaderSource(fragment, source);
    gl.compileShader(fragment);
    if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) {
      throw new CompositorEngineError(`片元 shader 编译失败：${gl.getShaderInfoLog(fragment) || ''}`);
    }
    const program = gl.createProgram();
    if (!program) throw new CompositorEngineError('program 创建失败。');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new CompositorEngineError(`program 链接失败：${gl.getProgramInfoLog(program) || ''}`);
    }
    return {
      program,
      uTex: gl.getUniformLocation(program, 'u_tex'),
      uTex2: gl.getUniformLocation(program, 'u_tex2'),
      uTex3: gl.getUniformLocation(program, 'u_tex3'),
      uLut: gl.getUniformLocation(program, 'u_lut'),
      uLut3d: gl.getUniformLocation(program, 'u_lut3d'),
      uTexel: gl.getUniformLocation(program, 'u_texel'),
      uParams: gl.getUniformLocation(program, 'u_p'),
      uDisp: gl.getUniformLocation(program, 'u_disp'),
      uDispCount: gl.getUniformLocation(program, 'u_dispCount'),
    };
  }

  private programFor(kind: CompositorKind): ProgramBundle {
    const dual = !!DUAL_BODIES[kind];
    const tri = TRIPLE_INPUTS.has(kind);
    const lut = kind === 'curves';
    const lut3d = kind === 'lut3d';
    const dispersion = kind === 'lensDispersion' || kind === 'prismDispersion';
    const cacheKey = `${kind}:${tri ? 'tri' : dual ? 'dual' : 'single'}${lut ? ':lut' : ''}${lut3d ? ':lut3d' : ''}${
      dispersion ? ':disp' : ''
    }`;
    const cached = this.programs.get(cacheKey);
    if (cached) return cached;
    const body = DUAL_BODIES[kind] ?? EFFECT_BODIES[kind] ?? 'vec4 t = texture(u_tex, v_uv); fragColor = t;';
    const bundle = this.compile(body, dual, lut, tri, lut3d, dispersion);
    this.programs.set(cacheKey, bundle);
    return bundle;
  }

  /** 多 pass 用的 program（body 直接给字符串，按内部名缓存）。 */
  private passProgram(key: string, body: string, dual = false): ProgramBundle {
    const cached = this.passPrograms.get(key);
    if (cached) return cached;
    const bundle = this.compile(body, dual);
    this.passPrograms.set(key, bundle);
    return bundle;
  }

  /** 多 pass 用的临时渲染目标：尺寸变了才重建（同一帧内反复复用）。 */
  private scratchFor(key: string, width: number, height: number): RenderTarget {
    const cached = this.scratch.get(key);
    if (cached && cached.width === width && cached.height === height) return cached;
    if (cached) {
      this.gl.deleteFramebuffer(cached.framebuffer);
      this.gl.deleteTexture(cached.texture);
    }
    const target = this.createTarget(width, height);
    this.scratch.set(key, target);
    return target;
  }

  private dropScratch(): void {
    for (const target of this.scratch.values()) {
      this.gl.deleteFramebuffer(target.framebuffer);
      this.gl.deleteTexture(target.texture);
    }
    this.scratch.clear();
  }

  /**
   * 跑一个 pass：textures 依次绑到 TEXTURE0..N，参数写进 `u_p`，画进 target。
   *
   * `clear=false` 时不清屏 —— 光带是「N 个方向叠加」，靠 gl.blendFunc(ONE, ONE) 累加，
   * 清屏会把前一条抹掉。
   */
  private drawPass(
    target: RenderTarget | null,
    bundle: ProgramBundle,
    params: readonly number[],
    textures: readonly (WebGLTexture | null)[],
    clear = true,
  ): void {
    const gl = this.gl;
    const width = target?.width ?? this.width;
    const height = target?.height ?? this.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
    gl.viewport(0, 0, width, height);
    if (clear) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.useProgram(bundle.program);
    gl.bindVertexArray(this.vao);
    const slots = [bundle.uTex, bundle.uTex2, bundle.uTex3];
    for (let index = 0; index < textures.length; index += 1) {
      gl.activeTexture(gl.TEXTURE0 + index);
      const texture = textures[index] ?? this.emptyTexture();
      if (!(texture instanceof WebGLTexture)) {
        throw new CompositorEngineError(`多 pass 第 ${index} 张纹理不是 WebGLTexture（传进来的是目标对象而不是它的 texture）。`);
      }
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (slots[index]) gl.uniform1i(slots[index], index);
    }
    if (bundle.uTexel) gl.uniform2f(bundle.uTexel, 1 / width, 1 / height);
    if (bundle.uParams) {
      const values = new Float32Array(MAX_PARAMS);
      for (let index = 0; index < Math.min(params.length, MAX_PARAMS); index += 1) {
        values[index] = Number.isFinite(params[index]) ? params[index] : 0;
      }
      gl.uniform1fv(bundle.uParams, values);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
  }

  /**
   * 在低分辨率上做一次完整的可分离高斯（σ 大就多跑几遍），返回结果 target。
   * key 决定用哪两块 scratch（同一帧里多个尺度互不覆盖）。
   */
  private gaussBlur(
    srcTexture: WebGLTexture,
    sigma: number,
    width: number,
    height: number,
    key: string,
  ): RenderTarget {
    const a = this.scratchFor(`gauss.${key}.a`, width, height);
    const b = this.scratchFor(`gauss.${key}.b`, width, height);
    this.drawPass(a, this.passProgram('pass.identity', PASS_IDENTITY), [], [srcTexture]);
    const { passes, perPass } = gaussPasses(sigma);
    const taps = gaussTaps(perPass);
    const blurH = this.passProgram('pass.gaussH', PASS_GAUSS);
    const blurV = this.passProgram('pass.gaussV', PASS_GAUSS);
    let src = a;
    let dst = b;
    for (let index = 0; index < passes; index += 1) {
      this.drawPass(dst, blurH, [perPass, 1, 0, taps, 1 / width, 1 / height], [src.texture]);
      this.drawPass(src, blurV, [perPass, 0, 1, taps, 1 / width, 1 / height], [dst.texture]);
    }
    return src;
  }

  /**
   * 模糊（v1.142 之前只有一个 PARAM_ORDER 项、没有 shader body，节点等于直通）。
   *
   * 链路：线性化（预乘）→ 1/2 降采样 → 可分离高斯（σ 大就多跑几遍）→ 放大回原尺寸。
   * 半径 64px 也只在高斯链上花 3 遍 × 1/4 的像素。
   */
  private renderBlurNode(
    node: CompositorNode,
    upstream: (UpstreamRef | null)[],
    out: RenderTarget,
  ): void {
    const radius = Math.max(0, Number(paramsOf(node).radius) || 0);
    const source = this.textureOf(upstream[0]);
    if (!source || radius < 0.05) {
      this.drawPass(out, this.passProgram('pass.identity', PASS_IDENTITY), [], [source]);
      return;
    }
    const linear = this.scratchFor('blur.linear', this.width, this.height);
    this.drawPass(linear, this.passProgram('pass.toLinear', PASS_TO_LINEAR), [], [source]);
    const halfW = Math.max(1, Math.round(this.width / 2));
    const halfH = Math.max(1, Math.round(this.height / 2));
    const a = this.scratchFor('blur.a', halfW, halfH);
    this.drawPass(a, this.passProgram('pass.down', PASS_DOWN), [0.5 / halfW, 0.5 / halfH], [linear.texture]);
    // 全分辨率 σ ≈ radius / 2（高斯核的「可见半径」约 2σ），半分辨率再除 2
    const blurred = this.gaussBlur(a.texture, Math.max(0.4, radius / 4), halfW, halfH, 'blur');
    // 放大回原尺寸顺手解除预乘并编码（双线性放大本身就是一次插值）
    this.drawPass(out, this.passProgram('pass.fromLinear', PASS_FROM_LINEAR), [], [blurred.texture]);
  }

  /**
   * 眩光（v1.142）。四段：阈值（全分辨率，亮度判定不能被平均掉）→ 降采样 →
   * 按类型做高斯辉光 / 多方向光带 / 逐圈鬼影 → 放大合成。
   */
  private renderGlareNode(
    node: CompositorNode,
    upstream: (UpstreamRef | null)[],
    out: RenderTarget,
  ): void {
    const gl = this.gl;
    const params = readGlareParams(paramsOf(node));
    const source = this.textureOf(upstream[0]);
    if (!source) {
      this.drawPass(out, this.passProgram('pass.identity', PASS_IDENTITY), [], [null]);
      return;
    }
    const plan = glarePlan(params, this.width, this.height);
    const highlights = this.scratchFor('glare.highlights', this.width, this.height);
    this.drawPass(
      highlights,
      this.passProgram('glare.threshold', GLARE_THRESHOLD_BODY),
      [params.threshold, params.smoothness],
      [source],
    );
    const lowW = Math.max(1, Math.round(this.width / plan.divisor));
    const lowH = Math.max(1, Math.round(this.height / plan.divisor));
    const small = this.scratchFor('glare.small', lowW, lowH);
    this.drawPass(small, this.passProgram('pass.down', PASS_DOWN), [0.5 / lowW, 0.5 / lowH], [
      highlights.texture,
    ]);

    let glareTexture: WebGLTexture = small.texture;
    let gain = plan.gain;

    if (params.type === 'bloom' || params.type === 'fog') {
      // 两级辉光：贴着灯芯的一圈紧光晕 + 散开的一团大雾。
      // 只做单级大高斯时能量被摊到几十像素之外，肉眼几乎看不见（真机实测 9.7/255），
      // 所以照实拍镜头的构成拆成「紧 + 散」两级，按类型给不同权重。
      const wanted = params.type === 'fog' ? plan.sigmaLow * 2.2 : plan.sigmaLow;
      const tightSigma = Math.max(0.6, wanted / 5);
      const tightWeight = params.type === 'fog' ? 0.35 : 1;
      const wideWeight = params.type === 'fog' ? 1 : 0.55;
      const tight = this.gaussBlur(small.texture, tightSigma, lowW, lowH, 'glare.tight');
      const wide = this.gaussBlur(small.texture, wanted, lowW, lowH, 'glare.wide');
      const level = this.scratchFor('glare.level', lowW, lowH);
      this.drawPass(level, this.passProgram('pass.scale', PASS_SCALE), [wideWeight], [wide.texture]);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      this.drawPass(level, this.passProgram('pass.scale', PASS_SCALE), [tightWeight], [tight.texture], false);
      gl.disable(gl.BLEND);
      glareTexture = level.texture;
    } else if (params.type === 'streaks') {
      const acc = this.scratchFor('glare.acc', lowW, lowH);
      // 先清空累加器，再按 N 个方向叠加（加色混合）
      this.drawPass(acc, this.passProgram('pass.identity', PASS_IDENTITY), [], [null]);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const streak = this.passProgram('glare.streak', GLARE_STREAK_BODY);
      const stepPx = Math.max(1, params.size / 8);
      for (let index = 0; index < plan.streakCount; index += 1) {
        const angle = params.angle + (180 * index) / plan.streakCount;
        this.drawPass(
          acc,
          streak,
          [stepPx, params.fade, 16, angle, 1 / lowW, 1 / lowH],
          [small.texture],
          false,
        );
      }
      gl.disable(gl.BLEND);
      glareTexture = acc.texture;
      // N 条各归一化过一次，累加后再除 N，亮度才不随条数暴涨
      gain = plan.gain / plan.streakCount;
    } else {
      const ghost = this.scratchFor('glare.ghost', lowW, lowH);
      this.drawPass(
        ghost,
        this.passProgram('glare.ghosts', GLARE_GHOSTS_BODY),
        [plan.ghostIterations, params.colorMod, params.angle, params.size, 1 / lowW, 1 / lowH],
        [small.texture],
      );
      glareTexture = ghost.texture;
    }

    this.drawPass(out, this.passProgram('glare.composite', GLARE_COMPOSITE_BODY, true), [gain], [
      source,
      glareTexture,
    ]);
  }

  /**
   * 散景（v1.143）：背景高斯柔化 + 高光压成光圈光斑。
   * 阈值复用眩光那段 shader（同一套线性亮度判定），光斑用 BOKEH_DISC_BODY 在 1/3 分辨率采样。
   */
  private renderBokehNode(
    node: CompositorNode,
    upstream: (UpstreamRef | null)[],
    out: RenderTarget,
  ): void {
    const params = readBokehParams(paramsOf(node));
    const source = this.textureOf(upstream[0]);
    if (!source) {
      this.drawPass(out, this.passProgram('pass.identity', PASS_IDENTITY), [], [null]);
      return;
    }
    const plan = bokehPlan(params, this.width, this.height);
    const linear = this.scratchFor('bokeh.linear', this.width, this.height);
    this.drawPass(linear, this.passProgram('pass.toLinear', PASS_TO_LINEAR), [], [source]);
    const highlights = this.scratchFor('bokeh.high', this.width, this.height);
    this.drawPass(
      highlights,
      this.passProgram('bokeh.threshold', GLARE_THRESHOLD_BODY),
      [params.threshold, 0.08],
      [source],
    );
    const lowW = Math.max(1, Math.round(this.width / plan.divisor));
    const lowH = Math.max(1, Math.round(this.height / plan.divisor));
    const small = this.scratchFor('bokeh.small', lowW, lowH);
    this.drawPass(small, this.passProgram('pass.down', PASS_DOWN), [0.5 / lowW, 0.5 / lowH], [
      highlights.texture,
    ]);
    const spots = this.scratchFor('bokeh.spots', lowW, lowH);
    this.drawPass(
      spots,
      this.passProgram('bokeh.disc', BOKEH_DISC_BODY),
      [
        plan.radiusLow,
        BOKEH_BLADES[params.shape],
        params.rotation * 0.0174532925,
        plan.taps,
        1 / lowW,
        1 / lowH,
      ],
      [small.texture],
    );
    const halfW = Math.max(1, Math.round(this.width / 2));
    const halfH = Math.max(1, Math.round(this.height / 2));
    const baseHalf = this.scratchFor('bokeh.half', halfW, halfH);
    this.drawPass(baseHalf, this.passProgram('pass.down', PASS_DOWN), [0.5 / halfW, 0.5 / halfH], [
      linear.texture,
    ]);
    const blurred = this.gaussBlur(baseHalf.texture, plan.sigmaHalf, halfW, halfH, 'bokeh');
    this.drawPass(
      out,
      this.passProgram('bokeh.composite', BOKEH_COMPOSITE_BODY, true),
      [params.gain],
      [blurred.texture, spots.texture],
    );
  }

  /**
   * 局部模糊（v1.144）：整幅高斯一次，再按亮度权重在原图与模糊之间插值。
   * 权重来自画面自身亮度（OpenToonz 那版用参照图），暗部保持清晰、亮部虚化。
   */
  private renderLocalBlurNode(
    node: CompositorNode,
    upstream: (UpstreamRef | null)[],
    out: RenderTarget,
  ): void {
    const params = readLocalBlurParams(paramsOf(node));
    const source = this.textureOf(upstream[0]);
    if (!source) {
      this.drawPass(out, this.passProgram('pass.identity', PASS_IDENTITY), [], [null]);
      return;
    }
    const linear = this.scratchFor('localblur.linear', this.width, this.height);
    this.drawPass(linear, this.passProgram('pass.toLinear', PASS_TO_LINEAR), [], [source]);
    const halfW = Math.max(1, Math.round(this.width / 2));
    const halfH = Math.max(1, Math.round(this.height / 2));
    const half = this.scratchFor('localblur.half', halfW, halfH);
    this.drawPass(half, this.passProgram('pass.down', PASS_DOWN), [0.5 / halfW, 0.5 / halfH], [
      linear.texture,
    ]);
    const blurred = this.gaussBlur(half.texture, localBlurSigma(params.radius), halfW, halfH, 'localblur');
    this.drawPass(
      out,
      this.passProgram('localblur.composite', LOCAL_BLUR_COMPOSITE_BODY, true),
      [params.threshold, params.softness, params.strength, params.invert ? 1 : 0],
      [linear.texture, blurred.texture],
    );
  }

  private createTarget(width: number, height: number, float = this.halfFloat): RenderTarget {
    const gl = this.gl;
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) throw new CompositorEngineError('渲染目标创建失败。');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (float) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new CompositorEngineError('渲染目标不完整（可能是 half-float 不受支持）。');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { texture, framebuffer, width, height };
  }

  /** 1×1 透明占位纹理：图还没 decode 完时下游照常渲染，不闪黑。 */
  private emptyTexture(): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('占位纹理创建失败。');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  /** 1×1 全白纹理（系数口空接时的中性值）。 */
  private whiteTexture(): WebGLTexture {
    if (this.white) return this.white;
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('占位纹理创建失败。');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.white = texture;
    return texture;
  }

  /** 1×1 全黑纹理（α 口在底图载入前的中性值：没有不透明区域）。 */
  private blackTexture(): WebGLTexture {
    if (this.black) return this.black;
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('占位纹理创建失败。');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.black = texture;
    return texture;
  }

  private uploadImage(image: HTMLImageElement): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('图片纹理创建失败。');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  /** 曲线节点用的 256×1 LUT（同一组控制点只建一次；身份曲线用一张固定的恒等表）。 */
  private curveLutFor(node: CompositorNode): WebGLTexture {
    const params = paramsOf(node) as CurveParams;
    const identity = curvesAreIdentity(params);
    const key = identity ? 'identity' : JSON.stringify(params);
    const cached = this.curveLuts.get(key);
    if (cached) return cached;
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('曲线 LUT 创建失败。');
    const data = identity
      ? (() => {
          const lut = new Uint8Array(256 * 4);
          for (let index = 0; index < 256; index += 1) {
            lut[index * 4] = index;
            lut[index * 4 + 1] = index;
            lut[index * 4 + 2] = index;
            lut[index * 4 + 3] = 255;
          }
          return lut;
        })()
      : buildCurveLut(params);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    // 参数组合会随拖动不断变化，缓存别无限长
    if (this.curveLuts.size >= 12) {
      const oldest = this.curveLuts.keys().next().value as string | undefined;
      if (oldest) {
        const stale = this.curveLuts.get(oldest);
        if (stale) gl.deleteTexture(stale);
        this.curveLuts.delete(oldest);
      }
    }
    this.curveLuts.set(key, texture);
    return texture;
  }

  /**
   * 3D 表上传（v1.132）：RGBA8 + 三线性过滤。
   *
   * 3D 纹理不建 mipmap：LUT 查表永远在原始层，MIN_FILTER 只要不是 *_MIPMAP_* 就合法，
   * 所以直接给 LINEAR 即可（GPU 自带三线性插值，shader 里不需要手写 8 次采样）。
   */
  private uploadCube(cube: LutCube): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new CompositorEngineError('LUT 纹理创建失败。');
    const size = Math.max(2, Math.round(cube.size));
    gl.bindTexture(gl.TEXTURE_3D, texture);
    // uploadImage 会把 UNPACK_FLIP_Y 设成 1（图片要翻 Y），3D 表不能翻（翻了 B 轴就反了）
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      size,
      size,
      size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      cube.data,
    );
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_3D, null);
    return texture;
  }

  /** 恒等 3D 表（2³）：没选 LUT / 还在下载 / 读失败都绑它，效果等于原样输出。 */
  private identityLutTexture(): WebGLTexture {
    if (this.identityLut) return this.identityLut;
    this.identityLut = this.uploadCube(identityCube(2));
    return this.identityLut;
  }

  /**
   * LUT 节点当前该绑哪张 3D 纹理。
   * 第一次见到某个 id 时先给恒等表并起一次异步加载 —— 和输入图「先占位、载入完重画」
   * 是同一套做法，所以拖滑块时不会因为没加载完而闪黑。
   */
  private lutTextureFor(node: CompositorNode): WebGLTexture {
    const params = paramsOf(node);
    const id = typeof params.lutId === 'string' ? params.lutId.trim() : '';
    if (!id) return this.identityLutTexture();
    const cached = this.lut3dTextures.get(id);
    if (cached) {
      if (cached.loading) this.startLutLoad(id);
      return cached.texture;
    }
    this.lut3dTextures.set(id, { texture: this.identityLutTexture(), loading: true });
    this.startLutLoad(id);
    return this.identityLutTexture();
  }

  private startLutLoad(id: string): void {
    if (this.pendingLuts.has(id)) return;
    this.pendingLuts.add(id);
    void loadLutCube(id).then((cube) => {
      this.pendingLuts.delete(id);
      if (this.disposed) return;
      if (!cube) {
        // 读不出来就停在恒等表，别每帧重试；图库面板里点「刷新」会 resetLutCache 再来一次
        this.lut3dTextures.set(id, { texture: this.identityLutTexture(), loading: false });
        this.lastError = `LUT 读不出来：${id}`;
        this.onInvalidate?.();
        return;
      }
      const texture = this.uploadCube(cube);
      const previous = this.lut3dTextures.get(id);
      if (previous && previous.texture !== this.identityLut) this.gl.deleteTexture(previous.texture);
      this.lut3dTextures.set(id, { texture, loading: false });
      this.targets.clear();
      this.onInvalidate?.();
    });
  }

  /**
   * 把一支 LUT 直接加载进这个引擎（缩略图画廊用：一张图 × 整库，必须先拿到纹理再求值）。
   * 返回 false = 这支读不出来。
   */
  async primeLut(id: string): Promise<boolean> {
    if (this.disposed) return false;
    const cached = this.lut3dTextures.get(id);
    if (cached && !cached.loading) return true;
    const cube = await loadLutCube(id);
    if (!cube || this.disposed) return false;
    const texture = this.uploadCube(cube);
    const previous = this.lut3dTextures.get(id);
    if (previous && previous.texture !== this.identityLut) this.gl.deleteTexture(previous.texture);
    this.lut3dTextures.set(id, { texture, loading: false });
    return true;
  }

  /** 等所有输入口 decode 完（缩略图画廊在离屏引擎里先调它，否则会渲染到占位透明纹理）。 */
  async primeInputs(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (let port = 0; port < this.slots.length; port += 1) {
      if (!this.slots[port]?.url) continue;
      this.ensureInput(port);
      const promise = this.inputPromises.get(port);
      if (promise) pending.push(promise);
    }
    await Promise.all(pending);
  }

  /** 丢掉所有 3D 表的显存缓存（图库刷新/导入/删除后调）。 */
  resetLutCache(): void {
    for (const entry of this.lut3dTextures.values()) {
      if (entry.texture !== this.identityLut) this.gl.deleteTexture(entry.texture);
    }
    this.lut3dTextures.clear();
    this.pendingLuts.clear();
    this.targets.clear();
  }

  /** 输入节点第 port 个输出口的纹理（同一 URL 只上传一次，异步加载）。 */
  private ensureInput(port: number): WebGLTexture | null {
    const image = this.slots[port];
    if (!image) return null;
    const cached = this.inputs.get(port);
    if (cached && cached.url === image.url) return cached.texture;
    if (cached) {
      this.gl.deleteTexture(cached.texture);
      this.inputs.delete(port);
    }
    const placeholder = this.emptyTexture();
    this.inputs.set(port, { url: image.url, texture: placeholder, version: ++this.version, loading: true });
    const element = new Image();
    element.crossOrigin = 'anonymous';
    element.decoding = 'async';
    let settle: () => void = () => undefined;
    this.inputPromises.set(
      port,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    element.onload = () => {
      if (this.disposed) return;
      try {
        const texture = this.uploadImage(element);
        const current = this.inputs.get(port);
        if (current && current.texture !== texture) this.gl.deleteTexture(current.texture);
        this.inputs.set(port, {
          url: image.url,
          texture,
          version: ++this.version,
          loading: false,
          width: element.naturalWidth || element.width || 1,
          height: element.naturalHeight || element.height || 1,
        });
        this.targets.clear();
        // 底图换了，按它算出来的 α 遮罩也过期了
        this.dropAlpha(port);
        this.onInvalidate?.();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.onInvalidate?.();
      } finally {
        settle();
      }
    };
    element.onerror = () => {
      this.lastError = `图片加载失败：${image.url.slice(0, 120)}`;
      this.onInvalidate?.();
      settle();
    };
    element.src = image.url;
    return placeholder;
  }

  private dropAlpha(slot: number): void {
    const cached = this.alphas.get(slot);
    if (!cached) return;
    this.gl.deleteFramebuffer(cached.target.framebuffer);
    this.gl.deleteTexture(cached.target.texture);
    this.alphas.delete(slot);
  }

  /** α 遮罩通道的 shader（只做一次：透明通道 → 黑白图）。 */
  private alphaProgram(): ProgramBundle {
    const cached = this.programs.get('input-alpha');
    if (cached) return cached;
    const bundle = this.compile(
      `
    vec4 t = texture(u_tex, v_uv);
    // 遮罩口径与「遮罩」节点一致：黑 = 透明 / 白 = 不透明，alpha 也等于它，
    // 这样接进混合的系数口（读 .r）和接进 Alpha 上叠（读 .a）都不会反。
    fragColor = vec4(vec3(t.a), t.a);
  `,
      false,
    );
    this.programs.set('input-alpha', bundle);
    return bundle;
  }

  /**
   * 输入图第 slot 个槽位的 **α 遮罩**（用户 2026-11-22：「加上阿尔法透明输出端口，
   * 输出来的是遮罩图」）。
   *
   * 做法：底图纹理 → 一次全屏 pass，把 `.a` 写进 RGB。为什么要单独一张纹理而不是让
   * 下游直接读 `.a`：合成器里所有「遮罩」型输入（混合的系数口、遮罩节点）读的都是 `.r`，
   * 直接把带透明的原图当遮罩用会得到「原图亮度」而不是「不透明程度」。
   *
   * 渲染进别人的 FBO 时必须归还当前绑定：这段是在 renderNode 绑定自己的 FBO 之后被
   * textureOf 调到的，不还回去下游那一次 drawArrays 会把结果画进这张遮罩纹理里。
   */
  private alphaTextureOf(slot: number): WebGLTexture | null {
    const image = this.slots[slot];
    if (!image) return null;
    // 先让底图开始加载（返回占位时说明还在下载）
    const base = this.ensureInput(slot);
    if (!base) return null;
    const cache = this.inputs.get(slot);
    if (!cache || cache.loading || !cache.width || !cache.height) return this.blackTexture();
    const cached = this.alphas.get(slot);
    if (cached && cached.url === cache.url && cached.version === cache.version) {
      return cached.target.texture;
    }
    this.dropAlpha(slot);
    const gl = this.gl;
    const width = Math.max(1, Math.round(cache.width));
    const height = Math.max(1, Math.round(cache.height));
    const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const previousViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
    // 这段是在 renderNode「已经 useProgram(自己的效果) 之后」被调到的：换过 program 必须还回去，
    // 否则回到 renderNode 时它的 uniform1i / drawArrays 会落到遮罩那一张 program 上（真机画面全黑）。
    const previousProgram = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
    try {
      const target = this.createTarget(width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const bundle = this.alphaProgram();
      gl.useProgram(bundle.program);
      gl.bindVertexArray(this.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, cache.texture);
      if (bundle.uTex) gl.uniform1i(bundle.uTex, 0);
      if (bundle.uTexel) gl.uniform2f(bundle.uTexel, 1 / width, 1 / height);
      if (bundle.uParams) gl.uniform1fv(bundle.uParams, new Float32Array(MAX_PARAMS));
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      this.alphas.set(slot, { url: cache.url, version: cache.version, target });
      return target.texture;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return this.blackTexture();
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer);
      gl.viewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3]);
      gl.useProgram(previousProgram);
      gl.bindVertexArray(this.vao);
    }
  }

  /**
   * 手绘蒙版节点的纹理：dataURL（黑白 PNG）→ 纹理，按节点缓存。
   *
   * 和 ensureInput 同一套「先给占位、载入完再重画」的做法：蒙版是一张普通图片，
   * 只是来源是节点参数而不是主画布素材。空蒙版 = 全黑（系数 0 = 输出混合节点的 A 口），
   * 没画过的节点接进混合系数口不会把 A 口换成调色后的 B 口。
   */
  private ensureMask(node: CompositorNode): WebGLTexture {
    const params = paramsOf(node);
    const data = typeof params.mask === 'string' ? params.mask : '';
    const cached = this.masks.get(node.id);
    if (cached && cached.data === data) return cached.texture;
    const gl = this.gl;
    if (cached) {
      gl.deleteTexture(cached.texture);
      this.masks.delete(node.id);
    }
    if (!data) {
      // 一条都没画：绑占位透明纹理（.r = 0），系数口拿到 0 = A 口原样输出
      const texture = this.emptyTexture();
      this.masks.set(node.id, { data: '', texture, loading: false });
      return texture;
    }
    const placeholder = this.emptyTexture();
    this.masks.set(node.id, { data, texture: placeholder, loading: true });
    const element = new Image();
    element.decoding = 'async';
    element.onload = () => {
      if (this.disposed) return;
      try {
        const texture = this.uploadImage(element);
        const current = this.masks.get(node.id);
        if (current && current.texture !== texture) gl.deleteTexture(current.texture);
        this.masks.set(node.id, { data, texture, loading: false });
        this.targets.clear();
        this.onInvalidate?.();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.onInvalidate?.();
      }
    };
    element.onerror = () => {
      this.lastError = '手绘蒙版加载失败';
      this.onInvalidate?.();
    };
    element.src = data;
    return placeholder;
  }

  private paramFloats(node: CompositorNode): Float32Array {
    const values = new Float32Array(MAX_PARAMS);
    const order = PARAM_ORDER[node.kind] || [];
    const params = paramsOf(node);
    order.forEach((name, index) => {
      if (index >= MAX_PARAMS) return;
      const value = params[name];
      if (typeof value === 'number') values[index] = value;
      else if (typeof value === 'boolean') values[index] = value ? 1 : 0;
      // 枚举型参数（如变换层的 coords: global/local）按 0/1 进 u_p
      else if (name === 'coords') values[index] = value === 'local' ? 1 : 0;
      // 色散的模式（v1.141）：lens = 0 镜头畸变、noise = 1 噪声置换
      else if (name === 'dispType') values[index] = value === 'noise' ? 1 : 0;
    });
    // mix 的模式占第 2 槽（顺序表里只有 factor）
    if (node.kind === 'mix') {
      const mode = String(params.mode || 'normal') as (typeof MIX_MODES)[number];
      values[1] = Math.max(0, MIX_MODES.indexOf(mode));
    }
    return values;
  }

  private refOf(nodeId: string | null, port: number): UpstreamRef | null {
    return nodeId ? { node: nodeId, port } : null;
  }

  /** 缓存 key：参数 + 上游版本。上游变了，整条下游都要重算。 */
  private keyOf(node: CompositorNode, upstream: (UpstreamRef | null)[]): string {
    // 手绘蒙版的黑白 PNG 是几十 KB 的 dataURL：整串 JSON.stringify 进 key 太贵，
    // 只取版本号（编辑器改一笔 +1）+ 长度，改过就一定不同。
    if (node.kind === 'paintMask') {
      const params = paramsOf(node);
      const mask = typeof params.mask === 'string' ? params.mask : '';
      return ['paintMask', String(params.invert), String(params.maskRev ?? 0), mask.length].join('|');
    }
    const versions = upstream.map((ref) => {
      if (!ref) return 'null';
      const node = this.graph.nodes.find((item) => item.id === ref.node);
      if (node?.kind === 'input') {
        // 端口对应的是「槽位」（图层文档一层一个口），版本号仍然按**图**算：
        // 纹理异步加载完成时 version 会变，key 一变下游才会重算（否则一直停在占位图上）。
        const slot = slotOfInputPort(ref.port, this.slots.length);
        const input = this.inputs.get(slot);
        const alpha = isAlphaInputPort(ref.port, this.slots.length) ? 'α' : 'c';
        return `in${alpha}${ref.port}:${this.slots[slot]?.url ?? ''}:${input?.version ?? 0}`;
      }
      return `${ref.node}:${this.targets.get(ref.node)?.version ?? 0}`;
    });
    return [node.kind, JSON.stringify(paramsOf(node)), versions.join(',')].join('|');
  }

  private textureOf(ref: UpstreamRef | null): WebGLTexture | null {
    if (!ref) return null;
    const node = this.graph.nodes.find((item) => item.id === ref.node);
    if (node?.kind === 'input') {
      // 彩色口 → 原图；α 口 → 同一张图的透明通道（黑白遮罩）
      const slot = slotOfInputPort(ref.port, this.slots.length);
      return isAlphaInputPort(ref.port, this.slots.length)
        ? this.alphaTextureOf(slot)
        : this.ensureInput(slot);
    }
    return this.targets.get(ref.node)?.target.texture ?? null;
  }
  private renderNode(node: CompositorNode, upstream: (UpstreamRef | null)[]): RenderTarget {
    const gl = this.gl;
    const existing = this.targets.get(node.id);
    const next =
      existing && existing.target.width === this.width && existing.target.height === this.height
        ? existing.target
        : this.createTarget(this.width, this.height);
    if (existing && existing.target !== next) {
      gl.deleteFramebuffer(existing.target.framebuffer);
      gl.deleteTexture(existing.target.texture);
    }
    // 多 pass 效果（v1.142–1.144）：模糊 / 眩光 / 散景 / 局部模糊自己调度中间 target，最后写进 next
    if (
      node.kind === 'blur' ||
      node.kind === 'glare' ||
      node.kind === 'bokeh' ||
      node.kind === 'localBlur'
    ) {
      if (node.kind === 'blur') this.renderBlurNode(node, upstream, next);
      else if (node.kind === 'glare') this.renderGlareNode(node, upstream, next);
      else if (node.kind === 'bokeh') this.renderBokehNode(node, upstream, next);
      else this.renderLocalBlurNode(node, upstream, next);
      this.targets.set(node.id, { key: this.keyOf(node, upstream), target: next, version: ++this.version });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return next;
    }
    const bundle = this.programFor(node.kind);
    gl.bindFramebuffer(gl.FRAMEBUFFER, next.framebuffer);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(bundle.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    // 手绘蒙版：u_tex 绑的是节点里那张黑白图（上游只当绘制底图，不参与输出）
    gl.bindTexture(
      gl.TEXTURE_2D,
      node.kind === 'paintMask' ? this.ensureMask(node) : this.textureOf(upstream[0]),
    );
    if (bundle.uTex) gl.uniform1i(bundle.uTex, 0);
    if (bundle.uTex2) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.textureOf(upstream[1]));
      gl.uniform1i(bundle.uTex2, 1);
    }
    if (bundle.uTex3) {
      // 系数口：没接线就绑全白（factor = 滑块值），接了就按像素取 .r
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.textureOf(upstream[2]) ?? this.whiteTexture());
      gl.uniform1i(bundle.uTex3, 3);
    }
    if (bundle.uLut) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.curveLutFor(node));
      gl.uniform1i(bundle.uLut, 2);
    }
    // 3D LUT（v1.132）：和曲线共用纹理单元 2，但绑的是 TEXTURE_3D（同一节点不会两种都有）
    if (bundle.uLut3d) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_3D, this.lutTextureFor(node));
      gl.uniform1i(bundle.uLut3d, 2);
    }
    if (bundle.uTexel) gl.uniform2f(bundle.uTexel, 1 / this.width, 1 / this.height);
    if (bundle.uParams) gl.uniform1fv(bundle.uParams, this.paramFloats(node));
    // 色散（v1.141）：采样表按节点的迭代数在 CPU 侧算好（dispersion.ts 有缓存），
    // 这里整表上传——拖迭代滑块只换这一张表，shader 不重编译。
    if (bundle.uDisp && bundle.uDispCount) {
      const taps = dispersionTaps(paramsOf(node).iterations as number);
      gl.uniform4fv(bundle.uDisp, taps.data);
      gl.uniform1i(bundle.uDispCount, taps.count);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.targets.set(node.id, { key: this.keyOf(node, upstream), target: next, version: ++this.version });
    return next;
  }

  /**
   * 求值并返回结果纹理。targetId 是 output 或 viewer。
   * 返回 null 表示图不完整（比如 output 口没接）。
   */
  evaluate(targetId: string): WebGLTexture | null {
    if (this.disposed) return null;
    this.lastError = '';
    const graph = this.graph;
    const result = evaluationOrder(graph, targetId);
    if (result.error) {
      this.lastError = result.error;
      return null;
    }
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const id of result.order) {
      const node = byId.get(id);
      if (!node || node.kind === 'input') continue;
      const spec = specOf(node.kind);
      const upstream: (UpstreamRef | null)[] = [];
      for (let port = 0; port < Math.max(1, spec.inputs); port += 1) {
        const edge = graph.edges.find((item) => item.toNode === id && item.toPort === port);
        upstream.push(this.refOf(edge ? edge.fromNode : null, edge ? edge.fromPort : port));
      }
      // 手绘蒙版的上游是可选的（底图只用于绘制对位）：没接也照常求值
      if (spec.inputs > 0 && !upstream.some(Boolean) && node.kind !== 'paintMask') continue;
      const key = this.keyOf(node, upstream);
      const cached = this.targets.get(id);
      if (cached && cached.key === key) continue;
      this.renderNode(node, upstream);
    }
    return this.targets.get(targetId)?.target.texture ?? null;
  }

  /** 把结果纹理画到可见画布（不动 FBO 缓存）。 */
  present(targetId: string): boolean {
    const texture = this.targets.get(targetId)?.target.texture ?? null;
    if (!texture) return false;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const bundle = this.programFor('output');
    gl.useProgram(bundle.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (bundle.uTex) gl.uniform1i(bundle.uTex, 0);
    if (bundle.uTexel) gl.uniform2f(bundle.uTexel, 1 / this.width, 1 / this.height);
    if (bundle.uParams) gl.uniform1fv(bundle.uParams, new Float32Array(MAX_PARAMS));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    return true;
  }

  /**
   * 把 targetId 的结果渲染进一块 RGBA8 缓冲并读回（自下而上）。
   *
   * 为什么不直接 readPixels 中间纹理：中间纹理是 RGBA16F，WebGL2 规定它的合法
   * readPixels 组合是 RGBA/FLOAT，用 UNSIGNED_BYTE 读会 INVALID_OPERATION、拿回全 0
   * —— 表现就是「导出/预览统计全黑」。统一先画进 RGBA8 再读，两条路径都不会踩格式坑。
   */
  private readRgba8(targetId: string, target: RenderTarget): Uint8Array | null {
    const texture = this.targets.get(targetId)?.target.texture;
    if (!texture) return null;
    const gl = this.gl;
    const w = target.width;
    const h = target.height;
    const bundle = this.programFor('output');
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(bundle.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (bundle.uTex) gl.uniform1i(bundle.uTex, 0);
    if (bundle.uTexel) gl.uniform2f(bundle.uTexel, 1 / w, 1 / h);
    if (bundle.uParams) gl.uniform1fv(bundle.uParams, new Float32Array(MAX_PARAMS));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return pixels;
  }

  /**
   * 把结果降采样到一块小缓冲并读回 CPU，供示波器（直方图/波形/矢量）统计。
   * 只读已经求值好的 target 纹理，不会触发重算；尺寸默认 256×160（几万像素，够统计且便宜）。
   */
  readScope(targetId: string, width = 256, height = 160): ScopeImage | null {
    if (this.disposed) return null;
    if (!this.targets.get(targetId)) return null;
    const gl = this.gl;
    const w = Math.max(16, Math.min(512, Math.round(width)));
    const h = Math.max(16, Math.min(512, Math.round(height)));
    if (!this.scopeTarget || this.scopeTarget.width !== w || this.scopeTarget.height !== h) {
      if (this.scopeTarget) {
        gl.deleteFramebuffer(this.scopeTarget.framebuffer);
        gl.deleteTexture(this.scopeTarget.texture);
      }
      this.scopeTarget = this.createTarget(w, h, false);
    }
    const pixels = this.readRgba8(targetId, this.scopeTarget);
    if (!pixels) return null;
    // GL 的行是自下而上，翻成自上而下（波形图/矢量图的纵向要靠这个才对）
    const flipped = new Uint8Array(pixels.length);
    const row = w * 4;
    for (let y = 0; y < h; y += 1) {
      flipped.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    }
    return { width: w, height: h, pixels: flipped };
  }

  /** 把结果读回 dataURL（导出用）。用 2D 画布中转，顺手解决 GL 上下翻转。 */
  exportDataUrl(targetId: string): string | null {
    if (this.disposed) return null;
    if (!this.targets.get(targetId)) return null;
    const gl = this.gl;
    const size = { width: this.width, height: this.height };
    // 全尺寸的 RGBA8 中转：4K 约 33MB，只在点「应用」时用一次
    const staging = this.createTarget(size.width, size.height, false);
    const pixels = this.readRgba8(targetId, staging);
    gl.deleteFramebuffer(staging.framebuffer);
    gl.deleteTexture(staging.texture);
    if (!pixels) return null;
    const flip = document.createElement('canvas');
    flip.width = size.width;
    flip.height = size.height;
    const context = flip.getContext('2d');
    if (!context) return null;
    const image = context.createImageData(size.width, size.height);
    const row = size.width * 4;
    for (let y = 0; y < size.height; y += 1) {
      const source = (size.height - 1 - y) * row;
      image.data.set(pixels.subarray(source, source + row), y * row);
    }
    context.putImageData(image, 0, 0);
    return flip.toDataURL('image/png');
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const bundle of this.programs.values()) gl.deleteProgram(bundle.program);
    for (const bundle of this.passPrograms.values()) gl.deleteProgram(bundle.program);
    this.dropScratch();
    for (const target of this.targets.values()) {
      gl.deleteFramebuffer(target.target.framebuffer);
      gl.deleteTexture(target.target.texture);
    }
    for (const input of this.inputs.values()) gl.deleteTexture(input.texture);
    for (const alpha of this.alphas.values()) {
      gl.deleteFramebuffer(alpha.target.framebuffer);
      gl.deleteTexture(alpha.target.texture);
    }
    for (const mask of this.masks.values()) gl.deleteTexture(mask.texture);
    if (this.white) {
      gl.deleteTexture(this.white);
      this.white = null;
    }
    if (this.black) {
      gl.deleteTexture(this.black);
      this.black = null;
    }
    for (const lut of this.curveLuts.values()) gl.deleteTexture(lut);
    for (const entry of this.lut3dTextures.values()) {
      if (entry.texture !== this.identityLut) gl.deleteTexture(entry.texture);
    }
    if (this.identityLut) {
      gl.deleteTexture(this.identityLut);
      this.identityLut = null;
    }
    if (this.scopeTarget) {
      gl.deleteFramebuffer(this.scopeTarget.framebuffer);
      gl.deleteTexture(this.scopeTarget.texture);
      this.scopeTarget = null;
    }
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.programs.clear();
    this.passPrograms.clear();
    this.targets.clear();
    this.inputs.clear();
    this.alphas.clear();
    this.masks.clear();
    this.curveLuts.clear();
    this.lut3dTextures.clear();
    this.pendingLuts.clear();
    this.inputPromises.clear();
  }
}

/** 图里有没有「至少一条从 input 通到 output 的路径」。编辑器用它判断能否导出。 */
export function hasOutputPath(graph: CompositorGraph): boolean {
  const output = graph.nodes.find((node) => node.kind === 'output');
  if (!output) return false;
  return graph.edges.some((edge) => edge.toNode === output.id);
}
