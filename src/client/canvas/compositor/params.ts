/**
 * 合成器参数的单位与范围 —— 只影响界面，不改变存储值。
 *
 * 为什么单独一层：用户 2026-10-29 报「色相饱和节点稍微移动一点点就超过预期了，
 * 0 到 1 这个取值不是很合理」。根因是滑块把「0..1 的归一化值」直接摆给用户看：
 * 色相 -1..1 横跨 720°，一条 100px 的滑轨每像素 7°；饱和度显示 0.35 也读不出是多少。
 * 现在存储值仍是引擎用的归一化数（老项目里的 params 不用迁移），界面按专业单位显示：
 *   色相 ±180°（1° 步进）、饱和度/明度 ±100%、色温 2000–12000K、曝光 EV……
 * 滑块本身也在 editor.ts 里换成了全宽 + Shift 微调 + 双击复位。
 */

export interface ParamMeta {
  label: string;
  /** 显示单位下的最小值（不是存储值）。 */
  min: number;
  max: number;
  /** 显示单位下的步进。 */
  step: number;
  /** 显示值 = 存储值 × scale；缺省 1。 */
  scale?: number;
  /** 单位后缀（° / % / K / EV）。 */
  unit?: string;
  /** 数字框的小数位；缺省按 step 推断。 */
  digits?: number;
}

/**
 * 所有数字参数的显示口径。
 *
 * 色相刻意收紧到 ±180°：0..1 那套里 ±1 = 整圈 720°，滑块动一格就是几度；
 * ±180° 已经覆盖全部色相（超过半圈就是往回绕），再配合 Shift 微调就够了。
 */
