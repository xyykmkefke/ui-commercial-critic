# Design Tokens —— 商业级视觉与交互工艺代码库

> 对标 Apple HIG / Linear / Baymard 的可直接复制 CSS 规范。
> 用途：在重构时**整段复制**到项目 `<style>` / `app.css` / `:root`，杜绝模型自由发挥导致的高饱和廉价渐变与畸形排版。

---

## 1. 语义变量：标准浅色系 `:root`

```css
:root {
  /* —— 三层表面海拔（Elevation）—— */
  --bg-canvas: #f5f5f7;      /* 最底层画布 */
  --bg-surface: #ffffff;     /* 卡片 / 面板 */
  --bg-elevated: #ffffff;    /* 浮层 / 弹层（配合阴影） */

  /* —— 文本（防眩光层级）—— */
  --text-primary: #1d1d1f;
  --text-secondary: #6e6e73;
  --text-tertiary: #a1a1a6;
  --text-inverse: #ffffff;

  /* —— 描边与分割（局部缩进，非全屏）—— */
  --border-subtle: rgba(0, 0, 0, 0.06);
  --border-strong: rgba(0, 0, 0, 0.12);

  /* —— 品牌色（保留校准：只改此一处）—— */
  --brand: #0a84ff;
  --brand-hover: #0070e0;
  --brand-soft: rgba(10, 132, 255, 0.1);
  --brand-contrast: #ffffff;

  /* —— 状态色（低饱和，避免廉价感）—— */
  --state-success: #34c759;
  --state-warning: #ff9f0a;
  --state-danger: #ff453a;
  --state-live: #ff3b30;

  /* —— 海拔阴影 —— */
  --shadow-e1: 0 1px 2px rgba(0, 0, 0, 0.04), 0 1px 3px rgba(0, 0, 0, 0.06);
  --shadow-e2: 0 4px 12px rgba(0, 0, 0, 0.06), 0 2px 4px rgba(0, 0, 0, 0.04);
  --shadow-e3: 0 12px 32px rgba(0, 0, 0, 0.12), 0 4px 8px rgba(0, 0, 0, 0.06);

  /* —— 8pt 空间网格 —— */
  --sp-1: 4px;
  --sp-2: 8px;
  --sp-3: 12px;
  --sp-4: 16px;
  --sp-5: 20px;
  --sp-6: 24px;

  /* —— 圆角秩序 —— */
  --r-card: 12px;
  --r-media: 8px;
  --r-pill: 9999px;

  /* —— 排印 —— */
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
  --fs-caption: 12px;
  --fs-body: 14px;
  --fs-title: 20px;

  /* —— 阻尼缓动 —— */
  --ease-spring: cubic-bezier(0.16, 1, 0.3, 1);
  --dur-fast: 140ms;
  --dur-base: 220ms;
}
```

---

## 2. 高对比深色系（Directional Top-Light）

> **专业暗色海拔阶梯（推荐用于 `cs2-schedule` 等电竞转播台）**：纯黑 `#000000` 在 OLED 上易产生光晕，改用中性冷灰阶梯更接近 Linear / HLTV 质感：
> `--bg-canvas: #09090b` → `--bg-surface: #121215` → `--bg-elevated: #1c1c21`。若项目已有品牌深色，保留原色系但维持「画布 < 卡片 < 浮层」的明度递增关系。

```css
@media (prefers-color-scheme: dark) {
  :root {
    /* 电竞转播台推荐中性冷灰阶梯（防 OLED Halation） */
    --bg-canvas: #09090b;
    --bg-surface: #121215;
    --bg-elevated: #1c1c21;

    --text-primary: #f4f4f5;   /* 暗黑防眩光柔白正文 */
    --text-secondary: #a1a1a6;
    --text-tertiary: #6e6e73;
    --text-inverse: #000000;

    --border-subtle: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.16);

    --brand: #0a84ff;          /* 主品牌色保留，不随暗色偏移 */
    --brand-soft: rgba(10, 132, 255, 0.18);

    /* 方向性顶光微光：模拟光源自上方照射 */
    --shadow-inset-top: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    --shadow-e1: 0 1px 2px rgba(0, 0, 0, 0.5), var(--shadow-inset-top);
    --shadow-e2: 0 8px 24px rgba(0, 0, 0, 0.6), var(--shadow-inset-top);
    --shadow-e3: 0 16px 40px rgba(0, 0, 0, 0.7), var(--shadow-inset-top);
  }
}
```

