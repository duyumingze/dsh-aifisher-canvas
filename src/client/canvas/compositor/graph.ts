/**
 * 合成器节点图（Color Grade）—— 纯数据 + 纯函数，不碰 DOM / WebGL。
 *
 * 为什么单独一层：求值顺序、端口规则、默认图、剪枝这些都能在 jsdom 里直接测，
 * 不必先摆一屏节点。真渲染由 engine.ts 负责，交互由 editor.ts 负责。
 *
 * 形态（用户 2026-10-28 拍板）：
 *   - 主编上一个「调色」节点，多图输入，点按钮进入全屏合成器；
 *   - 合成器里预置三个节点：输入（上游几张图就几个输出口）、输出、预览；
 *   - 一个效果一个节点；
 *   - Shift+T 点节点 → 自动接到预览节点（Blender 的 viewer 手势）。
 *
 * v1.101 追加：图层文档（图层拆分的结果）接进来时，输入节点按**一层一个口**展开，
 * 默认图不再是「每个口都直连输出」（那样只是最后一条赢、既不叠也不对位），
 * 而是自动铺好「放置 → Alpha 上叠」链（见 createLayerCompositeGraph）。
 */
import type { LayerStack } from '../layerStack';

/** 节点种类。'input' 的输出口数量跟着上游图片/图层数走，是唯一动态端口。 */
export type CompositorKind =
  | 'input'
  | 'output'
  | 'viewer'
  | 'reroute'
  | 'place'
  | 'colorBalance'
  | 'whiteBalance'
  | 'curves'
  | 'hueSaturation'
  | 'brightnessContrast'
  | 'exposure'
  | 'gamma'
  | 'lut3d'
  | 'mix'
  | 'alphaOver'
  | 'blur'
  | 'sharpen'
  | 'vignette'
  | 'grain'
  | 'glare'
  | 'bokeh'
  | 'localBlur'
  | 'lightSpot'
  | 'flowBlur'
  | 'directionalBlur'
  | 'lensDistortion'
  | 'lensDispersion'
  | 'prismDispersion'
  | 'transform'
  | 'ellipseMask'
  | 'boxMask'
  | 'gradientMask'
  | 'paintMask';

/** 参数值：标量、颜色（rgba 0..1）、曲线控制点（[x,y,…]）。 */
export type CompositorParamValue = number | number[] | string | boolean;

export interface CompositorNode {
  id: string;
  kind: CompositorKind;
  x: number;
  y: number;
  /** kind 决定默认参数；存下来的只有用户改过的值，缺的按默认补。 */
  params: Record<string, CompositorParamValue>;
  title?: string;
}

export interface CompositorEdge {
  id: string;
  fromNode: string;
  /** 输出口序号（input 节点第 N 张图 = N）。 */
  fromPort: number;
  toNode: string;
  /** 输入口序号（mix 的 A=0 / B=1）。 */
  toPort: number;
}

/**
 * 遮罩里的一条形状（Blender 的一个 mask 可以含多条 spline）：圆 / 方 / 自由样条。
 *
 * 用户 2026-11-11 追加：「添加圆形和方型的遮罩工具，可以直接在画布预览区域 shift+a
 * 搜索添加形状」—— 所以形状带 kind：圆的控制点走平滑插值、方框走直线（硬角）。
 */
export interface CompositorMaskShape {
  kind: 'spline' | 'circle' | 'box';
  /** 归一化 0..1 的控制点 [x0,y0,x1,y1,…]。 */
  points: number[];
  /** 是否闭合（Blender 里按 F 把首尾两个端点连起来）；没闭合的样条没有面积。 */
  closed: boolean;
}

/**
 * 遮罩（Blender 的 Mask datablock）：**项目级共享资源**，不属于某个节点。
 *
 * 用户 2026-11-11：「它是在遮罩区添加遮罩之后在添加遮罩节点获取遮罩图像的」——
 * 所以按 Blender 的形态拆开：遮罩对象存在 graph.masks 里（在编辑区里改它），
 * 「遮罩」节点只是按 id **引用**（多个节点可以引用同一个遮罩，改一处全都跟着变）。
 *
 * 形状之外还有一层**画笔层**（用户 2026-11-11：「添加画笔工具和颜色工具」）：
 * 一张与遮罩画布同尺寸的透明 PNG，白笔画加入、黑笔画擦除，栅格化时叠在形状上面。
 */
export interface CompositorMask {
  id: string;
  name: string;
  /** 形状列表；多条形状按「并集」（都是白色）合成。 */
  shapes: CompositorMaskShape[];
  /** 羽化占画面宽度的比例（0..0.1），在编辑区里调。 */
  feather: number;
  /** 画笔层：透明 PNG（dataURL），白 = 加入遮罩、黑 = 擦掉。 */
  paint?: string;
  /** 画笔层像素宽高（帧比例变了要按它做一次重采样）。 */
  paintWidth?: number;
  paintHeight?: number;
  /**
   * 反相（用户 2026-12-13：「给蒙版添加反相的快捷按钮」）。
   *
   * 只翻**黑白语义**、不改栅格化出来的那两张图：`maskImage` 还是白=生效，
   * 反相时交给遮罩节点的 `invert` 参数处理 —— 这样来回切不会反复重栅格化，
   * 也不会让已经存进工程的黑白 PNG 变成两份。
   */
  invert?: boolean;
}

export interface CompositorGraph {
  version: 1;
  nodes: CompositorNode[];
  edges: CompositorEdge[];
  /** 项目里的遮罩（Blender 的 Mask 数据块；节点按 id 引用）。 */
  masks?: CompositorMask[];
  /** 编辑器自己的视图状态（平移/缩放），与图像无关，但一起存省一次写。 */
  view?: { x: number; y: number; scale: number };
  /** 示波器面板状态：看哪张图、开没开、面板多大（用户 2026-10-29 要求面板能调大小）。 */
  scope?: { kind: string; visible: boolean; width: number; height: number };
}

/**
 * 主画布传进来的上游图片，顺序即输入节点**没图层时**的端口顺序。
 *
 * `layerStack`（v1.101）：这一路上游是「图层拆分」的结果（一个 PSD 式的图层文档）。
 * 它会把输入节点的端口展开成**一层一个口**（按 zindex 从下往上），
 * 每个口带自己的矩形（`x/y/width/height`，文档像素）—— 合成器靠它把图层贴回原位。
 */
export interface CompositorInputImage {  nodeId: string;
  url: string;
  title?: string;
  layerStack?: LayerStack;
}

