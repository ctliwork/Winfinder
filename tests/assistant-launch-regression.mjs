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
    terminalPanelMode: () => false, termDir: () => 'C:\\work' });
  vm.runInContext(fn('insertTab') + '\n' + fn('openTerminalTab'), ctx);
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

test('[IT-044/BUG-019] Shift+Enter writes one LF, ordinary Enter stays with xterm', () => {
  const calls = [];
  let keyboard;
  const ctx = vm.createContext({
    terminalPanelMode: () => false, term: { id: 7, alive: true }, api: { termWrite: (...args) => calls.push(args) },
    xt: { attachCustomKeyEventHandler: fn => { keyboard = fn; }, hasSelection: () => false },
  });
  const start = source.indexOf('    xt.attachCustomKeyEventHandler(');
  const end = source.indexOf('\n    attachTerminalClipboard(', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), ctx);
  let prevented = 0;
  const event = (props = {}) => ({ type: 'keydown', key: 'Enter', shiftKey: false, ctrlKey: false,
    altKey: false, metaKey: false, isComposing: false, preventDefault: () => prevented++, ...props });
  assert.equal(keyboard(event({ shiftKey: true })), false);
  assert.deepEqual(calls, [[7, '\n']]);
  assert.equal(prevented, 1);
  for (const props of [{}, { shiftKey: true, ctrlKey: true }, { shiftKey: true, altKey: true },
    { shiftKey: true, metaKey: true }, { shiftKey: true, isComposing: true }, { shiftKey: true, keyCode: 229 },
    { shiftKey: true, type: 'keyup' }, { shiftKey: true, type: 'keypress' }]) {
    assert.equal(keyboard(event(props)), true);
  }
  assert.equal(calls.length, 1);
});

test('[IT-045/CHG-020] new tabs append within their own ordered group', () => {
  const a = { id: 1 }, b = { id: 2, term: {} }, c = { id: 3 }, d = { id: 4, term: {} };
  const ctx = vm.createContext({ tabs: [a, b] });
  vm.runInContext(fn('insertTab') + '\n' + fn('moveTabWithinGroup'), ctx);
  ctx.insertTab(c); ctx.insertTab(d);
  assert.deepEqual(ctx.tabs.map(t => t.id), [1, 3, 2, 4]);
  ctx.moveTabWithinGroup(d, 0);
  assert.deepEqual(ctx.tabs.map(t => t.id), [1, 3, 4, 2]);
  ctx.moveTabWithinGroup(a, 99);
  assert.deepEqual(ctx.tabs.map(t => t.id), [3, 1, 4, 2]);
});

test('[IT-046/CHG-020] locked tabs cannot be closed accidentally or by close others', async () => {
  const locked = { id: 1, locked: true }, term = { id: 2, term: {} }, keep = { id: 3 };
  const ended = [], remembered = [];
  const ctx = vm.createContext({ tabs: [locked, keep, term], state: keep,
    terminalPanelMode: () => false, toast() {}, rememberClosed: t => remembered.push(t.id), endTerm: t => ended.push(t.id),
    switchTab: async () => {}, renderTabs() {} });
  vm.runInContext(fn('closeTab') + '\n' + fn('closeOtherTabs'), ctx);
  await ctx.closeTab(locked);
  assert.equal(ctx.tabs.length, 3);
  await ctx.closeOtherTabs(keep);
  assert.deepEqual(ctx.tabs.map(t => t.id), [1, 3]);
  assert.deepEqual(ended, [2]);
  assert.deepEqual(remembered, [2]);
});