> **校准规则**：换品牌色时只改 `--brand` / `--brand-hover` / `--brand-soft` 三个变量，禁止满屏散落硬编码色值。深色模式**不要**因暗色而降低品牌色饱和度（会在黑底上发灰）。

---

## 3. 8pt 空间网格与圆角秩序

```css
/* 间距阶梯使用示例：组间 12~16px，组内 4~6px */
.card { padding: var(--sp-4); gap: var(--sp-3); }
.card__meta { display: flex; gap: var(--sp-1); }     /* 组内 4px */
.card__body { margin-top: var(--sp-2); }

/* 圆角：外层卡片 12px / 内部媒体 8px / 筛选胶囊 9999px */
.card { border-radius: var(--r-card); }
.card__media { border-radius: var(--r-media); }
.filter-pill { border-radius: var(--r-pill); }
```

---

## 4. 排印微工艺

```css
body {
  font-family: var(--font-sans);
  font-size: var(--fs-body);
  line-height: 1.5;
  color: var(--text-primary);
  background: var(--bg-canvas);
  -webkit-font-smoothing: antialiased;
}

/* 大标题：负字距 + balance 避免孤字成行 */
h1, h2, .title {
  font-size: var(--fs-title);
  letter-spacing: -0.02em;
  text-wrap: balance;
  line-height: 1.25;
  font-weight: 600;
}

/* 正文：pretty 改善断行 */
p, .description { text-wrap: pretty; }

/* 动态数字 / 评分 / 比分 / 倒计时：等宽数字，防跳动 */
.score, .rating, .countdown, .stat, time {
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
}

/* 数字与单位分离：数字主体重、单位轻，建立商业级阅读韵律 */
.stat-num { font-weight: 650; font-size: 1.15em; letter-spacing: -0.01em; }
.stat-unit { font-weight: 400; font-size: 0.78em; color: var(--text-tertiary); margin-left: 2px; }
/* 用法：<span class="stat-num">16</span><span class="stat-unit">话</span> */
/* 倒计时：<span class="stat-num">35</span><span class="stat-unit">分钟后</span> */

/* 严禁滥用 monospace：只允许代码块使用 */
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
```

---

## 5. 防触摸屏「粘滞悬停」与商业级阻尼过渡

```css
/* 所有 :hover 必须包裹在精确媒体查询内，防止触屏点击后 hover 态粘滞 */
@media (hover: hover) and (pointer: fine) {
  .btn:hover {
    background: var(--brand-hover);
    transform: translateY(-1px);
    box-shadow: var(--shadow-e2);
  }
  .row:hover { background: var(--bg-elevated); }
}

/* 统一按压反馈：轻微缩放，弹簧缓动 */
.btn, .card, [role="button"], a {
  transition:
    background-color var(--dur-base) var(--ease-spring),
    transform var(--dur-fast) var(--ease-spring),
    box-shadow var(--dur-base) var(--ease-spring);
}
.btn:active, .card:active, [role="button"]:active {
  transform: scale(0.98);
}

/* 去除移动端点击高亮蓝块 */
* { -webkit-tap-highlight-color: transparent; }

/* 尊重减少动画偏好 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
```

---

## 6. 无图缺省柔和渐变占位

```css
/* 图片加载失败 / 无图时的柔和占位，避免碎裂的 alt 文本 */
.img-fallback {
  background:
    linear-gradient(135deg, var(--bg-canvas) 0%, var(--bg-surface) 100%);
  position: relative;
  overflow: hidden;
}
.img-fallback::after {
  content: "";
  position: absolute;
  inset: 0;
  background: radial-gradient(circle at 50% 40%, rgba(255,255,255,0.35), transparent 60%);
}
.img-fallback > span {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--text-tertiary);
  font-size: var(--fs-caption);
}
```

使用方式：`<img>` 的 `onerror` 中切换为占位 class，或 `<picture>` 回退到占位 `<div>`。**禁止**让浏览器直接渲染碎裂图片图标。

---

## 7. 局部缩进列表分割线（禁止贯穿全屏 1px 线）

```css
/* 错误做法：.row { border-bottom: 1px solid #ddd; }  —— 会形成贯穿全屏的 1px 线 */

/* 正确做法：从文字起始处开始，右侧留白，局部缩进 */
.list { list-style: none; margin: 0; padding: 0; }
.list__item { position: relative; padding: var(--sp-3) var(--sp-4); }
.list__item:not(:last-child)::after {
  content: "";
  position: absolute;
  left: var(--sp-4);      /* 与内容左对齐 */
  right: var(--sp-4);     /* 右侧留白，不贴边 */
  bottom: 0;
  height: 1px;
  background: var(--border-subtle);
}
```