/**
 * 输入节点的一个输出口。
 *
 * 没有图层的图片 = 1 个口（整幅）；图层文档 = 一层一个口，带 `rect`（该层在文档里的位置）。
 * `document` 只有图层文档的口才有，编辑器/引擎拿它当画布尺寸。
 */
export interface CompositorInputSlot {
  nodeId: string;
  url: string;
  name?: string;
  /** 该层在文档里的位置与尺寸（像素）；缺省 = 整幅。 */
  rect?: { x: number; y: number; width: number; height: number };
  /** 文档尺寸（图层文档才有）。 */
  document?: { width: number; height: number };
  /** 是不是图层文档里的一层（决定要不要自动铺「放置 + 上叠」链）。 */
  layered: boolean;
}

/**
 * 上游图片 → 端口列表（端口序号就是这里的下标）。
 *
 * 图层文档按 zindex **从下往上**展开：下标 0 = 底图（最下层）。
 * 求值链也就是这个顺序：结果 = 上层 over (… over 底图)。
 */
export function inputSlots(images: readonly CompositorInputImage[]): CompositorInputSlot[] {
  const slots: CompositorInputSlot[] = [];
  for (const image of images) {
    const stack = image.layerStack;
    const layers = stack && Array.isArray(stack.layers) ? stack.layers : [];
    if (stack && layers.length) {
      const sorted = [...layers].sort((a, b) => (a.zindex ?? 0) - (b.zindex ?? 0));
      for (const layer of sorted) {
        slots.push({
          nodeId: image.nodeId,
          url: layer.url,
          ...(layer.name ? { name: layer.name } : {}),
          rect: { x: layer.x, y: layer.y, width: layer.width, height: layer.height },
          document: { width: stack.width, height: stack.height },
          layered: true,
        });
      }
      continue;
    }
    slots.push({
      nodeId: image.nodeId,
      url: image.url,
      ...(image.title ? { name: image.title } : {}),
      layered: false,
    });
  }
  return slots;
}

/** 端口里有没有图层文档（决定默认图要不要走「放置 + 上叠」链）。 */
export function slotsHaveLayers(slots: readonly CompositorInputSlot[]): boolean {
  return slots.some((slot) => slot.layered);
}

export interface CompositorNodeSpec {
  label: string;
  category: '基础' | '颜色' | '混合' | '滤镜' | '蒙版';
  inputs: number;
  outputs: number;
  /** input 节点专用：输出口数量等于上游图片数。 */
  dynamicOutputs?: boolean;
  /** 编辑器里的默认标题；缺省用 label。 */
  defaults?: Record<string, CompositorParamValue>;
}

/**
 * 节点规格表。
 *
 * 端口数量是硬契约：edge 的 fromPort/toPort 直接索引它，改这里等于改已存图的语义，
 * 所以新增效果时只追加、不改已有条目的 inputs/outputs。
 */