test('[IT-047/CHG-020] file tab lock persists and reset preserves live locked terminals', async () => {
  const folder = { id: 1, cwd: '/folder', search: {}, locked: true };
  const terminal = { id: 2, term: {}, locked: true };
  const unlocked = { id: 3, cwd: '/other', search: {} };
  const ended = [], switched = [];
  const ctx = vm.createContext({ tabs: [folder, unlocked, terminal], state: unlocked,
    terminalPanelMode: () => false, G: {}, prefs: {}, HOME: 'home', $: () => null, savePrefs() {}, startupDir: () => 'home',
    endTerm: t => ended.push(t.id), switchTab: async t => switched.push(t.id), renderTabs() {} });
  vm.runInContext(fn('saveSession') + '\n' + fn('resetTabs'), ctx);
  ctx.saveSession();
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.prefs.session.tabs)), [{ dir: '/folder', locked: true }, { dir: '/other', locked: false }]);
  await ctx.resetTabs();
  assert.deepEqual(ctx.tabs.map(t => t.id), [1, 2]);
  assert.deepEqual(ended, [3]);
  assert.deepEqual(switched, [1]);
});

test('[IT-048/CHG-021] window close requires confirmation for every terminal tab, including inactive and locked', async () => {
  const folder = { id: 1 }, term = { id: 2, term: {}, locked: true };
  const calls = [];
  let approve;
  const ctx = vm.createContext({ tabs: [folder, term], closePromptPending: false,
    dialogOpen: () => false, toast: () => {},
    confirmDialog: (message, label, options) => { calls.push({ message, label, options }); return new Promise(r => { approve = r; }); },
    W: { finishClose: async () => calls.push('closed') } });
  const start = source.indexOf('  async function requestWindowClose(');
  assert.ok(start >= 0);
  vm.runInContext(source.slice(start, source.indexOf("  $('#caption').addEventListener", start)), ctx);
  const cancelled = ctx.requestWindowClose();
  await ctx.requestWindowClose(); // repeated close cannot stack prompts
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.defaultCancel, true);
  approve(false); await cancelled;
  assert.equal(calls.length, 1);
  const confirmed = ctx.requestWindowClose(); approve(true); await confirmed;
  assert.equal(calls.at(-1), 'closed');
  ctx.tabs = [folder]; await ctx.requestWindowClose();
  assert.equal(calls.at(-1), 'closed'); assert.equal(calls.length, 4);
});

test('[IT-049/BUG-020] composition caret uses the native input selection offset, including retained text', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fn('terminalImeCaretOffset'), ctx);
  const offset = ctx.terminalImeCaretOffset;
  assert.equal(offset('中文測試', 'old中文測試', 3, 3, 'none', 3), 0);
  assert.equal(offset('中文測試', 'old中文測試', 5, 5, 'none', 3), 2);
  assert.equal(offset('中文測試', 'old中文測試', 4, 6, 'backward', 3), 1);
  assert.equal(offset('中文測試', 'old中文測試', 7, 7, 'none', 3), 4);
  assert.equal(offset('中文', '中文中文', 3, 3, 'none', 2), 1);
  assert.match(source, /attachTerminalImeCaret\(xt, el\)/);
  assert.match(css, /\.term \.ime-caret\s*\{/);
});



test('[IT-053/BUG-023] one physical right-click pastes once even when contextmenu repeats', async () => {
  const listeners = new Map(), pasted = [], copied = [];
  let selection = '';
  const el = { addEventListener(type, handler, capture) { listeners.set(type, { handler, capture }); } };
  const xt = { hasSelection: () => !!selection, getSelection: () => selection,
    clearSelection() { selection = ''; }, paste(text) { pasted.push(text); }, focus() {} };
  const term = { alive: true };
  const ctx = vm.createContext({ el, xt, term, navigator: { clipboard: {
    readText: async () => 'clip', writeText: async text => copied.push(text),
  } } });
  // This branch also runs against the old inline handler to reproduce the bug.
  if (source.includes('function attachTerminalClipboard(')) {
    vm.runInContext(fn('attachTerminalClipboard') + '\nattachTerminalClipboard(el, xt, term);', ctx);
  } else {
    const start = source.indexOf("    el.addEventListener('contextmenu', async (ev) => {", source.indexOf('  function startTerm('));
    vm.runInContext(source.slice(start, source.indexOf('    xt.onData(', start)), ctx);
  }
  const emit = async type => {
    const event = { button: 2, pointerId: 1, preventDefault() {}, stopImmediatePropagation() {} };
    await listeners.get(type)?.handler(event);
  };
  const click = async () => {
    await emit('pointerdown'); await emit('pointerup');
    await emit('contextmenu'); await emit('contextmenu');
  };
  await click();
  assert.deepEqual(pasted, ['clip']);
  await click();
  assert.deepEqual(pasted, ['clip', 'clip'], 'two separate clicks both paste');
  selection = 'selected';
  await click();
  assert.deepEqual(copied, ['selected']);
  assert.deepEqual(pasted, ['clip', 'clip'], 'copy does not also paste');
  await emit('pointerdown'); await emit('pointercancel'); await emit('pointerup');
  assert.deepEqual(pasted, ['clip', 'clip'], 'cancelled gesture does not paste');
});