---

## 8. 单行 / 多行截断兜底（防超长文本撑破布局）

```css
/* 单行省略 */
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 多行省略（标题最多 2 行） */
.line-clamp-2 {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 防止长英文 / URL 撑破卡片 */
.card { overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
```

---

## 8b. Baymard 回顶与吸顶折叠栏（长列表防死胡同）

```css
/* 吸顶折叠栏：滚动后收起筛选控件，保留搜索入口 */
.sticky-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: color-mix(in srgb, var(--bg-surface) 88%, transparent);
  backdrop-filter: saturate(180%) blur(12px);
  -webkit-backdrop-filter: saturate(180%) blur(12px);
  border-bottom: 1px solid var(--border-subtle);
  padding-top: env(safe-area-inset-top, 0px);
}

/* 一键回顶：滚动超过一屏才出现，右下角避开安全区 */
.back-to-top {
  position: fixed;
  right: calc(var(--sp-4) + env(safe-area-inset-right, 0px));
  bottom: calc(var(--sp-5) + env(safe-area-inset-bottom, 0px));
  width: 44px; height: 44px;             /* 满足 H01 热区 */
  display: grid; place-items: center;
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-e2);
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--dur-base) var(--ease-spring), transform var(--dur-base) var(--ease-spring);
}
.back-to-top.is-visible { opacity: 1; visibility: visible; }
@media (hover: hover) and (pointer: fine) {
  .back-to-top:hover { transform: translateY(-2px); }
}
.back-to-top:active { transform: scale(0.98); }

/* 触发：window.scrollY > window.innerHeight 时切换 .is-visible */
```

---

## 9. LIVE 直播态与防剧透遮罩（转播台专用）

```css
.live-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 2px var(--sp-2);
  border-radius: var(--r-pill);
  background: var(--state-live);
  color: #fff;
  font-size: var(--fs-caption);
  font-weight: 600;
  letter-spacing: 0.02em;
}
.live-badge::before {
  content: "";
  width: 6px; height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: live-pulse 1.6s ease-in-out infinite;
}
@keyframes live-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }

/* 防剧透比分遮罩：默认模糊，点击「显示比分」后移除 */
.score-mask {
  filter: blur(8px);
  user-select: none;
  cursor: pointer;
  transition: filter var(--dur-base) var(--ease-spring);
}
.score-mask.is-revealed { filter: none; }
```

---

## 10. `oklch()` 感知均匀色板（v2.0 现代原生 CSS）

> 弱审美模型调 HEX/HSL 时亮度会剧烈跳动。用 `oklch(L C H)` 锁定明度 `L` 与低彩度 `C`，只换色相 `H`，视觉重量恒定。

```css
:root {
  /* 浅色：固定 L≈0.98、C≈0.005，换 H 即换品牌色相而不破坏明度层次 */
  --bg-canvas:  oklch(0.98 0.005 250);
  --bg-surface: oklch(1.00 0 0);
  --bg-elevated:oklch(1.00 0 0);
  --text-primary: oklch(0.21 0.01 250);
  --text-secondary: oklch(0.55 0.01 250);

  /* 品牌色：只改 H（如 250=蓝 / 145=绿 / 25=橙），L/C 保持 */
  --brand: oklch(0.62 0.19 250);
  --brand-hover: oklch(0.55 0.19 250);

  /* 深色 cs2-schedule 专用：L 阶梯 0.16→0.22→0.28，C 极低防眩光 */
  --dark-canvas:  oklch(0.16 0.008 260);
  --dark-surface: oklch(0.22 0.008 260);
  --dark-elevated:oklch(0.28 0.008 260);
  --dark-text:    oklch(0.96 0.005 260); /* ≈#f4f4f5 柔白，防 Halation */
}
```

**规则**：品牌色相 `H` 可自由替换，但 `L`/`C` 不动；深色下强调色彩度 `C` 再降 20% 以防过曝。

---

## 11. 下拉控件：优先「样式化原生 `<select>`」，多维筛选才用 `popover`