export const NODE_SPECS: Record<CompositorKind, CompositorNodeSpec> = {
  input: { label: '输入图像', category: '基础', inputs: 0, outputs: 1, dynamicOutputs: true },
  output: { label: '输出', category: '基础', inputs: 1, outputs: 0 },
  viewer: { label: '预览', category: '基础', inputs: 1, outputs: 0 },
  // 转接点（Blender 的 Reroute）：一路进、一路出，纯整理走向；求值就是原样拷贝上游。
  // 不放进「可删除的固定节点」名单 —— 用户可以像普通节点一样 Delete 它。
  reroute: { label: '转接点', category: '基础', inputs: 1, outputs: 1 },
  /**
   * 放置（v1.101）：把一张**裁片**按矩形贴回文档，矩形外一律透明。
   *
   * 为什么需要它：图层拆分的每层 PNG 都是「元素区域等比例放大的裁片」，尺寸不等于它在文档里的
   * 占位（实测 1062×397 的图要贴在 588×220 的框里）。这是个**非等比**缩放，
   * 现有的「变换」节点只有一个 `scale` 标量，做不了；所以单开一个只做几何放置的节点。
   * 参数是**归一化**的 x/y/w/h（0..1，相对文档），这样换分辨率不用改图。
   */
  place: {
    label: '放置',
    category: '基础',
    inputs: 1,
    outputs: 1,
    defaults: { placeX: 0, placeY: 0, placeWidth: 1, placeHeight: 1 },
  },

  // 色彩平衡 = Blender Color Balance 那套四轮调色（用户 2026-10-29 给的参照图）：
  // 暗部 / 中灰 / 亮部 / 偏移 各一个色轮，值就是界面上的数字（0.00 / 1.00 / 25.00 为中性）。
  // 参数从 9 个扩到 12 个：老项目里没有 offsetR/G/B 的按 25 补（见 paramsOf）。
  colorBalance: {
    label: '色彩平衡',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    defaults: {
      liftR: 0,
      liftG: 0,
      liftB: 0,
      gammaR: 0,
      gammaG: 0,
      gammaB: 0,
      gainR: 1,
      gainG: 1,
      gainB: 1,
      offsetR: 25,
      offsetG: 25,
      offsetB: 25,
    },
  },
  whiteBalance: {
    label: '白平衡',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    defaults: { temperature: 5600, tint: 0 },
  },
  curves: {
    label: '曲线',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    // 分通道曲线：主曲线 points，单通道 pointsR / pointsG / pointsB（缺省 = 恒等）。
    // 老图里只有 points 的照样能开：单通道按直线补。
    defaults: { channel: 'rgb', points: [0, 0, 1, 1] },
  },
  hueSaturation: {
    label: '色相/饱和度',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    defaults: { hue: 0, saturation: 0, lightness: 0 },
  },
  brightnessContrast: {
    label: '亮度/对比度',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    defaults: { brightness: 0, contrast: 0 },
  },
  exposure: { label: '曝光', category: '颜色', inputs: 1, outputs: 1, defaults: { exposure: 0 } },
  gamma: { label: 'Gamma', category: '颜色', inputs: 1, outputs: 1, defaults: { gamma: 1 } },
  /**
   * LUT（v1.132，用户 2026-12-12 发了 Retouch4me Color Match 的页面：「你看看这个」）。
   *
   * 它值钱的是三件事：用**自己的画面**渲染整库缩略图、点一下就套、强度可调（含 >100% 过冲）。
   * 这三件事的共同前提是 3D LUT（`.cube` 通用格式，PS / 达芬奇 / Resolve 互认），
   * 而此前合成器里只有曲线自带的一维表、没有 3D 表，跨镜头统一色调只能手抄节点图。
   *
   * 参数：
   *   lutId       —— 库里哪一支（文件名）；空串 = 不套（原样输出）
   *   lutStrength —— 混合强度 0..2（界面 0–200%）：1 = 全量、1.2 = 过冲、0 = 原图
   * 语义上它和「曲线」同级：只改颜色，不动分辨率/透明度。
   */
  lut3d: {
    label: 'LUT',
    category: '颜色',
    inputs: 1,
    outputs: 1,
    defaults: { lutId: '', lutStrength: 1 },
  },

  // 混合 = Blender 的 Mix 节点：A / B 两路图像 + 一个**系数**输入口。
  // 口径照 Blender（用户 2026-11-12）：
  //   系数 0（黑）= 输出 A 口；系数 1（白）= 输出 B 口（正常模式下就是 B 原样）；
  //   系数口（toPort=2）接灰度图/蒙版时按像素驱动系数（乘在数值系数上）。
  // 所以「局部调色」= A 口接原图、B 口接调过色的链、系数口接遮罩：
  // 空遮罩全黑 → A（原图），圈出来的地方白 → B（调色后）。
  mix: {
    label: '混合',
    category: '混合',
    inputs: 3,
    outputs: 1,
    defaults: { mode: 'normal', factor: 1 },
  },
  alphaOver: { label: 'Alpha 上叠', category: '混合', inputs: 2, outputs: 1, defaults: { factor: 1 } },

  blur: { label: '模糊', category: '滤镜', inputs: 1, outputs: 1, defaults: { radius: 8 } },
  sharpen: { label: '锐化', category: '滤镜', inputs: 1, outputs: 1, defaults: { amount: 0.5 } },
  vignette: {
    label: '暗角',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: { amount: 0.5, softness: 0.5, roundness: 0.5 },
  },
  grain: { label: '颗粒', category: '滤镜', inputs: 1, outputs: 1, defaults: { amount: 0.15 } },
  bokeh: {
    label: '散景',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: {
      bokehRadius: 24,
      bokehThreshold: 0.7,
      bokehGain: 1,
      bokehShape: 0,
      bokehRotation: 0,
    },
  },
  /**
   * 光斑（v1.145）：OpenToonz `targetspotfx.cpp` 那类「在画面上打一团光」的效果。
   * 中心 + 半径 + 强度 + 柔边，加色叠在画面上（夜景台灯、门缝光、丁达尔都能用）。
   */
  lightSpot: {
    label: '光斑',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: { spotX: 0, spotY: 0, spotRadius: 0.5, spotIntensity: 1, spotSoftness: 0.5 },
  },
  /**
   * 流动模糊（v1.145）：OpenToonz `iwa_flowblurfx.cpp` 的单输入版——沿一条方向拖影，
   * 但每一级的偏移带一点确定性噪声，拖影会「散开」而不是一条干净的直线。
   */
  flowBlur: {
    label: '流动模糊',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: { angle: 0, blurLength: 36, flowJitter: 0.5, flowSeed: 0 },
  },
  /**
   * 局部模糊（v1.144）：OpenToonz Local Blur 的「参照图控模糊量」思路，单输入版——
   * 用画面亮度当参照：亮部虚化、暗部保持。反相后反过来（暗部虚化）。
   */
  localBlur: {
    label: '局部模糊',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: {
      localBlurRadius: 24,
      localBlurThreshold: 0.6,
      localBlurSoftness: 0.2,
      localBlurStrength: 1,
      localBlurInvert: false,
    },
  },
  /**
   * 方向模糊（v1.143）：OpenToonz「Directional Blur」的四项（角度 / 长度 / 双向 / 滤镜类型）。
   * 与高斯不同，它是**沿一条线**采样：单向 = 从起点拖到尾，双向 = 以中心向两头摊开。
   */
  directionalBlur: {
    label: '方向模糊',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: { angle: 0, blurLength: 24, bidirectional: false, blurFilter: 0 },
  },
  /**
   * 镜头畸变（v1.143）：OpenToonz「Barrel Distortion」的口径——桶形 / 枕形 + 中心 + 缩放补偿。
   * 与「镜头色散」不冲突：那边是颜色分开，这边是几何弯折。
   */
  lensDistortion: {
    label: '镜头畸变',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: { barrelAmount: 20, barrelCenterX: 0, barrelCenterY: 0, barrelScale: 1 },
  },
  /**
   * 眩光（v1.142）：Blender 5.x 合成器 Glare 的四种类型。
   *
   * 为什么需要：高光溢出是「像不像实拍」的分水岭——灯、水面、金属边缘在实拍里都会把亮度
   * 摊到周围；纯数字图没有这层，所以显得干。参数口径照 Blender（阈值/平滑/大小/混合 +
   * 光带与鬼影的专属项），算法规格见 compositor/glare.ts，成像是「阈值 → 降采样 →
   * 小图高斯/光带/鬼影 → 放大合成」四段，不是单 pass。
   */
  glare: {
    label: '眩光',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: {
      glareType: 'bloom',
      glareQuality: 'medium',
      glareThreshold: 0.75,
      glareSmoothness: 0.1,
      glareSize: 32,
      glareMix: 0,
      glareStreaks: 4,
      glareAngle: 0,
      glareFade: 0.85,
      glareIterations: 4,
      glareColorMod: 0.33,
    },
  },
  /**
   * 色散（v1.141）：从 Blender 合成器组「Dispersion」（合成器色散 v1.0，5.2/5.4 同源）炼化。
   *
   * 实现是「按通道加权、沿位移场摊开一段」：每个采样点落在
   * `原位 + 场 × u`，u 是源组那串步长的子集和（去掉一半总长，所以**以原位为中心
   * 向两侧摊**——源组在进循环前先预位移了 −Σs/2）。红权重偏内侧、蓝偏外侧，
   * 绿居中，于是中心处是原色、两侧拖出彩虹边。
   * 采样表与权重拟合在 compositor/dispersion.ts（含与源文件实测响应的对账）。
   *
   * 参数（顺序即右栏滑块的顺序）：
   *   dispersion 强度（界面 %，100% = 源组强度 1）／iterations 迭代轮数（采样点密度）
   *   distortion 畸变（100% = 完全不位移，源组的 Distortion）／centerX、centerY 色散中心
   *   dispRadius 无色散圈／dispScaleX、dispScaleY 各方向拉伸／rotation 旋转
   *   noiseScale 置换尺度（只有模式 = 噪声置换时用）／redBlue 红蓝互换
   *   jitter + jitterAmount 每像素随机偏移（颗粒拖影）
   *
   * 模式（Type，源组的菜单）：lens = 镜头畸变（径向场，中心 0、越靠边越长）；
   * noise = 噪声置换（源文件里 Scene Compositor 那张噪声场，强度当幅度用）。
   */
  lensDispersion: {
    label: '镜头色散',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: {
      dispersion: 1,
      iterations: 12,
      distortion: 0,
      centerX: 0,
      centerY: 0,
      dispRadius: 0,
      dispScaleX: 1,
      dispScaleY: 1,
      rotation: 0,
      noiseScale: 2.2,
      redBlue: false,
      jitter: false,
      jitterAmount: 3,
      dispType: 'lens',
    },
  },
  prismDispersion: {
    label: '棱镜色散',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    defaults: {
      dispersion: 1.5,
      iterations: 12,
      distortion: 0,
      centerX: 0,
      centerY: 0,
      dispRadius: 0,
      dispScaleX: 1,
      dispScaleY: 1,
      rotation: 0,
      noiseScale: 2.2,
      redBlue: false,
      jitter: false,
      jitterAmount: 3,
      dispType: 'lens',
    },
  },
  transform: {
    label: '变换',
    category: '滤镜',
    inputs: 1,
    outputs: 1,
    // coords（v1.135）：global = 平移沿画面方向；local = 平移沿图层自己旋转后的轴
    // （Blender 的 Transform Orientation: Global / Local）。快捷键 `.` 切换。
    defaults: { translateX: 0, translateY: 0, scale: 1, rotation: 0, coords: 'global' },
  },

  ellipseMask: {
    label: '椭圆蒙版',
    category: '蒙版',
    inputs: 0,
    outputs: 1,
    defaults: { width: 0.8, height: 0.8, softness: 0.1, invert: false },
  },
  boxMask: {
    label: '矩形蒙版',
    category: '蒙版',
    inputs: 0,
    outputs: 1,
    defaults: { width: 0.8, height: 0.8, softness: 0.1, invert: false },
  },
  gradientMask: {
    label: '渐变蒙版',
    category: '蒙版',
    inputs: 0,
    outputs: 1,
    defaults: { angle: 90, offset: 0, softness: 0.8, invert: false },
  },
  /**
   * 遮罩（用户 2026-11-11：「在调色面板做绘制功能…遮罩要用混合节点来实现，
   * 接入黑白遮罩图像」；随后补了 Blender 的 Mask Editor 截图，所以走**样条**形态）。
   *
   * 2026-11-11 二次改版：不再开一块独立的编辑大画布，而是把上方预览切到「遮罩」模式
   * 直接在上面画（圆 / 方 / 自由样条 + 画笔层），Shift+A 搜索添加形状。
   * 栅格化成一张**黑白图**存在 params.mask 里，输出口接到「混合」节点的第三个口
   * （系数）就按像素控混合量 —— 于是「局部调色」= A 口接原图、B 口接调过色的链、
   * 系数口接这张遮罩（白 = B = 调色后，黑 = A = 原图）。
   *
   * 一个输入口：可选的底图（编辑时垫在下面帮你对位，不参与输出）。
   * 形状与画笔层存在项目级遮罩数据块里（graph.masks），params.mask 是栅格化后的黑白 PNG、
   * params.maskRev 是改一次 +1 的版本号（引擎靠它失效缓存）。它们都不是数字/布尔里的
   * 「界面参数」，所以只有 feather / invert 进 defaults。
   */
  paintMask: {
    label: '遮罩',
    category: '蒙版',
    inputs: 1,
    outputs: 1,
    defaults: { feather: true, invert: false },
  },
};

