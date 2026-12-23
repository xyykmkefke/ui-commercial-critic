# ui-commercial-critic

> **商业级前端 UI/UX 审计与验证编译器（v5.3）** —— 用确定性证据消灭 AI 的「看图幻觉」，用契约锁与硬性放行门禁（Release Gate）防止弱模型重构时丢逻辑、刷分或破坏布局。

当前 AI 生成的 Web / 移动端前端普遍带有「极客工具表单 / 学生试验品感（AI Slop）」。更棘手的是：当执行复查与重构的 AI 模型前端审美与综合能力偏弱时，纯文本提示词会导致**看图/读码幻觉**、**审美失控**与**静默改丢业务逻辑**。

本项目将「确定性无头浏览器测量」与「渐进式加载评审引擎 + 门禁裁判」结合，把「高级感」拆解为可计算的几何、色彩与运行时指标。

## 核心能力矩阵

| 模块 | 能力 |
| --- | --- |
| `bin/probe.mjs` | 确定性仿真（时钟暂停/动画定格/HAR）、多视口 + 冷启动抓拍、SoM 数字角标、Axe WCAG 2.2 AA + APCA $L^c$、遮挡/截断/热区拥挤/阅读顺序/光学对齐、计算美学、渲染管线审计、拇指区分布（`thumbZone` 参考）、150% 缩放/2000 条克隆/离线韧性压测、`--verify` 像素差分 |
| `bin/static-audit.mjs` | 零 AST 依赖：硬契约 vs 视图映射分级、CSS 架构扫描、Svelte 5 语法违规、IME 防护、反作弊（`!important`/`display:none` 异常增长）、**安全（`innerHTML` 未转义插值）**、**拖动替代（`dragAlternative` 参考）** |
| `bin/crawler.mjs` | 无损状态空间漫游：过滤破坏性控件、DOM 骨架指纹去重、逐状态截图、Escape 可逆性、Hash 返回滚动恢复 |
| `bin/gatekeeper.mjs` | 确定性放行裁判：Schema 校验 + 6 项硬阻断 + 4 项软警告，`exit 0/1` |
| `bin/selftest-probe.mjs` | 探针自校准：合成坏页/好页，验证判据检出率与误报率（v5.3） |
| `bin/pwa-audit.mjs` | PWA 更新流程与离线韧性体检：缓存策略、skipWaiting、update 触发、离线白屏（v5.3） |
| `seeds/`、`run-matrix.sh` | 业务状态种子注入与五仓 × 双态矩阵跑批 |
| `.ds-probe/` | 三仓数据安全实证脚本与原始数据（往返/并发/配额，对应前端审查 `datasafety.md`） |
| `SKILL.md` + `references/` | 渐进式评审引擎：4 条红线、功能契约锁、公理库、有界自我修正闭环（最多 3 轮） |
| `schemas/audit-report.schema.json` | 审计中间报告 Schema：每条缺陷强制绑定 SoM/公理/实测证据 |

## 快速开始

```bash
# 1. 安装依赖（纯 JS + Playwright 官方包，无 C++ 原生图像库）
npm install

# 2. 首次使用安装 Chromium（若系统尚未安装）
npx playwright install chromium

# 3. 重构前：保存契约基准与视觉基准
node bin/static-audit.mjs ./my-project --save-baseline
node bin/probe.mjs ./my-project --save-baseline --project-dir ./my-project
```

> 传入本地路径或目录时，`probe.mjs` 会自动启动临时 Node 静态 http 服务（随机端口），不再直接用 `file://`；同时 `serviceWorkers: 'block'` 屏蔽旧 PWA 缓存。

### 六个 CLI

```bash
# 探针：多视口截图 + SoM + Axe/APCA + 美学/管线/光学 + 四象限压测
node bin/probe.mjs <URL|dir> [--out ./.ui-audit] [--timeout 30000]
                   [--executable <chromium>] [--project-dir <path>]
                   [--save-baseline | --verify]

# 静态源码与契约审计
node bin/static-audit.mjs <project-dir> [--out ./.ui-audit] [--save-baseline | --verify]

# 无损状态空间爬虫（独立运行；probe 也会自动调用）
node bin/crawler.mjs <URL|dir> [--out ./.ui-audit] [--max 6] [--executable <chromium>]

# 放行门禁（读取 .ui-audit/after/telemetry.json、static-audit.json、delta.json、audit-report.json）
node bin/gatekeeper.mjs [--dir ./.ui-audit] [--report <path>]

# 探针自校准（9 坏例检出 / 8 好例误报，不达标 exit 1）
node bin/selftest-probe.mjs

# PWA 更新与离线体检（14 项静态 + 4 项运行时）
node bin/pwa-audit.mjs <URL|dir> [--out <path>]
```

