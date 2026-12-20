# Stack Guardrails —— 三大技术栈防坑指南

> 按目标项目技术栈**只读取对应章节**。每章包含：架构边界、专项检查清单、可直接复制的重构范式。
>
> 违反边界 = 越界重构（在 SKILL.md 铁律三中属禁止行为）。

---

## 章节 1：单文件内联 PWA（`index.html` 内联 CSS/JS）

### 1.1 架构边界

- **零外部依赖**：严禁 Tailwind、前端框架、外部 CDN 图标字体。
- 所有样式在 `<style>` 的 `:root` 变量中（见 `design-tokens.md`）。
- 图标从 `inline-svg-kit.md` 复制。
- 超长单文件按 `CSS变量系统 → DOM骨架 → JS逻辑` 三段扫描后再改。

### 1.2 专项检查清单

- [ ] 万级数据是否全量 `innerHTML` 一次性挂载？（`[A01]`，对应 `longTasks.max > 50ms`）
- [ ] 图片 / 长列表是否懒加载？
- [ ] `<meta name="viewport">` 是否含 `viewport-fit=cover`？（`[A04]`）
- [ ] 底部固定栏是否避让 `env(safe-area-inset-bottom)`？
- [ ] 是否设置 `-webkit-tap-highlight-color: transparent`？
- [ ] 是否设置 `overscroll-behavior-y: none` 防止下拉刷新穿透？
- [ ] 横向滚动容器是否声明 `overscroll-behavior-x: contain`？

### 1.3 范式 A：万级数据分批渲染（防全量 innerHTML 卡顿）

```js
// ❌ 错误：一次性 innerHTML 挂载万级节点，主线程长任务 > 50ms
list.innerHTML = items.map(renderRow).join('');

// ✅ 正确：requestAnimationFrame 分批 + DocumentFragment
const BATCH = 100;
let cursor = 0;
function renderChunk() {
  const frag = document.createDocumentFragment();
  const end = Math.min(cursor + BATCH, items.length);
  for (; cursor < end; cursor++) frag.appendChild(buildRow(items[cursor]));
  list.appendChild(frag);
  if (cursor < items.length) requestAnimationFrame(renderChunk);
}
requestAnimationFrame(renderChunk);
```

配合懒加载哨兵：

```js
// IntersectionObserver 触底加载，避免一次性渲染
const sentinel = document.querySelector('#sentinel');
const io = new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting) renderChunk();
}, { rootMargin: '200px' });
io.observe(sentinel);
```

### 1.4 范式 B：安全区避让

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
```

```css
* { -webkit-tap-highlight-color: transparent; }
html, body { overscroll-behavior-y: none; }

