/**
 * 合成器编辑器样式（方案 C「玻璃面板 Fluent」：冷灰蓝底 + 半透明层 + 青色强调）。
 *
 * 为什么不再复用画布的 `--af-*` 变量：合成器是盖在画布上面的独立图层，
 * 画布换主题/换肤时它不该跟着抖；这里自带一套中性色，只借用同一套字号与圆角尺度。
 *
 * v1.134 起调色面板是**图层 + 滑块**（用户 2026-12-12：「改成像 ps 这种图层+滑块这种操作
 * 方式会不会更好？」）：节点画布那一套（.cg-stage / .cg-node / .cg-port / .cg-edge /
 * 框选 / 切刀 / 转接点 / 缩放读数）的样式已整段删除，换成 .cg-body = 左「参数区」+ 右「图层栈」。
 * 保留下来的是预览、示波器、滑块/下拉/色轮/曲线、遮罩工具栏、LUT 图库。
 *
 * 关于「放大就糊」：参数区里不放任何位图。色轮是 conic + radial 梯度、曲线是 SVG、
 * 文字是 DOM 文本，所以 `transform: scale()` 只是重新栅格化，不是拉伸一张旧图。
 */

export const COMPOSITOR_STYLE = `
.cg-root {
  position: fixed;
  inset: 0;
  z-index: 2147482000;
  display: flex;
  flex-direction: column;
  /* 顶部让位给 DSH 桌面窗口的系统标题栏（titleBarOverlay 高 40px）：那一整条是
     Windows 的原生 caption 区，网页在上面收不到点击。用户 2026-10-30 报「上方的
     按钮点不动」——顶栏正好压在这条带子里。--cg-titlebar-top 由 editor.ts 按
     navigator.windowControlsOverlay 的几何写入（浏览器里 0）；DSH 自己的全屏
     面板也是 padding-top: var(--dsh-windows-titlebar-height) 的同一套做法。 */
  padding-top: var(--cg-titlebar-top, 0px);
  /* DSH 的窗口拖动带靠 -webkit-app-region: drag；这里显式退出，免得整层被当成拖拽区 */
  -webkit-app-region: no-drag;
  /* 原生控件（数字框的步进、滚动条、下拉弹层）跟着应用暗色走，别闪一片白 */
  color-scheme: dark;
  color: #eef1f6;
  font: 12px/1.45 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-variant-numeric: tabular-nums;
  user-select: none;
  -webkit-font-smoothing: antialiased;
  background:
    radial-gradient(900px 420px at 12% -6%, rgba(94, 234, 212, .09), transparent 65%),
    radial-gradient(760px 420px at 92% 6%, rgba(139, 124, 246, .10), transparent 62%),
    #0b0d11;
}
.cg-root * { box-sizing: border-box; }
/* 圆形控件必须显式 corner-shape: round。
   DSH 的 nova 主题有一段
   '@supports (corner-shape: superellipse(1.5)) { *, ::before, ::after { corner-shape: superellipse(1.5) } }'，
   于是 border-radius: 50% 不再是正圆，而是**超椭圆**（看着就是个圆角方块）。
   用户 2026-10-30 报「我的色轮怎么变方了」就是这个：盘面 148px 一大块，超椭圆非常明显。
   规则：只要 reshape 依赖 50% / 999px，就在同一条规则里配 corner-shape: round。 */
.cg-root .cg-wheel,
.cg-root .cg-wheel::before,
.cg-root .cg-wheel::after,
.cg-root .cg-port,
.cg-root .cg-port::after,
.cg-root .cg-node-head .cg-dot,
.cg-root .cg-preview-label::before {
  corner-shape: round;
}

/* ---------------- 顶栏 ---------------- */
.cg-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  min-height: 50px;
  /* 右上角要给 Electron 原生窗口按钮（titleBarOverlay 的 − ▢ ✕）让位：
     它们是画在网页上方的，任何 z-index 都盖不住，之前「保存并退出」正好被压在按钮底下
     （用户 2026-10-29 报「没有应用按钮」）。--cg-topbar-right 由 editor.ts 按窗口几何写入，
     浏览器里是 0、桌面端是系统按钮宽度。 */
  padding: 8px 14px;
  padding-right: calc(14px + var(--cg-topbar-right, 0px));
  flex: 0 0 auto;
  background: rgba(12, 15, 20, .72);
  border-bottom: 1px solid rgba(255, 255, 255, .06);
  backdrop-filter: blur(18px);
}
/* 标题/尺寸先让位：按钮（尤其「保存并退出」）不许被挤出可视区 */
.cg-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  font-size: 13px;
  letter-spacing: .2px;
  color: #f3f6fa;
}
.cg-meta {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #6b7383;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.cg-spacer { flex: 1 1 24px; min-width: 0; }
/* 主动作组：总在右上（窗口按钮左边），换行时整组靠右落一行 */
.cg-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 0 auto;
  margin-left: auto;
}
.cg-btn {
  flex: 0 0 auto;
  white-space: nowrap;
  height: 29px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, .09);
  background: rgba(255, 255, 255, .055);
  color: #d6dce6;
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cg-btn:hover { background: rgba(255, 255, 255, .09); border-color: rgba(255, 255, 255, .16); color: #fff; }
.cg-btn:active { transform: translateY(1px); }
.cg-btn[disabled] { opacity: .38; cursor: default; }
.cg-btn.cg-active {
  background: rgba(94, 234, 212, .14);
  border-color: rgba(94, 234, 212, .3);
  color: #9cf5e6;
}
.cg-btn.cg-primary {
  background: linear-gradient(180deg, #6ff0da, #35cdb4);
  border-color: rgba(180, 255, 244, .55);
  color: #052621;
  font-weight: 700;
  box-shadow: 0 4px 16px rgba(53, 205, 180, .26);
}
.cg-btn.cg-primary:hover { filter: brightness(1.06); color: #03201c; }

/* ---------------- 上方预览：一块，以预览节点为主 ---------------- */
.cg-previews {
  flex: 0 0 auto;
  padding: 0 14px 12px;
  background: transparent;
}
.cg-preview-row { display: flex; align-items: stretch; gap: 12px; }
.cg-preview-row-wide .cg-scopes { display: none; }
.cg-preview {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  height: min(42vh, 540px);
  min-height: 180px;
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 透明区用棋盘格垫底（浅一档的玻璃感，不要死黑） */
  background-color: #0a0c11;
  background-image: conic-gradient(from 45deg,
    rgba(255, 255, 255, .026) 25%, transparent 0 50%,
    rgba(255, 255, 255, .026) 0 75%, transparent 0);
  background-size: 18px 18px;
  border: 1px solid rgba(255, 255, 255, .08);
  box-shadow: 0 24px 60px rgba(0, 0, 0, .5), inset 0 1px 0 rgba(255, 255, 255, .06);
}
.cg-preview-canvas {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  border-radius: 7px;
  /* 缩放/平移只改这个 transform（见 editor.ts 的 applyPreviewView） */
  transform-origin: 0 0;
  will-change: transform;
  cursor: grab;
}
.cg-preview.cg-preview-panning .cg-preview-canvas { cursor: grabbing; }
/* 左上角一块：VIEWER/OUTPUT 标签 +「预览 / 遮罩」切换（v1.95：在预览里直接画遮罩） */
.cg-preview-head {
  position: absolute;
  left: 12px;
  top: 11px;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 3;
}
.cg-preview-label {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 21px;
  padding: 0 9px;
  font-size: 10px;
  letter-spacing: .8px;
  text-transform: uppercase;
  font-weight: 600;
  color: #9ff0e2;
  background: rgba(10, 14, 19, .72);
  border: 1px solid rgba(94, 234, 212, .22);
  border-radius: 7px;
  pointer-events: none;
  backdrop-filter: blur(10px);
}
.cg-preview-label::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #5eead4;
  box-shadow: 0 0 8px #5eead4;
}
.cg-preview-label.cg-live { color: #8bf5e3; border-color: rgba(94, 234, 212, .45); }
.cg-preview-modes {
  display: flex;
  gap: 2px;
  padding: 2px;
  height: 23px;
  border-radius: 7px;
  background: rgba(10, 14, 19, .72);
  border: 1px solid rgba(255, 255, 255, .1);
  backdrop-filter: blur(10px);
}
.cg-preview-mode {
  height: 19px;
  padding: 0 9px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #8b95a4;
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.cg-preview-mode:hover { color: #d7e0ea; }
.cg-preview-mode.cg-active {
  background: rgba(94, 234, 212, .18);
  color: #affeef;
}
/* 盖在 WebGL 预览上的遮罩画布：和预览画布完全重合（同一套 contain + transform） */
.cg-mask-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: none;
  border-radius: 7px;
  transform-origin: 0 0;
  will-change: transform;
  cursor: crosshair;
  touch-action: none;
  z-index: 1;
}
.cg-preview-zoom {
  position: absolute;
  right: 12px;
  top: 11px;
  height: 21px;
  padding: 0 9px;
  display: flex;
  align-items: center;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: #c5cddb;
  background: rgba(10, 14, 19, .72);
  border: 1px solid rgba(255, 255, 255, .1);
  border-radius: 7px;
  pointer-events: none;
  backdrop-filter: blur(10px);
}
.cg-preview-hint {
  position: absolute;
  right: 12px;
  bottom: 10px;
  font-size: 10px;
  color: #77808f;
  pointer-events: none;
}
.cg-preview-empty {
  position: absolute;
  inset: 0;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 0 24px;
  text-align: center;
  color: #7b8492;
  font-size: 11.5px;
  pointer-events: none;
}
.cg-preview-empty.cg-show { display: flex; }

/* ---------------- 示波器（波形图 / 分量图 / 矢量图，达芬奇同款） ---------------- */
.cg-scopes {
  position: relative;
  flex: 0 0 296px;
  width: 296px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px 10px;
  border-radius: 14px;
  border: 1px solid rgba(255, 255, 255, .08);
  background: rgba(255, 255, 255, .045);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 18px 44px rgba(0, 0, 0, .35);
  backdrop-filter: blur(16px);
}
.cg-scopes.cg-scopes-hidden { display: none; }
.cg-scopes.cg-scopes-resizing { border-color: rgba(94, 234, 212, .4); }
.cg-scope-tabs { display: flex; gap: 4px; flex: 0 0 auto; }
.cg-scope-tab {
  flex: 1 1 0;
  height: 23px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: rgba(255, 255, 255, .045);
  color: #8c95a5;
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
  white-space: nowrap;
  padding: 0 2px;
}
.cg-scope-tab:hover { color: #dfe7f1; background: rgba(255, 255, 255, .08); }
.cg-scope-tab.cg-scope-active {
  color: #9cf5e6;
  border-color: rgba(94, 234, 212, .28);
  background: rgba(94, 234, 212, .13);
  font-weight: 600;
}
/* 示波器画布的定位壳：flex-grow 吃满剩余高度，canvas 绝对定位在其中。
   canvas 的固有宽高比会随属性尺寸变化，若让它参与 flex 布局会把父面板越撑越高。 */
.cg-scope-body {
  position: relative;
  flex: 1 1 0;
  min-height: 84px;
}
.cg-scope-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  border-radius: 6px;
  background: radial-gradient(130% 100% at 50% 0%, #0f1420, #070a10 75%);
  border: 1px solid rgba(255, 255, 255, .06);
}
.cg-scope-clip {
  flex: 0 0 auto;
  color: #7c8697;
  font-size: 9.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 面板拉动条：左边缘改宽度、下边缘改高度（双击复位）。
   命中区比视觉宽一档，和端口的做法一样——细线不好抓。 */
.cg-scope-grip-x {
  position: absolute;
  left: -5px;
  top: 8px;
  bottom: 8px;
  width: 10px;
  cursor: ew-resize;
  z-index: 3;
  touch-action: none;
}
.cg-scope-grip-x::after {
  content: '';
  position: absolute;
  left: 4px;
  top: 50%;
  transform: translateY(-50%);
  width: 2px;
  height: 30px;
  border-radius: 1px;
  background: rgba(255, 255, 255, .16);
}
.cg-scope-grip-x:hover::after,
.cg-scopes-resizing .cg-scope-grip-x::after { background: rgba(94, 234, 212, .75); }
.cg-scope-grip-y {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: -5px;
  height: 10px;
  cursor: ns-resize;
  z-index: 3;
  touch-action: none;
}
.cg-scope-grip-y::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 4px;
  transform: translateX(-50%);
  width: 30px;
  height: 2px;
  border-radius: 1px;
  background: rgba(255, 255, 255, .16);
}
.cg-scope-grip-y:hover::after,
.cg-scopes-resizing .cg-scope-grip-y::after { background: rgba(94, 234, 212, .75); }


/* ---------------- 下半截：左参数 / 右图层（v1.134 PS 式） ---------------- */
.cg-body {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-height: 170px;
  border-top: 1px solid rgba(255, 255, 255, .07);
  background: rgba(11, 14, 19, .55);
}

/* ---- 左下：两栏（左窄=图层属性 / 右宽=调整层属性，v1.137） ---- */
.cg-inspector {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: row;
  align-items: stretch;
  gap: 0;
  padding: 0;
  overflow: hidden;
}
.cg-props {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  padding: 10px 12px 12px;
  overflow: hidden;
}
/* 左窄：图层自己的属性（不透明度 / 混合模式 / 蒙版 / 位置） */
.cg-props-layer {
  flex: 0 0 244px;
  width: 244px;
  border-right: 1px solid rgba(255, 255, 255, .07);
  background: rgba(255, 255, 255, .012);
}
/* 右宽：调整层的滑块 / 色轮 / 曲线 / LUT */
.cg-props-adjust {
  flex: 1 1 auto;
  min-width: 260px;
  padding-left: 14px;
}
.cg-props-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 0 0 auto;
  margin-bottom: 8px;
  min-height: 18px;
}
.cg-props-head-adjust .cg-inspector-title { font-size: 13px; }
.cg-props-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding-right: 4px;
}
.cg-props-empty { color: #6f7887; font-size: 11.5px; padding: 10px 2px; line-height: 1.6; }
.cg-props-note {
  margin: 0 0 8px;
  color: #6f7887;
  font-size: 10px;
  line-height: 1.6;
}
.cg-props-body .cg-wheels { margin-top: 4px; }
.cg-adjust-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
}
.cg-adjust-chip {
  height: 22px;
  max-width: 160px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .04);
  color: #a9b4c1;
  font: inherit;
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.cg-adjust-chip:hover { border-color: rgba(94, 234, 212, .4); color: #e8f6f4; }
.cg-adjust-chip.cg-active {
  border-color: rgba(94, 234, 212, .55);
  background: rgba(94, 234, 212, .16);
  color: #b7fff4;
}
.cg-adjust-chip-add { border-style: dashed; color: #7f8a97; }
.cg-inspector-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 0 0 auto;
  margin-bottom: 8px;
}
.cg-inspector-title { font-size: 12.5px; font-weight: 600; color: #eef3f9; }
.cg-inspector-kind { font-size: 10px; color: #7c8695; letter-spacing: .4px; }
.cg-inspector-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding-right: 4px;
}
.cg-inspector-empty { color: #6f7887; font-size: 11.5px; padding: 10px 2px; }
.cg-inspector-note { margin-top: 8px; color: #7c8695; font-size: 10.5px; line-height: 1.6; }
.cg-inspector-body .cg-wheels { margin-top: 4px; }
.cg-blend-select { flex: 1 1 auto; min-width: 0; }

/* ---- 右：图层栈 ---- */
.cg-layers {
  flex: 0 0 268px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: 1px solid rgba(255, 255, 255, .07);
  background: rgba(9, 12, 16, .35);
}
.cg-layers-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 10px 8px;
  flex: 0 0 auto;
}
.cg-layers-title {
  flex: 1 1 auto;
  font-size: 11px;
  letter-spacing: .6px;
  color: #8f9aa8;
}
.cg-layer-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 6px 6px; }
.cg-layers-foot {
  flex: 0 0 auto;
  padding: 6px 10px 9px;
  color: #5f6875;
  font-size: 9.5px;
  line-height: 1.5;
}
.cg-layer {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 4px 0 6px;
  margin-bottom: 3px;
  border-radius: 7px;
  border: 1px solid transparent;
  color: #cfd8e3;
  font-size: 11.5px;
  cursor: pointer;
  user-select: none;
}
.cg-layer:hover { background: rgba(255, 255, 255, .045); }
.cg-layer.cg-active {
  background: rgba(94, 234, 212, .12);
  border-color: rgba(94, 234, 212, .42);
  color: #fff;
}
.cg-layer.cg-dragging { opacity: .45; }
/* 调整层：缩进显示在它所属的源层下面（v1.135 每层独立调整），左边一条竖线表示从属 */
.cg-layer.cg-layer-adjust {
  height: 28px;
  margin-left: 16px;
  border-left: 1px solid rgba(255, 255, 255, .09);
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  background: rgba(255, 255, 255, .018);
}
.cg-layer.cg-layer-adjust .cg-layer-dot { width: 6px; height: 6px; }
.cg-layer.cg-layer-adjust .cg-layer-name { font-size: 11px; color: #c3ccd8; }
.cg-layer-eye {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #8ff3e2;
  font: inherit;
  font-size: 9px;
  line-height: 1;
  cursor: pointer;
}
.cg-layer-eye:hover { background: rgba(94, 234, 212, .14); }
.cg-layer-eye.cg-off { color: #5a6472; }
.cg-layer-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  box-shadow: 0 0 0 2px rgba(0, 0, 0, .3);
}
.cg-layer-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cg-layer-op { flex: 0 0 auto; color: #7f8a97; font-size: 10px; font-variant-numeric: tabular-nums; }
.cg-layer-chip {
  flex: 0 0 auto;
  height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid rgba(216, 122, 154, .55);
  background: rgba(216, 122, 154, .16);
  color: #f4c6d4;
  font: inherit;
  font-size: 9px;
  line-height: 14px;
  cursor: pointer;
}
.cg-layer-chip:hover { border-color: rgba(244, 198, 212, .8); color: #fff; }
.cg-layer-del {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #6b7484;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.cg-layer-del:hover { background: rgba(255, 120, 120, .16); color: #ffc9c9; }

/* ---- 组（文件夹）行 + 组内缩进（v1.137）---- */
.cg-folder {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 4px 0 2px;
  margin: 2px 0 3px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .06);
  background: rgba(255, 255, 255, .04);
  color: #b9c3d0;
  font-size: 10.5px;
  cursor: default;
  user-select: none;
}
.cg-folder.cg-folder-empty { opacity: .6; border-style: dashed; }
.cg-folder-chevron {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #8ff3e2;
  font: inherit;
  font-size: 9px;
  line-height: 1;
  cursor: pointer;
}
.cg-folder-chevron:hover { background: rgba(94, 234, 212, .14); }
.cg-folder-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: .2px;
}
.cg-folder-rename {
  width: 100%;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid rgba(94, 234, 212, .45);
  background: #0c1016;
  color: #eaf4f2;
  font: inherit;
  font-size: 10.5px;
}
.cg-folder-count {
  flex: 0 0 auto;
  min-width: 14px;
  text-align: center;
  color: #7f8a97;
  font-size: 9.5px;
  font-variant-numeric: tabular-nums;
}
.cg-folder-ungroup {
  flex: 0 0 auto;
  height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: transparent;
  color: #8d97a5;
  font: inherit;
  font-size: 9px;
  cursor: pointer;
}
.cg-folder-ungroup:hover { border-color: rgba(94, 234, 212, .45); color: #d9fffa; }
/* 组里第一层缩进一格、调整层再缩一格，用竖线表示父子级 */
.cg-layer.cg-indent-1 { margin-left: 10px; }
.cg-layer.cg-indent-2 { margin-left: 24px; }

/* ---- 图层栈收纳（v1.137）：收起来只留一条 36px 竖标签 ---- */
.cg-icon-btn { width: 26px; padding: 0; justify-content: center; }
.cg-layers-rail { display: none; }
.cg-layers.cg-collapsed {
  flex: 0 0 38px;
  width: 38px;
  align-items: center;
  cursor: default;
}
.cg-layers.cg-collapsed > .cg-layers-head,
.cg-layers.cg-collapsed > .cg-layer-list,
.cg-layers.cg-collapsed > .cg-layers-foot { display: none; }
.cg-layers.cg-collapsed > .cg-layers-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 10px 0;
  height: 100%;
}
.cg-rail-expand {
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(255, 255, 255, .05);
  color: #cfd8e3;
  font: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.cg-rail-expand:hover { border-color: rgba(94, 234, 212, .5); color: #fff; }
.cg-layers-rail-label {
  writing-mode: vertical-rl;
  letter-spacing: 1.5px;
  font-size: 10px;
  color: #7f8a97;
  white-space: nowrap;
}

/* ---- 蒙版小卡片（参数区里，v1.137：不再是一条占满宽度的大图）---- */
.cg-mask-card-wrap { margin: 10px 0 6px; }
.cg-mask-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, .08);
  background: rgba(255, 255, 255, .03);
}
.cg-mask-card.cg-has { border-color: rgba(216, 122, 154, .38); background: rgba(216, 122, 154, .07); }
.cg-mask-card-thumb {
  flex: 0 0 auto;
  width: 72px;
  height: 42px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .1);
  background-color: #05070a;
  background-position: center;
  background-repeat: no-repeat;
  background-size: contain;
  cursor: pointer;
}
.cg-mask-card-thumb:hover { border-color: rgba(94, 234, 212, .45); }
/* 反相中的蒙版：缩略图跟着翻色（白 = 不生效），和引擎里的生效结果一致。 */
.cg-mask-card.cg-inverted { border-color: rgba(94, 234, 212, .45); }
.cg-mask-card.cg-inverted .cg-mask-card-thumb { filter: invert(1); }
.cg-mask-card.cg-inverted .cg-mask-card-title { color: #9cf5e6; }
.cg-mask-card-thumb.cg-empty {
  background-image: repeating-linear-gradient(45deg, rgba(255, 255, 255, .05) 0 4px, transparent 4px 8px);
}
.cg-mask-card-main {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.cg-mask-card-title {
  font-size: 10.5px;
  color: #9aa5b3;
  letter-spacing: .2px;
}
.cg-mask-card.cg-has .cg-mask-card-title { color: #f0c9d7; }
.cg-mask-card-actions { display: flex; gap: 4px; flex-wrap: wrap; }
.cg-mask-card-actions .cg-mini-btn { height: 20px; font-size: 10px; padding: 0 7px; }

/* 加层菜单：和自绘下拉同一个玻璃底（v1.135 改成两列网格，见下方 .cg-add-menu 规则） */
.cg-menu-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; }

/* ---------------- 节点体内的参数控件（参数直接长在节点上，没有右侧面板） ---------------- */
.cg-param {
  display: grid;
  grid-template-columns: 48px minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.cg-param:last-child { margin-bottom: 0; }
.cg-param > label {
  color: #8f98a8;
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cg-param-control { display: flex; align-items: center; gap: 4px; min-width: 0; }
.cg-param-control input[type="checkbox"] { accent-color: #35cdb4; margin: 0; }

/* ---------------- 自绘下拉 ----------------
   原生 <select> 的弹层由系统画（Windows 上一片纯白、只能点完才知道选了啥），
   节点里这种小控件改用按钮 + 挂在 body 上的深色列表：样式可控、和示波器 tab 同一套观感。 */
.cg-select { position: relative; flex: 1 1 auto; min-width: 0; }
.cg-select-button {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 20px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .08);
  background: rgba(255, 255, 255, .05);
  color: #eaf0f8;
  font: inherit;
  font-size: 10px;
  cursor: pointer;
  text-align: left;
}
.cg-select-button:hover { background: rgba(255, 255, 255, .09); border-color: rgba(255, 255, 255, .16); }
.cg-select-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cg-select-caret {
  flex: 0 0 auto;
  width: 0;
  height: 0;
  border-left: 3.5px solid transparent;
  border-right: 3.5px solid transparent;
  border-top: 4.5px solid #8b95a5;
}
.cg-select.cg-open .cg-select-button { border-color: rgba(94, 234, 212, .55); color: #fff; }
.cg-select-list {
  position: fixed;
  z-index: 2147482100;
  min-width: 132px;
  max-height: 44vh;
  overflow: auto;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(18, 23, 30, .98);
  box-shadow: 0 18px 42px rgba(0, 0, 0, .6);
  backdrop-filter: blur(16px);
}
.cg-select-option {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  color: #cfd7e2;
  font-size: 11px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
}
.cg-select-option:hover,
.cg-select-option.cg-active { background: rgba(94, 234, 212, .14); color: #fff; }
.cg-select-option.cg-selected { color: #9cf5e6; font-weight: 600; }
.cg-select-check { flex: 0 0 auto; width: 9px; color: #5eead4; }
.cg-param-control select {
  flex: 1 1 auto;
  min-width: 0;
  height: 20px;
  background: rgba(255, 255, 255, .05);
  border: 1px solid rgba(255, 255, 255, .08);
  border-radius: 6px;
  color: #eaf0f8;
  font: inherit;
  font-size: 10px;
  padding: 0 4px;
}
/* 数字参数：全宽滑块（标签/数值印在轨道上）+ 数字框。
   数字框留 50px：混合节点系数是 0..1 三位小数（1.000），44px 会把最后一位裁掉。 */
.cg-param-slider { grid-template-columns: minmax(0, 1fr) 50px; gap: 4px; margin-bottom: 5px; }
.cg-slider {
  position: relative;
  height: 19px;
  border-radius: 6px;
  background: rgba(0, 0, 0, .34);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .07);
  cursor: ew-resize;
  overflow: hidden;
  touch-action: none;
}
.cg-slider:focus { outline: none; box-shadow: inset 0 0 0 1px rgba(94, 234, 212, .5); }
.cg-slider-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 0;
  background: linear-gradient(90deg, rgba(94, 234, 212, .14), rgba(94, 234, 212, .42));
  border-right: 1px solid rgba(148, 255, 238, .55);
  pointer-events: none;
}
.cg-slider-active .cg-slider-fill {
  background: linear-gradient(90deg, rgba(94, 234, 212, .28), rgba(94, 234, 212, .62));
  border-right-color: rgba(190, 255, 245, .85);
}
.cg-slider-label {
  position: absolute;
  left: 7px;
  top: 0;
  height: 100%;
  display: flex;
  align-items: center;
  font-size: 10px;
  color: #a6b0be;
  pointer-events: none;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cg-slider-value {
  position: absolute;
  right: 7px;
  top: 0;
  height: 100%;
  display: flex;
  align-items: center;
  font-size: 10px;
  color: #eef4fa;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.cg-param-number {
  width: 50px;
  height: 19px;
  background: rgba(255, 255, 255, .05);
  border: 1px solid rgba(255, 255, 255, .08);
  border-radius: 6px;
  color: #eaf0f8;
  font: inherit;
  font-size: 10px;
  padding: 0 4px;
  text-align: right;
}
.cg-mini-btn {
  flex: 0 0 auto;
  height: 19px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .09);
  background: rgba(255, 255, 255, .05);
  color: #9aa4b2;
  font: inherit;
  font-size: 10px;
  cursor: pointer;
}
.cg-mini-btn:hover { color: #9cf5e6; border-color: rgba(94, 234, 212, .35); }
.cg-mini-btn.cg-on {
  color: #0b1220;
  border-color: rgba(94, 234, 212, .85);
  background: rgba(94, 234, 212, .82);
}
.cg-mini-btn.cg-on:hover { color: #0b1220; border-color: #9cf5e6; background: #9cf5e6; }

/* ---------------- 四轮调色：色轮是矢量梯度，不是位图 ---------------- */
.cg-node.cg-node-wheels { width: 792px; }
.cg-node-wheels .cg-node-body { padding: 9px 10px 10px; }
.cg-wheels {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.cg-wheel-block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.cg-wheel-head { position: relative; display: flex; align-items: center; gap: 4px; height: 16px; padding: 0 2px; }
/* 参照图那个准星图标在这里退成一颗暗点：标题栏越干净，名字和复位越清楚 */
.cg-wheel-mark { display: none; }
.cg-wheel-mark::before,
.cg-wheel-mark::after { content: ''; position: absolute; background: rgba(226, 226, 232, .45); }
.cg-wheel-mark::before { left: 50%; top: -2px; bottom: -2px; width: 1px; transform: translateX(-50%); }
.cg-wheel-mark::after { top: 50%; left: -2px; right: -2px; height: 1px; transform: translateY(-50%); }
.cg-wheel-name {
  flex: 1 1 auto;
  text-align: center;
  color: #dfe6f0;
  font-size: 11px;
  letter-spacing: .6px;
  white-space: nowrap;
}
.cg-wheel-reset {
  position: absolute;
  right: 0;
  top: 0;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #7d8794;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.cg-wheel-reset:hover { color: #9cf5e6; background: rgba(94, 234, 212, .12); }
.cg-wheel-disc { position: relative; width: 148px; height: 148px; margin: 0 auto; }
/* 盘面用 conic + radial 梯度合成：
   ::before = 色相盘（中心中性白 → 外圈全饱和，边缘再压暗一档做球面感）
   ::after  = 外圈亮度轨道（和 overlay 里 47/112 的弧半径对齐） */
.cg-wheel {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  cursor: crosshair;
  touch-action: none;
}
.cg-wheel::before {
  content: '';
  position: absolute;
  inset: 16.07%;
  border-radius: 50%;
  background:
    radial-gradient(circle at 50% 50%,
      rgba(236, 240, 246, .98) 0 3%,
      rgba(226, 231, 240, .86) 8%,
      rgba(206, 213, 226, .4) 20%,
      rgba(196, 204, 218, .08) 36%,
      rgba(196, 204, 218, 0) 52%),
    radial-gradient(circle at 50% 50%,
      rgba(0, 0, 0, 0) 62%,
      rgba(0, 0, 0, .14) 84%,
      rgba(0, 0, 0, .28) 100%),
    conic-gradient(from 90deg,
      hsl(0 92% 54%), hsl(20 92% 54%), hsl(40 92% 54%), hsl(60 92% 52%),
      hsl(80 92% 50%), hsl(120 92% 50%), hsl(160 92% 50%), hsl(190 92% 52%),
      hsl(215 92% 54%), hsl(245 92% 56%), hsl(275 92% 56%), hsl(305 92% 55%),
      hsl(335 92% 54%), hsl(360 92% 54%));
  box-shadow:
    inset 0 0 0 1px rgba(255, 255, 255, .12),
    0 2px 10px rgba(0, 0, 0, .4);
}
.cg-wheel::after {
  content: '';
  position: absolute;
  inset: 8.04%;
  border-radius: 50%;
  border: 3px solid rgba(255, 255, 255, .055);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .38);
  pointer-events: none;
}
.cg-wheel-overlay { position: absolute; inset: 0; width: 148px; height: 148px; pointer-events: none; }
.cg-wheel-arc {
  stroke: #9ff0e2;
  stroke-width: 4.6;
  opacity: .82;
  filter: drop-shadow(0 0 3px rgba(120, 240, 225, .3));
}
.cg-wheel-dot { fill: #ffffff; stroke: #0b0d11; stroke-width: 1.4; }
.cg-wheel-values { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 3px; }
.cg-wheel-values-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.cg-wheel-value {
  width: 100%;
  height: 19px;
  padding: 0 2px;
  background: rgba(255, 255, 255, .05);
  border: 1px solid rgba(255, 255, 255, .08);
  border-radius: 6px;
  color: #eef4fa;
  font: inherit;
  font-size: 9.5px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  -moz-appearance: textfield;
  appearance: textfield;
}
.cg-wheel-value::-webkit-outer-spin-button,
.cg-wheel-value::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.cg-wheel-value[data-channel="master"] { box-shadow: inset 0 -2px 0 rgba(255, 255, 255, .32); }
.cg-wheel-value[data-channel="R"] { box-shadow: inset 0 -2px 0 rgba(226, 94, 94, .55); }
.cg-wheel-value[data-channel="G"] { box-shadow: inset 0 -2px 0 rgba(94, 200, 120, .5); }
.cg-wheel-value[data-channel="B"] { box-shadow: inset 0 -2px 0 rgba(94, 140, 226, .6); }
.cg-wheel-value:focus { outline: none; border-color: rgba(167, 255, 241, .7); color: #fff; }
.cg-wheel-minis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; }
.cg-wheel-minis-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.cg-wheel-mini {
  position: relative;
  height: 5px;
  border-radius: 3px;
  background: rgba(0, 0, 0, .4);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05);
  cursor: ew-resize;
  touch-action: none;
  overflow: hidden;
}
.cg-wheel-mini-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 50%; opacity: .9; }
.cg-wheel-mini-master .cg-wheel-mini-fill { background: linear-gradient(180deg, #f2f7ff, #b9c4d4); }
.cg-wheel-mini-R .cg-wheel-mini-fill { background: linear-gradient(180deg, #e2605e, #a82c2c); }
.cg-wheel-mini-G .cg-wheel-mini-fill { background: linear-gradient(180deg, #59c674, #2f8438); }
.cg-wheel-mini-B .cg-wheel-mini-fill { background: linear-gradient(180deg, #5c93e6, #2d55a6); }
.cg-wheel-bar {
  position: relative;
  height: 11px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, .07);
  background-color: rgba(0, 0, 0, .35);
  background-image: repeating-linear-gradient(
    90deg,
    rgba(255, 255, 255, .08) 0 1px,
    transparent 1px 7px
  );
  cursor: ew-resize;
  touch-action: none;
  overflow: hidden;
}
.cg-wheel-bar-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 4px;
  background: rgba(94, 234, 212, .3);
}
.cg-wheel-bar-knob {
  position: absolute;
  top: 1px;
  bottom: 1px;
  width: 3px;
  margin-left: -1.5px;
  border-radius: 1px;
  background: #eaf6ff;
  box-shadow: 0 0 8px rgba(160, 240, 255, .7);
}

/* 曲线编辑器（节点体内，viewBox 200×104 拉伸到卡片宽度） */
.cg-curve {
  display: block;
  width: 100%;
  height: 104px;
  margin-top: 2px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, .08);
  background: rgba(0, 0, 0, .32);
  touch-action: none;
  cursor: crosshair;
}
.cg-curve-grid { fill: none; stroke: rgba(255, 255, 255, .06); stroke-width: 1; }
.cg-curve-diagonal { fill: none; stroke: rgba(255, 255, 255, .12); stroke-width: 1; stroke-dasharray: 3 3; }
.cg-curve-line {
  fill: none;
  stroke: #5eead4;
  stroke-width: 1.6;
  stroke-linecap: round;
  filter: drop-shadow(0 0 4px rgba(94, 234, 212, .35));
}
.cg-curve-point {
  fill: #0b0d11;
  stroke: #8ff3e2;
  stroke-width: 1.4;
  cursor: grab;
  vector-effect: non-scaling-stroke;
}
.cg-curve-point:hover { fill: #5eead4; }
.cg-menu {
  position: fixed;
  z-index: 2147482100;
  min-width: 186px;
  max-height: 60vh;
  overflow: auto;
  background: rgba(20, 25, 32, .96);
  border: 1px solid rgba(255, 255, 255, .1);
  border-radius: 12px;
  box-shadow: 0 20px 48px rgba(0, 0, 0, .62);
  padding: 5px;
  backdrop-filter: blur(18px);
}
.cg-menu-section {
  padding: 6px 8px 3px;
  font-size: 9.5px;
  letter-spacing: .6px;
  text-transform: uppercase;
  color: #6f7887;
}
.cg-menu-item {
  appearance: none;
  -webkit-appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: #d3dae4;
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.cg-menu-item:hover { background: rgba(94, 234, 212, .12); border-color: rgba(94, 234, 212, .22); color: #fff; }
.cg-menu-item.cg-active { background: rgba(94, 234, 212, .18); color: #fff; }

/* ---- 加层菜单（v1.135）：两列网格 + 分组色点 + 底部说明 ----
   用户 2026-12-13 反馈：13 项排成一列，在竖屏里顶出屏幕，且每项还是浏览器默认
   button 的灰底圆角。这里只作用于 .cg-add-menu，不动 Shift+A 的遮罩搜索菜单。 */
.cg-add-menu {
  width: 300px;
  padding: 8px;
  border-radius: 14px;
}
.cg-add-menu .cg-menu-section {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 6px 5px;
  font-size: 10px;
  letter-spacing: 1px;
  text-transform: none;
  color: #7d8797;
}
/* 分组标题右侧一条渐隐细线，把「颜色 / 滤镜」两段分开 */
.cg-add-menu .cg-menu-section::after {
  content: '';
  flex: 1 1 auto;
  height: 1px;
  background: linear-gradient(90deg, rgba(255, 255, 255, .1), rgba(255, 255, 255, 0));
}
.cg-menu-section-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  box-shadow: 0 0 0 2px rgba(0, 0, 0, .35);
}
.cg-menu-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
}
.cg-add-menu .cg-menu-item {
  height: 30px;
  gap: 7px;
  padding: 0 8px;
}
.cg-add-menu .cg-menu-item:active { background: rgba(94, 234, 212, .18); }
.cg-menu-item-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cg-menu-foot {
  margin-top: 6px;
  padding: 7px 6px 2px;
  border-top: 1px solid rgba(255, 255, 255, .07);
  color: #5f6875;
  font-size: 10px;
  line-height: 1.4;
}
/* 搜索时右侧那行分类小字（"颜色" / "滤镜"），帮人一眼看出结果属于哪一类 */
.cg-menu-hint {
  margin-left: auto;
  padding-left: 8px;
  color: #6f7887;
  font-size: 9.5px;
  letter-spacing: .3px;
}
/* 搜索框钉在菜单顶部：滚动列表时它不会跟着消失 */
.cg-menu-search {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 3px 3px 6px;
  background: linear-gradient(180deg, rgba(20, 25, 32, .99), rgba(20, 25, 32, .9));
}
.cg-menu-search input {
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(255, 255, 255, .05);
  color: #eef4fa;
  font: inherit;
  font-size: 11px;
  outline: none;
}
.cg-menu-search input::placeholder { color: #6b7484; }
.cg-menu-search input:focus { border-color: rgba(94, 234, 212, .55); }
.cg-menu-empty { padding: 10px 8px; color: #6f7887; font-size: 11px; }
.cg-toast {
  position: fixed;
  left: 50%;
  bottom: 26px;
  transform: translateX(-50%);
  background: rgba(20, 25, 32, .96);
  border: 1px solid rgba(255, 255, 255, .1);
  color: #e6edf6;
  font-size: 11.5px;
  padding: 8px 14px;
  border-radius: 10px;
  box-shadow: 0 14px 34px rgba(0, 0, 0, .5);
  z-index: 2147482200;
  opacity: 0;
  transition: opacity .16s ease;
  pointer-events: none;
  backdrop-filter: blur(14px);
}
.cg-toast.cg-show { opacity: 1; }
.cg-toast.cg-error { border-color: rgba(255, 120, 120, .45); color: #ffd0d0; }
/* ---- 预览里的遮罩工具栏（v1.95：点「编辑」不再跳页，直接在左上角预览里画） --- */
.cg-mask-hud {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 9px;
  display: none;
  flex-direction: column;
  gap: 6px;
  z-index: 4;
  pointer-events: none;
}
.cg-preview-mask .cg-mask-hud { display: flex; }
.cg-preview-mask .cg-preview-hint { display: none; }
.cg-preview-mask {
  border-color: rgba(94, 234, 212, .38);
  box-shadow: 0 0 0 1px rgba(94, 234, 212, .18), 0 24px 60px rgba(0, 0, 0, .5);
}
.cg-maskbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 8px;
  border-radius: 10px;
  background: rgba(9, 12, 17, .82);
  border: 1px solid rgba(255, 255, 255, .1);
  box-shadow: 0 14px 34px rgba(0, 0, 0, .45);
  backdrop-filter: blur(14px);
  pointer-events: auto;
}
.cg-maskbar-tools { display: flex; gap: 3px; }
.cg-maskbar-tool,
.cg-maskbar-swap,
.cg-maskbar-actions button {
  height: 23px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(255, 255, 255, .05);
  color: #cfd8e3;
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.cg-maskbar-tool:hover,
.cg-maskbar-swap:hover,
.cg-maskbar-actions button:hover {
  border-color: rgba(94, 234, 212, .5);
  background: rgba(94, 234, 212, .12);
  color: #fff;
}
.cg-maskbar-tool.cg-active {
  border-color: rgba(94, 234, 212, .6);
  background: rgba(94, 234, 212, .2);
  color: #affeef;
}
.cg-maskbar-colors {
  display: flex;
  align-items: center;
  gap: 4px;
}
.cg-maskbar-swatch {
  position: relative;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, .22);
  background: var(--swatch, #fff);
  cursor: pointer;
  overflow: hidden;
}
.cg-maskbar-swatch input[type='color'] {
  position: absolute;
  inset: -4px;
  width: calc(100% + 8px);
  height: calc(100% + 8px);
  padding: 0;
  border: 0;
  background: transparent;
  opacity: 0;
  cursor: pointer;
}
.cg-maskbar-swap { width: 24px; padding: 0; font-size: 12px; }
.cg-maskbar-field {
  display: flex;
  align-items: center;
  gap: 5px;
  color: #96a0ae;
  font-size: 10px;
  white-space: nowrap;
}
.cg-maskbar-field.cg-dim { opacity: .45; }
/* Alt+S 羽化编辑模式：这一格亮起来（左键确认 / 右键取消） */
.cg-maskbar-field.cg-feather-editing {
  padding: 1px 6px;
  border-radius: 6px;
  border: 1px solid rgba(94, 234, 212, .55);
  background: rgba(94, 234, 212, .14);
  color: #b7fff4;
  animation: cg-feather-pulse 1.4s ease-in-out infinite;
}
@keyframes cg-feather-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(94, 234, 212, .0); }
  50% { box-shadow: 0 0 0 3px rgba(94, 234, 212, .12); }
}
.cg-maskbar-field input[type='range'] {
  width: 74px;
  accent-color: #5eead4;
}
.cg-maskbar-actions { display: flex; gap: 4px; margin-left: auto; }
.cg-maskbar-hint {
  font-size: 10px;
  color: #86909e;
  padding: 0 6px;
  pointer-events: none;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .6);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ---- LUT 调整层的内联图库（v1.138） ---------------------------------- */
/* 这一排小按钮还用在图层栈/其他卡片上，尺寸保持原样 */
.cg-param-actions { display: flex; gap: 4px; margin-top: 2px; }
.cg-btn-small {
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  font: inherit;
  font-size: 10.5px;
}
.cg-param-actions .cg-btn { flex: 1 1 auto; }

/**
 * 图库不再是右下角浮层：整块直接长在「LUT 调整层」的属性里（用户 2026-12-13
 * 「这个lut图库可以放在中间下方的属性里边里」），所以这里只需要一份窄栏里
 * 能排得下的小卡片样式，不用定位、不用 z-index。
 */
.cg-lut-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
  padding: 8px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, .08);
  background: rgba(255, 255, 255, .025);
}
.cg-lut-section-head { display: flex; align-items: baseline; gap: 6px; }
.cg-lut-section-title { font-size: 11.5px; font-weight: 600; color: #e7eef5; }
.cg-lut-count { font-size: 10px; color: #7f8a97; }
.cg-lut-tools { display: flex; flex-wrap: wrap; gap: 4px; }
.cg-lut-tools .cg-btn { flex: 0 0 auto; height: 20px; padding: 0 7px; font-size: 10px; }
.cg-lut-tools .cg-btn.cg-active {
  border-color: rgba(94, 234, 212, .55);
  background: rgba(94, 234, 212, .16);
  color: #b7fff4;
}
.cg-lut-groups { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.cg-lut-group-item { display: inline-flex; align-items: center; gap: 1px; }
.cg-lut-chip {
  height: 20px;
  padding: 0 7px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .04);
  color: #a9b4c1;
  font: inherit;
  font-size: 10px;
  cursor: pointer;
}
.cg-lut-chip:hover { border-color: rgba(94, 234, 212, .4); color: #e8f6f4; }
.cg-lut-chip.cg-active {
  border-color: rgba(94, 234, 212, .55);
  background: rgba(94, 234, 212, .16);
  color: #b7fff4;
}
.cg-lut-chip-add { border-style: dashed; color: #7f8a97; }
.cg-lut-chip-op {
  width: 16px;
  height: 16px;
  padding: 0;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .04);
  color: #8e99a7;
  font: inherit;
  font-size: 9px;
  line-height: 1;
  cursor: pointer;
}
.cg-lut-chip-op:hover { border-color: rgba(94, 234, 212, .45); color: #e8f6f4; }
.cg-lut-chip-op.cg-danger { border-color: rgba(255, 120, 120, .6); color: #ffb4b4; }
.cg-lut-group-input,
.cg-lut-name-input {
  height: 20px;
  padding: 0 5px;
  border-radius: 5px;
  border: 1px solid rgba(94, 234, 212, .5);
  background: rgba(10, 14, 18, .95);
  color: #e8f6f4;
  font: inherit;
  font-size: 10px;
  outline: none;
}
.cg-lut-group-input { width: 92px; }
.cg-lut-name-input { width: 100%; min-width: 0; }
.cg-lut-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
  gap: 6px;
}
.cg-lut-empty {
  grid-column: 1 / -1;
  color: #7f8a97;
  font-size: 10px;
  line-height: 1.5;
  padding: 10px 6px;
  text-align: center;
}
.cg-lut-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 3px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, .09);
  background: rgba(255, 255, 255, .03);
}
.cg-lut-card:hover { border-color: rgba(94, 234, 212, .45); background: rgba(94, 234, 212, .07); }
.cg-lut-card.cg-lut-selected {
  border-color: rgba(94, 234, 212, .8);
  box-shadow: 0 0 0 1px rgba(94, 234, 212, .35) inset;
}
.cg-lut-apply {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
}
.cg-lut-thumb {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: 4px;
  overflow: hidden;
  background-color: rgba(0, 0, 0, .45);
  background-size: cover;
  background-position: center;
}
.cg-lut-thumb-placeholder { font-size: 9px; color: #6d7784; }
.cg-lut-badge {
  position: absolute;
  left: 3px;
  top: 3px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 8.5px;
  line-height: 13px;
  color: #b7fff4;
  background: rgba(10, 15, 18, .72);
  border: 1px solid rgba(94, 234, 212, .4);
}
/* 参考小图：仿色生成的表才有的「谁仿谁」证据（用户「只能靠图像名字来分辨谁仿谁」） */
.cg-lut-ref {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 34%;
  aspect-ratio: 1 / 1;
  border-radius: 3px;
  border: 1px solid rgba(255, 255, 255, .6);
  background-size: cover;
  background-position: center;
  box-shadow: 0 2px 6px rgba(0, 0, 0, .55);
}
.cg-lut-ref i {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 1px 0 0;
  border-radius: 0 0 2px 2px;
  font-style: normal;
  font-size: 7.5px;
  line-height: 9px;
  text-align: center;
  color: #d7e0ea;
  background: rgba(10, 13, 17, .72);
  white-space: nowrap;
}
.cg-lut-mark {
  position: absolute;
  right: 3px;
  top: 3px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 8.5px;
  line-height: 13px;
  color: #08110f;
  background: rgba(94, 234, 212, .9);
}
.cg-lut-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: 0 1px;
}
.cg-lut-name { font-size: 10px; color: #c6d1dd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cg-lut-sub { font-size: 8.5px; color: #7f8a97; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cg-lut-card-tools { display: flex; align-items: center; gap: 3px; }
.cg-lut-card-tools .cg-mini-btn { flex: 0 0 auto; height: 18px; padding: 0 4px; font-size: 9px; }
.cg-mini-btn.cg-danger { border-color: rgba(255, 120, 120, .65); color: #ffb4b4; }
.cg-lut-card-group {
  flex: 1 1 auto;
  min-width: 0;
  height: 18px;
  padding: 0 2px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(12, 15, 19, .9);
  color: #c6d1dd;
  font: inherit;
  font-size: 9px;
}
.cg-lut-status { min-height: 12px; font-size: 10px; color: #8b95a3; line-height: 1.35; }
.cg-lut-status.cg-error { color: #ffb4b4; }
.cg-lut-fit {
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, .07);
  background: rgba(255, 255, 255, .03);
}
.cg-lut-fit-summary {
  padding: 5px 7px;
  font-size: 10px;
  color: #9aa6b4;
  cursor: pointer;
  list-style: none;
}
.cg-lut-fit-summary::-webkit-details-marker { display: none; }
.cg-lut-fit-summary::before { content: '▸ '; color: #5eead4; }
.cg-lut-fit[open] .cg-lut-fit-summary::before { content: '▾ '; }
.cg-lut-fit-body { display: flex; flex-direction: column; gap: 4px; padding: 0 7px 7px; }
.cg-lut-slot-row { display: flex; align-items: center; gap: 4px; }
.cg-lut-option-row { display: flex; align-items: center; gap: 4px; }
.cg-lut-arrow { color: #7f8a97; font-size: 11px; }
.cg-lut-select {
  flex: 1 1 0;
  min-width: 0;
  height: 21px;
  padding: 0 4px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, .12);
  background: rgba(12, 15, 19, .9);
  color: #d7e0ea;
  font: inherit;
  font-size: 10px;
}
.cg-lut-select.cg-lut-size { flex: 0 0 54px; }
.cg-lut-select.cg-lut-method { flex: 1 1 100px; }
.cg-lut-select:disabled { opacity: .5; }
.cg-lut-foot { font-size: 9px; color: #6d7784; line-height: 1.4; }
`;
