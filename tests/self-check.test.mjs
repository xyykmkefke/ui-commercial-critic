import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATE = join(ROOT, 'bin', 'gatekeeper.mjs');
const STATIC = join(ROOT, 'bin', 'static-audit.mjs');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ui-critic-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runNode(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

describe('gatekeeper.mjs fail-closed & waiver security', () => {
  const baseTelemetry = {
    gateMetrics: { hasHorizontalOverflow: false, smallTouchTargets: 0, occludedTargets: 0, consoleErrors: 0 },
    verdicts: [{ level: 'P0', code: 'A05', issue: 'CLS too high' }],
  };
  const baseReport = (findings, waivers = []) => ({
    meta: { target: 'http://localhost:4173', stack: 'hash-router-spa', generatedAt: '2026-12-20T00:00:00Z', verdict: '局部外科精修' },
    findings,
    waivers,
  });

  it('rejects wildcard substring waiver ("A" must not waive A05)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify(baseTelemetry));
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [] }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport(
        [{ severity: 'P0', confidence: '实证确认', somBadgeId: 0, axiomId: 'A05', selector: 'body', telemetryEvidence: 'cls=0.2', rootCause: 'x', patchPlan: 'y' }],
        [{ axiomId: 'A', reason: 'wildcard bypass attempt' }],
      )));
      const res = runNode(GATE, ['--dir', dir]);
      assert.equal(res.status, 1);
      assert.match(res.stdout, /GATEKEEPER: FAILED/);
    });
  });

  it('rejects waiver on non-waivable hard blocker axioms (H01/H04/H05/A05/G03)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify(baseTelemetry));
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [] }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport(
        [{ severity: 'P0', confidence: '实证确认', somBadgeId: 0, axiomId: 'A05', selector: 'body', telemetryEvidence: 'cls=0.2', rootCause: 'x', patchPlan: 'y' }],
        [{ axiomId: 'A05', reason: 'trying to waive hard blocker' }],
      )));
      const res = runNode(GATE, ['--dir', dir]);
      assert.equal(res.status, 1);
      assert.match(res.stdout, /非法硬阻断豁免=A05/);
    });
  });

  it('accepts waiver on P1 long-task code A01 but rejects composite A01/A05 (A05 hard blocker token)', async () => {
    // 回归：d5ae195 —— probe 曾把冷启动长任务判为 A01/A05，gatekeeper 的
    // 不可豁免 token 集合含 A05，导致环境波动型长任务永远无法豁免、P1 残留恒为 1。
    const cleanTelemetry = (code) => ({
      gateMetrics: { hasHorizontalOverflow: false, smallTouchTargets: 0, occludedTargets: 0, consoleErrors: 0 },
      verdicts: [{ level: 'P1', code, issue: '最长任务 53ms (>50ms)' }],
    });
    const finding = (code) => ({
      severity: 'P1', confidence: '实证确认', somBadgeId: 0, axiomId: code,
      selector: 'body', telemetryEvidence: 'longTasks.max=53ms, tbt=1ms',
      rootCause: '无头容器冷启动单次长任务', patchPlan: '登记豁免并复测基线',
    });
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify(cleanTelemetry('A01')));
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [] }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport(
        [finding('A01')],
        [{ axiomId: 'A01', reason: '同探针复测未改动基线亦为 56ms，属环境噪声', evidence: 'baseline 7112183 longTasks.max=56ms' }],
      )));
      const ok = runNode(GATE, ['--dir', dir]);
      assert.equal(ok.status, 0, ok.stdout);
      assert.match(ok.stdout, /GATEKEEPER: PASSED/);

      // 复合码 A01/A05 一旦出现必须仍被拒（A05 是不可豁免硬阻断 token），
      // 防止有人为绕门禁把长任务重新写成含 A05 的复合码。
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify(cleanTelemetry('A01/A05')));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport(
        [finding('A01/A05')],
        [{ axiomId: 'A01/A05', reason: '试图借 A01 豁免 A05' }],
      )));
      const bad = runNode(GATE, ['--dir', dir]);
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /非法硬阻断豁免=A01\/A05/);
    });
  });

  it('rejects whitespace-only waiver reason at schema validation layer', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify({
        gateMetrics: { hasHorizontalOverflow: false, smallTouchTargets: 0, occludedTargets: 0, consoleErrors: 0 },
        verdicts: [],
      }));
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [] }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport(
        [],
        [{ axiomId: 'E01-APCA', reason: '   ' }],
      )));
      const res = runNode(GATE, ['--dir', dir]);
      assert.equal(res.status, 1);
      assert.match(res.stdout, /有效长度\(trim\)/);
    });
  });

  it('fails closed on horizontal overflow & consoleErrors when telemetry.json is missing', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [] }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport([])));
      const res = runNode(GATE, ['--dir', dir]);
      assert.equal(res.status, 1);
      assert.match(res.stdout, /\[FAIL\] 全视口零横向溢出/);
      assert.match(res.stdout, /缺失 telemetry\.json/);
      assert.match(res.stdout, /consoleErrors=null/);
    });
  });

  it('fails closed when static-audit.json reports baselineMissing: true', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'telemetry.json'), JSON.stringify({
        gateMetrics: { hasHorizontalOverflow: false, smallTouchTargets: 0, occludedTargets: 0, consoleErrors: 0 },
        verdicts: [],
      }));
      await writeFile(join(dir, 'static-audit.json'), JSON.stringify({ missingHooks: [], baselineMissing: true }));
      await writeFile(join(dir, 'audit-report.json'), JSON.stringify(baseReport([])));
      const res = runNode(GATE, ['--dir', dir]);
      assert.equal(res.status, 1);
      assert.match(res.stdout, /缺少 baseline\/static-audit\.json/);
    });
  });
});