### 输出文件（默认 `./.ui-audit/`）

| 文件 | 说明 |
| --- | --- |
| `01-cold-start.png` | `domcontentloaded` 瞬间首帧（抓异步水合空状态闪烁） |
| `02-mobile-390.png` / `-full.png` | 390×844 首屏（动画定格 + 时钟暂停）/ 完整页 |
| `02b-mobile-som.png` | Set-of-Mark 数字角标锚定图（缺陷引用 `[SoM #N]`） |
| `03-narrow-320.png` / `-full.png` | 320×568 极端窄屏 |
| `04-desktop-1440.png` / `-full.png` | 1440×900 桌面端 |
| `05-stress-zoom150.png` | 系统字体 150% 放大压测 |
| `06-stress-overflow.png` | 超长文本 + 无图 + 2000 条克隆压测 |
| `07-stress-empty.png` | 空状态压测 |
| `state-{n}.png` | 状态空间漫游中每个新 UI 状态 |
| `telemetry.json` | 结构化指标（含 `gateMetrics` / `somMap` / `axe` / `apca` / `aesthetics` / `pipeline` / `ergonomics` / `crawl` / `offline`） |
| `static-audit.json` / `contract.json` | 契约 + CSS 架构 + Svelte5 + 反作弊 + 安全（`security.innerHTMLInterpolation`）扫描 |
| `baseline/`、`after/` | `--save-baseline` 与 `--verify` 的快照（含 `network.har`） |
| `delta.json` | 指标前后对比 + `pixelDiffPercent` + `storageKeysIntact` |
| `verify-side-by-side.png` / `verify-diff.png` | 前后并排图 / 像素差异高亮图 |

### 放行门禁指标表（`gatekeeper.mjs`）

**6 项硬阻断（任一失败 → `exit 1`）**

| # | 检查 | 读取字段 |
| --- | --- | --- |
| 1 | 报告符合 `audit-report.schema.json` | `audit-report.json` |
| 2 | 残余 `P0 === 0` 且 `P1 === 0`；telemetry 自动判定均被 finding 或 waiver 覆盖 | `findings[].severity` / `waivers[]` |
| 3 | 硬功能契约零丢失（`missingHooks === 0`） | `static-audit.json` |
| 4 | 全视口零横向溢出 | `gateMetrics.hasHorizontalOverflow` |
| 5 | 零元素物理遮挡 | `gateMetrics.occludedTargets` |
| 6 | 主控热区 ≥44px 且无 JS 运行时报错 | `gateMetrics.smallTouchTargets` / `consoleErrors` |

**4 项软警告（仅提示，不阻断，防止为过考而破坏布局）**

| # | 检查 | 读取字段 |
| --- | --- | --- |
| 1 | 垂直对齐轴 ≤ 10 条 | `gateMetrics.alignmentAxesCount` |
| 2 | 留白率 ≥ 0.32 | `gateMetrics.whitespaceRatio` |
| 3 | 内联文本链接尺寸 | `gateMetrics.inlineLinkSmall` |
| 4 | 实验室 TBT ≤ 150ms | `gateMetrics.tbtMs` |

参考信息（不阻断）：`offlineResilient`、`gestaltProximityRatio`、`cls`、`cheatRisk`、`imeRisky`、`security.innerHTMLInterpolation`、`pixelDiffPercent`、`storageKeysIntact`、`dataState`。

> **Waiver（豁免）**：对有仓库依据的既定取舍（如 AGENTS.md 设计决策、WCAG 已达标但 APCA 更严的提示），在 `audit-report.json` 写 `waivers: [{ axiomId, selector?, reason, evidence }]` 即可放行对应自动判定；横向溢出/遮挡/硬契约/热区/JS 报错等硬阻断不可豁免。

## 完整工作流（AI 驱动闭环）

