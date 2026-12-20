# Archetype Blueprints —— 三类垂直业务原型商业级装配蓝图

> 面向弱审美模型：不要从零"瞎猜"结构，直接按原型装配 DOM + CSS 微模式。
> 全部基于 `@container` 容器查询、`clamp()` 流体排版、`oklch()` 变量，零外部库依赖。

---

## 原型 1：媒体与条目检索 PWA（适用 `bangumi-anime-library` / `galgame-library` / `light-novel-library`）

### 1.1 吸顶毛玻璃搜索栏 + 横向胶囊筛选条

```html
<header class="search-dock">
  <div class="search-field">
    <svg class="icon-inline" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
    <input type="search" inputmode="search" placeholder="搜索番名 / 拼音…" aria-label="搜索">
    <button class="search-clear" aria-label="清空搜索" hidden>×</button>
  </div>
  <div class="filter-rail" role="tablist" aria-label="分类筛选">
    <button class="pill is-active" role="tab" aria-selected="true">全部</button>
    <button class="pill" role="tab" aria-selected="false">连载</button>
    <button class="pill" role="tab" aria-selected="false">完结</button>
  </div>
</header>
```

```css
.search-dock {
  position: sticky; top: 0; z-index: 20;
  background: color-mix(in srgb, var(--bg-surface) 86%, transparent);
  backdrop-filter: saturate(180%) blur(12px);
  -webkit-backdrop-filter: saturate(180%) blur(12px);
  border-bottom: 1px solid var(--border-subtle);
  padding: calc(var(--sp-2) + env(safe-area-inset-top, 0px)) var(--sp-4) var(--sp-2);
}
.search-field {
  display: flex; align-items: center; gap: var(--sp-2);
  min-height: 44px; padding: 0 var(--sp-3);
  background: var(--bg-canvas); border: 1px solid var(--border-subtle);
  border-radius: var(--r-pill);
}
.search-field input { flex: 1; min-width: 0; border: 0; background: transparent; font: inherit; color: var(--text-primary); }
.search-field:focus-within { outline: 2px solid var(--brand); outline-offset: 2px; }
.search-field input:focus-visible { outline: none; }
.search-clear { width: 44px; height: 44px; border: 0; background: transparent; color: var(--text-tertiary); font-size: 18px; }

/* 横向滚动胶囊：边缘留白 + 防边缘返回手势冲突 */
.filter-rail {
  display: flex; gap: var(--sp-2);
  overflow-x: auto; overscroll-behavior-x: contain;
  scrollbar-width: none; padding: var(--sp-2) 0 var(--sp-1);
  -webkit-overflow-scrolling: touch;
}
.filter-rail::-webkit-scrollbar { display: none; }
.pill {
  flex: 0 0 auto; min-height: 44px; padding: 0 var(--sp-4);
  border-radius: var(--r-pill); border: 1px solid var(--border-subtle);
  background: var(--bg-surface); color: var(--text-secondary);
  font-size: var(--fs-caption); font-weight: 600;
}
.pill.is-active { background: var(--brand); color: var(--brand-contrast); border-color: transparent; }
@media (hover: hover) and (pointer: fine) { .pill:hover { border-color: var(--border-strong); } }
.pill:active { transform: scale(0.98); }
```

### 1.2 `@container` 自适应媒体卡片 + 骨架屏

```html
<div class="media-grid">
  <article class="media-card">
    <div class="media-card__cover"><img src="cover.webp" alt="" loading="lazy"></div>
    <div class="media-card__body">
      <h3 class="media-card__title">标题最多两行截断，防撑破卡片</h3>
      <p class="media-card__meta"><span class="stat-num">16</span><span class="stat-unit">话</span> · 连载</p>
    </div>
  </article>
</div>
```

```css
.media-grid {
  display: grid; gap: var(--sp-3); padding: var(--sp-4);
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 150px), 1fr));
}
.media-card {
  container-type: inline-size;
  display: flex; flex-direction: column; gap: var(--sp-2);
  padding: var(--sp-2); background: var(--bg-surface);
  border: 1px solid var(--border-subtle); border-radius: var(--r-card);
  box-shadow: var(--shadow-e1);
  content-visibility: auto; contain-intrinsic-size: auto 232px; /* 仅固定等高卡片流启用 */
}
.media-card__cover { aspect-ratio: 3 / 4; border-radius: var(--r-media); overflow: hidden; background: linear-gradient(135deg, var(--bg-canvas), var(--bg-surface)); }
.media-card__cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.media-card__title { margin: 0; font-size: 14px; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.media-card__meta { margin: 0; font-size: var(--fs-caption); color: var(--text-secondary); }
@container (min-width: 220px) {
  .media-card__title { font-size: 15px; }
}
```

```css
/* 纯 CSS 骨架屏流光 */
@keyframes shimmer { from { background-position: -200% 0; } to { background-position: 200% 0; } }
.skeleton {
  border-radius: var(--r-media);
  background: linear-gradient(90deg, var(--bg-canvas) 25%, var(--bg-elevated) 37%, var(--bg-canvas) 63%);
  background-size: 200% 100%;
  animation: shimmer 1.4s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) { .skeleton { animation: none; } }
```

---

## 原型 2：高时效赛程转播台（适用 `cs2-schedule` Hash SPA）