/** 能当「图像输出」被主画布下游消费的，只有 output 节点的结果。 */
export const OUTPUT_KIND: CompositorKind = 'output';

/**
 * 多输入节点的端口名（鼠标悬停提示 + 无障碍）。
 *
 * 用户 2026-10-29：「混合节点应该有三个输入通道，a b 和系数」；2026-11-12 又定了
 * 系数的方向：系数 0（黑）输出 A 口、系数 1（白）输出 B 口。悬停提示直接把这条写出来，
 * 免得接反。
 */
export const INPUT_PORT_LABELS: Partial<Record<CompositorKind, readonly string[]>> = {
  mix: ['A（系数 0 时输出）', 'B（系数 1 时输出）', '系数（灰度 / 蒙版）'],
  alphaOver: ['A 上层', 'B 底层'],
  paintMask: ['参考图（只用于对位，不参与输出）'],
};

/** 第 index 个输入口的显示名；没登记的走「输入 N」。 */
export function inputPortLabel(kind: CompositorKind, index: number): string {
  const labels = INPUT_PORT_LABELS[kind];
  return labels?.[index] ?? `输入 ${index + 1}`;
}

/**
 * 多输入口旁边那枚小标（用户 2026-11-12：「ab通道标一下」）。
 *
 * 悬停提示只在鼠标压上去时才有，混合节点的三个口长得一样、容易接反；
 * 所以 A / B / 系数 直接以 tag 形式挂在口外，一眼能对上。
 */
export const INPUT_PORT_BADGES: Partial<Record<CompositorKind, readonly string[]>> = {
  mix: ['A', 'B', '系数'],
  alphaOver: ['A', 'B'],
};

/** 某个输入口的小标；没有登记的返回空串（不画 tag）。 */
export function inputPortBadge(kind: CompositorKind, index: number): string {
  return INPUT_PORT_BADGES[kind]?.[index] ?? '';
}

export function specOf(kind: CompositorKind): CompositorNodeSpec {
  return NODE_SPECS[kind];
}

/** 某个节点实际有几个输出口：输入节点跟着上游图片数走。 */
export function outputPortCount(kind: CompositorKind, inputCount: number): number {
  return NODE_SPECS[kind].dynamicOutputs ? Math.max(1, inputCount) : NODE_SPECS[kind].outputs;
}

/**
 * 输入节点的**彩色**输出口数（= 上游图/层数）。这是老图沿用的端口号 0..N-1。
 *
 * 用户 2026-11-22：「加上阿尔法透明输出端口，输出来的是遮罩图」——每张图下面再挂一个
 * α 口（Blender Image 节点的 Color / Alpha 双口），端口号排在彩色口之后（N..2N-1）。
 * 只有这样排，v1.105 以前存的图（fromPort 全是 0..N-1）打开后语义才不变。
 */
export function inputColorPortCount(slotCount: number): number {
  return Math.max(1, slotCount);
}