describe('static-audit.mjs accuracy & fail-closed checks', () => {
  it('fails closed with exit code 1 and baselineMissing=true when --verify has no baseline', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'index.html'), '<html><body>ok</body></html>');
      const res = runNode(STATIC, [dir, '--verify', '--out', dir]);
      assert.equal(res.status, 1);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.baselineMissing, true);
      assert.equal(data.contractIntact, false);
    });
  });

  it('does not false-positive hiddenInteractiveRules on .meta/.area/.media/.cta, but catches button/a', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'clean.css'), '.meta{display:none}.area{display:none}.media{display:none}.cta{display:none}');
      let res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      let data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.hiddenInteractiveRules, 0);

      await writeFile(join(dir, 'bad.css'), 'button.x{display:none} nav a{display:none}');
      res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.hiddenInteractiveRules, 2);
    });
  });

  it('does not flag non-interactive class/container selectors as hidden interactive controls', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'r.css'), '.filter-toggle{display:none}.site-header .eyebrow{display:none}.filter-shell{display:none}.filter-block > summary::-webkit-details-marker{display:none}');
      let res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      let data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.hiddenInteractiveRules, 0);

      await writeFile(join(dir, 'r2.css'), '.filter-toggle-bar{display:none}.btn.primary{display:none}[role="button"]{display:none}');
      res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.hiddenInteractiveRules, 2);
    });
  });

  it('does not flag Svelte 5 legacy-mode components but catches mixed runes + legacy syntax', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ devDependencies: { svelte: '^5.0.0' } }));
      await writeFile(join(dir, 'Legacy.svelte'), `<script>\n  export let a = 1;\n  $: b = a + 1;\n</script>`);
      let res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      let data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.deepEqual(data.svelte.violations, []);

      await writeFile(join(dir, 'Mixed.svelte'), `<script>\n  let a = $state(1);\n  export let b = 2;\n  $: c = a + b;\n</script>`);
      res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.svelte.violations.length, 2);
    });
  });

  it('extracts tables from all Dexie .stores() blocks', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'db.js'), `
        db.version(1).stores({ memos: '++id, title' });
        db.version(2).stores({ memos: '++id, title', tags: '++id, name' });
      `);
      const res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.deepEqual(data.contract.dexieTables, ['memos', 'tags']);
    });
  });

  it('excludes !important inside @media (prefers-reduced-motion: reduce)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'a.css'), `
        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after {
            animation-duration: 0.01ms !important;
            transition-duration: 0.01ms !important;
          }
        }
        .foo { color: red !important; }
      `);
      const res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.importantCount, 1);
    });
  });

  it('reports v5.0 interaction UX signals (focus-visible, reduced-motion, skip link, zoom, aria-live)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'index.html'), `<!doctype html><html><head><meta name="viewport" content="width=device-width, user-scalable=no"></head>
<body><a href="#main" class="skip-link">跳到主要内容</a><main id="main"><div aria-live="polite"></div></main></body></html>`);
      await writeFile(join(dir, 'a.css'), '.btn{transition:opacity 200ms} .btn:focus-visible{outline:2px solid #000} input{font-size:14px}');
      const res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.ux.hasAnimation, true);
      assert.equal(data.ux.prefersReducedMotion, false);
      assert.equal(data.ux.focusVisibleRules, 1);
      assert.equal(data.ux.zoomDisabled, true);
      assert.equal(data.ux.skipLink, true);
      assert.equal(data.ux.ariaLiveRegions, 1);
      assert.equal(data.ux.safeAreaInsets, 0);
      assert.equal(data.ux.focusOutlineSuppress, 0);

      await writeFile(join(dir, 'a.css'), '.btn{transition:opacity 200ms} .btn:focus{outline:none}');
      const res2 = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res2.status, 0);
      const data2 = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data2.ux.focusVisibleRules, 0);
      assert.equal(data2.ux.focusOutlineSuppress, 1);

      // 「跳过」业务文案 / 脚本注释 / 普通跳过按钮不是 skip link，不得误报
      await writeFile(join(dir, 'index.html'), '<html><body><button>跳过</button><p>重复则跳过</p><script>console.log("跳过自动清理")</script></body></html>');
      await writeFile(join(dir, 'a.css'), '.btn:focus-visible{outline:2px solid #000}');
      const res3 = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res3.status, 0);
      const data3 = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data3.ux.skipLink, false);
    });
  });

  it('ignores transition: all 0s in nonCompositedTransitions and detects lost shortcuts in --verify', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 't.css'), '.x { transition: all 0s ease; } .y { transition: width 200ms; }');
      await writeFile(join(dir, 'k.js'), 'if (e.key === "Escape") close();');
      let res = runNode(STATIC, [dir, '--save-baseline', '--out', dir]);
      assert.equal(res.status, 0);
      let data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.css.nonCompositedTransitions.count, 1);

      await writeFile(join(dir, 'k.js'), '// shortcut removed');
      res = runNode(STATIC, [dir, '--verify', '--out', dir]);
      assert.equal(res.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.ok(data.missingHooks.some((h) => h.type === 'shortcuts' && h.value === 'Escape'));
    });
  });
});
