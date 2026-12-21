import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = join(ROOT, 'bin', 'static-audit.mjs');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ui-critic-sec-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runNode(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

async function scan(dir, extra = []) {
  const res = runNode(STATIC, [dir, '--out', dir, ...extra]);
  const data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
  return { res, sec: data.security.innerHTMLInterpolation, data };
}

describe('static-audit security.innerHTMLInterpolation', () => {
  it('does NOT flag escaped interpolation (escapeHtml / esc / escapeAttr / literal ternary / resolved-fragment var)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'a.js'), [
        'el.innerHTML = `<div>${escapeHtml(name)}</div>`;',
        'el.innerHTML = `<span>${esc(user.title)}</span>`;',
        'el.innerHTML = `<i data-x="${escapeAttr(x)}"></i>`;',
        "el.innerHTML = '<b>' + escapeHtml(it.name) + '</b>' + (on ? ' a' : ' b');",
        "el.innerHTML = `<i class=\"${active ? 'on' : 'off'}\"></i>`;",
        "var card = '<article>' + escapeHtml(title) + '</article>';",
        'el.innerHTML = card;', // 一级回溯到已转义拼接 → 安全
      ].join('\n'));
      const { res, sec } = await scan(dir);
      assert.equal(res.status, 0);
      assert.equal(sec.count, 0, JSON.stringify(sec.samples));
    });
  });

  it('flags unescaped interpolation in template, concat, insertAdjacentHTML, outerHTML and document.write', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'b.js'), [
        'el.innerHTML = `<div>${user.name}</div>`;',           // 成员访问未转义
        "box.innerHTML = '<a data-id=\"' + id + '\">x</a>';",  // 拼接裸变量
        "list.insertAdjacentHTML('beforeend', `<li>${item}</li>`);",
        'wrap.outerHTML = `<h1>${title}</h1>`;',
        'document.write(`<p>${msg}</p>`);',
      ].join('\n'));
      const { res, sec } = await scan(dir);
      assert.equal(res.status, 0);
      assert.equal(sec.count, 5, JSON.stringify(sec.samples));
      // 行号与 reason 正确
      const lines = sec.samples.map((s) => s.line).sort((a, b) => a - b);
      assert.deepEqual(lines, [1, 2, 3, 4, 5]);
      assert.ok(sec.samples.some((s) => s.reason === 'dynamic-html-source'));
      assert.ok(sec.samples.some((s) => s.reason === 'identifier-not-escaped'));
      assert.ok(sec.samples.every((s) => s.file === 'b.js'));
    });
  });

  it('does NOT flag static HTML template, textContent, createElement, or outerHTML getter (non-sinks)', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'c.js'), [
        'el.innerHTML = `<div class="x"><b>纯静态结构</b></div>`;',
        "el.innerHTML = '<ul><li>a</li></ul>';",
        'el.textContent = user.name;',                 // textContent 非 sink
        "el.insertAdjacentText('beforeend', name);",   // insertAdjacentText 非 sink
        'const snap = el.outerHTML;',                  // getter 读取非 sink
        "const node = document.createElement('div'); node.textContent = user.name;",
      ].join('\n'));
      const { res, sec } = await scan(dir);
      assert.equal(res.status, 0);
      assert.equal(sec.count, 0, JSON.stringify(sec.samples));
    });
  });

  it('--verify reports only NEW risk (baseline existing findings do not count as regression until count grows)', async () => {
    await withTempDir(async (dir) => {
      // 保存基线：1 处风险
      await writeFile(join(dir, 'v.js'), "el.innerHTML = `<div>${user.name}</div>`;");
      let r = runNode(STATIC, [dir, '--save-baseline', '--out', dir]);
      assert.equal(r.status, 0);
      let data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.security.innerHTMLInterpolation.count, 1);

      // 未新增：count 持平 → 不判增长
      r = runNode(STATIC, [dir, '--verify', '--out', dir]);
      assert.equal(r.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.security.innerHTMLInterpolation.count, 1);
      assert.equal(data.security.innerHTMLInterpolation.baselineCount, 1);
      assert.equal(data.security.innerHTMLInterpolation.increased, false);

      // 新增一处未转义插值 → count 增长 → increased=true
      await writeFile(join(dir, 'v.js'), [
        "el.innerHTML = `<div>${user.name}</div>`;",
        "box.innerHTML = '<a>' + rawTitle + '</a>';",
      ].join('\n'));
      r = runNode(STATIC, [dir, '--verify', '--out', dir]);
      assert.equal(r.status, 0);
      data = JSON.parse(await readFile(join(dir, 'static-audit.json'), 'utf8'));
      assert.equal(data.security.innerHTMLInterpolation.count, 2);
      assert.equal(data.security.innerHTMLInterpolation.increased, true);
      // 既有字段不受影响
      assert.equal(data.contractIntact, true);
    });
  });
});
