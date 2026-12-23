#!/usr/bin/env node
/**
 * ui-selftest —— 探针元测试（红队）
 * ------------------------------------------------------------------
 * 目的：校准 probe 自身。判据写得再全，没人验证过「它能不能抓到坏」，
 * 所有历史「通过」的置信度都是未知的。
 *
 * 做法：生成 7 个「故意坏」页面断言必须命中，3 个「故意好」页面断言零误报，
 *       最后输出检出率 / 误报率。任何一项不达标 → exit 1。
 *
 * 用法： node bin/selftest-probe.mjs [--exe <chromium>] [--keep]
 */

import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROBE = resolve(__dirname, 'probe.mjs');
const ROOT = resolve(__dirname, '..', '.ui-selftest');
const FIXTURES = join(ROOT, 'fixtures');
const OUT = join(ROOT, 'out');

const args = process.argv.slice(2);
const exeIdx = args.indexOf('--exe');
const EXE = exeIdx >= 0 ? args[exeIdx + 1] : null;
const KEEP = args.includes('--keep');

const shell = (title, body) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title}</title>
<style>
  html,body{margin:0;padding:0}
  body{font:16px/1.6 system-ui,sans-serif;background:#fff;color:#141414;padding:16px}
  main{max-width:100%}
  h1{font-size:20px;margin:0 0 12px}
  .pad{padding:12px}
</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;

const CASES = [
  {
    id: 'bad-contrast', expect: ['N08'],
    note: '正文 #9a9a9a on #fff（约 2.8:1）',
    html: shell('对比度不足', '<div class="pad"><p style="color:#9a9a9a">这是一段对比度不足的说明文字，用于验证探针能否抓到 AA 不达标。</p></div>'),
  },
  {
    id: 'bad-touch', expect: ['H01'],
    note: '30×30 触控热区',
    html: shell('触控热区过小', '<div class="pad"><button style="width:30px;height:30px;font-size:12px" aria-label="关闭">×</button></div>'),
  },
  {
    id: 'bad-occlusion', expect: ['H05'],
    note: '按钮被透明遮罩覆盖',
    html: shell('遮挡', '<div class="pad" style="position:relative"><button style="width:140px;height:44px">保存</button><div style="position:absolute;inset:0;background:rgba(0,0,0,0.02)"></div></div>'),
  },
  {
    id: 'bad-wrap', expect: ['H05-Wrap'],
    note: '46px 宽按钮内 4 个汉字被挤成两行',
    html: shell('短标签折行', '<div class="pad"><button style="width:46px;padding:6px 2px;font-size:14px">回到搜索</button></div>'),
  },
  {
    id: 'bad-clip', expect: ['H05'],
    note: '固定高度 overflow:hidden 硬裁剪，无省略号',
    html: shell('硬裁剪', '<div class="pad"><div style="width:140px;height:20px;overflow:hidden;font-size:14px">这是一段很长的文本会被硬裁剪掉一部分</div></div>'),
  },
  {
    id: 'bad-overflow', expect: ['G03/H04'],
    note: '1200px 固定宽内容导致横向溢出',
    html: shell('横向溢出', '<div style="width:1200px;height:40px;background:#eee">宽内容</div>'),
  },
  {
    id: 'bad-native-select', expect: ['H03'],
    note: '未重绘的原生 select',
    html: shell('原生控件', '<div class="pad"><label>排序<select><option>默认</option><option>最新</option></select></label></div>'),
  },
  {
    id: 'good-basic', expect: [],
    note: '干净基线页（高对比、44px 热区、无溢出）',
    html: shell('基线', '<div class="pad"><p style="color:#141414">正文对比度充足，按钮热区达标，没有任何溢出。</p><button style="min-width:44px;min-height:44px;padding:10px 16px">确定</button></div>'),
  },
  {
    id: 'good-ellipsis', expect: [],
    note: '正确使用 ellipsis 的单行截断（不应误报硬裁剪）',
    html: shell('省略号', '<div class="pad"><div style="width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px">这是一段被正确省略的长文本</div></div>'),
  },
  {
    id: 'good-nowrap', expect: [],
    note: 'nowrap 短按钮（不应误报折行）',
    html: shell('不折行', '<div class="pad"><button style="white-space:nowrap;padding:10px 14px;min-height:44px">回到搜索</button></div>'),
  },
  {
    id: 'bad-modal-box', expect: ['N04-ModalBox'],
    note: '浮层高度算错（模拟 100vh 用在移动端），面板底部超出可视区',
    html: shell('浮层越界', '<div class="pad"><button id="op" type="button" aria-haspopup="dialog" style="min-height:44px">打开面板</button></div><div id="panelB" role="dialog" aria-modal="true" style="display:none;position:fixed;left:0;right:0;top:100px;height:1200px;overflow-y:auto;background:#fff;border:1px solid #999;padding:16px"><button aria-label="关闭" style="min-height:44px;position:absolute;right:8px;top:8px">关闭</button><p>面板内容</p></div><script>(function(){document.getElementById("op").addEventListener("click",function(){document.getElementById("panelB").style.display="block";});document.addEventListener("keydown",function(e){if(e.key==="Escape")document.getElementById("panelB").style.display="none";});})();</script>'),
  },
  {
    id: 'bad-modal-box', expect: ['N04-ModalBox'],
    note: '浮层高度算错（模拟 100vh 用在移动端），面板底部超出可视区',
    html: shell('浮层越界', '<div class="pad"><button id="op" type="button" aria-haspopup="dialog" style="min-height:44px">打开面板</button></div><div id="panelB" role="dialog" aria-modal="true" style="display:none;position:fixed;left:0;right:0;top:100px;height:1200px;overflow-y:auto;background:#fff;border:1px solid #999;padding:16px"><button aria-label="关闭" style="min-height:44px;position:absolute;right:8px;top:8px">关闭</button><p>面板内容</p></div><script>(function(){document.getElementById("op").addEventListener("click",function(){document.getElementById("panelB").style.display="block";});document.addEventListener("keydown",function(e){if(e.key==="Escape")document.getElementById("panelB").style.display="none";});})();</script>'),
  },
  {
    id: 'bad-mask-hit', expect: ['N06-MaskRisk'],
    note: 'mask-image 容器内含可点元素（elementsFromPoint 抓不到，只能静态标记）—— galgame 菜单的真实成因',
    html: shell('遮罩拦截点击', '<div style="display:flex;width:300px;-webkit-mask-image:linear-gradient(to right,#000 0,#000 45%,transparent 100%);mask-image:linear-gradient(to right,#000 0,#000 45%,transparent 100%)"><button style="flex:0 0 100px;min-height:44px">左</button><button style="flex:0 0 100px;min-height:44px">中</button><button style="flex:0 0 100px;min-height:44px">右</button></div>'),
  },
  {
    id: 'bad-scroll-lock', expect: ['N05-ScrollLock'],
    note: '浮层关闭后没撤销 body overflow:hidden（页面滑不动的经典成因）',
    html: shell('滚动锁残留', '<div class="pad"><button id="openM" type="button" aria-haspopup="dialog" style="min-height:44px">打开面板</button><div id="panelM" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:20px;background:#fff;border:1px solid #999;padding:16px"><p>面板内容</p><button id="closeM" type="button" aria-label="关闭" style="min-height:44px">关闭</button></div></div><script>(function(){var o=document.getElementById("openM"),m=document.getElementById("panelM"),c=document.getElementById("closeM");o.addEventListener("click",function(){m.style.display="block";document.body.style.overflow="hidden";});c.addEventListener("click",function(){m.style.display="none";});})();</script>'),
  },
  {
    id: 'bad-csp', expect: ['A10'],
    note: 'CSP 哈希失配导致内联脚本被拒执行（页面白屏级故障）—— 本轮真实踩到',
    html: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src \'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\'"><title>CSP 阻断</title></head><body><main><h1>CSP 阻断</h1><p>内联脚本会被浏览器拒绝执行。</p></main><script>document.querySelector("h1").textContent="脚本执行了";</script></body></html>',
  },
  {
    id: 'good-sr-only', expect: [],
    note: 'sr-only 播报元素（clientW=1，不应误报硬裁剪）—— 来自 ln resultAnnounce 真实误报',
    html: shell('sr-only', '<div style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">2543 本 · 全部年份</div><div class="pad"><p>可见正文</p></div>'),
  },
  {
    id: 'good-brandmark', expect: [],
    note: '紧凑字标（overflow:visible + 行高裁剪，不应误报硬裁剪）—— 来自 galgame brand-mark 真实误报',
    html: shell('字标', '<div class="pad"><span style="display:inline-block;width:14px;height:14px;overflow:visible;line-height:12px;font-size:20px">G</span></div>'),
  },
  {
    id: 'good-checkbox', expect: [],
    note: '14px checkbox 不该被当成 iOS 输入框放大（I02 误报）—— 来自 cyber 真实误报',
    html: shell('复选框', '<div class="pad"><label style="display:inline-flex;gap:8px;align-items:center;min-height:44px"><input type="checkbox" style="width:44px;height:44px;font-size:14px;appearance:none;border:1px solid #8a8a8a;border-radius:4px"><span>已领取</span></label></div>'),
  },
  {
    id: 'bad-live-silent', expect: ['N01-Live'],
    note: '有 aria-live 区域但筛选后不更新它（列表 5→1，播报文本恒为「共 5 条」）',
    html: shell('筛选不播报', `<div class="pad">
  <label for="q" style="display:block">搜索游戏</label>
  <input id="q" type="search" placeholder="搜索游戏" style="width:100%;height:44px;font-size:16px;box-sizing:border-box">
  <p id="count" aria-live="polite" style="margin:8px 0">共 5 条</p>
  <ul id="list" style="margin:0;padding-left:20px">
    <li>阿尔法之心</li><li>贝塔物语</li><li>伽马幻想</li><li>德尔塔列车</li><li>艾普西隆学园</li>
  </ul>
</div>
<script>
const q = document.getElementById('q'), list = document.getElementById('list');
q.addEventListener('input', () => {
  const kw = q.value.trim();
  for (const li of list.children) li.hidden = !!(kw && !li.textContent.includes(kw));
});
</script>`),
  },
  {
    id: 'good-live-ok', expect: [],
    note: '筛选后正确更新 aria-live 文本（共 N 条随之变化，不应误报 N01-Live）',
    html: shell('筛选已播报', `<div class="pad">
  <label for="q" style="display:block">搜索游戏</label>
  <input id="q" type="search" placeholder="搜索游戏" style="width:100%;height:44px;font-size:16px;box-sizing:border-box">
  <p id="count" aria-live="polite" style="margin:8px 0">共 5 条</p>
  <ul id="list" style="margin:0;padding-left:20px">
    <li>阿尔法之心</li><li>贝塔物语</li><li>伽马幻想</li><li>德尔塔列车</li><li>艾普西隆学园</li>
  </ul>
</div>
<script>
const q = document.getElementById('q'), list = document.getElementById('list'), count = document.getElementById('count');
q.addEventListener('input', () => {
  const kw = q.value.trim();
  let shown = 0;
  for (const li of list.children) {
    const keep = !kw || li.textContent.includes(kw);
    li.hidden = !keep;
    if (keep) shown++;
  }
  count.textContent = '共 ' + shown + ' 条';
});
</script>`),
  },
  {
    id: 'bad-focus-lost', expect: ['N03-Focus'],
    note: '按钮打开自制浮层，Esc 关闭后焦点落在 body（未归还触发元素）',
    html: shell('焦点未归还', `<div class="pad">
  <button id="opener" aria-haspopup="dialog" style="min-width:44px;min-height:44px;padding:10px 16px;font-size:16px">打开设置</button>
  <div id="dlg" role="dialog" class="modal" hidden style="position:fixed;inset:8%;background:#fff;border:1px solid #ccc;padding:16px;z-index:10">
    <p>设置面板内容</p>
    <button id="closer" style="min-width:44px;min-height:44px;font-size:16px">关闭</button>
  </div>
</div>
<script>
const opener = document.getElementById('opener'), dlg = document.getElementById('dlg'), closer = document.getElementById('closer');
opener.addEventListener('click', () => { dlg.hidden = false; closer.focus(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !dlg.hidden) dlg.hidden = true; });
</script>`),
  },
  {
    id: 'good-dark', expect: [], prefs: ['--color-scheme', 'dark'],
    note: '暗色高对比页面（不应误报 APCA）',
    html: shell('暗色基线', '<div class="pad" style="color:#f2eee4"><p style="color:#f2eee4">暗色模式下正文对比充足，次要文本也应达到可读水平。</p><p style="color:#b8b2a2;font-size:13px">次要说明文字</p></div>').replace('background:#fff;color:#141414', 'background:#16150f;color:#f2eee4'),
  },
  {
    id: 'bad-dark-contrast', expect: ['E01-APCA'], prefs: ['--color-scheme', 'dark'],
    note: '暗色下 #4a4a44 文本（Lc < 45，明显难读）',
    html: shell('暗色对比不足', '<div class="pad" style="color:#4a4a44"><p style="color:#4a4a44">这段暗色文本明显难以阅读，用于验证探针能否抓到严重对比不足。</p></div>').replace('background:#fff;color:#141414', 'background:#16150f;color:#4a4a44'),
  },
];

async function prepare() {
  await rm(ROOT, { recursive: true, force: true });
  await mkdir(FIXTURES, { recursive: true });
  await mkdir(OUT, { recursive: true });
  for (const c of CASES) await writeFile(join(FIXTURES, `${c.id}.html`), c.html, 'utf8');
}

function runProbe(id) {
  const c = CASES.find((x) => x.id === id) || {};
  const argv = [PROBE, join(FIXTURES, `${id}.html`), '--out', join(OUT, id), '--timeout', '20000'];
  if (EXE) argv.push('--executable', EXE);
  if (c.prefs) argv.push(...c.prefs);
  const r = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 240000 });
  if (r.status !== 0) return { error: (r.stderr || r.stdout || '').slice(-400) };
  return {};
}