.bottom-bar {
  position: fixed;
  left: 0; right: 0; bottom: 0;
  padding-bottom: calc(var(--sp-3) + env(safe-area-inset-bottom, 0px));
  padding-left: env(safe-area-inset-left, 0px);
  padding-right: env(safe-area-inset-right, 0px);
}
.h-scroll {
  overflow-x: auto;
  overscroll-behavior-x: contain; /* 防止边缘返回手势冲突 */
}
```

---

## 章节 2：原生 Hash 路由 SPA（如 `cs2-schedule`：`app.js` + `app.css`）

### 2.1 架构边界

- **零构建原生架构**：保持 `app.js` + `app.css`，不引入打包器或框架。
- 样式收拢至 `app.css`。
- 路由与筛选状态严格同步至 `window.location.hash` 与 `hashchange` 事件。
- **LIVE 直播态最高优先级**、本地时区倒计时、防剧透比分遮罩、路由返回滚动位置恢复。
- 局部 DOM diff 更新替代整页重绘（`[A03]`）。

### 2.2 专项检查清单

- [ ] 筛选 / 排序状态是否序列化进 `location.hash`？（`[A03]`）
- [ ] `hashchange` 是否同时恢复筛选与滚动位置？
- [ ] 列表 → 详情 → 返回，`scrollY` 是否恢复？
- [ ] LIVE 比赛是否置顶且不受筛选影响？
- [ ] 倒计时是否按本地时区而非 UTC 显示？
- [ ] 比分是否默认遮罩，点击后才揭示（`[N05]` 防误剧透）？
- [ ] 路由切换是否局部 diff 而非整页 `innerHTML` 重绘（零 CLS，`[A05]`）？

### 2.3 范式 A：location.hash 参数序列化保持筛选状态

```js
// 读：从 hash 解析筛选状态
function readStateFromHash() {
  const params = new URLSearchParams(location.hash.replace(/^#\/?/, ''));
  return {
    tab: params.get('tab') || 'live',
    filter: params.get('filter') || 'all',
    sort: params.get('sort') || 'time',
  };
}

// 写：筛选变更时同步回 hash（不触发重复渲染）
function writeStateToHash(patch) {
  const next = { ...readStateFromHash(), ...patch };
  const params = new URLSearchParams();
  Object.entries(next).forEach(([k, v]) => v && params.set(k, v));
  const hash = '#/' + params.toString();
  if (location.hash !== hash) {
    history.replaceState(null, '', hash); // 避免 pushState 产生多余历史
  }
}

// 统一入口：所有交互都走这里
function updateView(patch) {
  writeStateToHash(patch);
  renderList(readStateFromHash()); // 局部 diff
}
```

### 2.4 范式 B：滚动位置记忆恢复

```js
const scrollMemo = new Map();

function goDetail(id) {
  scrollMemo.set('list', window.scrollY);           // 离开列表前记住
  location.hash = `#/match/${id}`;
}

window.addEventListener('hashchange', () => {
  const { tab } = readStateFromHash();
  if (tab === 'list' && scrollMemo.has('list')) {
    requestAnimationFrame(() => window.scrollTo(0, scrollMemo.get('list')));
  }
});
```

### 2.5 范式 C：局部 DOM diff 替代整页重绘

```js
// ❌ 错误：每次筛选都整页重绘，产生布局偏移
container.innerHTML = newRows.map(renderRow).join('');

// ✅ 正确：按 key 做局部 diff，只更新变化的节点
function patchList(container, rows) {
  const existing = new Map(
    Array.from(container.children).map((el) => [el.dataset.id, el])
  );
  rows.forEach((row, i) => {
    let el = existing.get(row.id);
    if (!el) {
      el = buildRow(row);
      container.appendChild(el);
    } else {
      updateRow(el, row);          // 原地更新文本，不重建节点
      existing.delete(row.id);
    }
    if (container.children[i] !== el) container.insertBefore(el, container.children[i]);
  });
  existing.forEach((el) => el.remove()); // 移除不再需要的
}
```

### 2.6 范式 D：LIVE 置顶 + 本地时区倒计时 + 防剧透遮罩

```js
// LIVE 最高优先级：排序时强制置顶
function sortMatches(list) {
  return list.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1; // LIVE 在前
    return a.startTime - b.startTime;
  });
}

// 本地时区倒计时（Date 自动按本地时区解释）
function updateCountdown(el, startTime) {
  const ms = startTime - Date.now();
  if (ms <= 0) { el.textContent = '已开赛'; return; }
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  el.textContent = `${h}小时${m}分`; // tabular-nums 由 CSS 保证
}

// 防剧透：默认遮罩，点击揭示
document.querySelectorAll('.score-mask').forEach((el) => {
  el.addEventListener('click', () => el.classList.add('is-revealed'), { once: true });
});
```

---

## 章节 3：Svelte 5 + Vite + Dexie（如 `cyber-egg-memo`）

### 3.1 架构边界

- **严格使用 Svelte 5 Runes**（`$state`、`$derived`、`$effect`），不回退到 Svelte 4 的 `let` 响应式语法。
- 贴合 Dexie 异步数据流。
- 隔离 `liveQuery` 冷启动水合态：严格区分 `undefined`（加载中）与 `[]`（真为空）。
- 首屏零延迟捕获（先骨架，再异步水合）。
- 静默保存微状态反馈。
- `visualViewport` 软键盘弹出适配（`[A04]`）。

### 3.2 专项检查清单

- [ ] 是否用 `$state` 声明响应式状态，`$derived` 派生值，`$effect` 处理副作用？
- [ ] `liveQuery` 返回值是否用 `undefined` 判定加载态，而非 `[]`？（`[A02]`）
- [ ] 首屏是否同步渲染骨架，避免异步水合空状态闪烁？
- [ ] 保存是否静默微反馈（「已保存 ✓」），无阻塞弹窗？
- [ ] 软键盘弹出时输入框是否被遮挡（`visualViewport` 适配）？
- [ ] IndexedDB Key 是否在契约锁清单中登记？

### 3.3 范式 A：Runes + Dexie `liveQuery` 严格分支

```svelte
<script>
  import { liveQuery } from 'dexie';
  import { db } from './db.js';

  // $state: 响应式状态
  let filter = $state('all');
  let saveState = $state('idle'); // idle | saving | saved

  // liveQuery 返回可观察流；初始值为 undefined，水合完成后为数组
  const memos$ = liveQuery(() => db.memos.toArray());
  let memos = $state(undefined);

  // $effect: 订阅异步流，副作用自动清理
  $effect(() => {
    const sub = memos$.subscribe({
      next: (value) => { memos = value; }, // undefined → 加载中；[] → 真为空
      error: (err) => { memos = []; console.error(err); },
    });
    return () => sub.unsubscribe();
  });

  // $derived: 派生筛选结果
  let visibleMemos = $derived(
    (memos ?? []).filter((m) => filter === 'all' || m.tag === filter)
  );

  async function save(memo) {
    saveState = 'saving';
    await db.memos.put(memo);
    saveState = 'saved';
    setTimeout(() => (saveState = 'idle'), 1500); // 静默微反馈
  }