> **v4.1 纠偏**：不要盲目用 `popover="auto"` 替换所有 `<select>`。原生 `<select>` 自带完整键盘上下键/Enter、屏幕阅读器 `role="listbox"` 语义与移动端原生滚轮选择器。弱模型手拼的 `popover` 若缺 ARIA 与方向键导航，会直接触发 Axe 违规并破坏键盘可用性。
>
> **决策**：① 单选 / 排序类控件 → 用**样式化原生 `<select>`**（保留 100% 原生体验，只重绘外观）；② 多条件复合筛选 → 用带完整 `role="listbox"` 键盘导航的 `<dialog>`/抽屉或原生 `popover`。

### 11.1 样式化原生 `<select>`（推荐默认）

```html
<div class="select-wrap">
  <select class="select" aria-label="地区筛选">
    <option>全部</option><option>华东</option><option>华南</option>
  </select>
  <svg class="select-arrow" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
</div>
```

```css
.select-wrap { position: relative; display: inline-flex; }
.select {
  appearance: none; -webkit-appearance: none;
  min-height: 44px; padding: 0 36px 0 var(--sp-3);
  border: 1px solid var(--border-strong); border-radius: var(--r-pill);
  background: var(--bg-surface); color: var(--text-primary);
  font: inherit; cursor: pointer;
}
.select:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
.select-arrow { position: absolute; right: var(--sp-3); top: 50%; transform: translateY(-50%); pointer-events: none; color: var(--text-secondary); }
```

### 11.2 多维筛选：`popover` + `@starting-style`（需补全键盘与 ARIA）

```html
<!-- 触发按钮 -->
<button popovertarget="filterMenu" class="filter-pill" aria-haspopup="listbox" aria-expanded="false">筛选 ▾</button>
<!-- 原生浮层：Top Layer，永不被 z-index 遮挡，点击外部自动关闭 -->
<div id="filterMenu" popover="auto" class="filter-pop" role="listbox" aria-label="状态筛选">
  <button class="filter-opt" role="option" aria-selected="true">全部</button>
  <button class="filter-opt" role="option" aria-selected="false">进行中</button>
  <button class="filter-opt" role="option" aria-selected="false">已结束</button>
</div>
```

```css
.filter-pop {
  margin: 0; padding: var(--sp-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-card);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-e2);
  inset: auto auto auto var(--sp-4); /* 定位锚点，可配合 anchor() */
  opacity: 0; transform: scale(0.96) translateY(-4px);
  transition:
    opacity var(--dur-base) var(--ease-spring),
    transform var(--dur-base) var(--ease-spring),
    display var(--dur-base) allow-discrete,
    overlay var(--dur-base) allow-discrete;
}
.filter-pop:popover-open { opacity: 1; transform: scale(1) translateY(0); }
@starting-style {
  .filter-pop:popover-open { opacity: 0; transform: scale(0.96) translateY(-4px); }
}
.filter-opt {
  display: block; width: 100%; min-height: 44px; /* H01 热区 */
  padding: var(--sp-2) var(--sp-3);
  border: 0; background: transparent; color: var(--text-primary);
  text-align: left; border-radius: var(--r-media);
}
@media (hover: hover) and (pointer: fine) {
  .filter-opt:hover { background: var(--bg-canvas); }
}
.filter-opt:active { transform: scale(0.98); }
```

> 优势：Top Layer 自动置顶、点击外部自动关闭、进出场动画纯 CSS。**前提**：必须补全 `role="listbox"/"option"`、方向键上下移动焦点、`Enter` 选择、`Escape` 关闭与 `aria-selected` 同步，否则不如用 11.1 的样式化原生 `<select>`。

---

## 12. 高性能列表与防横向跳动（v2.0 / v4.1 修正）

```css
/* 仅用于【固定等高】的列表卡片：浏览器自动跳过视口外布局与绘制 */
.list-card {
  content-visibility: auto;
  contain-intrinsic-size: auto 104px; /* 必须与真实卡片高度一致 */
}

/* 滚动条常驻槽位：筛选后列表变短也不产生 8px 横向跳动（零 CLS） */
html { scrollbar-gutter: stable; }

/* 配合长列表回顶与吸顶栏（见 8b）使用 */
```

> **v4.1 警告**：`content-visibility: auto` 若用于**高度不固定**的卡片流（如瀑布流），估算高度偏差会导致滚动位置恢复（`[A03]`）失准。此类场景改用**分批增量渲染**：每批 40 条 + `IntersectionObserver` 触底追加（见 `stack-guardrails.md`）。