```html
<article class="match-card" data-live="true">
  <div class="match-card__meta">
    <span class="live-badge">LIVE</span>
    <time class="countdown"><span class="stat-num">35</span><span class="stat-unit">分钟后</span></time>
    <span class="match-card__event">IEM Katowice · BO3</span>
  </div>
  <div class="match-card__teams">
    <div class="team"><span class="team__logo"></span><span class="team__name">Team A</span><span class="team__score">16</span></div>
    <div class="team"><span class="team__logo"></span><span class="team__name">Team B</span><span class="team__score">12</span></div>
  </div>
  <button class="score-mask" type="button" aria-label="点击揭示比分">点击显示比分</button>
</article>
```

```css
.match-card {
  display: flex; flex-direction: column; gap: var(--sp-3);
  padding: var(--sp-4); border-radius: var(--r-card);
  background: var(--bg-surface); border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-e1), var(--shadow-inset-top);
}
.match-card__meta { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--fs-caption); color: var(--text-secondary); }
.match-card__teams { display: flex; flex-direction: column; gap: var(--sp-1); }
.team { display: flex; align-items: center; gap: var(--sp-2); min-height: 32px; }
.team__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.team__score { font-variant-numeric: tabular-nums; font-weight: 700; }
.live-badge { /* 见 design-tokens.md 第 9 节 */ }
.countdown { font-variant-numeric: tabular-nums; color: var(--text-primary); }
.score-mask {
  min-height: 44px; border-radius: var(--r-pill); border: 1px dashed var(--border-strong);
  background: transparent; color: var(--text-secondary);
}
/* 防剧透：默认模糊，点击后移除 */
.match-card__teams.is-hidden { filter: blur(6px); user-select: none; }
```

要点：
- **LIVE 置顶**：排序函数先按 `live` 降序，再按 `startTime` 升序。
- **倒计时**：本地时区 `Date` 差值计算，禁止写死 UTC+8。
- **返回滚动恢复**：离开列表前记录 `scrollY`，`hashchange` 回列表时 `requestAnimationFrame` 内 `scrollTo`。

---

## 原型 3：本地优先极速捕获工具（适用 `cyber-egg-memo` Svelte 5 + Dexie）

```svelte
<div class="memo-app">
  <header class="memo-head">
    <h1>备忘录</h1>
    <span class="save-pill" aria-live="polite">{saveState === 'saved' ? '已保存 ✓' : saveState === 'saving' ? '保存中…' : ''}</span>
  </header>

  <main class="memo-list">
    {#if memos === undefined}
      <div class="skeleton memo-skeleton" aria-busy="true"></div>
    {:else if memos.length === 0}
      <div class="empty-state">
        <p>当前筛选「{filter}」下暂无备忘录</p>
        <button onclick={() => (filter = 'all')}>清除筛选</button>
      </div>
    {:else}
      {#each visibleMemos as memo (memo.id)}
        <article class="memo-card">
          <h3 class="memo-card__title">{memo.title}</h3>
          <p class="memo-card__body">{memo.body}</p>
        </article>
      {/each}
    {/if}
  </main>

  <div class="input-dock" style="--kb-inset: {keyboardInset}px">
    <input placeholder="记一条…" bind:value={draft} />
    <button class="send-btn" onclick={save}>保存</button>
  </div>
</div>
```

```css
.memo-app { min-height: 100dvh; padding-bottom: calc(88px + env(safe-area-inset-bottom, 0px)); }
.memo-head { display: flex; align-items: center; justify-content: space-between; padding: var(--sp-4); }
.save-pill { font-size: var(--fs-caption); color: var(--text-tertiary); }

.input-dock {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;
  display: flex; gap: var(--sp-2); align-items: center;
  padding: var(--sp-2) var(--sp-4);
  padding-bottom: calc(var(--sp-2) + var(--kb-inset, 0px) + env(safe-area-inset-bottom, 0px));
  background: color-mix(in srgb, var(--bg-surface) 92%, transparent);
  backdrop-filter: blur(12px);
  border-top: 1px solid var(--border-subtle);
  transition: padding-bottom var(--dur-base) var(--ease-spring);
}
.input-dock input { flex: 1; min-height: 44px; padding: 0 var(--sp-3); border-radius: var(--r-pill); border: 1px solid var(--border-subtle); background: var(--bg-canvas); }
.send-btn { min-width: 44px; min-height: 44px; border-radius: var(--r-pill); border: 0; background: var(--brand); color: var(--brand-contrast); }
```

要点：
- `memos === undefined`（加载骨架）与 `memos.length === 0`（真空状态）严格分开。
- `visualViewport` 监听写入 `keyboardInset`，输入坞随软键盘抬升。
- 保存后 1.5s 静默显示「已保存 ✓」，无阻塞弹窗。

---

## 装配纪律

1. 卡片信息 ≤ 3 组视觉单元：`时间/状态锚点` + `核心主体信息` + `结果/操作徽章`，组内 4–6px、组间 12–16px。
2. 热区 ≥ 44×44px，相邻可点击元素边缘间距 ≥ 8px（防误触 `[H06]`）。
3. 所有 `:hover` 必须包裹在 `@media (hover: hover) and (pointer: fine)` 内。
4. 图标统一使用 `inline-svg-kit.md` 的 `.icon-inline` 容器，消除垂直错位（`[G06]`）。
5. 长列表：等高卡片用 `content-visibility: auto`；**高度不固定的瀑布流改用每批 40 条 + `IntersectionObserver` 增量渲染**（避免滚动恢复失准）。