export const PARAM_META: Record<string, ParamMeta> = {
  brightness: { label: '亮度', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  contrast: { label: '对比度', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 色彩平衡（四轮调色）的数字不走这套通用口径：它的界面在 wheels-ui.ts 里自己画，
  // 数值就是参照图上的 0.00 / 1.00 / 25.00，没有 ±100% 换算。
  exposure: { label: '曝光', min: -4, max: 4, step: 0.05, unit: 'EV', digits: 2 },
  gamma: { label: 'Gamma', min: 0.1, max: 4, step: 0.01, digits: 2 },
  hue: { label: '色相', min: -180, max: 180, step: 1, scale: 360, unit: '°', digits: 0 },
  saturation: { label: '饱和度', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  lightness: { label: '明度', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  amount: { label: '强度', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // LUT 节点的强度（v1.132）：0–200%。100% = 全量套用；>100% 是参照插件
  // Retouch4me Color Match 演示里那种「过冲」（原片与 LUT 结果按 k=1.2 外插）。
  lutStrength: { label: '强度', min: 0, max: 200, step: 1, scale: 100, unit: '%', digits: 0 },
  softness: { label: '柔和', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  roundness: { label: '圆度', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  radius: { label: '半径', min: 0, max: 64, step: 1, digits: 0 },
  // 混合节点的系数按 Blender 的量程 0..1 显示（用户 2026-11-12：系数 1 = 白 = 输出 B 口，
  // 系数 0 = 黑 = 输出 A 口）。存的就是 0..1，不换算百分比。
  factor: { label: '系数', min: 0, max: 1, step: 0.001, digits: 3 },
  width: { label: '宽度', min: 5, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  height: { label: '高度', min: 5, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  angle: { label: '角度', min: 0, max: 360, step: 1, unit: '°', digits: 0 },
  offset: { label: '偏移', min: -50, max: 50, step: 1, scale: 100, unit: '%', digits: 0 },
  // 变换层的平移（v1.135）：按画面宽/高的百分比给，±100% = 整幅移出取景框。
  // 以前是 ±50%，用户 2026-12-13 报「移动到最左边还有一半漏出来」——-50% 只能推半个画面。
  translateX: { label: 'X', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  translateY: { label: 'Y', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 放置节点（v1.101）：存储值是**归一化**的文档坐标（0..1），界面按百分比显示。
  // 与 width/height（那是遮罩尺寸）分开命名，免得滑块的 min/max 互相牵制。
  placeX: { label: 'X', min: 0, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  placeY: { label: 'Y', min: -100, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  placeWidth: { label: '宽', min: 1, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  placeHeight: { label: '高', min: 1, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  scale: { label: '缩放', min: 10, max: 300, step: 1, scale: 100, unit: '%', digits: 0 },
  rotation: { label: '旋转', min: -180, max: 180, step: 1, unit: '°', digits: 0 },
  temperature: { label: '色温', min: 2000, max: 12000, step: 50, unit: 'K', digits: 0 },
  tint: { label: '色调', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 遮罩：羽化按画面宽度的百分比存（0–0.08），界面 0–8%
  feather: { label: '羽化', min: 0, max: 8, step: 0.5, scale: 100, unit: '%', digits: 1 },
  // 布尔参数只用到标签（控件是勾选框）
  invert: { label: '反相', min: 0, max: 1, step: 1, digits: 0 },
  // ---- 色散（v1.141）：镜头色散 / 棱镜色散两个节点共用这一套口径 --------------
  // 强度存 0..5，界面按 % 显示：100% = Blender 源组里的强度 1。
  dispersion: { label: '强度', min: 0, max: 500, step: 1, scale: 100, unit: '%', digits: 0 },
  // 迭代：源组 Repeat Zone 的轮数，直接决定采样点密度（小 = 能看出台阶，大 = 平滑）。
  // 50 以上肉眼已经分不出来，但留到 64 以便对源文件的高轮数做等价。
  iterations: { label: '迭代', min: 1, max: 64, step: 1, digits: 0 },
  // 畸变：源组的 Distortion，100% = 完全不位移（乘 (1 − distortion)）。
  distortion: { label: '畸变', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 中心用「相对画面中心」的比例给：±100% = 拖到画面边缘（存储值 -1..1）。
  centerX: { label: '中心 X', min: -100, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  centerY: { label: '中心 Y', min: -100, max: 100, step: 0.5, scale: 100, unit: '%', digits: 1 },
  // 无色散圈：中心这一圈半径内位移反向（源组的 Radius，口径照抄）。
  dispRadius: { label: '无色散圈', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  dispScaleX: { label: '缩放 X', min: 0, max: 300, step: 1, scale: 100, unit: '%', digits: 0 },
  dispScaleY: { label: '缩放 Y', min: 0, max: 300, step: 1, scale: 100, unit: '%', digits: 0 },
  // 置换尺度：噪声场的缩放（源文件 Scene Compositor 里 Noise Texture 的 Scale = 2.2）。
  noiseScale: { label: '置换尺度', min: 0.5, max: 12, step: 0.1, digits: 1 },
  redBlue: { label: '红蓝互换', min: 0, max: 1, step: 1, digits: 0 },
  jitter: { label: '抖动', min: 0, max: 1, step: 1, digits: 0 },
  jitterAmount: { label: '抖动幅度', min: 0, max: 20, step: 0.5, unit: 'px', digits: 1 },
  // ---- 眩光（v1.142）：存的是线性域的数，界面按工程习惯换算 ------------------
  // 阈值 / 平滑：线性亮度阈值 0..1，界面 0–100%（100% = 只有纯白才起辉光）。
  glareThreshold: { label: '阈值', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  glareSmoothness: { label: '平滑', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 大小：全分辨率下的高斯 σ（px）。32 大致是「一盏灯晕开一掌宽」。
  glareSize: { label: '大小', min: 0, max: 200, step: 1, unit: 'px', digits: 0 },
  // 混合：照 Blender 的口径 −100% = 只有原图、0 = 各一半、+100% = 辉光全叠上去。
  glareMix: { label: '混合', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  glareStreaks: { label: '光带条数', min: 1, max: 16, step: 1, digits: 0 },
  glareAngle: { label: '光带角度', min: 0, max: 360, step: 1, unit: '°', digits: 0 },
  glareFade: { label: '衰减', min: 5, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  glareIterations: { label: '鬼影轮数', min: 2, max: 5, step: 1, digits: 0 },
  glareColorMod: { label: '色彩调制', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // ---- 散景 / 方向模糊 / 镜头畸变（v1.143）------------------------------------
  bokehRadius: { label: '半径', min: 0, max: 120, step: 1, unit: 'px', digits: 0 },
  bokehThreshold: { label: '高光阈值', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  bokehGain: { label: '光斑强度', min: 0, max: 300, step: 1, scale: 100, unit: '%', digits: 0 },
  bokehRotation: { label: '旋转', min: 0, max: 360, step: 1, unit: '°', digits: 0 },
  blurLength: { label: '长度', min: 0, max: 200, step: 1, unit: 'px', digits: 0 },
  barrelAmount: { label: '畸变', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  barrelCenterX: { label: '中心 X', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  barrelCenterY: { label: '中心 Y', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  barrelScale: { label: '缩放', min: 100, max: 200, step: 1, scale: 100, unit: '%', digits: 0 },
  localBlurRadius: { label: '半径', min: 0, max: 120, step: 1, unit: 'px', digits: 0 },
  localBlurThreshold: { label: '阈值', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  localBlurSoftness: { label: '柔化', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  localBlurStrength: { label: '强度', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  localBlurInvert: { label: '反相', min: 0, max: 1, step: 1, digits: 0 },
  // 光斑（v1.145）：中心相对画面中心 ±100%，半径是短边的百分比。
  spotX: { label: '中心 X', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  spotY: { label: '中心 Y', min: -100, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  spotRadius: { label: '半径', min: 0, max: 200, step: 1, scale: 100, unit: '%', digits: 0 },
  spotIntensity: { label: '强度', min: 0, max: 300, step: 1, scale: 100, unit: '%', digits: 0 },
  spotSoftness: { label: '柔边', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  // 流动模糊（v1.145）：扰动是每级偏移的横向散开量，种子换一条纹路。
  flowJitter: { label: '扰动', min: 0, max: 100, step: 1, scale: 100, unit: '%', digits: 0 },
  flowSeed: { label: '种子', min: 0, max: 99, step: 1, digits: 0 },
};

/** 没有登记的参数用旧口径兜底（-1..1），别让新参数把界面搞崩。 */
export function paramMeta(key: string): ParamMeta {
  return (
    PARAM_META[key] || {
      label: key,
      min: -1,
      max: 1,
      step: 0.01,
      digits: 2,
    }
  );
}

export function scaleOf(key: string): number {
  const scale = paramMeta(key).scale;
  return typeof scale === 'number' && Number.isFinite(scale) && scale !== 0 ? scale : 1;
}

/** 存储值 → 显示值。 */
export function toDisplay(key: string, raw: number): number {
  return (Number.isFinite(raw) ? raw : 0) * scaleOf(key);
}

/** 显示值 → 存储值。 */
export function toRaw(key: string, display: number): number {
  return (Number.isFinite(display) ? display : 0) / scaleOf(key);
}

/** 数字框里那一串（含单位）。 */
export function formatParam(key: string, raw: number): string {
  const meta = paramMeta(key);
  const value = toDisplay(key, raw);
  const digits = typeof meta.digits === 'number' ? meta.digits : meta.step >= 1 ? 0 : 2;
  const rounded = Math.abs(value) < 10 ** -digits / 2 ? 0 : value;
  const text = rounded.toFixed(digits);
  return `${text}${meta.unit || ''}`;
}

/** 滑块/数字框的显示范围。 */
export function displayBounds(key: string): { min: number; max: number; step: number } {
  const meta = paramMeta(key);
  return { min: meta.min, max: meta.max, step: meta.step };
}

/** 数字框里输入的是显示值；解析失败就当没改。 */
export function parseDisplay(key: string, text: string): number | null {
  const cleaned = String(text)
    .replace(/[^\d.+-]/g, '')
    .trim();
  if (!cleaned) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;
  return clampRaw(key, toRaw(key, value));
}

export function clampRaw(key: string, raw: number): number {
  const meta = paramMeta(key);
  const low = toRaw(key, meta.min);
  const high = toRaw(key, meta.max);
  return Math.max(Math.min(low, high), Math.min(Math.max(low, high), raw));
}

/** 是不是「双向」参数：滑块填充从中间往两边长。 */
export function isBipolar(key: string): boolean {
  const meta = paramMeta(key);
  return meta.min < 0 && meta.max > 0;
}
