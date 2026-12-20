# Project Profiles —— 5 个目标项目的栈专属复查档案

> 按需读取：在 `SKILL.md` Step 0 定标后，只读取命中项目的那一段。
> 通用工艺见 `design-tokens.md` / `inline-svg-kit.md`；通用栈范式见 `stack-guardrails.md`；本文件只写**项目特有**的复查重点。

---

## 1. `cs2-schedule` —— 零构建 Hash 路由电竞转播台

**技术栈**：`index.html` + `app.js` + `app.css`，依赖仅 `@fontsource/barlow-condensed` + `axe-core`，无构建步骤。

**复查重点**：

| 编号 | 检查项 | 判定依据 |
| --- | --- | --- |
| C1 | LIVE 比赛是否强制置顶且不受筛选影响 | 排序函数首关键词必须为 `live` |
| C2 | 本地时区倒计时 | `Date` 差值计算，禁止写死 UTC+8 |
| C3 | 防剧透比分遮罩 | 默认 `.score-mask`，点击后才 `is-revealed` |
| C4 | Hash 参数序列化 | `filter`/`sort`/`tab` 全部进 `location.hash`，`hashchange` 恢复 |
| C5 | 路由返回滚动位置 | `scrollMemo` 在离开列表前记录 `scrollY` |
| C6 | 深色海拔阶梯 | 采用 `#09090b → #121215 → #1c1c21` + 顶光高光 |
| C7 | 队标缺失兜底 | 无图时柔和渐变占位，禁止碎裂 alt |

**契约锁特别注意**：`app.js` 内的 `hashchange` 回调与倒计时 `setInterval` 是高频丢失点。推翻 DOM 前必须登记其 ID 与清理逻辑，重构后确认 interval 仍被 clear、hash 事件仍监听。

---

## 2. `cyber-egg-memo` —— Svelte 5 + Vite + Dexie 本地优先应用

**技术栈**：Svelte 5 + Vite 6 + Dexie 4 + TypeScript + Vitest + fake-indexeddb。

**复查重点**：

| 编号 | 检查项 | 判定依据 |
| --- | --- | --- |
| M1 | Runes 纯度 | 禁止 `export let` / `$:`；只用 `$state`/`$derived`/`$props`/`$effect` |
| M2 | `liveQuery` 初始态 | `undefined` = 加载骨架，`[]` = 真空状态，严禁 `!memos?.length` 一锅端 |
| M3 | `$effect` 清理 | 订阅必须 `return () => sub.unsubscribe()`，禁止无限重渲染 |
| M4 | 冷启动首帧 | `01-cold-start.png` 不得出现空状态闪烁 |
| M5 | 静默保存反馈 | 「已保存 ✓」微状态，无阻塞弹窗 |
| M6 | `visualViewport` 键盘适配 | 底部输入栏随 `visualViewport.height` 抬升，非改窗口高度 |
| M7 | Dexie 事务 Key | 库名/表名/Key 必须在契约锁清单登记 |

**契约锁特别注意**：`$effect` 中直接写 `$state` 变量极易触发无限循环。重构时确认所有副作用通过订阅/事件回调写入，而非在 effect 顶层同步赋值。

---

## 3. `bangumi-anime-library` —— 单文件内联 PWA（番剧库）

**技术栈**：单 `index.html`，依赖 `pinyin-pro` + `axe-core`。

**复查重点**：

| 编号 | 检查项 | 判定依据 |
| --- | --- | --- |
| B1 | 三段式扫描 | `CSS变量系统 → DOM骨架 → JS逻辑`，严禁只读前半段 |
| B2 | 万级条目分批渲染 | `requestAnimationFrame` 分批 + `IntersectionObserver`，禁止一次性 `innerHTML` |
| B3 | 拼音检索去抖 | 搜索防抖函数必须在契约锁清单，重构后保留 |
| B4 | 搜索清空 `×` + 筛选激活数量徽章 | Baymard 标准 |
| B5 | 封面缺省 | 柔和渐变首字占位，禁止碎图 |
| B6 | 单文件内联图标 | 从 `inline-svg-kit.md` 复制，禁止 CDN |

---

## 4. `galgame-library` —— 单文件内联 PWA（Galgame 库）

**技术栈**：单 `index.html`，依赖 `pinyin-pro` + `axe-core`（与 bangumi 同构）。

**复查重点**：与 `bangumi-anime-library` 的 B1–B6 完全一致，**额外**检查：

| 编号 | 检查项 | 判定依据 |
| --- | --- | --- |
| G1 | 长标题截断 | Galgame 标题普遍偏长，必须 `-webkit-line-clamp: 2` |
| G2 | 标签/制作商信息组块 | 归入「核心主体信息」组，不得散落 |

---

## 5. `light-novel-library` —— 单文件内联 PWA（轻小说库）

**技术栈**：单 `index.html`，依赖 `@fontsource/noto-serif-sc` + `opencc-js` + `pinyin-pro` + `axe-core`。

**复查重点**：与 bangumi 的 B1–B6 一致，**额外**检查：

| 编号 | 检查项 | 判定依据 |
| --- | --- | --- |
| L1 | 简繁转换状态保留 | `opencc-js` 转换开关必须进契约锁清单与持久化 Key |
| L2 | 宋体排印克制 | `Noto Serif SC` 仅用于正文长文，标题仍用系统无衬线栈 |
| L3 | 数字/单位分离 | 「16 话」「35 分钟后」用 `.stat-num` + `.stat-unit` |

---

## 跨项目通用：探针反模式（禁止执行）

新文案曾建议的做法已被实证证明失真，**不要加入探针**：

1. ❌ **0ms / 100ms / 300ms 序列帧截图**：MCP / CLI 单次截图 IPC 延迟 80–200ms，无法精准抓帧。✅ 改用 `domcontentloaded` 首帧 + 稳态截图 + `PerformanceObserver` 时间序列。
2. ❌ **`setViewportSize({ width:390, height:460 })` 模拟 iOS 键盘**：iOS 弹出键盘不改变 `window.innerHeight`（仍 844），只缩小 `visualViewport.height`；改窗口高度会误触发横屏/矮屏媒体查询。✅ 检查 `visualViewport` + `env(keyboard-inset-height)` + `scrollIntoView`。
3. ❌ **静态读取 `backgroundColor` 直接算对比度**：`rgba()` 返回透明导致误判。✅ `probe.mjs` 已实现沿祖先链 alpha 合成；遇渐变标记「人工复核」，不产出假数字。
4. ❌ **单卡片 ≤ 4 字段硬上限**：电竞转播台天然 6–7 字段。✅ 用「≤ 3 信息组块 + 字重/透明度分层」，不删业务字段。