```text
① 基准      ui-static --save-baseline + ui-probe --save-baseline
② 诊断      输出符合 schemas/audit-report.schema.json 的缺陷报告（绑定 SoM/公理/实测）
③ 重构      按技术栈边界 + design-tokens / inline-svg-kit / archetype-blueprints 执行
④ 验收      ui-static --verify + ui-probe --verify + ui-gate
⑤ 修正      若 ui-gate exit 1 → 按失败项定向修复（最多 3 轮）直到 GATEKEEPER: PASSED
```

要点：
- **先取证后动刀**：没有 `telemetry.json` 不开审；所有数字可检索。
- **契约分级**：硬契约（存储键、IndexedDB/Dexie 库表、Hash 路由、核心业务函数、关键事件类型）丢失即阻断；视图层 `id`/`data-*` 允许推翻重做，但需在报告 `viewMapping` 声明。
- **单文件安全修改**：>400 行的单文件 PWA 严禁整文件覆写，必须分三步局部替换（`<style>` → DOM 骨架 → `<script>` 选择器映射）。
- **反作弊**：禁止用 `display:none` 隐藏控件、堆砌 `!important`、删业务字段。
- **确定性**：`--verify` 时通过时钟暂停 + 动画定格 + HAR 回放消除 VRT 噪音；大幅重构后以并排图 + `delta.json` 为主凭证。
- **探针反模式**：禁止 0/100/300ms 序列帧抓拍、禁止 `setViewportSize` 模拟 iOS 键盘、禁止静态读 `backgroundColor` 算对比度、禁止单卡片 ≤4 字段硬上限。

### v5.0 交互体验审计（2026-12-21）

在原有视觉/性能检查之外，按 Nielsen、Shneiderman、WCAG 2.2、Material Design 3 / Apple HIG 补充交互体验信号（详见 `SKILL.md` 公理 `[I01]–[I08]`）：

- `probe`：`uxAudit`（移动端输入字号 <16px、aria-live 数、skip link、inputmode/autocomplete 覆盖、**`thumbZone` 首屏拇指区可点元素 y 三分段分布**）、`stress.textSpacing`（WCAG 1.4.12 文本间距注入后溢出）；新增自动判定 `I02`（输入字号 <16px，P1）、`I07`（文本间距溢出，P1）。
- `static-audit`：`ux` 字段（`prefersReducedMotion`、`focusVisibleRules`、`focusOutlineSuppress`、`zoomDisabled`、`safeAreaInsets`、`ariaLiveRegions`、`skipLink`、`confirmUndoHints`、**`dragAlternative` 自定义拖拽的键盘/按钮替代线索**）。
- 理论检查报告与缺口清单：`../frontend-opt/evidence/ui-critic-theory-audit-20261221.md`（本工作区）。

### 探针已知口径（五仓试点固化，2026-12-20）

以下判断规则来自 5 个真实仓库的试点，已写入回归测试；遇到相似读数先按本口径判读，再决定是否修目标应用：

| 现象 | 正确判读 | 已固化于 |
|---|---|---|
| `topControlArea` 异常高（如桌面 100%） | 探针只统计**横向顶部 chrome**；`height>50vh` 或 `width≤96px` 的竖条（fixed 侧栏/书脊导航）不计入 | `d049e1f` |
| `dataState.emptyHint=true` 但页面有内容 | 只匹配空状态短语；正文里的「暂无/没有/还没有辣妹…」不算空态 | `e92e05b` + 测试 |
| 日期敏感页面落到空态 | `telemetry.meta.fixedTime` 记录固定时钟，据此解释（如赛程默认范围） | `e92e05b` + 测试 |
| 交互计时点击首个按钮后页面状态被污染 | 主视口点击后重载回初始基态再采集 SoM/APCA/人机工学/数据态 | `e92e05b` + 测试 |
| `hiddenInteractiveRules` 报警 | 只看最右侧目标复合选择器（`button/a/[role]/.btn/.pill/.chip`），`.meta/.filter-toggle/.site-header` 不算 | `e92e05b` + 测试 |
| Svelte 5 项目的 `$:` / `export let` | 纯 legacy 组件合法；仅同一组件混用 runes + legacy 才违规 | `e92e05b` + 测试 |
| `P1 A01` 长任务 | 无头冷启动单次长任务可豁免；code 必须是 **`A01`** 而非 `A01/A05`（A05 是不可豁免 CLS 硬阻断，复合码会永远卡门禁） | `d5ae195` + 测试 |
| `replaceState` 后「滚动未恢复」 | `history.replaceState` 不产生历史条目，不做 `goBack` 滚动恢复测试（`scrollRestored=null`） | `d5ae195` + 测试 |
| `apca.belowThreshold` 与标准表差 11–34% | 探针已按 APCA 0.98G-4g 修正（soft clamp 符号、offset 0.027、纯 2.4 幂律）；`#888 on #fff ≈ Lc 63.1` 为回归锚点 | `fbcdc48` + 测试 |
| `--verify` delta 恒为 0 | 固定端口下 HAR 按同 URL 回放基线 `index.html`/CSS/JS 会覆盖重构后的页面；文档/样式/脚本按 `resourceType` 强制走真实网络（含根路径 `/`），仅数据/字体/图片回放 | `752e1c4` / `a70b852` + 测试 |