test('[IT-055/CHG-028] panel opening does not replace the active folder state', async () => {
  const folder = { id: 1, cwd: 'C:\\work' };
  const opened = [];
  const ctx = vm.createContext({ api: { termOpen() {} }, newTabState: () => ({id: 2}),
    state: folder, tabs: [folder], termSeq: 0, terminalPanelMode: () => true,
    activatePanelTerm: t => opened.push(t), termDir: () => folder.cwd });
  vm.runInContext(fn('insertTab') + '\n' + fn('openTerminalTab'), ctx);
  await ctx.openTerminalTab(undefined, 'claude');
  assert.equal(ctx.state, folder);
  assert.equal(ctx.tabs.length, 2);
  assert.equal(opened[0].term.launcher, 'claude');
  assert.equal(opened[0].term.dir, folder.cwd);
});
test('[IT-056/CHG-028] selected paths are inserted once without submit or clipboard', async () => {
  const calls = [], folder = { cwd: 'C:\\work' };
  const t = { term: { alive: true, xt: { focus: () => calls.push('focus'), paste: text => calls.push(text) } } };
  const ctx = vm.createContext({ state: folder, HOME: '::home', PC: '::pc', G: {},
    selectedEntries: () => [{path: 'C:\\work\\a b.txt'}, {path: 'C:\\work\\src'}, {path: 'C:\\work\\src'}],
    lastTerminal: () => t, terminalPanelMode: () => true, activatePanelTerm: x => calls.push(x),
    toast() {} });
  vm.runInContext(fn('terminalPathText') + '\n' + fn('pasteTerminalPaths') + '\n' + fn('sendTerminalContext'), ctx);
  await ctx.sendTerminalContext();
  assert.deepEqual(calls, [t, 'focus', '"C:\\work\\a b.txt" "C:\\work\\src"']);
  calls.length = 0;
  assert.equal(ctx.terminalPathText(['::home','::pc','a\nb','a\x1b','a\rb']), '');
  t.term.alive = false;
  await ctx.sendTerminalContext();
  assert.deepEqual(calls, []);
});
test('[IT-057/CHG-028] folder close-others does not end panel terminals', async () => {
  const folder = { id: 1 }, other = { id: 2 }, term = { id: 3, term: {} }, ended = [];
  const ctx = vm.createContext({ tabs: [folder, other, term], terminalPanelMode: () => true,
    switchTab: async () => {}, rememberClosed() {}, endTerm: t => ended.push(t.id), renderTabs() {} });
  vm.runInContext(fn('closeOtherTabs'), ctx);
  await ctx.closeOtherTabs(folder);
  assert.deepEqual(ctx.tabs.map(t => t.id), [1,3]);
  assert.deepEqual(ended, [2]);
});

test('[IT-058/CHG-028] custom context shortcut respects existing actions and physical letter keys', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fn('terminalContextChord'), ctx);
  const chord = (code, extra = {}) => ctx.terminalContextChord({ctrlKey: true, altKey: true, shiftKey: false, code, ...extra});
  assert.equal(chord('KeyI'), 'Ctrl+Alt+I');
  assert.equal(chord('KeyB', {altKey: false, shiftKey: true}), 'Ctrl+Shift+B');
  assert.equal(chord('KeyC'), '');
  assert.equal(chord('KeyN'), '');
  assert.equal(chord('KeyI', {isComposing: true}), '');
  assert.equal(chord('KeyI', {altKey: false}), '');
});