async function readVerdicts(id) {
  const t = JSON.parse(await readFile(join(OUT, id, 'telemetry.json'), 'utf8'));
  return t.verdicts || [];
}

const results = [];
await prepare();
process.stdout.write(`[selftest] 已生成 ${CASES.length} 个 fixture，开始逐项校准 probe…\n`);

for (const c of CASES) {
  const err = runProbe(c.id);
  if (err.error) { results.push({ ...c, ok: false, got: [], reason: `探针执行失败: ${err.error}` }); continue; }
  let got = [];
  try { got = await readVerdicts(c.id); } catch (e) { results.push({ ...c, ok: false, got: [], reason: 'telemetry 缺失' }); continue; }
  const codes = got.map((x) => x.code);
  if (c.expect.length === 0) {
    const noise = got.filter((x) => x.level === 'P0' || x.level === 'P1');
    results.push({ ...c, ok: noise.length === 0, got: codes, reason: noise.length ? `误报: ${noise.map((x) => x.code + ' ' + x.issue).join(' | ')}` : '零误报' });
  } else {
    const hit = c.expect.every((code) => codes.includes(code));
    results.push({ ...c, ok: hit, got: codes, reason: hit ? '已命中' : `未命中 ${c.expect.join(',')}` });
  }
}

const bad = results.filter((r) => r.expect.length > 0);
const good = results.filter((r) => r.expect.length === 0);
const detect = bad.filter((r) => r.ok).length;
const clean = good.filter((r) => r.ok).length;
const detectRate = (+(detect / bad.length * 100).toFixed(1));
const falseRate = (+((good.length - clean) / good.length * 100).toFixed(1));

process.stdout.write('\n── 校准结果 ──────────────────────────────\n');
for (const r of results) {
  process.stdout.write(`  ${r.ok ? '✓' : '✗'} ${r.id.padEnd(18)} ${r.reason}\n     ${r.note}  实际: [${r.got.join(', ') || '无'}]\n`);
}
process.stdout.write(`\n检出率 ${detectRate}% (${detect}/${bad.length})   误报率 ${falseRate}% (${good.length - clean}/${good.length})\n`);

const report = { generatedAt: new Date().toISOString(), detectRate, falseRate, bad: bad.length, good: good.length, results };
await writeFile(join(ROOT, 'selftest-report.json'), JSON.stringify(report, null, 2), 'utf8');

if (detectRate < 100 || falseRate > 0) {
  process.stdout.write('[selftest] ✗ 未达标：要求检出率 100% 且误报率 0%\n');
  process.exit(1);
}
process.stdout.write('[selftest] ✓ 判据可信：全部坏例命中，全部好例零误报\n');
if (!KEEP) await rm(join(ROOT, 'out'), { recursive: true, force: true });