**APCA 验收口径**：写「WCAG AA 0 + axe 0 保底；标准 APCA 分级（正文 ≥75 / 12px ≥50）；探针侧 residual 逐条列出」，不要承诺探针归零——12px 徽章/计数的 Lc 天然低于正文阈值，属设计取舍而非缺陷。

### v5.1 口径修复（2026-12-21，接手全修）

| 盲区 | 原误判 | v5.1 处置 |
|---|---|---|
| 二段确认的 Esc | 只按一次 Esc，记账浮层首 Esc 弹确认条被判「关不掉」 | `crawler.mjs` 识别确认态并补按一次，写 `escapeAction='confirm-cancelled'`；`probe` 不再把该态判 N03-State |
| 滚动内容被 fixed chrome 遮挡 | 中心点落在固定底栏即报 P0，即使滚动可达 | `collectDeepGeometry()` 把中心点裁剪到滚动容器可见区；fixed/sticky 覆盖时试 `scrollIntoView` 复测，另记 `scrollRemediableOcclusions` |
| roving tabindex / 网格阅读顺序 | 按 DOM 序比坐标，160/234 处撕裂 | `sampleKeyboardTabOrder()` 用真实连续 Tab 焦点采样；DOM 序结果保留在 `domOrderReadingOrderViolations` 供对照 |
| 长任务单次 50ms 阈值 | 冷启动 51–94ms 噪声误报 A01 | 3 次冷启动取 `p50(max)`，写入 `runtime.longTasks.coldStartSamples` / `p50Max` |
| 非文本对比度 1.4.11 | 无信号 | `nonTextContrast` 采样控件边框 / 内联图标 stroke/fill 对有效背景的 WCAG 对比度（<3:1），仅作信号不阻断 |
| 对齐轴统计 | 横向滚动容器里滚出视口的项也计入左边缘轴 | 5.1.1：`collectAesthetics()` 按祖先滚动/裁剪容器 + 视口裁剪后再统计轴 |

> 4 条回归测试见 `tests/probe-v51.test.mjs`，二段确认测试见 `tests/crawler-escape.test.mjs`。改口径会改变五仓基线，重跑证据见 `frontend-opt/evidence/takeover-20261221/final-*/`。

### v5.2 参考信号（不阻断，2026-12-21 R5-E）

> 版本口径：当前 `package.json` 版本为 **5.3.0**（自 2026-12-22 起包版本与文档口径对齐；v5.3 增加探针自校准 `selftest-probe` 与 PWA 审计 `pwa-audit`，多态取证 `--color-scheme`/`--seed`/`--tag`）。历史口径：5.2.0 自 2026-12-22 起（此前 v5.2 的两条参考信号已随 5.1.1 发布但未 bump），本节与 `SKILL.md` 的「参考信号（v5.2）」现与包版本一致。

补充两条「只加参考、不新增硬阻断」的盲区信号，避免让五仓已通过基线失效：

