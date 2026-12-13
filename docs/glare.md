# 眩光（Glare）与多 pass 模糊

> v1.142。合成器里第一次出现「一个节点要画好几次」的效果；同一套链路把一直没实现的
> 「模糊」节点也补上了。

## 为什么不是单 pass

晕光 = 阈值以上的高光被摊开。半径 30px 的高斯在单 fragment 里要采 60+ 次；4K 预览一拖就卡死。
专业合成器（Blender Glare、Nuke Blur）都是「降采样 → 小图做高斯 → 放大」，这里照同一套：

```
原图 → 阈值（全分辨率，线性）→ 降采样（2/3/4×）→ 可分离高斯（σ 大就跑几遍）→ 放大合成
```

实现：`src/client/canvas/compositor/passes.ts`（公共 pass：线性化/降采样/高斯/放大/缩放）+
`glare.ts`（眩光参数与四段 shader）+ `engine.ts` 的 `drawPass` / `scratchFor` / `gaussBlur`。

## 参数（照 Blender 5.x Glare，用户验收尺子：参数面要齐）

| 参数 | 存储 | 界面 | 说明 |
|---|---|---|---|
| 类型 | `glareType` | 辉光 Bloom / 雾状 Fog / 光带 Streaks / 鬼影 Ghosts | 换类型换参数面板 |
| 质量 | `glareQuality` | 低/中/高 | 降采样 4×/3×/2×，决定「糊得多细」与开销 |
| 阈值 | `glareThreshold` 0..1 | 0–100% | 线性亮度阈值，超过才算光源 |
| 平滑 | `glareSmoothness` 0..1 | 0–100% | 阈值软过渡，0 会出现色阶台阶 |
| 大小 | `glareSize` px | px | **全分辨率**下的 σ；低分辨率按倍率缩小 |
| 混合 | `glareMix` −1..1 | −100…100% | −100% 只有原图 / 0 各一半 / +100% 眩光全叠 |
| 光带条数 | `glareStreaks` 1..16 | 条 | 每条各占 180/N 度（双向），所以 4 条 = 0/45/90/135° |
| 光带角度 | `glareAngle` | 度 | 第一条的方向 |
| 衰减 | `glareFade` 0.05..1 | % | 每级递减，越大光带越长 |
| 鬼影轮数 | `glareIterations` 2..5 | 轮 | 逐圈缩小 + 旋转偏移 |
| 色彩调制 | `glareColorMod` 0..1 | % | 每圈副本的色偏强度 |

辉光是**两级**叠加：`σ = size` 的大雾（权重 0.55）+ `σ = size/5` 的紧光晕（权重 1）。
只做单级大高斯时能量被摊到几十像素外，真机环上只有 9.7/255，肉眼几乎看不见。

## 回归与取证

```bash
node scripts/test-canvas-compositor.mjs        # 294 项：参数面 / σ 换算 / 增益 / 节点图 / 面板 DOM
node scripts/verify-compositor-glare.mjs       # 真 GPU（headless Chrome + SwiftShader）7 项
```

`verify-compositor-glare.mjs` 不起整块画布：它只发 `lib/`，在空白页 import 构建产物里的
`CompositorEngine`，直接建引擎跑多 pass 再 `readScope()` 读回像素，断言落在真像素上：

- 模糊 radius 0 → 12：亮点扩散 36 → 576 像素、中心 255 → 104；
- 眩光 bloom：混合 −100% 环上 0.00，+100% 环上 5.67；
- 光带（1 条 0°）：水平 40 / 垂直 0；
- 中灰 128 在阈值 75% 下不起光晕（128 → 128）。

交付图：[docs/shots/compositor-glare.png](shots/compositor-glare.png)。

## 加新效果时

需要多 pass 的效果（景深 Bokeh、去带、降噪、方向模糊）照 `renderGlareNode` 的写法：
在 `renderNode` 里按 kind 分支 → 自己用 `scratchFor` 申请中间 target → 用 `drawPass` 画 →
最后写进 `out`。节点参数仍然只需要在 `graph.ts` 的 `NODE_SPECS` 里登记默认值。
