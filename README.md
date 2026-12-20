# ui-commercial-critic

> **商业级前端视觉与交互自主复查系统** —— 用确定性证据消灭 AI 的「看图幻觉」，用功能契约锁防止重构改丢业务逻辑。

当前 AI 生成的 Web / 移动端前端普遍带有「极客工具表单 / 学生试验品感（AI Slop）」：首屏被平铺的筛选控件霸占、浏览器原生控件裸露、滥用等宽字体与贯穿全屏的 1px 分割线、强关联信息跨对角线撕裂、缺少加载骨架与空状态兜底、移动端触控热区过小与虚拟键盘遮挡。

更棘手的是：当执行复查的 AI 模型本身前端审美偏弱时，纯文本提示词会导致两个严重问题——**看图/读码幻觉**（盲猜像素热区与色彩对比度）和**审美失控或改丢逻辑**（写出廉价渐变，或推翻旧 DOM 时静默丢失事件监听、路由参数、本地存储逻辑）。

本项目采用**双模混合架构**解决这两个问题：

| 模块 | 作用 | 解决什么 |
| --- | --- | --- |
| `bin/probe.mjs` | Playwright 无头浏览器实证取证 + 内存破坏性压测 | **消除幻觉**：所有像素、性能、控件数字由浏览器客观测量 |
| `SKILL.md` + `references/` | 渐进式加载的评审引擎 + 底层审美与架构锁 | **兜住下限**：弱模型也能做出商业级重构，且不改丢业务代码 |

---

## 快速开始

```bash
# 1. 安装依赖（playwright + @axe-core/playwright）
npm install

# 2. 首次使用需安装 Chromium 浏览器内核（若系统尚未安装）
npx playwright install chromium

# 3. 运行探针对目标页面取证
node bin/probe.mjs http://localhost:4173/#/live
# 也支持本地文件
node bin/probe.mjs file:///path/to/index.html
```

运行后默认在 `./.ui-audit/` 生成 **10 张截图 + 1 份结构化数据**（v2.0 新增 SoM 角标图）：

| 文件 | 说明 |
| --- | --- |
| `01-cold-start.png` | `domcontentloaded` 瞬间首帧，专抓 Svelte 5 + Dexie / IndexedDB 异步水合的冷启动空状态闪烁 |
| `02-mobile-390.png` / `-full.png` | 390×844 主流移动端（DPR=2）首屏 / 完整页 |
| `02b-mobile-som.png` | **Set-of-Mark 数字角标锚定图**：可交互元素带 `[1][2][3]` 徽章，缺陷引用 `[SoM #N]` |
| `03-narrow-320.png` / `-full.png` | 320×568 极端窄屏首屏 / 完整页 |
| `04-desktop-1440.png` / `-full.png` | 1440×900 桌面端首屏 / 完整页 |
| `05-stress-overflow-fallback.png` | 内存注入 45 字超长中英混合标题 + 失效图片，验证截断与无图降级 |
| `06-stress-empty.png` | 内存清空主列表，验证空状态兜底 |
| `telemetry.json` | **Agent 唯一可信数据源**：CLS/Long Tasks/TBT/交互帧延迟、触控热区、横向溢出、顶部控制区占比、原生控件、字号梯度、安全区/键盘/手势、alpha 合成对比度、SoM 角标映射、Axe WCAG 2.2 AA 违规、APCA $L^c$、物理遮挡、文本硬裁剪、对齐熵、压测结果、自动红线判定 |

控制台会打印精简摘要，例如：

```
CLS         : 0  ✓ 正常
触控热区    : 9/9 不达标(<44px)
横向溢出    : ✓ 无
顶部控制区  : 9.5% 视口
原生控件    : select=2 checkbox=0
── 自动判定 ──
  [P1] H01 9 个触控热区 <44×44px
  [P1] A04 viewport 未声明 viewport-fit=cover
```

### 命令行选项

```
用法: node bin/probe.mjs <URL> [options]

  -o, --out <dir>          输出目录（默认 ./.ui-audit）
  -t, --timeout <ms>       导航超时（默认 30000）
  -e, --executable <path>  自定义 Chromium 可执行文件
  --save-baseline          重构前保存基准到 .ui-audit/baseline/
  --verify                 重构后验收：生成 delta.json + verify-comparison.png
  -h, --help               帮助
  -v, --version            版本
```

**v2.0 验收闭环**：

```bash
# 重构前：保存基准
node bin/probe.mjs <URL> --save-baseline

# ……AI 按 SKILL.md 完成重构……

# 重构后：确定性验收（输出 delta.json 与左右对比图）
node bin/probe.mjs <URL> --verify
```

> 所有测量均为**只读观测**；压测仅在浏览器内存中临时注入异常态并立即还原，**绝不修改任何项目源码**。

---

## 作为 Agent Skill 接入主流 AI IDE

本仓库的 `SKILL.md` 遵循渐进式加载规范，可直接挂载到主流编程 Agent。接入后，Agent 会在审查前端页面时自动加载评审引擎。

### Claude Code

将本仓库作为 skill 复制到项目的 `.claude/skills/` 目录：

```bash
mkdir -p <your-project>/.claude/skills
cp -r ui-commercial-critic <your-project>/.claude/skills/ui-commercial-critic
```