| 信号 | 位置 | 口径 |
|---|---|---|
| `ux.dragAlternative` | `static-audit.json` → `ux.dragAlternative` | 扫描自定义拖拽来源（`draggable="true"` / `dragstart` 监听 / `pointerdown`+`pointermove` 指针拖拽 / `touchmove` 拖动排序或滑块），并给 `{ count, missingAlternative, samples:[{file,line,kind,hasAlternative}] }`。`hasAlternative` 为**文件级近似**：同文件存在 `aria-keyshortcuts` / `role="slider"` / `<input type=range>` / 上移·下移·置顶按钮文案 / 方向键（Arrow*）处理即视为有替代。 |
| `telemetry.uxAudit.thumbZone` | `probe` 390×844 主视口 | 统计首屏可点元素（`a/button/input/select/[role=button]`）中心 y 的三分段分布 `top 0–25% / middle 25–75% / bottom 75–100%`（边界归 middle），输出各段数量、占比；`top` 占比 >60% 时给 `topHeavy:true` + 一条软提示。 |

> 均为**参考信号，不进入 `gatekeeper` 硬阻断，不影响 `contractIntact`**。回归测试见 `tests/r5e-signals.test.mjs`（4 条），五仓回扫见 `frontend-opt/evidence/audit-round3-20261221/r5e/`。已知局限：`hasAlternative` 按同文件判定，跨文件组件库替代会漏判；`pointerdown+pointermove` 长按手势（移动即取消）可能被计为指针拖拽。

### 安全静态门禁：`innerHTML` 插值转义（v5.1.1）

`static-audit.json` 新增 `security.innerHTMLInterpolation = { count, samples[], baselineCount, increased }`，用于在无 AST、无浏览器的情况下识别「数据进入 HTML 解析路径却未经转义」的写法（XSS 面）。

- **扫描的 sink**：元素 `.innerHTML` / `.outerHTML` 赋值、`insertAdjacentHTML(pos, html)`、`document.write(ln)`、Svelte `{@html expr}`。
- **判定的动态片段**：模板字符串里的 `${expr}`，以及字符串拼接里的 `+ expr +`（非字面量操作数）。**纯静态 HTML 结构**（无 `${}`、无数据拼接）不产生片段 → 不报。
- **白名单（视为安全，不报警）**：纯字面量；`escapeHtml(...)` / `esc(...)` / `escapeAttr(...)` / `escapeAttribute(...)` / `escapeHtmlAttr(...)` / `escapeText(...)` / `sanitizeHTML(...)` / `encodeURIComponent(...)` / `encodeURI(...)` 包裹；顶层三元 `cond ? A : B` 且两分支均安全；顶层 `||`/`??` 各分支均安全；变量经「同文件最近一次赋值」一级回溯后仍安全（用于 `var html = '…' + escapeHtml(x) + '…'; el.innerHTML = html`）。
- **显式不误报**：`.textContent` 赋值、`createElement` + `textContent`、`insertAdjacentText`、`.outerHTML` **读取**（getter）这些非 HTML 解析路径一律不算 sink。
- **典型语境**：`el.innerHTML = templateHtml;`（变量本身可能是先转义再拼接的片段）、`renderXxx()`（返回已转义 HTML 的片段构造函数）。

**豁免写法（要让插件静态判为安全）**：把数据字段包进 `escapeHtml(data)` / `esc(data)` / `escapeAttr(data)` 后再插值；拼装到属性时对值同样转义；或改用 `textContent` / `createElement` 直接写文本节点。片段构造函数（返回 HTML 字符串的 `renderX()`、`cardHtml()`、`metaFieldHtml()` 等）内部必须对参数转义，并把「该函数已转义」的能力留在源码可读范围内（不要拆成运行时拼接的不可追踪字符串）。

**判读口径（`--verify` 类似 `hardcodedColors` 的 `importantIncreased`）**：`--verify` 模式下与 `baseline/static-audit.json` 的 `security.innerHTMLInterpolation.count` 比较，`count` 高于基线即 `increased:true`（新增即报）。该信号**目前仅作参考信息，不阻断 gatekeeper**（避免误报阻塞既有仓交付）；真风险需人工三分类：真未转义（需修）/ 误报（说明为何安全）/ 无法静态判定（待人工）。

> 五仓回扫实测（2026-12-21，证据见 `frontend-opt/evidence/audit-round3-20261221/r4h/`）：命中项均为「已转义片段的构造函数 / 数值计数器 / 内部常量标签 / 先拼接后 `esc()` 的变量 / 压缩产物」，**真实未转义数据风险 = 0**。规则与 4 条回归测试见 `tests/security-innerhtml.test.mjs`。

### 剩余已知盲区（未改，按 waiver 登记）

