# LUT 库与「拟 LUT」

> v1.132；v1.134 起从「合成器里的 LUT 节点」改成「调色面板里的一层 LUT 调整层」；
> v1.138 起图库从右下浮层搬进「LUT 调整层」的属性栏，改成卡片式画廊并加了
> 删除 / 分组 / 改名（用户 2026-12-13：「这个lut图库可以放在中间下方的属性里边里……
> 现在只能靠图像名字来分辨谁仿谁。我分不清，做成小卡片的形式」）。
> `<数据目录>/luts/*.cube` 库 + 「一对图拟一支表」。
> 起因：用户 2026-12-12 发了 [Retouch4me Color Match Free](https://retouch4.me/zh/colormatchfree)
> 的页面（「你看看这个」）——它值钱的三件事是**用自己的画面渲染整库缩略图**、点一下就套、
> 强度可调（演示里有 120% 过冲）。这里把三件事都做进调色面板。

## 为什么不是「再做一个 GradeMirror」

两条路解决的是两种问题，别混：

| | 仿色（GradeMirror，v1.130） | 拟 LUT（v1.132 / 跨构图统计法 v1.133） |
|---|---|---|
| 学什么 | 颜色 **+ 局部明暗**（网络吃全图坐标） | 只学**全场**颜色分布（3D 表就是全场函数） |
| 输入 | 一对**同景**图 | 一对图：**统计法不要求同构图**，逐像素法要求同构图 |
| 跨镜头复用 | **不行**：换个镜头坐标全错位 | **行**：表与画面无关，套到任何镜头上 |
| 耗时 | 分钟级（CPU 24MP 快速 9 分 36 秒） | 统计法秒级；逐像素法几秒到十几秒 |
| 产出 | 一张成品 PNG | 一支 `.cube`（可导出给 PS / 达芬奇 / Resolve） |

一集几十个镜头要的是「一个全场一致的颜色映射」，那本质上就是一支 LUT。
所以：**要准、要同景的局部修正 → 用仿色节点；要统一整组镜头 → 拟一支 LUT。**

## 库在哪

`<数据目录>/luts/*.cube`（数据目录就是 `canvas.json` 所在目录，默认
`%USERPROFILE%\.dsh\storages\dsh-aifisher-canvas\`）。

- **进得来**：把 `.cube` 丢进这个目录（面板里点「刷新」），或在图库里点「导入 .cube…」；
- **出得去**：同一支文件可以直接给 PS / 达芬奇 / Resolve / Retouch4me 用；
- 「拟 LUT」生成的表会多一个同名 `.json` 侧车（记来源：原片/参考 URL、拟合方式、时间），
  画廊里标「仿色」角标并显示参考小图；
- 支持 3D 表与 1D 表（1D 读入时按「逐通道曲线」展开成 33³）；
- `DOMAIN_MIN/MAX`（Resolve 的 log 素材常见）在解析时**当场归一到 0..1**，界面里不用管；
- 单支上限 8MB 文本（65³ 约 6.6MB）。
- `luts/library.json` 只存画廊的组织信息（分组、改名）。**删掉它等于全部未分组**，
  不会动任何 `.cube`；反过来删 `.cube` 时会把对应条目一起清掉。

## 用法

1. 调色面板里点「**+ 调整层 → 颜色 → LUT**」加一层 LUT；
2. 这一层只改颜色，不动分辨率/透明度；它作用于它挂的那张图（PS 调整层语义）；
3. 参数区上半是下拉 + 「强度」；下半是**内联图库**（v1.138 起不再弹浮层）：
   - 缩略图 = 用**这一层下面的画面**实时渲的（离屏 WebGL 引擎，走的就是「套用」那条 shader，所以缩略图和结果不会对不上）；
   - 卡片副行写「分组 · 边长 · 来源（导入 / 统计·色调+明暗 / 逐像素）· 时间」；
     仿色生成的卡片右下叠一张**参考小图**，一眼看出谁仿谁；当前套用的卡片有「已套用」角标；
   - 点卡片立刻套用；
   - 「导入 .cube…」把本地文件收进库；「刷新」重读目录并按当前画面重渲染缩略图。

## 管理与分组（v1.138）

工具条「管理」切换后：

| 操作 | 入口 | 说明 |
|---|---|---|
| 改名 | 卡片上的「改名」 | 卡片内联输入，Enter 提交、Esc 取消；只改显示名，`.cube` 文件名不动（节点参数里存的就是文件名，改了会让旧文档失联） |
| 分组 | 卡片上的分组下拉 | 写 `library.json`；「未分组」= 取出 |
| 删除 | 卡片上的「删除」 | 两段确认（第一下变「确认删除」，3 秒回弹）；删 `.cube` + 侧车 + `library.json` 条目。**正在用它的其他镜头会回到原样输出** |
| 新建分组 | 分组 chip 行的「＋ 分组」 | 内联输入；建完筛到新组，用卡片下拉往里放 |
| 分组改名 | 管理态分组 chip 的 ✎ | 内联输入 |
| 删分组 | 管理态分组 chip 的 × | 两段确认；**表不删**，组里的 LUT 回到「未分组」 |

分组 chip 同时是筛选器：`全部 / 未分组 / 每个分组`，数字是该组的表数。

## 拟 LUT

在图库浮层里选两张上游输入图：**左 = 原片（纹理/分辨率来自它）、右 = 调色参考（只学它的颜色）**，
选**拟合方式**与表边长（17³ / 33³ / 65³，默认 33³），点「拟 LUT」。几秒后：

1. 新表落进库并在画廊里出现缩略图；
2. 自动套到当前这一层上；
3. 其他镜头各自加一层 `LUT` 从下拉里选它 —— **整组色调一次统一**。

### 三种拟合方式（v1.133）

| 方式 | 要不要同构图 | 学什么 | 什么时候用 |
|---|---|---|---|
| **色调+明暗**（默认） | 不用 | 色度分布 + 参考的明暗均值/方差 | 想把某张参考图的「整体影调」搬过来 |
| **只换色调** | 不用 | 只搬色度 a/b，保留原片明暗 | 只想换色温/色调，不想动曝光 |
| **逐像素（同构图）** | **要** | 颜色 + 局部明暗（能把像素级的修正学进去） | 两张图是同一帧的前后（例如 AI 改色稿 vs 原帧） |

前两种是**统计法**：不看像素位置，只对齐颜色分布，所以两张图构图不同也能用。
第三种是老算法：把原片第 i 个像素的参考色撒进「原片第 i 个像素的颜色格」；
两张图构图不同时等于把天空配给皮肤，表会整片错色（v1.132 用户实测踩过）。

算法（host 端 `src/host/canvas/lutFit.ts` + `colorTransfer.ts`，不引图像库）：

**统计法**（`colorTransfer.ts`）：

1. 两张图各用 ffmpeg 缩到 384×384、解成 `rgb24`，转 CIELAB；
2. 色度 (a,b) 做 **2D 切片最优传输**：随机方向 → 两个 1D 分位数对齐 → 把点搬过去，重复 16 次；
   每次的 1D 映射做移动平均 + 强制单调（否则分位数台阶会让平滑渐变出等高线）；
3. 明暗：`色调+明暗` 用 `L' = (L − μ源) × clamp(σ参/σ源, 0.6, 1.4) + μ参`；`只换色调` 保持 L；
4. 把整条映射在 33³ 网格上求值（每个格点 RGB→Lab→映射→RGB），写 `.cube`。

**逐像素法**（`lutFit.ts`，v1.132 老算法）：

1. 同样缩到 384×384；
2. 逐像素把「参考色」按**三线性权重**撒进源色的 33³ 网格（点撒 + 计数，同一格多色自动平均）；
3. 空网格用 6 邻域逐轮扩散补上；
4. 两遍 3×3×3 轻模糊抹台阶；再走同一条移动平均 + 单调平滑。

**它们都学不到什么**：局部明暗修正（表是全场函数，没有空间位置）。这类需求仍归 GradeMirror。

## 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/aifisher/canvas/luts` | 列表（id / 显示名 / 边长 / 字节 / `generated` / `group`（分组 id）/ `method` / `lightness` / `sourceUrl` / `referenceUrl` / `createdAt`）+ `groups` 分组定义 |
| GET | `/api/aifisher/canvas/luts/<id>` | 取一支原文（`text/plain`） |
| POST | `/api/aifisher/canvas/luts` | 导入 `{name, text}`（同名覆盖） |
| DELETE | `/api/aifisher/canvas/luts/<id>` | 删一支（连侧车 + library.json 条目） |
| POST | `/api/aifisher/canvas/luts/<id>/meta` | `{title?, groupId?}`：改显示名 / 归组（`groupId: null` = 移出分组） |
| POST | `/api/aifisher/canvas/luts/groups` | 新建分组 `{name}` |
| PATCH | `/api/aifisher/canvas/luts/groups/<id>` | 分组改名 `{name}` |
| DELETE | `/api/aifisher/canvas/luts/groups/<id>` | 删分组（表回未分组，不删表） |
| POST | `/api/aifisher/canvas/luts/fit` | `{sourceUrl, referenceUrl, size?, name?, method?: 'stats'\|'pair', lightness?: 'match'\|'keep'}` → 拟一支并落库 |

错误码：`LUT_INVALID` / `LUT_TOO_LARGE` / `LUT_BAD_NAME` / `LUT_MISSING`(404) /
`LUT_LOCAL_ONLY`(422，远程链接) / `LUT_SAME_IMAGE`(422) / `LUT_DECODE_FAILED`(422) /
`LUT_FIT_FAILED`(502，通常是本机没有 ffmpeg) / `LUT_GROUP_NAME`(422，分组名为空) /
`LUT_GROUP_MISSING`(404，分组不存在)。

`/status` 里有一块 `luts`（目录 + 是否已建）。`GET /luts` 的 `luts` 为空时先看它。

## 客户端实现要点

- 解析/采样在 `src/client/canvas/compositor/lutCube.ts`（纯函数，node 里直接测）；
- 引擎里是一个 `sampler3D`（WebGL2 `TEXTURE_3D`，RGBA8 + 三线性，不建 mipmap），
  图层文档里每个 LUT 层按 `params.lutId` 绑表（`layers.ts` 把它翻成 `lut3d` 节点）；
  没选 / 还在下载 / 读失败都绑 2³ 恒等表（= 原样输出）；
- 表文本按 id 缓存（`lutClient.ts`），整库缩略图只下载一次；
- 图库 DOM 由 `renderLutControls` 在「LUT 调整层」属性里就地渲染（`editor.ts`），
  缩略图按 id 存在 `lutThumbs`，逐支渲完只换那一张卡的背景（`paintLutThumb`），
  不整格重画；分组/改名的本地状态以 host 返回为准，操作成功后重新拉一次列表；
- 层参数：`lutId`（库文件名，空串 = 不套）+ `lutStrength`（0..2，界面 0–200%）。

## 回归

```powershell
node scripts/test-canvas-lut.mjs        # host 路由 + .cube 纯逻辑（44 项）
node scripts/test-canvas-compositor.mjs # 真 DOM：内联图库 / 卡片 / 管理（259 项）
```

`test-canvas-lut` 44 项：`lutCube` 纯逻辑（恒等 / 回程 / 1D 展开 / `DOMAIN_MAX` 归一 /
三线性 / 坏文件一律 null）+ 真路由（导入、列表、取原文、删除、路径穿越、404、拟 LUT
用「红片 → 蓝片」验证表真的把红映射成蓝、分组新建/改名/删组、表改名/归组、空名 422）。
本机没有 ffmpeg 时拟 LUT 的那几条标 SKIP。

`test-canvas-compositor` 里有一段（6.3）在 jsdom 里真挂画布：加一层 LUT 调整层后，
图库必须出现在 `[data-fisherai-props="adjust"]` 里、4 张卡片/分组 chip 计数正确、
点卡片把 `lutId` 写进图层、管理态出现分组下拉/改名/删除、改名与两段确认删除都写回 host。

真机证据（headless Chrome + SwiftShader 的 WebGL2，不是 jsdom）：

```powershell
$env:BROWSER_ONLY = "compositor-lut-inline"; node scripts/browser-check.mjs
```

种子项目里是「图层文档（源层 + LUT 调整层 all-red）+ 4 支表 + 一个分组『胶片』」，
其中「暖调」带仿色侧车（参考图）。13 项断言全绿：

- 图库内联在调整层属性里（`[data-fisherai-lut-panel]` 在 `[data-fisherai-props="adjust"]` 内，
  且不存在旧的 `.cg-lut-panel` 浮层）；
- 容量「4 支」、4 张卡片、4 张缩略图都是 `data:image/png`（用当前画面渲的），
  当前套用的那支高亮；
- 仿色卡片 1 个「仿色」角标 + 1 张参考小图；
- 分组 chip `全部 4 / 未分组 3 / 胶片 1`；
- 点卡片真改像素：Identity → 中灰 `[112,112,112]`、All Red → 纯红 `[255,0,0]`；
- 「管理」后 4 张卡片都有分组下拉；用下拉把 Identity 放进「胶片」后
  chip 变成 `全部 4 / 未分组 2 / 胶片 2`。

交付图：[docs/shots/compositor-lut-inline.png](shots/compositor-lut-inline.png)。