/** 输入节点实际画出来的输出口总数：每张图一个彩色口 + 一个 α 口。 */
export function inputTotalPortCount(slotCount: number): number {
  return inputColorPortCount(slotCount) * 2;
}

/** 端口号是不是 α 口（α 口一律排在彩色口之后）。 */
export function isAlphaInputPort(port: number, slotCount: number): boolean {
  return port >= inputColorPortCount(slotCount);
}

/** 第 slot 张图的 α 口端口号。 */
export function alphaPortOfSlot(slot: number, slotCount: number): number {
  return inputColorPortCount(slotCount) + slot;
}

/** 端口号 → 槽位序号（彩色口与 α 口都落回同一张图）。 */
export function slotOfInputPort(port: number, slotCount: number): number {
  const count = inputColorPortCount(slotCount);
  return isAlphaInputPort(port, slotCount) ? port - count : port;
}

/**
 * 校验存下来的缩略图顺序：必须是 0..count-1 的一个排列。
 * 上游图变了（张数不同 / 撤销后图不同）就当没有，宁可回默认顺序也不要错位。
 */
export function normalizeSlotOrder(value: unknown, count: number): number[] | null {
  if (!Array.isArray(value) || count <= 0) return null;
  const order = value.map((item) => Number(item));
  if (order.length !== count) return null;
  if (!order.every((item) => Number.isInteger(item) && item >= 0 && item < count)) return null;
  if (new Set(order).size !== count) return null;
  return order;
}

/**
 * 拖缩略图换顺序后，把连线跟着**图**走（不是跟着端口号）。
 *
 * `order` 是新的排列（order[新位置] = 旧位置）。一张图从旧位置 a 搬到新位置 b 时，
 * 原本接在它彩色口 / α 口上的线也要换成新端口号 —— 否则用户只是挪了一下缩略图，
 * 「放置 · 图层 3」那条链就会悄悄接到另一张图上。
 */
export function remapInputPorts(
  edges: readonly CompositorEdge[],
  order: readonly number[],
  slotCount: number,
): CompositorEdge[] {
  const count = inputColorPortCount(slotCount);
  const oldToNew = new Array<number>(count).fill(-1);
  order.forEach((oldIndex, newIndex) => {
    if (oldIndex >= 0 && oldIndex < count) oldToNew[oldIndex] = newIndex;
  });
  return edges.map((edge) => {
    if (edge.fromNode !== 'input') return edge;
    const slot = slotOfInputPort(edge.fromPort, count);
    const next = oldToNew[slot];
    if (next == null || next < 0) return edge;
    const fromPort = isAlphaInputPort(edge.fromPort, count) ? count + next : next;
    if (fromPort === edge.fromPort) return edge;
    return { ...edge, fromPort, id: edgeId(edge.fromNode, fromPort, edge.toNode, edge.toPort) };
  });
}

/** 缺省参数补齐：老图里没有的新字段不该让求值崩。 */
export function paramsOf(node: CompositorNode): Record<string, CompositorParamValue> {
  return { ...(NODE_SPECS[node.kind].defaults || {}), ...(node.params || {}) };
}

/** 输入节点端口顺序 = 上游 parentIds 顺序（主画布那边是同一个数组）。 */
export function inputPortsFor(edges: readonly CompositorEdge[], inputId: string): number[] {
  return edges
    .filter((edge) => edge.fromNode === inputId)
    .map((edge) => edge.fromPort)
    .sort((a, b) => a - b);
}

/**
 * 从目标节点反向收集依赖，返回「上游先、目标最后」的求值顺序。
 * 环直接判错：合成图不该有环，有环时宁可报错也不要无限递归。
 */
export function evaluationOrder(
  graph: CompositorGraph,
  targetId: string,
): { order: string[]; error?: string } {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!byId.has(targetId)) return { order: [], error: `目标节点不存在：${targetId}` };
  const incoming = new Map<string, CompositorEdge[]>();
  for (const edge of graph.edges) {
    if (!byId.has(edge.fromNode) || !byId.has(edge.toNode)) continue;
    const list = incoming.get(edge.toNode) ?? [];
    list.push(edge);
    incoming.set(edge.toNode, list);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const order: string[] = [];
  const visit = (id: string): string | null => {
    const mark = state.get(id);
    if (mark === 'done') return null;
    if (mark === 'visiting') return `节点图出现环：${byId.get(id)?.title || id}`;
    state.set(id, 'visiting');
    for (const edge of incoming.get(id) ?? []) {
      const error = visit(edge.fromNode);
      if (error) return error;
    }
    state.set(id, 'done');
    order.push(id);
    return null;
  };
  const error = visit(targetId);
  return error ? { order: [], error } : { order, error: undefined };
}

/** 目标节点的某个输入口接的是谁；没接返回 null。 */
export function upstreamOf(
  graph: CompositorGraph,
  nodeId: string,
  port: number,
): string | null {
  const edge = graph.edges.find((item) => item.toNode === nodeId && item.toPort === port);
  return edge ? edge.fromNode : null;
}

/** 新建一条边前先做替换：一个输入口只能有一条线（Blender 同款语义）。 */
export function connect(
  graph: CompositorGraph,
  fromNode: string,
  fromPort: number,
  toNode: string,
  toPort: number,
): CompositorGraph {
  if (fromNode === toNode) return graph;
  const nodes = new Set(graph.nodes.map((node) => node.id));
  if (!nodes.has(fromNode) || !nodes.has(toNode)) return graph;
  const edges = graph.edges.filter((edge) => !(edge.toNode === toNode && edge.toPort === toPort));
  edges.push({ id: edgeId(fromNode, fromPort, toNode, toPort), fromNode, fromPort, toNode, toPort });
  return { ...graph, edges };
}

export function disconnectEdge(graph: CompositorGraph, edgeId: string): CompositorGraph {
  return { ...graph, edges: graph.edges.filter((edge) => edge.id !== edgeId) };
}

/**
 * 把节点插进一条已有的连线（Blender 的「拖到线上松手就串进去」）。
 *
 * 语义：拆除 `fromPort → edge.toNode:edge.toPort`，换成
 * `fromPort → 新节点输入 0` 与 `新节点输出 0 → 原来的输入口`。
 * 只有「一进一出」的节点能这么串；输入 / 输出 / 预览 / 蒙版（0 进）一律返回原图，
 * 已经在链上的节点也不重复插（否则会自己接自己）。
 */