| 盲区 | 误判来源 | 说明 |
|---|---|---|
| 零过渡（`noTransitionCount`） | `probe.mjs` 把 `0s` 当缺陷 | 部分仓的 verify 宪章要求全站无 transition；应由 `motionPolicy: hard-cut` 声明跳过 A05 |
| 渐变背景文本 | `collectApca()` 遇 `backgroundImage` 直接跳过 | 按最坏相位 alpha 合成后判定，或支持 `data-apca-reviewed` |
| APCA 样本截断 12 条 | `apca.samples.slice(0,12)` | 只影响样本分解，不影响 `belowThreshold` 总数；可提到 50 并加直方图 |

## 作为 Agent Skill 接入主流 AI IDE

### Claude Code

```bash
mkdir -p <your-project>/.claude/skills
cp -r ui-commercial-critic <your-project>/.claude/skills/ui-commercial-critic
```

Claude Code 自动读取 `.claude/skills/ui-commercial-critic/SKILL.md` 的 YAML frontmatter。也可在 `CLAUDE.md` 声明：

```markdown
审查或重构前端页面时，加载 .claude/skills/ui-commercial-critic/SKILL.md，
严格按其四阶段输出协议执行，并先运行 bin/probe.mjs 与 bin/static-audit.mjs 取证。
```

### Cursor

```bash
mkdir -p <your-project>/.cursor/rules
cp ui-commercial-critic/SKILL.md <your-project>/.cursor/rules/ui-commercial-critic.mdc
cp -r ui-commercial-critic/references <your-project>/.cursor/rules/
cp -r ui-commercial-critic/bin <your-project>/.cursor/rules/
cp -r ui-commercial-critic/schemas <your-project>/.cursor/rules/
```

在 `.mdc` 顶部补全规则头：

```yaml
---
description: 审查/重构前端页面时触发商业级 UI 复查
globs: **/*.{html,js,ts,jsx,tsx,svelte,css,vue}
alwaysApply: false
---
```

### Cline / Roo Code

```text
Cline:    <your-project>/.clinerules
Roo Code: <your-project>/.roo/rules/ui-commercial-critic.md
```

工作区规则中引用：

```markdown
当用户要求审查/优化前端 UI 时，读取 ui-commercial-critic/SKILL.md，
按 Step 0~3 协议执行；数据来源必须是 ui-probe 产出的 telemetry.json。
```

## 项目结构

```text
ui-commercial-critic/
├── package.json                      # ESM，六个 CLI：ui-probe / ui-crawl / ui-static / ui-gate / ui-selftest / ui-pwa
├── README.md
├── SKILL.md                          # 自主复查与有界自我修正闭环引擎（绑定 Gatekeeper）
├── schemas/
│   └── audit-report.schema.json      # 审计报告 JSON Schema
├── bin/
│   ├── probe.mjs                     # 确定性探针 + SoM + Axe/APCA + 光学/美学 + 四象限压测 + VRT
│   ├── crawler.mjs                   # 安全 BFS 状态空间漫游器
│   ├── static-audit.mjs              # 静态源码与功能契约审计器
│   ├── gatekeeper.mjs                # 确定性放行裁判（exit 0/1）
│   ├── selftest-probe.mjs            # 探针自校准（坏例检出 / 好例误报）
│   ├── pwa-audit.mjs                 # PWA 更新流程与离线韧性体检
│   └── run-matrix.sh                 # 五仓 × 双态（浅色 / 暗色+种子）批量跑测
├── seeds/                            # 业务状态种子注入脚本（localStorage / IndexedDB / 自定义 JS）
├── .ds-probe/                        # 三仓数据安全实证脚本与原始数据（roundtrip/并发/配额）
└── references/
```

## 设计原则

1. **证据优先**：没有 `telemetry.json` / `static-audit.json` 不开审。
2. **契约至上**：硬契约锁业务逻辑；视图层允许重构但需声明映射。
3. **边界森严**：不引入目标技术栈之外的新依赖或框架。
4. **渐进加载**：按需读取 `references/`，避免上下文过载。
5. **门禁分级**：硬阻断兜底功能与可访问性，软警告不诱发刷分式重构。
6. **人机工学**：≥44px 热区、防拥挤、去粘滞悬停、零 CLS、安全区适配。

## License

MIT
