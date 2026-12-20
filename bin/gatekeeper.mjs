#!/usr/bin/env node
/**
 * ui-gate —— 确定性放行裁判（Release Gate）
 * ------------------------------------------------------------------
 * 不信任执行重构的模型自述，只信任确定性测量与 Schema 校验。
 *
 * v4.1 分级门禁：
 *   6 项硬阻断（任一失败 → exit 1）
 *   4 项软警告（仅提示，不阻断，防止弱模型为过考而破坏正常布局）
 *
 * 用法： node bin/gatekeeper.mjs [--dir ./.ui-audit] [--report <audit-report.json>]
 */

import { readFile, access } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(__dirname, '..', 'schemas', 'audit-report.schema.json');

/* ---------------------- 零依赖迷你 JSON Schema 校验 ---------------------- */

function validateSchema(schema, data, path = '$') {
  const errs = [];
  if (!schema || typeof schema !== 'object') return errs;

  const typeOf = (v) => {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (Number.isInteger(v)) return 'integer';
    return typeof v;
  };

  if (schema.type) {
    const t = typeOf(data);
    const ok = schema.type === 'number' ? (t === 'number' || t === 'integer') : t === schema.type;
    if (!ok) { errs.push(`${path}: 期望类型 ${schema.type}，实际 ${t}`); return errs; }
  }
  if (schema.enum && !schema.enum.includes(data)) {
    errs.push(`${path}: 取值 ${JSON.stringify(data)} 不在枚举 ${JSON.stringify(schema.enum)} 中`);
  }
  if (typeof data === 'string' && typeof schema.minLength === 'number' && data.trim().length < schema.minLength) {
    errs.push(`${path}: 字符串有效长度(trim) < ${schema.minLength}`);
  }
  if (typeof data === 'number' && typeof schema.minimum === 'number' && data < schema.minimum) {
    errs.push(`${path}: 数值 ${data} < 最小值 ${schema.minimum}`);
  }
  if (schema.type === 'object' && data && typeof data === 'object') {
    for (const req of schema.required || []) {
      if (!(req in data)) errs.push(`${path}: 缺少必填字段 "${req}"`);
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in data) errs.push(...validateSchema(sub, data[k], `${path}.${k}`));
    }
  }
  if (schema.type === 'array' && Array.isArray(data) && schema.items) {
    data.forEach((item, i) => errs.push(...validateSchema(schema.items, item, `${path}[${i}]`)));
  }
  return errs;
}

/* ---------------------------- 工具 ---------------------------- */

async function readJson(p) {
  try { return { ok: true, data: JSON.parse(await readFile(p, 'utf8')) }; }
  catch (e) { return { ok: false, error: e.code === 'ENOENT' ? '文件不存在' : e.message }; }
}
async function exists(p) { try { await access(p); return true; } catch (_) { return false; } }

function printHelp() {
  process.stdout.write(`ui-gate —— 确定性放行裁判（Release Gate）

用法:
  node bin/gatekeeper.mjs [options]

选项:
  --dir <dir>        审计输出目录（默认 ./.ui-audit）
  --report <path>    AI 生成的审计报告（默认 <dir>/audit-report.json）
  -h, --help         显示本帮助

读取:
  <dir>/after/telemetry.json（缺失时回退 <dir>/telemetry.json）
  <dir>/static-audit.json
  <dir>/delta.json
  <report>

退出码:
  0 = 全部硬阻断检查通过（GATEKEEPER: PASSED）
  1 = 存在硬阻断失败项（GATEKEEPER: FAILED）
`);
}

/* ---------------------------- 主流程 ---------------------------- */

