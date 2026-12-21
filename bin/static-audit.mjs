#!/usr/bin/env node
/**
 * ui-static —— 静态源码与功能契约审计器
 * ------------------------------------------------------------------
 * 零 AST 依赖，用精确词法/结构扫描提取功能契约、CSS 架构违规、
 * Svelte 5 语法违规与反作弊信号。
 *
 * 契约分级（v4.1）：
 *   - 硬契约（丢失即阻断）：localStorage 键名、IndexedDB/Dexie 库表名、
 *     Hash 路由前缀、核心业务函数名、关键事件类型（keydown/submit/hashchange）
 *   - 视图映射（非阻断）：DOM id / data-* / form name —— 允许推翻重做时变更，
 *     但应在 audit-report.json 的 viewMapping 中声明新旧对应
 *
 * 用法： node bin/static-audit.mjs <project-dir> [--save-baseline | --verify] [--out ./.ui-audit]
 */

import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, extname, relative, resolve } from 'node:path';
import process from 'node:process';

const SCAN_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.ts', '.svelte']);
const CSS_EXT = new Set(['.css']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.ui-audit', 'coverage',
  '.next', '.svelte-kit', 'test-results', '.output', '.vercel',
  '.loop', 'vendor', '.pwa-kit', '.workbuddy', '.workbuddy-ai',
  '.box-agent', '.box-agent-scratch', '.screenshots', '.analysis',
]);

const LAYOUT_PROPS = ['all', 'width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'padding'];
const CORE_FN_RE = /^(handle|filter|search|sort|save|load|render|toggle|select|submit|sync|init|apply|update|delete|add|remove|open|close|reset|clear|on[A-Z]|fetch|store|persist)/;

/* ---------------------------- 文件遍历 ---------------------------- */

async function walk(dir, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      await walk(join(dir, e.name), out);
    } else if (e.isFile()) {
      const ext = extname(e.name).toLowerCase();
      if (SCAN_EXT.has(ext) || CSS_EXT.has(ext)) out.push(join(dir, e.name));
    }
  }
  return out;
}

/* ---------------------------- 文本工具 ---------------------------- */

function stripCssComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, ''); }

/** 移除指定 at-rule 块（支持嵌套花括号）。 */
function removeAtRuleBlocks(css, preludeTest) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const at = css.indexOf('@', i);
    if (at === -1) { out += css.slice(i); break; }
    out += css.slice(i, at);
    const brace = css.indexOf('{', at);
    if (brace === -1) { out += css.slice(at); break; }
    const prelude = css.slice(at, brace);
    let depth = 1, j = brace + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const block = css.slice(at, j);
    if (!preludeTest(prelude)) out += block;
    i = j;
  }
  return out;
}

/** 移除 :root { ... } 规则块（用于硬编码色值统计时排除 token 定义）。 */
function removeRootBlocks(css) {
  return css.replace(/:root[^{}]*\{[^{}]*\}/g, '');
}

function uniq(arr) { return Array.from(new Set(arr)); }

/* ---------------------------- 契约提取 ---------------------------- */

