# 散景 / 方向模糊 / 镜头畸变（v1.143）

三个「滤镜」调整层，参数面照 OpenToonz `stdfx`（BSD-3）的口径炼化。
眩光与多 pass 链路见 [glare.md](glare.md)。

## 方向模糊（Directional Blur）

对应 OpenToonz `iwa_directionalblurfx.cpp` 的四项：

| 参数 | 存储 | 说明 |
|---|---|---|
| 角度 | `angle` | 0–360°，0 = 向右 |
| 长度 | `blurLength` | 0–200px，拖影总长 |
| 双向 | `bidirectional` | 关 = 从起点往尾拖；开 = 以中心向两头摊 |
| 滤镜类型 | `blurFilter` | 0 线性（三角衰减）/ 1 高斯 / 2 平坦（全等权） |

实现是单 pass：沿方向采样 25 个点按权重求平均。OpenToonz 版本还能接一张参照图
（黑 = 不模糊、灰阶 = 模糊量），画布的调整层只有一个输入口，所以这一版没做参照口。

## 镜头畸变（Barrel Distortion）

对应 OpenToonz `iwa_barreldistortfx.cpp`：

| 参数 | 存储 | 说明 |
|---|---|---|
| 畸变 | `barrelAmount` | ±100%，正 = 桶形（边缘外凸）、负 = 枕形 |
| 中心 X / Y | `barrelCenterX/Y` | ±100%，相对画面中心 |
| 缩放 | `barrelScale` | 100–200%，放大以裁掉畸变后的空边 |

采样坐标按 `p * (1 + k·r²)` 缩放（r² 用宽高比校正），落到画面外一律透明。
注意它与「镜头色散」是两件事：那边把 R/G/B 分开位移，这边是几何弯折。

## 散景（Bokeh）

OpenToonz 的 Bokeh Fx（`iwa_bokehfx.cpp` / `iwa_bokehreffx.cpp`）是**参照图驱动**的
（用一张黑白图当模糊量/深度）。画布没有 Z 通道、调整层也没有第二输入口，所以走镜头模型：

```
原图 → 线性化 → 半分辨率高斯（背景失焦）┐
      └→ 阈值高光 → 1/3 分辨率光圈采样 →┴→ 合成（背景 + 光斑×强度）
```

| 参数 | 存储 | 说明 |
|---|---|---|
| 半径 | `bokehRadius` | 0–120px，同时是背景 σ 与光斑半径 |
| 高光阈值 | `bokehThreshold` | 0–100%，超过的亮度才变成光斑 |
| 光斑强度 | `bokehGain` | 0–300%，只作用于光斑，不加深背景虚化 |
| 光圈 | `bokehShape` | 0 圆 / 1 六边形（6 叶）/ 2 八边形（8 叶） |
| 旋转 | `bokehRotation` | 多边形光斑的朝向 |

光圈采样用黄金角螺旋 48 点；多边形形状把采样点裁进正多边形，所以光斑边缘是直的。

## 局部模糊（Local Blur）

对应 OpenToonz `localblurfx.cpp`：原版用一张参照图控制每个像素的模糊量（黑 = 清晰、
白 = 全糊）。调整层只有一个输入口，所以用**画面自身亮度**当参照图：

| 参数 | 存储 | 说明 |
|---|---|---|
| 半径 | `localBlurRadius` | 0–120px |
| 阈值 | `localBlurThreshold` | 0–100%，亮度超过才虚化 |
| 柔化 | `localBlurSoftness` | 阈值附近的过渡宽度 |
| 强度 | `localBlurStrength` | 0–100%，模糊结果与原图的插值上限 |
| 反相 | `localBlurInvert` | 开 = 亮部清晰、暗部虚化 |

实现是「整幅高斯一次 + 按亮度权重插值」，不是逐像素变半径的多重采样，成本与普通模糊同级。

## 回归与取证

```bash
node scripts/test-canvas-compositor.mjs     # 305 项：参数面 / 计划换算 / 节点图 / 面板 DOM
node scripts/verify-compositor-glare.mjs    # 真 GPU 10 项（覆盖模糊/眩光/散景/方向模糊/镜头畸变）
```

真机 GPU 断言（headless Chrome + SwiftShader，直接建引擎读回像素）：

- 方向模糊 0°/双向/30px：水平 +8px 处 44.3，垂直 +8px 处 0.0；
- 镜头畸变桶形 60%：画面角 alpha 255 → 0（采样被推到画外）；
- 散景强度 0 → 200%：半径 24px 处 19.6 → 35.4。
