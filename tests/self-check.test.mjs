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
