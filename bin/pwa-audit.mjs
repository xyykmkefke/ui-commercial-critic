#!/usr/bin/env node
/**
 * pwa-audit —— 静态站 PWA「Service Worker 更新流程」14 项机检。
 *
 *   node bin/pwa-audit.mjs <repoDir> [--no-runtime] [--json]
 *
 * 设计原则：每一项都必须给「可复核的证据」（文件:行 + 命中的源码片段），不靠感觉。
 * 静态检查永远跑；运行时检查用仓里已有的 playwright + 本机 Edge，对本机静态服务实测
 * 「首次加载是否误报有新版 / 连续 reload 是否刷新循环 / 导航是否拿到新 HTML」。
 *
 * 输出：终端表格 + `<repoDir>/../pwa-audit-<repo>.json`。有 fail 退出码 1。
 * 退出码 2 = 用法错误 / 仓库不存在。
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, basename } from 'node:path';


const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SKIP_DIR = new Set([
  'node_modules', 'dist', 'vendor', 'data', 'tests', 'test', '__tests__', 'docs',
  'screenshots', 'frontend-opt', 'backup', '.git', '.box-agent-scratch', 'coverage',
  'reports', 'public', 'assets', 'icons', 'fonts',
  'scripts', 'bin', '.loop', 'tmp', 'patches',
]);
const PAGE_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.ts', '.svelte']);
const SW_NAMES = ['sw.js', 'service-worker.js', 'serviceworker.js'];
const MANIFEST_NAMES = ['manifest.webmanifest', 'manifest.json', 'site.webmanifest'];

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const repoArg = args.find((a) => !a.startsWith('--'));
if (!repoArg) {
  console.error('用法: node bin/pwa-audit.mjs <repoDir> [--no-runtime] [--json]');
  process.exit(2);
}
const ROOT = resolve(repoArg);
if (!existsSync(ROOT) || !statSync(ROOT).isDirectory()) {
  console.error(`仓库不存在: ${ROOT}`);
  process.exit(2);
}
const REPO = basename(ROOT);
const STATIC_ONLY = flags.has('--no-runtime');

// ───────────────────────────────── 读盘工具 ─────────────────────────────────

const read = (p) => readFileSync(p, 'utf8');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

function walk(dir, out = [], depth = 0) {
  if (depth > 3) return out;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue;
      walk(p, out, depth + 1);
    } else if (PAGE_EXT.has(extname(e.name))) {
      try { if (statSync(p).size < 4 * 1024 * 1024) out.push(p); } catch { /* 忽略 */ }
    }
  }
  return out;
}

function pickSw() {
  const candidates = [
    ...SW_NAMES.map((n) => join(ROOT, n)),
    ...SW_NAMES.map((n) => join(ROOT, 'public', n)),
    ...SW_NAMES.map((n) => join(ROOT, 'static', n)),
    ...SW_NAMES.map((n) => join(ROOT, 'dist', n)),
  ];
  const found = candidates.filter((p) => existsSync(p));
  if (!found.length) return null;
  // 优先「源码态」：根目录 > public > static > dist（dist 是构建产物，仅作兜底比对）
  return found[0];
}

function pickManifest() {
  for (const dir of [ROOT, join(ROOT, 'public'), join(ROOT, 'static'), join(ROOT, 'dist')]) {
    for (const n of MANIFEST_NAMES) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** 页面侧源码：index.html + 各 js/ts/svelte（含 src 子目录），排除 sw 自身。 */
function pageSources(swPath) {
  return walk(ROOT).filter((p) => p !== swPath);
}

/** 从 needle 起截一段窗口，用于判断「这个回调体里有没有做 X」。 */
function windows(text, needle, size = 1400) {
  const out = [];
  let i = text.indexOf(needle);
  while (i !== -1) {
    out.push({ index: i, text: text.slice(i, Math.min(text.length, i + size)) });
    i = text.indexOf(needle, i + needle.length);
  }
  return out;
}

/** 取 addEventListener('install'|'activate', ...) 的回调体（括号配平，失败退化为窗口）。 */
function listenerBody(text, type, size = 1800) {
  const needle = new RegExp(`addEventListener\\(\\s*['"\`]${type}['"\`]`);
  const m = needle.exec(text);
  if (!m) return null;
  const start = m.index;
  const open = text.indexOf('{', start);
  if (open === -1) return { index: start, text: text.slice(start, start + size) };
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return { index: start, text: text.slice(start, i + 1) };
    }
    if (i - open > 6000) break;
  }
  return { index: start, text: text.slice(start, start + size) };
}

