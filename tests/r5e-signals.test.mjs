import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { computeThumbZone } from '../bin/probe.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = join(ROOT, 'bin', 'static-audit.mjs');
const GATE = join(ROOT, 'bin', 'gatekeeper.mjs');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ui-critic-r5e-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function runNode(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

describe('static-audit ux.dragAlternative（WCAG 2.5.7 参考信号）', () => {
  it('① 有 draggable / dragstart 且无键盘或按钮替代 → 报（missingAlternative ≥ 1）', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'index.html'), `<!doctype html><html><body>
<ul class="sortable">
  <li draggable="true" data-id="1">A</li>
  <li draggable="true" data-id="2">B</li>
</ul>
<script>
document.querySelector('.sortable').addEventListener('dragstart', (e) => { e.dataTransfer.setData('text', e.target.dataset.id); });
</script>
</body></html>`);
      const res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0, res.stderr);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      const drag = data.ux.dragAlternative;
      assert.ok(drag.count >= 1, JSON.stringify(drag));
      assert.ok(drag.missingAlternative >= 1, JSON.stringify(drag));
      assert.equal(drag.samples[0].hasAlternative, false);
      assert.ok(['draggable-attr', 'dragstart'].includes(drag.samples[0].kind));
    });
  });

  it('② 有拖动源且提供了 <input type=range> / 上移下移按钮替代 → 不报（missingAlternative = 0）', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'index.html'), `<!doctype html><html><body>
<input type="range" min="0" max="10" value="3" aria-label="音量">
<ul class="sortable">
  <li draggable="true" data-id="1">A <button aria-label="上移">↑</button></li>
  <li draggable="true" data-id="2">B <button aria-label="下移">↓</button></li>
</ul>
<script>
document.querySelector('.sortable').addEventListener('pointerdown', () => {});
document.querySelector('.sortable').addEventListener('pointermove', () => {});
</script>
</body></html>`);
      const res = runNode(STATIC, [dir, '--out', dir]);
      assert.equal(res.status, 0, res.stderr);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      const drag = data.ux.dragAlternative;
      assert.ok(drag.count >= 1, JSON.stringify(drag));
      assert.equal(drag.missingAlternative, 0, JSON.stringify(drag.samples));
      assert.ok(drag.samples.every((s) => s.hasAlternative === true));
    });
  });
});

describe('probe computeThumbZone 分段（假 rect 中心 y）', () => {
  it('③ top 0–25% / middle 25–75% / bottom 75–100% 分段与占比正确，top>60% 给软提示', () => {
    const vh = 1000;
    // 100→top, 250→middle(边界归 middle), 500→middle, 750→middle(边界归 middle), 900→bottom
    const z = computeThumbZone([100, 250, 500, 750, 900], vh);
    assert.equal(z.total, 5);
    assert.equal(z.top, 1);
    assert.equal(z.middle, 3);
    assert.equal(z.bottom, 1);
    assert.equal(z.topRatio, 0.2);
    assert.equal(z.middleRatio, 0.6);
    assert.equal(z.bottomRatio, 0.2);
    assert.equal(z.topHeavy, false);
    assert.equal(z.hint, null);

    // 视口外的 y 应被忽略
    const clipped = computeThumbZone([50, 50, 50, 2000, -30], vh);
    assert.equal(clipped.total, 3, '视口外坐标不计');
    assert.equal(clipped.top, 3);
    assert.equal(clipped.topHeavy, true, 'top 占比 100% 应触发偏顶部提示');
    assert.ok(clipped.hint);

    // 空输入安全
    const empty = computeThumbZone([], vh);
    assert.equal(empty.total, 0);
    assert.equal(empty.topHeavy, false);
    assert.equal(empty.topRatio, 0);
  });
});

describe('r5e 新信号不改变既有门禁口径', () => {
  it('④ 新增 dragAlternative / thumbZone 后 contractIntact 仍 true、cheatRisk 不变', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'app.js'), `localStorage.setItem('memo::v1', '1');
function handleSave(){ return 1; }
document.addEventListener('keydown', () => {});`);
      await writeFile(join(dir, 'index.html'), `<!doctype html><html><body>
<div draggable="true">拖我</div>
<button>上移</button>
</body></html>`);

      // 保存基准后用同样源码验证：契约未丢失，新信号不影响 contractIntact / cheatRisk
      let res = runNode(STATIC, [dir, '--save-baseline', '--out', dir]);
      assert.equal(res.status, 0, res.stderr);
      res = runNode(STATIC, [dir, '--verify', '--out', dir]);
      assert.equal(res.status, 0, res.stderr);
      const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.contractIntact, true);
      assert.equal(data.antiCheat.cheatRisk, false);
      assert.ok(data.ux.dragAlternative && typeof data.ux.dragAlternative.count === 'number');
      // 拖动源存在且有替代按钮（上移）→ 不判缺替代
      assert.equal(data.ux.dragAlternative.missingAlternative, 0);
    });
  });
});