export function insertNodeIntoEdge(
  graph: CompositorGraph,
  nodeId: string,
  edgeId: string,
): CompositorGraph {
  const node = graph.nodes.find((item) => item.id === nodeId);
  const edge = graph.edges.find((item) => item.id === edgeId);
  if (!node || !edge) return graph;
  if (edge.fromNode === nodeId || edge.toNode === nodeId) return graph;
  const spec = specOf(node.kind);
  if (spec.inputs < 1 || spec.outputs < 1) return graph;
  const remaining = graph.edges.filter((item) => item.id !== edgeId);
  let next: CompositorGraph = { ...graph, edges: remaining };
  next = connect(next, edge.fromNode, edge.fromPort, nodeId, 0);
  next = connect(next, nodeId, 0, edge.toNode, edge.toPort);
  return next;
}

/** 节点能不能被串进连线（一进一出）。编辑器用它挡掉输入/输出/预览/蒙版。 */
export function canInsertIntoEdge(kind: CompositorKind): boolean {
  const spec = specOf(kind);
  return spec.inputs >= 1 && spec.outputs >= 1;
}

/** 自动避让时两个节点之间至少留多少像素（世界坐标）。 */
export const NODE_LAYOUT_GAP = 40;

export interface NodeLayoutSize {
  width: number;
  height: number;
}

/** 一个节点要挪到哪儿（只回有变化的那些）。 */
export interface NodePlacement {
  id: string;
  x: number;
  y: number;
}

/**
 * 落地避让：让刚放下（或刚串进连线）的节点不再压住别人。
 *
 * 用户 2026-10-30：「做一个当节点拖入线段接入后会自动调整节点位置，现在我加入一个
 * 较长的节点时节点会被遮住」—— 色彩平衡卡片宽 792px（四个色轮横排），串进
 * 输入→预览那条线时会把左右两边的卡片都盖住。
 *
 * 规则（确定性、可回归，不碰 vendor）：
 *   ① 锚点（刚放下的节点）**位置不动**：用户放哪儿就是哪儿，纵向更是他自己选的；
 *   ② 从锚点向右 BFS：压到谁就把谁推到锚点右边 40px（其他节点同理，向两侧推）；
 *   ③ 被推开的节点继续向外推，一条链整体平移，不会挤成一团；
 *   ④ 最后补一遍残余重叠（推过去以后又压到更远的节点）。
 *
 * 只回「挪动清单」而不是新图：节点卡片里的控件闭包握着节点对象，
 * 换掉对象身份会让色轮/曲线改到一份已经没人看的副本上（v1.79 踩过）。
 */
export function resolveNodeOverlaps(
  graph: CompositorGraph,
  anchorId: string,
  sizeOf: (node: CompositorNode) => NodeLayoutSize,
  gap = NODE_LAYOUT_GAP,
): NodePlacement[] {
  const anchor = graph.nodes.find((node) => node.id === anchorId);
  if (!anchor) return [];
  const nodes = graph.nodes.map((node) => ({ ...node }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const sizes = new Map<string, NodeLayoutSize>();
  const sizeFor = (node: CompositorNode): NodeLayoutSize => {
    let size = sizes.get(node.id);
    if (!size) {
      size = sizeOf(node);
      sizes.set(node.id, size);
    }
    return size;
  };
  const rectOf = (node: CompositorNode) => {
    const size = sizeFor(node);
    return { left: node.x, top: node.y, right: node.x + size.width, bottom: node.y + size.height };
  };
  const overlaps = (a: CompositorNode, b: CompositorNode): boolean => {
    const ra = rectOf(a);
    const rb = rectOf(b);
    return ra.left < rb.right + gap && rb.left < ra.right + gap && ra.top < rb.bottom + gap && rb.top < ra.bottom + gap;
  };

  // ① 从锚点向右 BFS 推开（锚点不动）
  const visited = new Set<string>([anchorId]);
  let frontier: string[] = [anchorId];
  for (let pass = 0; pass < 96 && frontier.length; pass += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      const current = byId.get(id);
      if (!current) continue;
      for (const other of nodes) {
        if (visited.has(other.id)) continue;
        if (!overlaps(current, other)) continue;
        const currentCenter = current.x + sizeFor(current).width / 2;
        const otherCenter = other.x + sizeFor(other).width / 2;
        if (otherCenter >= currentCenter) other.x = current.x + sizeFor(current).width + gap;
        else other.x = current.x - gap - sizeFor(other).width;
        visited.add(other.id);
        next.push(other.id);
      }
    }
    frontier = next;
  }

  // ② 残余重叠：右侧那个再往右挪（最多几轮，避免把整张图推到很远）
  for (let pass = 0; pass < 6; pass += 1) {
    let moved = false;
    for (const a of nodes) {
      if (a.id === anchorId) continue;
      for (const b of nodes) {
        if (a.id === b.id || b.id === anchorId) continue;
        if (!overlaps(a, b)) continue;
        const left = a.x + sizeFor(a).width / 2 <= b.x + sizeFor(b).width / 2 ? a : b;
        const right = left === a ? b : a;
        right.x = Math.max(right.x, left.x + sizeFor(left).width + gap);
        moved = true;
      }
    }
    if (!moved) break;
  }

  const placements: NodePlacement[] = [];
  for (const node of nodes) {
    const original = graph.nodes.find((item) => item.id === node.id);
    if (!original) continue;
    if (original.x !== node.x || original.y !== node.y) {
      placements.push({ id: node.id, x: node.x, y: node.y });
    }
  }
  return placements;
}

/** 删节点时连带删掉它两侧的边。 */
export function removeNode(graph: CompositorGraph, nodeId: string): CompositorGraph {
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => node.id !== nodeId),
    edges: graph.edges.filter((edge) => edge.fromNode !== nodeId && edge.toNode !== nodeId),
  };
}

/** 稳定边 id：同一对端口重复连接时不会长出新 id。 */
export function edgeId(fromNode: string, fromPort: number, toNode: string, toPort: number): string {
  return `${fromNode}:${fromPort}->${toNode}:${toPort}`;
}

let sequence = 0;
/** 编辑器内新节点 id；只要求当前图里唯一，不进主画布命名空间。 */
export function newCompositorId(kind: CompositorKind): string {
  sequence += 1;
  return `${kind}-${Date.now().toString(36)}-${sequence.toString(36)}`;
}