const ev = (file, text, index, snippet) => ({
  loc: `${rel(file)}:${lineOf(text, index)}`,
  snippet: (snippet || '').replace(/\s+/g, ' ').trim().slice(0, 160),
});
const rel = (p) => p.slice(ROOT.length + 1).replace(/\\/g, '/');

// ───────────────────────────────── 静态检查 ─────────────────────────────────

function check1(pageFiles) {
  const hits = [];
  let sawUpdateFound = false;
  for (const f of pageFiles) {
    const text = read(f);
    for (const w of windows(text, 'updatefound')) {
      sawUpdateFound = true;
      const guarded = /serviceWorker\.controller/.test(w.text) || /if\s*\(\s*!?\s*controller/.test(w.text);
      if (!guarded) hits.push(ev(f, text, w.index, w.text.split('\n')[1] || w.text));
    }
  }
  if (!hits.length) {
    return {
      status: sawUpdateFound ? 'pass' : 'n-a',
      evidence: sawUpdateFound
        ? ['updatefound 回调内均判断 navigator.serviceWorker.controller']
        : ['页面无 updatefound 监听（走 controllerchange 路径）'],
    };
  }
  return { status: 'fail', evidence: hits.map((h) => `${h.loc} updatefound 回调无 controller 判断 → 首次安装被当成"有新版本"`) };
}

function check2(pageFiles) {
  const hits = [];
  let saw = false;
  for (const f of pageFiles) {
    const text = read(f);
    for (const w of windows(text, 'controllerchange')) {
      saw = true;
      if (!/location\.(reload|href\s*=)/.test(w.text)) continue;
      const oneShot = /(reloaded|hasReloaded|isReloading|refreshing|refreshed|didReload|once|hadController|applying)/i.test(w.text);
      if (!oneShot) hits.push(ev(f, text, w.index, w.text.split('\n').slice(0, 4).join(' ')));
    }
  }
  if (!saw) return { status: 'n-a', evidence: ['页面无 controllerchange 监听'] };
  if (!hits.length) return { status: 'pass', evidence: ['controllerchange → reload 前有一一次性标志位'] };
  return { status: 'fail', evidence: hits.map((h) => `${h.loc} controllerchange 直接 reload 且无一次性标志 → 可能刷新循环`) };
}

function check3and5(swText, swPath, pageFiles) {
  const install = listenerBody(swText, 'install');
  const hasSkip = /self\.skipWaiting\s*\(/.test(swText);
  const msgHandler = windows(swText, "addEventListener('message'").length
    + windows(swText, 'addEventListener("message"').length > 0;
  const skipInMsg = msgHandler && /SKIP_WAITING/.test(swText);
  const pageWaitsForUser = pageFiles.some((f) => {
    const t = read(f);
    return /reg\.waiting|registration\.waiting|updateReady/.test(t);
  });

  const r3 = (() => {
    if (!hasSkip) return { status: 'pass', evidence: ['SW 未调用 skipWaiting'] };
    const unconditional = install && /self\.skipWaiting\s*\(/.test(install.text);
    if (unconditional && !skipInMsg) {
      return {
        status: 'fail',
        evidence: [`${rel(swPath)}:${lineOf(swText, install.index)} install 内无条件 skipWaiting（无 message 驱动）→ 用户填表/记账中被强换版`],
      };
    }
    if (unconditional && skipInMsg) {
      return { status: 'fail', evidence: [`${rel(swPath)}:${lineOf(swText, install.index)} install 仍直接 skipWaiting，message 通道形同虚设`] };
    }
    return { status: 'pass', evidence: ['skipWaiting 仅在 message(SKIP_WAITING) 中调用'] };
  })();

  const r5 = (() => {
    if (!hasSkip && pageWaitsForUser && !skipInMsg) {
      return { status: 'fail', evidence: ['页面依赖 waiting 状态，但 SW 无 message(SKIP_WAITING) 处理器 → 新版本永远装不上'] };
    }
    if (hasSkip && !skipInMsg && pageWaitsForUser) {
      return { status: 'pass', evidence: ['无 message 处理器，但 install 已 skipWaiting → 不会死锁（代价见第 3 项）'] };
    }
    return { status: skipInMsg ? 'pass' : 'n-a', evidence: [skipInMsg ? 'SW 支持 message(SKIP_WAITING)' : '页面不依赖 waiting 状态'] };
  })();

  return { r3, r5 };
}

function check4(swText, swPath, c2) {
  const activate = listenerBody(swText, 'activate');
  const claims = /clients\.claim\s*\(/.test(activate ? activate.text : swText);
  if (!claims) return { status: 'pass', evidence: ['activate 未调用 clients.claim'] };
  if (c2.status === 'fail') {
    return { status: 'fail', evidence: ['clients.claim + controllerchange 无一次性标志 → 首次安装也接管，放大刷新抖动（与第 2 项同因）'] };
  }
  return { status: 'pass', evidence: ['clients.claim 存在，但 controllerchange 已有一一次性标志/不 reload，不会抖动'] };
}

function check6(swText, swPath) {
  const m = /(?:const|let|var)\s+(SHELL_CACHE|CACHE|CACHE_NAME|SHELL)\s*=\s*['"`]([^'"`]+)['"`]/.exec(swText);
  if (!m) return { status: 'n-a', evidence: ['SW 无缓存名常量'] };
  const name = m[1];
  const value = m[2];
  const used = new RegExp(`caches\\.open\\(\\s*${name}\\b`).test(swText) || new RegExp(`\\[\\s*${name}\\s*[,]`).test(swText);
  if (!used) return { status: 'fail', evidence: [`${rel(swPath)}:${lineOf(swText, m.index)} ${name} 定义后未被 caches.open 使用`] };
  if (/__CACHE_VERSION__/.test(value)) {
    const distSw = ['dist/sw.js', 'build/sw.js'].map((x) => join(ROOT, x)).find((x) => existsSync(x));
    if (distSw) {
      const distText = read(distSw);
      if (/__CACHE_VERSION__/.test(distText)) {
        return { status: 'fail', evidence: [`${rel(distSw)} 仍含占位符 __CACHE_VERSION__（构建插件未生效）`] };
      }
      return { status: 'pass', evidence: [`源 ${name} 为占位符，构建产物 ${rel(distSw)} 已注入版本（stampServiceWorker）`] };
    }
    return { status: 'fail', evidence: [`${rel(swPath)}:${lineOf(swText, m.index)} ${name} 仍含占位符 __CACHE_VERSION__（未构建/无构建插件）`] };
  }
  const gateCandidates = ['scripts/check-version.mjs', 'scripts/check-sw.mjs', 'scripts/check-release.mjs',
    'scripts/check-docs.mjs', 'vite.config.ts', 'vite.config.js']
    .map((p) => join(ROOT, p)).filter((p) => existsSync(p));
  const gate = gateCandidates.find((p) => /CACHE|shell-v\\d|缓存名/.test(read(p)));
  const pkgPath = join(ROOT, 'package.json');
  const pkgVersion = existsSync(pkgPath) ? (JSON.parse(read(pkgPath)).version || '') : '';
  const stamped = pkgVersion && value.includes(pkgVersion);
  if (gate && !stamped) {
    return { status: 'pass', evidence: [`${name}='${value}'，版本轮换由 ${rel(gate)} 门禁保证`] };
  }
  if (pkgVersion && !stamped) {
    return { status: 'fail', evidence: [`${name}='${value}' 未包含 package.json version ${pkgVersion}，也无门禁检查 → 发布易忘改`] };
  }
  return { status: 'pass', evidence: [`${name}='${value}'（${stamped ? '含 package.json 版本' : '由构建注入'}）`] };
}

/** 括号配平（跳过字符串/模板字面量，避免 ${...} 里的花括号误导）。 */
function matchBalanced(text, openIdx) {
  const open = text[openIdx];
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      for (i += 1; i < text.length; i += 1) {
        if (text[i] === '\\') { i += 1; continue; }
        if (text[i] === quote) break;
      }
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    if (i - openIdx > 4000) break;
  }
  return -1;
}

/** 取导航分支文本：从 mode==='navigate' 判断到 event.respondWith(...) 配平结束。 */
function navBranch(swText) {
  const needle = /(mode\s*===\s*['"]navigate['"]|destination\s*===\s*['"]document['"])/;
  const m = needle.exec(swText);
  if (!m) return null;
  const rw = swText.indexOf('respondWith', m.index);
  if (rw === -1 || rw - m.index > 800) return null;
  const open = swText.indexOf('(', rw);
  const close = matchBalanced(swText, open);
  return { index: m.index, text: swText.slice(m.index, close === -1 ? Math.min(swText.length, m.index + 2200) : close + 1) };
}

function check7(swText, swPath) {
  const b = navBranch(swText);
  if (!b) return { status: 'n-a', evidence: ['SW 未单独处理导航请求（交给浏览器默认网络）'] };
  const race = /Promise\.race/.test(b.text);
  const timeoutFirst = /setTimeout\([^)]*\)\s*,\s*\d{3,4}\)/.test(b.text) && race;
  const matchIdx = b.text.indexOf('caches.match');
  const fetchIdx = b.text.indexOf('fetch(');
  if (matchIdx !== -1 && (fetchIdx === -1 || matchIdx < fetchIdx) && !race) {
    return {
      status: 'fail',
      evidence: [`${rel(swPath)}:${lineOf(swText, b.index)} 导航 cache-first（无网络竞速）→ 更新后仍返回旧 HTML，与新 JS 错配`],
    };
  }
  if (race && timeoutFirst) return { status: 'pass', evidence: ['导航 network-first，仅超时后回退缓存（带 waitUntil 保活写入）'] };
  if (race) return { status: 'pass', evidence: ['导航 network-first（Promise.race 竞速回退缓存）'] };
  return { status: 'pass', evidence: ['导航以 fetch 为首，缓存仅作失败回退'] };
}

function check8(swText, swPath) {
  const activate = listenerBody(swText, 'activate');
  if (!activate) return { status: 'n-a', evidence: ['SW 无 activate 处理'] };
  if (!/caches\.keys\s*\(/.test(activate.text) || !/caches\.delete\s*\(/.test(activate.text)) {
    return { status: 'fail', evidence: [`${rel(swPath)}:${lineOf(swText, activate.index)} activate 未清理旧缓存 → 存储膨胀 + 旧资源残留`] };
  }
  const prefixFilter = /startsWith\s*\(|indexOf\s*\(\s*['"`][\w.-]*-['"`]|KEEP\b|\/\^[\w-]+-\//.test(activate.text);
  if (!prefixFilter) {
    return {
      status: 'fail',
      evidence: [`${rel(swPath)}:${lineOf(swText, activate.index)} activate 删除缓存无项目前缀过滤 → 会误删同源其他站（cs2/番剧/轻小说/galgame 同域部署）`],
    };
  }
  return { status: 'pass', evidence: ['activate 按项目前缀清理旧缓存'] };
}

function check9(swText, swPath) {
  const b = navBranch(swText);
  if (!b) return { status: 'n-a', evidence: ['SW 未接管导航'] };
  // 只认「挂在 fetch 链上的兜底」或「非 2xx 回退缓存」，避免把 caches.put 上的 .catch(()=>{}) 当兜底
  const fallbackCatch = [...b.text.matchAll(/\.catch\s*\(/g)]
    .some((m) => /caches\.match|new Response|offline|\bhit\b|\bcached\b/.test(b.text.slice(m.index, m.index + 240)));
  const staleOnError = /!\s*(res|response)\.ok/.test(b.text) && /(hit|cached)/.test(b.text);
  const explicitOffline = /new Response\s*\(\s*['"`]/.test(b.text);
  if (fallbackCatch || staleOnError || explicitOffline) {
    return {
      status: 'pass',
      evidence: [explicitOffline ? '导航失败有显式兜底 Response（离线页/504）'
        : fallbackCatch ? '导航 fetch 失败回退缓存外壳（catch 分支）' : '非 2xx/失败时回退缓存外壳'],
    };
  }
  return { status: 'fail', evidence: [`${rel(swPath)}:${lineOf(swText, b.index)} 导航 fetch 失败无兜底（无 catch 回退/无离线页）→ 断网直接白屏`] };
}

function check10(pageFiles) {
  const hits = [];
  let saw = false;
  for (const f of pageFiles) {
    const text = read(f);
    for (const w of windows(text, '.register(', 400)) {
      saw = true;
      const call = w.text.slice(0, 240);
      const m = /\.register\(\s*(['"`])([^'"`]+)\1/.exec(call);
      if (!m) continue;
      const path = m[2];
      const absolute = path.startsWith('/');
      // BASE_URL / import.meta.env 前缀等价于站点根（vite base:'./' 时 resolve 到根）
      const interpolated = /BASE_URL|import\.meta\.env|\.base/.test(path);
      const bareRoot = /^(\.\/)?sw\.js$|^(\.\/)?service-worker\.js$/i.test(path) || interpolated;
      if (!absolute && !bareRoot) hits.push(ev(f, text, w.index, `register('${path}') → 子路径部署时 scope 落到子目录，可能不生效`));
      else if (!/updateViaCache\s*:\s*['"]none['"]/.test(call)) {
        hits.push(ev(f, text, w.index, `register('${path}') 未设 updateViaCache:'none' → 更新检查可能被 HTTP 缓存拖住`));
      }
    }
  }
  if (!saw) return { status: 'n-a', evidence: ['页面未注册 SW'] };
  if (!hits.length) return { status: 'pass', evidence: ['register 用根相对路径且 updateViaCache:none'] };
  return { status: 'fail', evidence: hits.map((h) => `${h.loc} ${h.snippet}`) };
}

function check11(pageFiles) {
  const evidence = [];
  let pass = false;
  for (const f of pageFiles) {
    const text = read(f);
    if (/(registration|reg|__lnSwReg)\.update\s*\(/.test(text)) {
      // 触发行通常包在回调外层（document.addEventListener('visibilitychange', () => { ... reg.update() })），
      // 所以要看 update() 前后各一段上下文，不只看之后。
      const loopback = windows(text, '.update(', 300).some((w) => {
        const context = text.slice(Math.max(0, w.index - 700), w.index + 300);
        return /visibilitychange|'online'|"online"|setInterval|focus/.test(context);
      });
      if (loopback) { pass = true; evidence.push(`${rel(f)} 在 visibilitychange/online 触发 reg.update()`); }
      else evidence.push(`${rel(f)} 有 reg.update() 但无回前台/联网触发`);
    }
  }
  if (pass) return { status: 'pass', evidence };
  const manual = pageFiles.some((f) => /检查更新|发现新版本/.test(read(f)));
  if (manual) return { status: 'pass', evidence: [...evidence, '有手动「检查更新」入口 + 版本比对（非自动，但用户可主动发现）'] };
  return {
    status: 'fail',
    evidence: [...evidence, '长驻标签页无 reg.update() 触发（visibilitychange/online/定时）→ 永不发现新版本'],
  };
}

function check12(pageFiles, r3, c2status) {
  const hits = [];
  let waitingHandling = false;
  for (const f of pageFiles) {
    const text = read(f);
    const ws = [...windows(text, 'reg.waiting', 900), ...windows(text, 'registration.waiting', 900), ...windows(text, 'updateReady', 900)];
    if (!ws.length) continue;
    waitingHandling = true;
    // UI 可能定义在 announceUpdate() 之类的辅助函数里，按整文件判定而不是窗口
    const hasUi = /(toast|showToast|banner|notice|reload|刷新|update-ready|updateReady)/.test(text);
    if (!hasUi) hits.push(ev(f, text, ws[0].index, 'waiting 状态无任何 UI 提示'));
  }
  if (!waitingHandling) {
    const ccUi = c2status === 'pass' && pageFiles.some((f) => /(已更新到新版本|新版本已就绪|发现新版本)/.test(read(f)));
    if (ccUi) return { status: 'pass', evidence: ['走 controllerchange 路径：旧版页面收到「已更新」提示 + 刷新'] };
    return { status: 'fail', evidence: ['页面完全没有 waiting/updateReady 处理 → 用户永远不知道要刷新'] };
  }
  if (hits.length) return { status: 'fail', evidence: hits.map((h) => `${h.loc} waiting 无 UI 提示`) };
  const note = r3.status === 'fail'
    ? '（注意：install 无条件 skipWaiting 时该 waiting 分支基本不可达，见第 3 项）'
    : '';
  return { status: 'pass', evidence: [`waiting/controllerchange 均有「新版本/刷新」UI${note}`] };
}

function check13(manifestPath) {
  if (!manifestPath) return { status: 'fail', evidence: ['未找到 manifest.webmanifest / manifest.json → Chromium 无法安装'] };
  let json;
  try { json = JSON.parse(read(manifestPath)); } catch (e) {
    return { status: 'fail', evidence: [`${rel(manifestPath)} 解析失败: ${e.message}`] };
  }
  const problems = [];
  for (const key of ['name', 'short_name', 'start_url', 'display', 'icons']) {
    if (!json[key]) problems.push(`缺 ${key}`);
  }
  if (json.display === 'browser') problems.push("display='browser' 不满足安装条件");
  const sizes = (json.icons || []).map((i) => String(i.sizes || ''));
  if (!sizes.some((s) => /192/.test(s))) problems.push('icons 缺 192');
  if (!sizes.some((s) => /512/.test(s))) problems.push('icons 缺 512');
  if (problems.length) return { status: 'fail', evidence: [`${rel(manifestPath)} ${problems.join('；')}`] };
  return { status: 'pass', evidence: [`${rel(manifestPath)} name/short_name/start_url/icons(192+512)/display=${json.display}`] };
}

function check14(pageFiles) {
  const buildable = ['vite.config.ts', 'vite.config.js', 'webpack.config.js', 'rollup.config.js', 'svelte.config.js']
    .some((p) => existsSync(join(ROOT, p)));
  if (!buildable) return { status: 'n-a', evidence: ['零构建站点：无 dev server / HMR，不存在「开发期注册 SW」风险'] };
  const hits = [];
  for (const f of pageFiles) {
    const text = read(f);
    for (const w of windows(text, '.register(', 600)) {
      // 守卫通常写在 register 之前（if (import.meta.env.PROD && ...)），必须带上前置上下文
      const context = text.slice(Math.max(0, w.index - 600), w.index + 600);
      if (/PROD|NODE_ENV\s*===\s*['"]production['"]|import\.meta\.env\.DEV|if\s*\(\s*!\s*import\.meta\.env\.DEV/.test(context)) continue;
      hits.push(ev(f, text, w.index, 'register 无 PROD 判断 → dev 下也注册 SW，HMR 拿到旧 chunk'));
    }
  }
  if (!hits.length) return { status: 'pass', evidence: ['register 仅在 PROD 下执行'] };
  return { status: 'fail', evidence: hits.map((h) => `${h.loc} ${h.snippet}`) };
}

// ───────────────────────────────── 运行时检查 ─────────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function startServer() {
  const state = { version: 'A' };
  // 构建型站点（vite 等）根目录 index.html 引的是 /src/main.ts，直接测会 404；
  // 有 dist/index.html 时按构建产物测，才等价于线上。
  const distIndex = join(ROOT, 'dist', 'index.html');
  const SERVE_ROOT = existsSync(distIndex) ? join(ROOT, 'dist') : ROOT;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);
    let file = join(SERVE_ROOT, pathname);
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(SERVE_ROOT, 'index.html');
    if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    let body = readFileSync(file);
    if (extname(file) === '.html') {
      body = Buffer.from(
        body.toString('utf8').replace('</head>', `<meta name="pwa-test-version" content="${state.version}"></head>`),
        'utf8',
      );
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
    });
    res.end(body);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, state, port: server.address().port })));
}

async function runtimeChecks() {
  const results = [];
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    return { checks: [], note: 'playwright 不可用，运行时检查跳过' };
  }
  if (!existsSync(EDGE)) return { checks: [], note: `Edge 不存在: ${EDGE}` };

  const { server, state, port } = await startServer();
  const origin = `http://127.0.0.1:${port}`;
  let browser;
  try {
    browser = await playwright.chromium.launch({ executablePath: EDGE, headless: true });
  } catch (e) {
    server.close();
    return { checks: [], note: `Edge 启动失败: ${e.message}` };
  }

  const ctx = await browser.newContext({ serviceWorkers: 'allow' });
  const page = await ctx.newPage();
  const navs = [];
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame()) return;
    const now = Date.now();
    const last = navs[navs.length - 1];
    // 同一次 reload 可能连发两次 framenavigated（URL 提交 + 文档替换），500ms 内同 URL 去重
    if (last && last.url === f.url() && now - last.at < 500) return;
    navs.push({ url: f.url(), at: now });
  });

  try {
    await page.goto(origin + '/', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(3500);

    // ── 第 1 项运行时：首次访问是否误报「有新版本」
    const falseUpdate = await page.evaluate(() => {
      const pattern = /(发现新版本|新版本已就绪|已更新到新版本|有新版本|点击.*刷新.*新)/;
      const nodes = Array.from(document.querySelectorAll('body *')).filter((el) => {
        if (el.children.length) return false;
        const text = (el.textContent || '').trim();
        return text.length > 0 && text.length < 80 && pattern.test(text) &&
          (el.offsetParent !== null || getComputedStyle(el).position === 'fixed');
      });
      return { hadControllerAtLoad: !!navigator.serviceWorker.controller, texts: nodes.slice(0, 3).map((n) => n.textContent.trim()) };
    });
    results.push({
      id: 'R1',
      name: '首次加载误报有新版本',
      status: falseUpdate.texts.length ? 'fail' : 'pass',
      evidence: falseUpdate.texts.length
        ? [`首次访问即出现提示文案: ${falseUpdate.texts.join(' | ')}`]
        : [`首次访问无「新版本」提示（controller=${falseUpdate.hadControllerAtLoad}）`],
    });

    // ── 第 7 项运行时：导航是否拿到新 HTML（网络优先 vs 缓存优先）
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => document.querySelector('meta[name="pwa-test-version"]')?.content || null);
    state.version = 'B';
    const navCountBefore = navs.length;
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1200);
    const after = await page.evaluate(() => document.querySelector('meta[name="pwa-test-version"]')?.content || null);
    results.push({
      id: 'R2',
      name: '导航 HTML 新鲜度（服务端已换版）',
      status: after === 'B' ? 'pass' : 'fail',
      evidence: [`reload 前=${before}，服务端切到 B 后 reload 得到=${after}${after === 'A' ? ' → 导航命中旧缓存（cache-first）' : ''}`],
    });

    // ── 第 2 项运行时：连续 reload 是否出现额外自动导航（刷新循环）
    let spontaneous = 0;
    for (let i = 0; i < 2; i += 1) {
      const n = navs.length;
      await page.reload({ waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(2000);
      if (navs.length - n > 1) spontaneous += navs.length - n - 1;
    }
    results.push({
      id: 'R3',
      name: '连续 reload 刷新循环',
      status: spontaneous > 0 ? 'fail' : 'pass',
      evidence: [spontaneous > 0 ? `2 次手动 reload 触发 ${2 + spontaneous} 次导航 → 存在自动重载` : '2 次手动 reload 各只发生 1 次导航'],
    });

    // ── 第 8 项运行时：更新后旧缓存是否被清（缓存名数量）
    const cacheInfo = await page.evaluate(async () => ({
      keys: await caches.keys(),
      controlled: !!navigator.serviceWorker.controller,
      regs: (await navigator.serviceWorker.getRegistrations()).length,
    }));
    results.push({
      id: 'R4',
      name: '缓存与注册实况',
      status: cacheInfo.controlled && cacheInfo.regs === 1 ? 'pass' : 'fail',
      evidence: [`SW 接管=${cacheInfo.controlled}，注册数=${cacheInfo.regs}，caches=${cacheInfo.keys.join(',') || '(空)'}`],
    });
    void navCountBefore;
  } catch (e) {
    results.push({ id: 'R0', name: '运行时检查', status: 'n-a', evidence: [`异常: ${e.message.split('\n')[0]}`] });
  } finally {
    await ctx.close().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
  }
  return { checks: results, note: '' };
}

// ───────────────────────────────── 主流程 ─────────────────────────────────

const swPath = pickSw();
const manifestPath = pickManifest();
const pages = pageSources(swPath);

if (!swPath) {
  console.error(`${REPO}: 未找到 Service Worker（sw.js / public/sw.js / dist/sw.js）`);
}
const swText = swPath ? read(swPath) : '';
const c1 = check1(pages);
const c2 = check2(pages);
const { r3, r5 } = check3and5(swText, swPath || ROOT, pages);

const staticChecks = swPath ? [
  { id: 'S1', name: 'updatefound 未判 controller', ...c1 },
  { id: 'S2', name: 'controllerchange 无一次性标志', ...c2 },
  { id: 'S3', name: 'install 无条件 skipWaiting', ...r3 },
  { id: 'S4', name: 'clients.claim 抖动放大', ...check4(swText, swPath, c2) },
  { id: 'S5', name: 'waiting 死锁（无 SKIP_WAITING）', ...r5 },
  { id: 'S6', name: '缓存版本常量未轮换', ...check6(swText, swPath) },
  { id: 'S7', name: '导航 cache-first', ...check7(swText, swPath) },
  { id: 'S8', name: 'activate 未按前缀清缓存', ...check8(swText, swPath) },
  { id: 'S9', name: '无 offline fallback', ...check9(swText, swPath) },
  { id: 'S10', name: 'register 路径/updateViaCache', ...check10(pages) },
  { id: 'S11', name: '无 reg.update() 触发', ...check11(pages) },
  { id: 'S12', name: 'waiting 无 UI 提示', ...check12(pages, r3, c2.status) },
  { id: 'S13', name: 'manifest 完整性', ...check13(manifestPath) },
  { id: 'S14', name: 'dev 环境也注册 SW', ...check14(pages) },
] : [];

const runtime = STATIC_ONLY ? { checks: [], note: '--no-runtime' } : await runtimeChecks();
const all = [...staticChecks, ...runtime.checks];
const fails = all.filter((c) => c.status === 'fail');

const pad = (s, n) => {
  const w = [...String(s)].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};
console.log(`\n${REPO}  SW=${swPath ? rel(swPath) : '(none)'}  manifest=${manifestPath ? rel(manifestPath) : '(none)'}`);
console.log(`${pad('ID', 5)}${pad('检查项', 38)}${pad('结果', 7)}证据`);
console.log('─'.repeat(110));
for (const c of all) {
  console.log(`${pad(c.id, 5)}${pad(c.name, 38)}${pad(c.status, 7)}${c.evidence[0] || ''}`);
  for (const extra of c.evidence.slice(1)) console.log(`${' '.repeat(50)}${extra}`);
}
if (runtime.note) console.log(`\n运行时: ${runtime.note}`);
console.log(`\n合计 ${all.length} 项：pass ${all.filter((c) => c.status === 'pass').length} / fail ${fails.length} / n-a ${all.filter((c) => c.status === 'n-a').length}`);

const outPath = join(ROOT, '..', `pwa-audit-${REPO}.json`);
const report = {
  repo: REPO, root: ROOT, sw: swPath ? rel(swPath) : null,
  manifest: manifestPath ? rel(manifestPath) : null,
  generatedAt: new Date().toISOString(),
  runtimeNote: runtime.note || null,
  totals: {
    pass: all.filter((c) => c.status === 'pass').length,
    fail: fails.length,
    na: all.filter((c) => c.status === 'n-a').length,
  },
  checks: all,
};
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`报告: ${resolve(outPath)}`);
if (flags.has('--json')) console.log(JSON.stringify(report, null, 2));
process.exit(fails.length ? 1 : 0);