Claude Code 会自动读取 `.claude/skills/ui-commercial-critic/SKILL.md` 的 YAML frontmatter（`name` + `description`）识别触发条件。也可在 `CLAUDE.md` 中显式声明：

```markdown
审查或重构前端页面时，加载 .claude/skills/ui-commercial-critic/SKILL.md，
严格按其四阶段输出协议执行，并先运行 bin/probe.mjs 取证。
```

### Cursor

复制技能文件到 `.cursor/rules/`：

```bash
mkdir -p <your-project>/.cursor/rules
cp ui-commercial-critic/SKILL.md <your-project>/.cursor/rules/ui-commercial-critic.mdc
cp -r ui-commercial-critic/references <your-project>/.cursor/rules/
cp -r ui-commercial-critic/bin <your-project>/.cursor/rules/
```

在 `.mdc` 文件顶部补全 Cursor 规则头：

```yaml
---
description: 审查/重构前端页面时触发商业级 UI 复查
globs: **/*.{html,js,ts,jsx,tsx,svelte,css,vue}
alwaysApply: false
---
```

### Cline / Roo Code

两者均支持项目级自定义指令文件。将 SKILL.md 内容放入：

```
Cline:     <your-project>/.clinerules
Roo Code:  <your-project>/.roo/rules/ui-commercial-critic.md
```

或直接在工作区规则中引用：

```markdown
当用户要求审查/优化前端 UI 时，读取 ui-commercial-critic/SKILL.md，
按 Step 0~3 协议执行；数据来源必须是 ui-probe 产出的 telemetry.json。
```

---

## 完整工作流示例

接入后，用一句话驱动 AI 完成闭环：

```
请审查当前项目的首页，消除「AI Slop」感并做商业级重构。
严格按 ui-commercial-critic 的四阶段协议执行。
```

AI 会按以下闭环执行：

### ① 抓取取证

```bash
node bin/probe.mjs http://localhost:4173/#/live
```

生成 6 类截图 + `telemetry.json`。AI 读取遥测数据，**不凭截图编造任何数字**。

### ② 公理审计

按 `SKILL.md` Step 2，每条缺陷挂靠编号：

```
[P0] [实证确认] [N01] 冷启动出现空状态闪烁
- 客观证据：01-cold-start.png 对比 02-mobile-390.png，telemetry.runtime.cls=0.08
- 机制归因：liveQuery 初始值 undefined 被误判为 []
- 商业级重构方案：按 stack-guardrails 章节 3.3 严格区分 undefined 与 []，先渲染骨架
```

缺陷严格按 P0 > P1 > P2 排序，公理库覆盖尼尔森十大原则 `[N01]~[N10]`、格式塔 `[G01]~[G04]`、人机工学与运行时架构 `[H01]~[H04]` / `[A01]~[A05]`。

### ③ 契约锁定重构

- **Step 0**：扫描源码输出【核心逻辑锚点清单】（事件监听、筛选函数、Hash 参数、持久化 Key、快捷键）。
- 根据 4 条红线判定执行 `[架构级推翻重做]` 或 `[局部外科精修]`。
- 重构时按技术栈边界加载 `references/stack-guardrails.md`，样式从 `design-tokens.md` 复制，图标从 `inline-svg-kit.md` 复制（严禁手绘 SVG）。
- **契约核对表**确认零遗漏后才交付。

### ④ 二次抓取验收

修改代码后**再次运行**探针，输出前后对比表：

| 指标 | 重构前 | 重构后 | 目标 |
| --- | --- | --- | --- |
| CLS | 0.08 | 0.01 | < 0.05 |
| 触控热区不达标 | 9 | 0 | 0 |
| 横向溢出 | 有 | 无 | 无 |
| 顶部控制区占比 | 38% | 18% | < 30% |
| 原生控件残留 | 2 | 0 | 0 |

未达标项继续迭代，直至全部通过。

---

## 项目结构

```text
ui-commercial-critic/
├── package.json                  # ESM 包配置，playwright + @axe-core/playwright + ui-probe CLI
├── README.md                     # 本文件
├── SKILL.md                      # 核心自主复查与架构级重构引擎（渐进式加载）
├── bin/
│   └── probe.mjs                 # 无头浏览器取证 + 运行时监测 + 内存压测 CLI
└── references/
    ├── design-tokens.md          # 商业级光影海拔 / 防眩光色阶 / 8pt 网格 / 排印微工艺
    ├── inline-svg-kit.md         # 33 个标准 24×24 线性内联 SVG 图标（防手绘畸形）
    ├── stack-guardrails.md       # 三大技术栈架构规范 + 功能契约锁检查清单
    └── project-profiles.md       # 5 个目标项目的栈专属复查档案 + 探针反模式清单
```

## 设计原则

1. **证据优先**：没有 `telemetry.json` 不开审，所有数字可检索。
2. **契约至上**：先锁业务逻辑，再动 DOM；重构不丢一个监听器。
3. **边界森严**：不引入目标技术栈之外的新依赖或框架。
4. **渐进加载**：按需读取 `references/`，避免上下文过载。
5. **人机工学**：≥44px 热区、去原生控件、零 CLS、防粘滞悬停、安全区适配。

## License

MIT