/** 新的遮罩数据块（Blender 的 Mask）：空形状 + 默认羽化，命名按现有条数递增。 */
export function createCompositorMask(masks: readonly CompositorMask[]): CompositorMask {
  let index = masks.length + 1;
  const names = new Set(masks.map((mask) => mask.name));
  while (names.has(`遮罩 ${index}`)) index += 1;
  return {
    id: `mask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: `遮罩 ${index}`,
    shapes: [],
    feather: 0.015,
  };
}

/**
 * 默认图（普通多图）：输入 → 输出，输入 → 预览。
 * 输入节点的输出口数量由 upstream 图片数决定，节点本身只有一张卡片。
 */
export function createDefaultGraph(inputCount: number): CompositorGraph {
  const inputNode: CompositorNode = {
    id: 'input',
    kind: 'input',
    x: 80,
    y: 220,
    params: {},
    title: '输入图像',
  };
  const outputNode: CompositorNode = { id: 'output', kind: 'output', x: 720, y: 120, params: {} };
  const viewerNode: CompositorNode = { id: 'viewer', kind: 'viewer', x: 720, y: 360, params: {} };
  const ports = outputPortCount('input', inputCount);
  const edges: CompositorEdge[] = [];
  for (let port = 0; port < ports; port += 1) {
    edges.push({
      id: edgeId('input', port, 'output', 0),
      fromNode: 'input',
      fromPort: port,
      toNode: 'output',
      toPort: 0,
    });
    edges.push({
      id: edgeId('input', port, 'viewer', 0),
      fromNode: 'input',
      fromPort: port,
      toNode: 'viewer',
      toPort: 0,
    });
  }
  return { version: 1, nodes: [inputNode, outputNode, viewerNode], edges, masks: [] };
}

/**
 * 默认图（图层文档，v1.101）：输入 → 放置 → Alpha 上叠 … → 输出 + 预览。
 *
 * 为什么不是「每个口都直连输出」：那样 11 个口接同一个输入口，只有最后一条边生效 ——
 * 既不叠、也不对位，正是用户 2026-11-21 报的「图层混合方式不对、顺序也不对」。
 *
 * 这里按 zindex 从下往上铺链（下标 0 = 底图，整幅文档，不需要放置节点）：
 *   prev = port(0)
 *   for i = 1..N-1:  placed_i = place(port(i), rect_i)；prev = alphaOver(top=placed_i, bottom=prev)
 * 结果接输出与预览。每一层都单独一路上来，用户可以在 `port(i) → place` 之间插效果节点，
 * 逐层调色后仍然按原位叠加。
 */
export function createLayerCompositeGraph(
  slots: readonly CompositorInputSlot[],
): CompositorGraph {
  if (!slots.length) return createDefaultGraph(1);
  const inputNode: CompositorNode = {
    id: 'input',
    kind: 'input',
    x: 60,
    y: 280,
    params: {},
    title: '输入图像',
  };
  const nodes: CompositorNode[] = [inputNode];
  const edges: CompositorEdge[] = [];
  const document = slots.find((slot) => slot.document)?.document;
  const docWidth = document?.width ?? 0;
  const docHeight = document?.height ?? 0;
  /** 每列最多排几层，免得十几层一路竖着排到屏幕外。 */
  const ROWS_PER_COLUMN = 3;
  /** 链路当前的末端（下一层的 alphaOver 要把它接在 1 号「底下」口）。 */
  let previous = '';
  let previousPort = 0;
  let column = 0;
  let row = 0;
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    let source = 'input';
    let sourcePort = index;
    const rect = slot.layered ? slot.rect : undefined;
    /** 整幅文档的图层（典型：底图 zindex 0）不需要放置节点 —— 它就是原样铺满。 */
    const coversDocument =
      !!rect &&
      rect.x === 0 &&
      rect.y === 0 &&
      rect.width >= docWidth &&
      rect.height >= docHeight;
    if (rect && docWidth > 0 && docHeight > 0 && !coversDocument) {
      const placeNode: CompositorNode = {
        id: `place-${index}`,
        kind: 'place',
        x: 320 + column * 520,
        y: 120 + row * 190,
        params: {
          placeX: rect.x / docWidth,
          // bbox 是「左上角原点」的像素坐标，而 shader 的 v_uv 是「左下角原点」，
          // 所以 y 要翻一次：y_bottom = 1 - (y + height) / H。
          placeY: 1 - (rect.y + rect.height) / docHeight,
          placeWidth: rect.width / docWidth,
          placeHeight: rect.height / docHeight,
        },
        title: `放置 · ${slot.name ?? `图层 ${index}`}`,
      };
      nodes.push(placeNode);
      edges.push({
        id: edgeId('input', index, placeNode.id, 0),
        fromNode: 'input',
        fromPort: index,
        toNode: placeNode.id,
        toPort: 0,
      });
      source = placeNode.id;
      sourcePort = 0;
    }
    // 底图（下标 0）就是链路起点，不套上叠 —— 「over 一个空」会多出一个没底的口。
    if (index === 0) {
      previous = source;
      previousPort = sourcePort;
      row += 1;
      continue;
    }
    const overNode: CompositorNode = {
      id: `alpha-${index}`,
      kind: 'alphaOver',
      x: 580 + column * 520,
      y: 120 + row * 190,
      params: { factor: 1 },
      title: `上叠 · ${slot.name ?? `图层 ${index}`}`,
    };
    nodes.push(overNode);
    // alphaOver：0 口 = 上面那层，1 口 = 底下已经合成好的结果
    edges.push({
      id: edgeId(source, sourcePort, overNode.id, 0),
      fromNode: source,
      fromPort: sourcePort,
      toNode: overNode.id,
      toPort: 0,
    });
    edges.push({
      id: edgeId(previous, previousPort, overNode.id, 1),
      fromNode: previous,
      fromPort: previousPort,
      toNode: overNode.id,
      toPort: 1,
    });
    previous = overNode.id;
    previousPort = 0;
    row += 1;
    if (row >= ROWS_PER_COLUMN) {
      row = 0;
      column += 1;
    }
  }
  const outputNode: CompositorNode = {
    id: 'output',
    kind: 'output',
    x: 580 + (column + 1) * 520,
    y: 120,
    params: {},
  };
  const viewerNode: CompositorNode = {
    id: 'viewer',
    kind: 'viewer',
    x: 580 + (column + 1) * 520,
    y: 360,
    params: {},
  };
  nodes.push(outputNode, viewerNode);
  edges.push({
    id: edgeId(previous, previousPort, 'output', 0),
    fromNode: previous,
    fromPort: previousPort,
    toNode: 'output',
    toPort: 0,
  });
  edges.push({
    id: edgeId(previous, previousPort, 'viewer', 0),
    fromNode: previous,
    fromPort: previousPort,
    toNode: 'viewer',
    toPort: 0,
  });
  return { version: 1, nodes, edges, masks: [] };
}

/**
 * 兼容性修补：老图 / 外部写入的图进编辑器前先过一遍。
 *
 * `slots`（v1.101，可选）：上游端口列表。给了并且里面有图层文档时，**没有存图**的老节点
 * 会铺「放置 + 上叠」链而不是「每口直连输出」—— 后者在图层场景里就是用户报的错位叠法。
 */
export function normalizeGraph(
  value: unknown,
  inputCount: number,
  slots?: readonly CompositorInputSlot[],
): CompositorGraph {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const source = record(value);
  const nodesIn = Array.isArray(source.nodes) ? source.nodes : [];
  const nodes: CompositorNode[] = [];
  for (const raw of nodesIn) {
    const item = record(raw);
    const kind = String(item.kind || '') as CompositorKind;
    if (!(kind in NODE_SPECS)) continue;
    const id = String(item.id || '');
    if (!id) continue;
    nodes.push({
      id,
      kind,
      x: Number.isFinite(Number(item.x)) ? Number(item.x) : 0,
      y: Number.isFinite(Number(item.y)) ? Number(item.y) : 0,
      params: { ...record(item.params) } as Record<string, CompositorParamValue>,
      title: typeof item.title === 'string' ? item.title : undefined,
    });
  }
  if (!nodes.length)
    return slots && slotsHaveLayers(slots)
      ? createLayerCompositeGraph(slots)
      : createDefaultGraph(inputCount);
  const ids = new Set(nodes.map((node) => node.id));
  const edges: CompositorEdge[] = [];
  for (const raw of Array.isArray(source.edges) ? source.edges : []) {
    const item = record(raw);
    const fromNode = String(item.fromNode || '');
    const toNode = String(item.toNode || '');
    if (!ids.has(fromNode) || !ids.has(toNode)) continue;
    const fromPort = Math.max(0, Math.trunc(Number(item.fromPort) || 0));
    const toPort = Math.max(0, Math.trunc(Number(item.toPort) || 0));
    edges.push({ id: edgeId(fromNode, fromPort, toNode, toPort), fromNode, fromPort, toNode, toPort });
  }
  const view = record(source.view);
  const scope = record(source.scope);
  // 遮罩数据块（Blender 的 Mask）：老图没有这一段 → 空数组；有就只挑认得的字段。
  // 老图（v1.94）存的是单条样条 spline + closed，这里升成 shapes[0]，不必迁移文件。
  const masks: CompositorMask[] = [];
  const numberArray = (input: unknown): number[] =>
    Array.isArray(input)
      ? input.map((value) => Number(value)).filter((value) => Number.isFinite(value))
      : [];
  for (const raw of Array.isArray(source.masks) ? source.masks : []) {
    const item = record(raw);
    const id = String(item.id || '');
    if (!id) continue;
    const shapes: CompositorMaskShape[] = [];
    for (const shapeRaw of Array.isArray(item.shapes) ? item.shapes : []) {
      const shape = record(shapeRaw);
      const points = numberArray(shape.points);
      if (points.length < 2) continue;
      const kind =
        shape.kind === 'circle' || shape.kind === 'box' ? shape.kind : ('spline' as const);
      shapes.push({ kind, points, closed: shape.closed === true });
    }
    if (!shapes.length) {
      const legacy = numberArray(item.spline);
      if (legacy.length >= 2) {
        shapes.push({ kind: 'spline', points: legacy, closed: item.closed === true });
      }
    }
    const paint = typeof item.paint === 'string' && item.paint.startsWith('data:image/')
      ? item.paint
      : undefined;
    masks.push({
      id,
      name: typeof item.name === 'string' && item.name ? item.name : '遮罩',
      shapes,
      feather: Number.isFinite(Number(item.feather)) ? Number(item.feather) : 0.015,
      ...(paint ? { paint } : {}),
      ...(paint && Number.isFinite(Number(item.paintWidth))
        ? { paintWidth: Number(item.paintWidth) }
        : {}),
      ...(paint && Number.isFinite(Number(item.paintHeight))
        ? { paintHeight: Number(item.paintHeight) }
        : {}),
    });
  }
  return {
    version: 1,
    nodes,
    edges,
    masks,
    view:
      Number.isFinite(Number(view.x)) && Number.isFinite(Number(view.scale))
        ? { x: Number(view.x), y: Number(view.y), scale: Number(view.scale) }
        : undefined,
    // 示波器状态：老图没有这一段就留 undefined（编辑器回默认值），有就只挑认得的字段
    scope:
      typeof scope.kind === 'string' || Number.isFinite(Number(scope.width))
        ? {
            kind: typeof scope.kind === 'string' ? scope.kind : 'waveform',
            visible: scope.visible !== false,
            width: Number.isFinite(Number(scope.width)) ? Number(scope.width) : 0,
            height: Number.isFinite(Number(scope.height)) ? Number(scope.height) : 0,
          }
        : undefined,
  };
}

/** 目标节点的 0 号输入口是不是直接接着「输入图像」（没经过任何效果）。 */
export function targetIsRawInput(graph: CompositorGraph, targetId: string): boolean {
  const inputId = graph.nodes.find((node) => node.kind === 'input')?.id;
  if (!inputId) return false;
  return graph.edges.some(
    (edge) => edge.toNode === targetId && edge.toPort === 0 && edge.fromNode === inputId,
  );
}

/**
 * 「保存并退出」导哪个口，按顺序尝试。
 *
 * 用户的实际操作是先看预览：新节点拖到「输入 → 预览」那条线上、调完色，
 * 而输出节点还接着原图（默认图 input→output 本来就在）。这时若按输出导出，
 * 会得到**没调过色的图**，用户看到的就是「调完色没有图像输出」。
 * 所以：预览链真的接了效果、而输出还接着原图（或没接线）时，先导预览。
 * 两边接的是同一条链时两者等价，仍按输出优先（Blender 语义）。
 */
export function chooseApplyTargets(graph: CompositorGraph): Array<'output' | 'viewer'> {
  const hasOutput = graph.edges.some((edge) => edge.toNode === 'output');
  const hasViewer = graph.edges.some((edge) => edge.toNode === 'viewer');
  if (!hasOutput && !hasViewer) return [];
  const viewerGrades = hasViewer && !targetIsRawInput(graph, 'viewer');
  if (viewerGrades && (!hasOutput || targetIsRawInput(graph, 'output'))) {
    return ['viewer', 'output'];
  }
  return ['output', 'viewer'];
}
