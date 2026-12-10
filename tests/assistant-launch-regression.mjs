import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
const bridge = fs.readFileSync(new URL('../renderer/bridge-tauri.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../renderer/styles.css', import.meta.url), 'utf8');
function fn(name) {
  const start = source.search(new RegExp('^  (?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0);
  const rest = source.slice(start + 1);
  const end = rest.search(/\n  (?:async )?function \w+\(/);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}
test('[IT-039/CHG-016] CLI actions capture the right-clicked directory and fixed commands', () => {
  const calls = [];
  const ctx = vm.createContext({ isWin: true, isTauri: true, api: { termOpen() {} }, HOME: '::home', PC: '::pc',
    openTerminalTab: (...args) => calls.push(args) });
  vm.runInContext(fn('assistantLauncherItems'), ctx);
  const dir = 'C:\\Work & [project]';
  const items = ctx.assistantLauncherItems(dir);
  assert.equal(items.length, 2);
  items.forEach(item => item.action());
  assert.deepEqual(calls, [[dir, 'claude'], [dir, 'codex']]);
  for (const special of ['::home', '::pc', '', null]) assert.equal(ctx.assistantLauncherItems(special).length, 0);
  ctx.isTauri = false;
  assert.equal(ctx.assistantLauncherItems(dir).length, 0);
});
test('[IT-040/CHG-016] terminal tabs do not accept arbitrary launcher text and ordinary tabs still work', async () => {
  const original = { id: 1 };
  const opened = [];
  const ctx = vm.createContext({ api: { termOpen() {} }, newTabState: () => ({}), state: original,
    tabs: [original], termSeq: 0, lastBg: null, content: {scrollTop: 11}, showTerm: t => opened.push(t),
    termDir: () => 'C:\\work' });
  vm.runInContext(fn('openTerminalTab'), ctx);
  await ctx.openTerminalTab('C:\\other', 'codex; exit');
  assert.equal(opened.length, 0);
  await ctx.openTerminalTab('C:\\project', 'codex');
  assert.equal(opened[0].term.dir, 'C:\\project');
  assert.equal(opened[0].term.launcher, 'codex');
  await ctx.openTerminalTab();
  assert.equal(opened[1].term.launcher, null);
  assert.equal(opened[1].term.dir, 'C:\\work');
});
test('[IT-041/CHG-016] launcher identity is forwarded to the native command and terminal spacing is reserved', () => {
  assert.match(source, /api\.termOpen\(term\.id, term\.dir, xt\.cols, xt\.rows, prefs\.shell \|\| 'auto', term\.launcher\)/);
  assert.match(bridge, /invoke\('term_open', \{ id, cwd, cols, rows, shell, launcher \}\)/);
  assert.match(css, /\.term \{[^}]*padding: 8px 6px 24px 12px/);
});