async function main() {
  const argv = process.argv.slice(2);
  const opt = { dir: './.ui-audit', report: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opt.help = true;
    else if (a === '--dir' || a === '-d') opt.dir = argv[++i];
    else if (a === '--report' || a === '-r') opt.report = argv[++i];
    else { process.stderr.write(`[ui-gate] 未知参数: ${a}\n`); printHelp(); process.exit(1); }
  }
  if (opt.help) { printHelp(); return; }

  const dir = resolve(opt.dir);
  const reportPath = opt.report ? resolve(opt.report) : join(dir, 'audit-report.json');
  const telemetryPath = (await exists(join(dir, 'after', 'telemetry.json')))
    ? join(dir, 'after', 'telemetry.json')
    : join(dir, 'telemetry.json');

  const [telemetryR, staticR, deltaR, reportR, schemaR] = await Promise.all([
    readJson(telemetryPath),
    readJson(join(dir, 'static-audit.json')),
    readJson(join(dir, 'delta.json')),
    readJson(reportPath),
    readJson(SCHEMA_PATH),
  ]);

  const telemetry = telemetryR.ok ? telemetryR.data : null;
  const staticAudit = staticR.ok ? staticR.data : null;
  const delta = deltaR.ok ? deltaR.data : null;
  const report = reportR.ok ? reportR.data : null;
  const schema = schemaR.ok ? schemaR.data : null;

  // ---- 指标归一化（优先 gateMetrics，缺失时回退结构字段；缺失一律为 null，绝不 Fail-Open）----
  const gm = (telemetry && telemetry.gateMetrics) || {};
  const pv = (telemetry && telemetry.perViewport) || null;
  const anyOverflow = gm.hasHorizontalOverflow !== undefined
    ? gm.hasHorizontalOverflow
    : (pv && Object.values(pv).length > 0
      ? Object.values(pv).some((p) => p.dom && p.dom.overflow && p.dom.overflow.horizontalOverflow)
      : null);
  const touchUnder = gm.smallTouchTargets !== undefined
    ? gm.smallTouchTargets
    : (telemetry && telemetry.geometry && telemetry.geometry.touchTargets ? telemetry.geometry.touchTargets.under44 : null);
  const occluded = gm.occludedTargets !== undefined
    ? gm.occludedTargets
    : (telemetry && telemetry.deep ? telemetry.deep.occludedTargets.length : null);
  const consoleErrors = gm.consoleErrors !== undefined
    ? gm.consoleErrors
    : (telemetry && telemetry.crawl && telemetry.crawl.consoleErrors
      ? telemetry.crawl.consoleErrors.length
      : (telemetry ? 0 : null));
  const aes = (telemetry && telemetry.aesthetics) || {};
  const axes = gm.alignmentAxesCount !== undefined ? gm.alignmentAxesCount : aes.alignmentAxesCount;
  const whitespace = gm.whitespaceRatio !== undefined ? gm.whitespaceRatio : aes.whitespaceRatio;
  const tbt = gm.tbtMs !== undefined ? gm.tbtMs : (telemetry && telemetry.runtime && telemetry.runtime.tbt ? telemetry.runtime.tbt.value : null);
  const cls = gm.cls !== undefined ? gm.cls : (telemetry && telemetry.runtime && telemetry.runtime.cls ? telemetry.runtime.cls.value : null);
  const proximity = gm.gestaltProximityRatio !== undefined ? gm.gestaltProximityRatio : aes.gestaltProximityRatio;
  const offline = gm.offlineResilient !== undefined ? gm.offlineResilient : null;
  const inlineLinkSmall = gm.inlineLinkSmall !== undefined ? gm.inlineLinkSmall : null;

  // ---- 报告校验 ----
  let schemaErrors = [];
  if (!report) schemaErrors = [`未找到审计报告: ${reportPath}`];
  else if (!schema) schemaErrors = [`未找到 Schema: ${SCHEMA_PATH}`];
  else schemaErrors = validateSchema(schema, report);

  const findings = report && Array.isArray(report.findings) ? report.findings : [];
  const waivers = report && Array.isArray(report.waivers) ? report.waivers : [];
  const missingHooks = staticAudit && Array.isArray(staticAudit.missingHooks) ? staticAudit.missingHooks : null;

  // waiver 机制：允许对「有仓库依据的既定取舍」显式豁免，但严格禁止通配符匹配与硬阻断豁免。
  const sevRank = { P0: 3, P1: 2, P2: 1 };
  const NON_WAIVABLE_TOKENS = new Set(['G03', 'H04', 'H05', 'H01', 'A05']);
  const tokens = (s) => String(s || '')
    .split(/[\/,，\s]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);
  const axiomMatches = (a, b) => {
    const ta = tokens(a), tb = tokens(b);
    if (!ta.length || !tb.length) return false;
    return ta.some((x) => tb.includes(x));
  };
  const isNonWaivable = (axiomId) => tokens(axiomId).some((t) => NON_WAIVABLE_TOKENS.has(t));
  const isValidWaiver = (w) => w && String(w.reason || '').trim().length > 0 && !isNonWaivable(w.axiomId);
  const isWaived = (f) => !isNonWaivable(f.axiomId) && waivers.some((w) =>
    isValidWaiver(w)
    && axiomMatches(f.axiomId, w.axiomId)
    && (!w.selector || !f.selector || w.selector === f.selector)
  );
  const rejectedWaivers = waivers.filter((w) => w && isNonWaivable(w.axiomId));
  const residual = findings.filter((f) => (f.severity === 'P0' || f.severity === 'P1') && !isWaived(f));
  const p0 = residual.filter((f) => f.severity === 'P0').length;
  const p1 = residual.filter((f) => f.severity === 'P1').length;

  // telemetry 自动判定（P0/P1）必须被「同等级以上 finding」或「合法 waiver」覆盖，防止靠降级/遗漏过关
  const verdicts = telemetry && Array.isArray(telemetry.verdicts) ? telemetry.verdicts : [];
  const autoBlocking = verdicts.filter((v) => v.level === 'P0' || v.level === 'P1');
  const unaddressed = autoBlocking.filter((v) => {
    const byFinding = findings.some((f) => axiomMatches(v.code, f.axiomId) && (sevRank[f.severity] || 0) >= (sevRank[v.level] || 0));
    const byWaiver = !isNonWaivable(v.code) && waivers.some((w) => {
      if (!isValidWaiver(w) || !axiomMatches(v.code, w.axiomId)) return false;
      // 全局 waiver（无 selector）可覆盖自动判定；局部 selector waiver 须有匹配 finding 才算确认
      if (!w.selector) return true;
      return findings.some((f) => axiomMatches(v.code, f.axiomId) && f.selector === w.selector);
    });
    return !byFinding && !byWaiver;
  });

  const baselineMissing = !!(staticAudit && staticAudit.baselineMissing);

  // ---- 6 项硬阻断 ----
  const hard = [
    {
      name: '报告符合 audit-report.schema.json',
      pass: schemaErrors.length === 0,
      detail: schemaErrors.length === 0 ? 'OK' : schemaErrors.slice(0, 3).join('; '),
    },
    {
      name: '残余 P0 === 0 且 P1 === 0（waiver 显式记录）',
      pass: report !== null && p0 === 0 && p1 === 0 && unaddressed.length === 0 && rejectedWaivers.length === 0,
      detail: report
        ? `P0=${p0}, P1=${p1}, waivers=${waivers.length}`
          + (rejectedWaivers.length ? `, 非法硬阻断豁免=${rejectedWaivers.map((w) => w.axiomId).join(',')}` : '')
          + (unaddressed.length ? `, 未处理自动判定=${unaddressed.map((v) => `${v.level}:${v.code}`).join(',')}` : '')
        : '无报告',
    },
    {
      name: '硬功能契约零丢失 (missingHooks === 0)',
      pass: missingHooks !== null && !baselineMissing && missingHooks.length === 0,
      detail: missingHooks === null
        ? '未找到 static-audit.json'
        : (baselineMissing ? '缺少 baseline/static-audit.json（--verify 不可跳过基准）' : (missingHooks.length ? JSON.stringify(missingHooks.slice(0, 5)) : 'OK')),
    },
    {
      name: '全视口零横向溢出',
      pass: anyOverflow === false,
      detail: anyOverflow === null ? '缺失 telemetry.json' : `hasHorizontalOverflow=${anyOverflow}`,
    },
    {
      name: '零元素物理遮挡',
      pass: occluded === 0,
      detail: occluded === null ? '缺失 telemetry.json' : `occludedTargets=${occluded}`,
    },
    {
      name: '主控热区 ≥44px 且无 JS 运行时错误',
      pass: touchUnder === 0 && consoleErrors === 0,
      detail: `smallTouchTargets=${touchUnder}, consoleErrors=${consoleErrors}`,
    },
  ];

  // ---- 4 项软警告（不阻断）----
  const soft = [
    { name: '垂直对齐轴 ≤ 10 条', pass: axes === null || axes === undefined ? null : axes <= 10, detail: `axes=${axes}` },
    { name: '留白率 ≥ 0.32', pass: whitespace === null || whitespace === undefined ? null : whitespace >= 0.32, detail: `whitespaceRatio=${whitespace}` },
    { name: '内联文本链接尺寸', pass: inlineLinkSmall === null ? null : inlineLinkSmall === 0, detail: `inlineLinkSmall=${inlineLinkSmall}` },
    { name: '实验室 TBT ≤ 150ms', pass: tbt === null || tbt === undefined ? null : tbt <= 150, detail: `tbtMs=${tbt}` },
  ];

  // ---- 输出 ----
  const line = '─'.repeat(58);
  process.stdout.write(`\n┌${line}┐\n│  ui-gate 放行门禁（v4.1）\n└${line}┘\n`);
  process.stdout.write(`telemetry : ${telemetryR.ok ? telemetryPath : '缺失'}\n`);
  process.stdout.write(`static    : ${staticR.ok ? '已读取' : '缺失'}\n`);
  process.stdout.write(`report    : ${reportR.ok ? reportPath : '缺失'}\n`);
  process.stdout.write(`delta     : ${deltaR.ok ? '已读取' : '缺失'}\n\n`);

  process.stdout.write('【硬阻断 Hard Blockers】\n');
  for (const c of hard) process.stdout.write(`  ${c.pass ? '[PASS]' : '[FAIL]'} ${c.name}  (${c.detail})\n`);

  process.stdout.write('\n【软警告 Soft Warnings · 不阻断】\n');
  for (const c of soft) {
    const tag = c.pass === null ? '[SKIP]' : (c.pass ? '[PASS]' : '[WARN]');
    process.stdout.write(`  ${tag} ${c.name}  (${c.detail})\n`);
  }

  process.stdout.write('\n【参考信息】\n');
  process.stdout.write(`  offlineResilient=${offline}  gestaltProximityRatio=${proximity}  cls=${cls}\n`);
  if (staticAudit && staticAudit.antiCheat) {
    process.stdout.write(`  cheatRisk=${staticAudit.antiCheat.cheatRisk}  imeRisky=${staticAudit.antiCheat.ime ? staticAudit.antiCheat.ime.risky : 'n/a'}\n`);
  }
  if (delta) process.stdout.write(`  pixelDiffPercent=${delta.pixelDiffPercent}  storageKeysIntact=${delta.storageKeysIntact}\n`);
  if (waivers.length > 0) {
    process.stdout.write(`  waivers=${waivers.length}: ${waivers.map((w) => `${w.axiomId}(${String(w.reason || '').slice(0, 24)}…)`).join('; ')}\n`);
  }
  if (unaddressed.length > 0) {
    process.stdout.write(`  未处理自动判定=${unaddressed.map((v) => `${v.level}:${v.code}`).join(', ')}\n`);
  }

  const failed = hard.filter((c) => !c.pass);
  process.stdout.write('\n');
  if (failed.length === 0) {
    process.stdout.write('GATEKEEPER: PASSED\n');
    process.exit(0);
  } else {
    process.stdout.write(`GATEKEEPER: FAILED (${failed.length} 项硬阻断未通过)\n`);
    failed.forEach((c) => process.stdout.write(`  - ${c.name}: ${c.detail}\n`));
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`[ui-gate] 致命错误: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