</script>

<!-- 严格区分 undefined 与 [] -->
{#if memos === undefined}
  <!-- 加载中：骨架屏，绝不显示空状态 -->
  <div class="skeleton" aria-busy="true"></div>
{:else if memos.length === 0}
  <!-- 真为空：动态空状态 + 一键重置 -->
  <div class="empty">
    <p>当前筛选「{filter}」下暂无备忘录</p>
    <button onclick={() => (filter = 'all')}>清除筛选</button>
  </div>
{:else}
  {#each visibleMemos as memo (memo.id)}
    <article>{memo.title}</article>
  {/each}
{/if}

<!-- 静默保存微状态 -->
{#if saveState === 'saved'}
  <span class="toast" role="status">已保存 ✓</span>
{/if}
```

> **关键点**：`memos === undefined` 与 `memos.length === 0` 必须分开判断。若用 `if (!memos?.length)` 一锅端，冷启动瞬间会把「加载中」误判为「空状态」，产生闪烁（红线 D）。

### 3.4 范式 B：`visualViewport` 软键盘适配

```svelte
<script>
  let keyboardInset = $state(0);

  $effect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => {
      // 可视视口高度小于布局视口 → 软键盘弹出
      keyboardInset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    };
    vv.addEventListener('resize', onResize);
    onResize();
    return () => vv.removeEventListener('resize', onResize);
  });
</script>

<div class="composer" style="--kb-inset: {keyboardInset}px">
  <input placeholder="输入备忘录…" />
</div>

<style>
  .composer {
    position: fixed;
    bottom: 0; left: 0; right: 0;
    padding-bottom: calc(var(--sp-3) + var(--kb-inset, 0px) + env(safe-area-inset-bottom, 0px));
    transition: padding-bottom 220ms cubic-bezier(0.16, 1, 0.3, 1);
  }
</style>
```

### 3.5 范式 C：首屏零延迟捕获

```svelte
<!-- 在 +layout.svelte 或 App.svelte 顶层同步渲染静态骨架，不等 Dexie -->
<script>
  import { onMount } from 'svelte';
  let hydrated = $state(false);
  onMount(() => { hydrated = true; }); // 挂载后异步水合
</script>

{#if !hydrated}
  <div class="skeleton-screen" aria-label="正在加载"></div>
{:else}
  <slot />
{/if}
```

> 骨架屏是**同步渲染**的静态 HTML，首帧即可见；真实内容在 `onMount` + `liveQuery` 水合后替换，避免冷启动空状态闪烁（`[A02]` / 红线 D）。

---

## 章节 4：跨栈通用 —— 中文输入法（IME）与键盘焦点环（v4.1 加固）

### 4.1 搜索框 / 输入框必须防护 IME 组合输入

中文用户用拼音输入法时，每敲一个字母都会触发 `input` 事件。若搜索框监听 `input` 做实时过滤且未判断 `e.isComposing`，会打断选词框并触发全库重排。**任何 `input` 监听都必须具备组合态防护**（`static-audit.mjs` 会扫描缺失项）：

```js
let composing = false;
searchEl.addEventListener('compositionstart', () => { composing = true; });
searchEl.addEventListener('compositionend', () => { composing = false; runSearch(); });
searchEl.addEventListener('input', (e) => {
  if (composing || e.isComposing) return; // 组合输入中不触发检索
  runSearch();
});
```

Svelte 5 写法：

```svelte
<input
  value={q}
  oncompositionstart={() => (composing = true)}
  oncompositionend={() => { composing = false; applyFilter(); }}
  oninput={(e) => { if (!composing && !e.isComposing) applyFilter(); }}
/>
```

### 4.2 自定义控件必须保留 `:focus-visible` 焦点环

推翻重写控件后，禁止用 `outline: none` 无条件抹掉键盘焦点环。统一写法：

```css
:where(button, a, input, select, textarea, [role="button"]):focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
```

### 4.3 长列表渲染选择（避免滚动恢复失准）

- **固定等高卡片**：可用 `content-visibility: auto; contain-intrinsic-size: auto <真实高度>;`
- **高度不固定的瀑布流**：改用**分批增量渲染**（每批 40 条 + `IntersectionObserver` 触底追加），避免 `contain-intrinsic-size` 估算偏差导致 `scrollY` 恢复失准（`[A03]`）。