function extractContract(texts) {
  const ids = new Set(), dataAttrs = new Set(), formNames = new Set();
  const storageKeys = new Set(), dexieDbs = new Set(), dexieTables = new Set();
  const hashRoutes = new Set(), shortcuts = new Set(), coreFunctions = new Set();
  const eventTypes = {};

  const addAll = (re, text, set, group = 1) => {
    for (const m of text.matchAll(re)) { const v = m[group]; if (v) set.add(v); }
  };

  for (const { text } of texts) {
    // DOM 视图锚点
    addAll(/\bid\s*=\s*["']([^"']+)["']/g, text, ids);
    addAll(/getElementById\(\s*['"`]([^'"`]+)['"`]/g, text, ids);
    addAll(/querySelector\(\s*['"`]#([A-Za-z0-9_-]+)/g, text, ids);
    addAll(/\b(data-[a-zA-Z0-9-]+)/g, text, dataAttrs);
    addAll(/\bname\s*=\s*["']([^"']+)["']/g, text, formNames);

    // 存储键
    addAll(/(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"`]([^'"`]+)['"`]/g, text, storageKeys);
    addAll(/(?:localStorage|sessionStorage)\.key\s*=\s*['"`]([^'"`]+)['"`]/g, text, storageKeys);

    // IndexedDB / Dexie
    addAll(/indexedDB\.open\(\s*['"`]([^'"`]+)['"`]/g, text, dexieDbs);
    addAll(/new\s+Dexie\(\s*['"`]([^'"`]+)['"`]/g, text, dexieDbs);
    addAll(/\.table\(\s*['"`]([^'"`]+)['"`]/g, text, dexieTables);
    for (const storesMatch of text.matchAll(/\.stores\s*\(\s*\{([\s\S]*?)\}\s*\)/g)) {
      for (const line of storesMatch[1].split(',')) {
        const t = line.trim().match(/^['"`]?([A-Za-z0-9_]+)['"`]?\s*:/);
        if (t) dexieTables.add(t[1]);
      }
    }

    // Hash 路由
    addAll(/location\.hash\s*=\s*['"`]([^'"`]*)['"`]/g, text, hashRoutes);
    for (const m of text.matchAll(/#\/[A-Za-z0-9_\-/]*/g)) hashRoutes.add(m[0]);

    // 事件类型统计
    for (const m of text.matchAll(/addEventListener\(\s*['"]([a-z]+)['"]/g)) eventTypes[m[1]] = (eventTypes[m[1]] || 0) + 1;
    for (const m of text.matchAll(/on:([a-z]+)=/g)) eventTypes[m[1]] = (eventTypes[m[1]] || 0) + 1;

    // 快捷键
    addAll(/\.key\s*===?\s*['"]([^'"]+)['"]/g, text, shortcuts);
    addAll(/\bkey\s*===?\s*['"]([^'"]+)['"]/g, text, shortcuts);

    // 核心业务函数
    addAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g, text, coreFunctions);
    for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g)) {
      if (CORE_FN_RE.test(m[1])) coreFunctions.add(m[1]);
    }
    addAll(/addEventListener\(\s*['"][a-z]+['"]\s*,\s*([A-Za-z_$][\w$]*)/g, text, coreFunctions);

    // 过滤非核心函数名
    for (const fn of Array.from(coreFunctions)) {
      if (!CORE_FN_RE.test(fn) && !/^on[A-Z]/.test(fn)) coreFunctions.delete(fn);
    }
  }

  return {
    ids: uniq([...ids]).sort(),
    dataAttrs: uniq([...dataAttrs]).sort(),
    formNames: uniq([...formNames]).sort(),
    storageKeys: uniq([...storageKeys]).sort(),
    indexedDB: uniq([...dexieDbs]).sort(),
    dexieTables: uniq([...dexieTables]).sort(),
    hashRoutes: uniq([...hashRoutes]).sort(),
    eventTypes,
    shortcuts: uniq([...shortcuts]).sort(),
    coreFunctions: uniq([...coreFunctions]).sort(),
  };
}

/* ---------------------------- CSS 扫描 ---------------------------- */

/**
 * 判断一条 CSS 选择器（可含逗号列表）是否真正指向可交互控件。
 * 只看最右侧目标复合选择器，避免 `.filter-toggle` / `.site-header .eyebrow` /
 * `.filter-shell` / `.filter-block > summary::-webkit-details-marker` 这类容器或非交互元素
 * 被误判为「用 display:none 隐藏交互控件」（cs2-schedule / cyber-egg-memo 实测误报）。
 */
function selectorTargetsInteractive(selectorList) {
  return String(selectorList || '').split(',').some((raw) => {
    const sel = raw.trim().toLowerCase().replace(/::[a-z-]+(\([^)]*\))?/g, '');
    if (!sel) return false;
    const parts = sel.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
    const target = parts[parts.length - 1] || '';
    if (!target) return false;
    if (/^(button|input|select|textarea|a)(?![\w-])/.test(target)) return true;
    if (/\[role\s*=/.test(target)) return true;
    if (/\.(btn|button|pill|chip)(?![\w-])/.test(target)) return true;
    return false;
  });
}

function scanCss(cssTexts) {
  const hardcodedSamples = [];
  const transitionSamples = [];
  const hoverSamples = [];
  const zSamples = [];
  let hardcodedColors = 0, nonCompositedTransitions = 0, unsafeHoverRules = 0, zIndexWars = 0, importantCount = 0, hiddenInteractiveRules = 0;

  const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;

  for (const css of cssTexts) {
    const clean = stripCssComments(css);

    // 硬编码色值（排除 :root 定义块）
    const noRoot = removeRootBlocks(clean);
    const colors = noRoot.match(colorRe) || [];
    if (colors.length) {
      hardcodedColors += colors.length;
      if (hardcodedSamples.length < 8) hardcodedSamples.push(colors.slice(0, 4));
    }

    // 非合成层过渡（排除显式 0s / 0ms 无时长过渡）
    for (const re of [/transition\s*:\s*([^;{}]+)/g, /transition-property\s*:\s*([^;{}]+)/g]) {
      let m;
      while ((m = re.exec(clean))) {
        const val = m[1].toLowerCase();
        if (/transition\s*:/.test(m[0]) && /\b0(\.0+)?m?s\b/.test(val) && !/\b0?\.\d+m?s\b|\b[1-9]\d*(\.\d+)?m?s\b/.test(val)) continue;
        const hit = LAYOUT_PROPS.find((p) => new RegExp(`(^|[\\s,])${p}([\\s,]|$)`).test(val));
        if (hit) {
          nonCompositedTransitions++;
          if (transitionSamples.length < 8) transitionSamples.push({ property: hit, snippet: m[0].slice(0, 60) });
        }
      }
    }

    // 未包裹在 @media (hover: hover) 内的 :hover
    const noHoverMedia = removeAtRuleBlocks(clean, (prelude) => /@media/i.test(prelude) && /hover/i.test(prelude));
    const hoverMatches = noHoverMedia.match(/:hover\b/g) || [];
    if (hoverMatches.length) {
      unsafeHoverRules += hoverMatches.length;
      if (hoverSamples.length < 8) {
        const selRe = /([^{}]+):hover[^{]*\{/g;
        let m;
        while ((m = selRe.exec(noHoverMedia)) && hoverSamples.length < 8) hoverSamples.push(m[1].trim().slice(0, 50));
      }
    }

    // z-index 战争
    let m;
    const zRe = /z-index\s*:\s*(-?\d+)/g;
    while ((m = zRe.exec(clean))) {
      const z = parseInt(m[1], 10);
      if (z > 100) { zIndexWars++; if (zSamples.length < 8) zSamples.push(z); }
    }

    // !important 滥用（排除 @media (prefers-reduced-motion: reduce) 无障碍标准覆写）
    const noReducedMotion = removeAtRuleBlocks(clean, (prelude) => /prefers-reduced-motion/i.test(prelude));
    importantCount += (noReducedMotion.match(/!important/g) || []).length;

    // 反作弊：用 display:none 隐藏交互控件（严格词边界，避免误伤 .meta/.area/.media/.cta）
    const hideRe = /([^{}]+)\{[^{}]*display\s*:\s*none[^{}]*\}/g;
    while ((m = hideRe.exec(clean))) {
      if (selectorTargetsInteractive(m[1])) hiddenInteractiveRules++;
    }
  }

  return {
    hardcodedColors: { count: hardcodedColors, samples: hardcodedSamples },
    nonCompositedTransitions: { count: nonCompositedTransitions, samples: transitionSamples },
    unsafeHoverRules: { count: unsafeHoverRules, samples: hoverSamples },
    zIndexWars: { count: zIndexWars, samples: zSamples },
    importantCount,
    hiddenInteractiveRules,
  };
}

/* ---------------------------- Svelte 5 语法检查 ---------------------------- */

function scanSvelte(texts, svelteMajor = 0) {
  const violations = [];
  // Svelte 5 的 legacy 兼容模式是官方合法用法：整个组件都用 $: / export let /
  // createEventDispatcher 而不含任何 rune 时，组件会运行在 legacy 模式（cyber-egg-memo 实测 121 处误报）。
  // 只有「同一组件混用 runes 与 legacy 语法」才构成 Svelte 5 违规；非 Svelte 5 项目维持原判定。
  const svelte5Project = svelteMajor >= 5;
  const RUNE_RE = /\$(?:state|derived|effect|props|bindable|inspect|host)\b/;
  for (const { file, text, ext } of texts) {
    if (ext !== '.svelte') continue;
    const hasRunes = RUNE_RE.test(text);
    if (svelte5Project && !hasRunes) continue; // 纯 legacy 模式组件：合法
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/\bexport\s+let\s+/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-export-let', snippet: line.trim().slice(0, 80) });
      if (/^\s*\$:\s/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-reactive-statement', snippet: line.trim().slice(0, 80) });
      if (/createEventDispatcher/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-createEventDispatcher', snippet: line.trim().slice(0, 80) });
    });
  }
  return violations;
}

/* ---------------------------- 反作弊 / IME ---------------------------- */

function scanAntiCheat(texts, css) {
  let inputListeners = 0, hasCompositionGuard = false;
  for (const { text } of texts) {
    inputListeners += (text.match(/addEventListener\(\s*['"]input['"]/g) || []).length;
    inputListeners += (text.match(/\boninput\s*=/g) || []).length;
    inputListeners += (text.match(/bind:input/g) || []).length;
    if (/isComposing|compositionstart|compositionend/.test(text)) hasCompositionGuard = true;
  }
  return {
    ime: { inputListeners, hasCompositionGuard, risky: inputListeners > 0 && !hasCompositionGuard },
    css: { importantCount: css.importantCount, hiddenInteractiveRules: css.hiddenInteractiveRules },
  };
}

/* ---------------------------- v5.0 交互体验静态信号 ---------------------------- */

function scanUxSignals(cssTexts, texts) {
  const css = cssTexts.join('\n');
  const code = texts.map((t) => t.text || '').join('\n');
  const countCss = (re) => (css.match(re) || []).length;
  const countCode = (re) => (code.match(re) || []).length;
  const hasAnimation = /animation\s*:|@keyframes\b|transition\s*:/.test(css);
  return {
    // WCAG 2.3.3 / 2.2.2：有动画/过渡却无减少动态偏好
    prefersReducedMotion: /prefers-reduced-motion/i.test(css),
    hasAnimation,
    // WCAG 2.4.7：焦点可见（:focus-visible 规则数；裸 outline:none 抑制数）
    focusVisibleRules: countCss(/:focus-visible\b/g),
    focusStyles: countCss(/:focus(?!-visible|-within)\b/g),
    focusOutlineSuppress: countCss(/outline\s*:\s*(?:none|0)(?![\w.])/gi),
    // WCAG 1.4.4：禁止缩放（viewport meta）
    zoomDisabled: /user-scalable\s*=\s*no|maximum-scale\s*=\s*["']?1(?:\.0)?["']?/i.test(code),
    // A04：视口声明 viewport-fit=cover 后是否用了 env(safe-area-inset-*)
    safeAreaInsets: countCss(/env\(\s*safe-area-inset/gi),
    // WCAG 4.1.3 / N01：状态播报区域（aria-live / role=status|alert）
    ariaLiveRegions: countCode(/aria-live\s*=|role\s*=\s*["'](?:status|alert)["']/gi),
    // WCAG 2.4.1：跳过导航 / 直接到主内容（只认 skip-link 语义，不把「跳过」业务文案/注释当信号）
    skipLink: /href\s*=\s*["']#(?:main|content|grid|list|app|root)["']|skip[\s-]?link|skip\s+to\s+(?:main|content)|跳到主(?:要)?内容|跳至正文|跳到[^\s<]{0,8}列表|前往主(?:要)?内容|跳过导航/i.test(code),
    // N05/N03：破坏性操作的确认或撤销线索（弱证据，仅作信号）
    confirmUndoHints: countCode(/\bconfirm\s*\(|beforeunload|\bundo\b|撤销/g),
  };
}

/* ---------------------------- 契约比对 ---------------------------- */

function diffContract(base, cur) {
  const lost = (a = [], b = []) => a.filter((x) => !b.includes(x));
  const missingHard = [];
  for (const k of ['storageKeys', 'indexedDB', 'dexieTables', 'hashRoutes', 'coreFunctions', 'shortcuts']) {
    for (const v of lost(base[k], cur[k])) missingHard.push({ type: k, value: v });
  }
  // 关键事件类型：基线存在且当前归零
  for (const evt of ['keydown', 'submit', 'hashchange']) {
    if ((base.eventTypes && base.eventTypes[evt] > 0) && !(cur.eventTypes && cur.eventTypes[evt] > 0)) {
      missingHard.push({ type: 'eventType', value: evt });
    }
  }
  const missingViewAnchors = [];
  for (const k of ['ids', 'dataAttrs', 'formNames']) {
    for (const v of lost(base[k], cur[k])) missingViewAnchors.push({ type: k, value: v });
  }
  return { missingHooks: missingHard, missingViewAnchors };
}

/* ---------------------------- 主流程 ---------------------------- */

function printHelp() {
  process.stdout.write(`ui-static —— 静态源码与功能契约审计器

用法:
  node bin/static-audit.mjs <project-dir> [options]

选项:
  --save-baseline   保存当前契约与扫描结果为基准（.ui-audit/baseline/static-audit.json）
  --verify          对比基准，输出 missingHooks（硬契约丢失）/ missingViewAnchors
  -o, --out <dir>   输出目录（默认 ./.ui-audit）
  -h, --help        显示本帮助

输出:
  <out>/static-audit.json   契约 + CSS 架构 + Svelte5 + 反作弊扫描
  <out>/contract.json       当前功能契约快照
`);
}

function parseArgs(argv) {
  const o = { dir: null, out: './.ui-audit', saveBaseline: false, verify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--save-baseline') o.saveBaseline = true;
    else if (a === '--verify') o.verify = true;
    else if (a === '-o' || a === '--out') o.out = argv[++i];
    else if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
    else if (!o.dir) o.dir = a;
  }
  return o;
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`[ui-static] 参数错误: ${e.message}\n`); process.exit(1); }
  if (o.help) { printHelp(); return; }
  if (!o.dir) { process.stderr.write('[ui-static] 缺少 <project-dir>，使用 --help 查看用法。\n'); process.exit(1); }

  const projectDir = resolve(o.dir);
  let st;
  try { st = await stat(projectDir); } catch (_) { process.stderr.write(`[ui-static] 目录不存在: ${projectDir}\n`); process.exit(1); }
  if (!st.isDirectory()) { process.stderr.write('[ui-static] 传入路径不是目录\n'); process.exit(1); }

  const files = await walk(projectDir);
  const texts = [];
  const cssTexts = [];
  for (const f of files) {
    const ext = extname(f).toLowerCase();
    let content;
    try { content = await readFile(f, 'utf8'); } catch (_) { continue; }
    if (content.length > 2_000_000) continue;
    if (CSS_EXT.has(ext)) {
      cssTexts.push(content);
    } else {
      texts.push({ file: relative(projectDir, f), text: content, ext });
      // 抽取内联 <style> 块
      if (ext === '.html' || ext === '.htm' || ext === '.svelte') {
        const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
        let m;
        while ((m = styleRe.exec(content))) cssTexts.push(m[1]);
      }
      // 抽取内联 style 属性中的硬编码色（计入 CSS 扫描的简化处理）
      const inlineRe = /style\s*=\s*["']([^"']*)["']/gi;
      let im;
      while ((im = inlineRe.exec(content))) {
        const colors = im[1].match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g);
        if (colors) cssTexts.push(`.__inline__{${im[1]}}`);
      }
    }
  }

  const contract = extractContract(texts);
  const css = scanCss(cssTexts);
  let svelteMajor = 0;
  try {
    const pkg = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'));
    const dep = (pkg.dependencies && pkg.dependencies.svelte) || (pkg.devDependencies && pkg.devDependencies.svelte) || '';
    svelteMajor = parseInt(String(dep).replace(/[^\d.]/g, '').split('.')[0], 10) || 0;
  } catch (_) { /* 无 package.json 时按旧行为 */ }
  const svelteViolations = scanSvelte(texts, svelteMajor);
  const antiCheat = scanAntiCheat(texts, css);
  const ux = scanUxSignals(cssTexts, texts);

  const outDir = resolve(o.out);
  await mkdir(outDir, { recursive: true });

  let missingHooks = [], missingViewAnchors = [], importantIncreased = false, hiddenInteractiveIncreased = false;
  let baselineCss = null;
  let baselineMissing = false;
  if (o.verify) {
    try {
      const baseline = JSON.parse(await readFile(join(outDir, 'baseline', 'static-audit.json'), 'utf8'));
      const diff = diffContract(baseline.contract || {}, contract);
      missingHooks = diff.missingHooks;
      missingViewAnchors = diff.missingViewAnchors;
      baselineCss = baseline.css || null;
      if (baselineCss) {
        importantIncreased = css.importantCount > baselineCss.importantCount;
        hiddenInteractiveIncreased = css.hiddenInteractiveRules > baselineCss.hiddenInteractiveRules;
      }
    } catch (_) {
      baselineMissing = true;
      process.stderr.write(`[ui-static] ⚠ 未找到或无法读取基准文件: ${join(outDir, 'baseline', 'static-audit.json')}\n`);
    }
  }

  const result = {
    generatedAt: new Date().toISOString(),
    projectDir,
    mode: o.verify ? 'verify' : (o.saveBaseline ? 'baseline' : 'scan'),
    filesScanned: files.length,
    baselineMissing,
    contract,
    missingHooks,
    missingViewAnchors,
    contractIntact: !baselineMissing && missingHooks.length === 0,
    css,
    ux,
    svelte: { violations: svelteViolations },
    antiCheat: {
      ...antiCheat,
      importantIncreased,
      hiddenInteractiveIncreased,
      cheatRisk: importantIncreased || hiddenInteractiveIncreased,
    },
  };

  const staticPath = join(outDir, 'static-audit.json');
  await writeFile(staticPath, JSON.stringify(result, null, 2), 'utf8');
  await writeFile(join(outDir, 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  if (o.saveBaseline) {
    await mkdir(join(outDir, 'baseline'), { recursive: true });
    await writeFile(join(outDir, 'baseline', 'static-audit.json'), JSON.stringify(result, null, 2), 'utf8');
    process.stdout.write(`[ui-static] 基准已保存: ${join(outDir, 'baseline', 'static-audit.json')}\n`);
  }

  // 控制台摘要
  const c = result.css;
  process.stdout.write(`
╔══════════════════════════════════════════════════════════╗
║  ui-static 静态审计摘要
╚══════════════════════════════════════════════════════════╝
项目          : ${projectDir}
扫描文件      : ${files.length} 个
硬契约        : storageKeys=${contract.storageKeys.length} indexedDB=${contract.indexedDB.length} tables=${contract.dexieTables.length} hashRoutes=${contract.hashRoutes.length} coreFns=${contract.coreFunctions.length}
视图锚点      : ids=${contract.ids.length} data-*=${contract.dataAttrs.length} formNames=${contract.formNames.length}
CSS 架构      : 硬编码色=${c.hardcodedColors.count} 重排过渡=${c.nonCompositedTransitions.count} 不安全hover=${c.unsafeHoverRules.count} z战争=${c.zIndexWars.count} !important=${c.importantCount}
Svelte 违规   : ${svelteViolations.length} 处
IME 防护      : ${antiCheat.ime.risky ? '⚠ 有 input 监听但缺 isComposing 防护' : '✓ 无风险'}
交互体验信号  : focus-visible=${ux.focusVisibleRules} outline抑制=${ux.focusOutlineSuppress} reduced-motion=${ux.hasAnimation && !ux.prefersReducedMotion ? '⚠ 缺' : (ux.prefersReducedMotion ? '有' : '—')} 缩放受限=${ux.zoomDisabled ? '⚠' : '否'} aria-live=${ux.ariaLiveRegions} skipLink=${ux.skipLink ? '有' : '无'} safe-area=${ux.safeAreaInsets}
${o.verify ? `硬契约丢失    : ${baselineMissing ? '⚠ 缺少 baseline/static-audit.json（未完成契约比对）' : `${missingHooks.length} 项 ${missingHooks.length ? '⚠ ' + JSON.stringify(missingHooks.slice(0, 6)) : '✓'}`}\n视图锚点变化  : ${missingViewAnchors.length} 项（非阻断）` : ''}
反作弊        : ${antiCheat.importantIncreased || antiCheat.hiddenInteractiveIncreased ? '⚠ 检测到 !important / display:none 异常增长' : '✓ 正常'}
[ui-static] 结果: ${staticPath}
`);
  if (baselineMissing) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`[ui-static] 致命错误: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
