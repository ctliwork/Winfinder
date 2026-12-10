import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
const helper = source.indexOf('  async function nativeBackgroundItems(');
const start = helper < 0 ? source.indexOf('  async function nativeMenu(') : helper;
const end = source.indexOf('  async function showProperties(', start);
const nativeMenu = source.slice(start, end);

for (const [label, entries, options, expected] of [
  ['file', [{ path: '/files/A.txt' }], {}, ['/files/A.txt']],
  ['multi-selection', [{ path: '/files/A.txt' }, { path: '/files/B.txt' }], {}, ['/files/A.txt', '/files/B.txt']],
  ['background', [], { background: true }, ['/files']],
  ['extended menu', [{ path: '/files/A.txt' }], { shift: true }, ['/files/A.txt']],
]) {
  test(`[IT-017/CHG-018] ${label} preserves the native shell menu and supplies view commands only for backgrounds`, async () => {
    const calls = [];
    const context = vm.createContext({
      state: { cwd: '/files', search: {} }, HOME: 'home',
      P: { dirname: () => '/files' }, norm: (p) => p, isVirtual: () => false,
      closeMenu() {}, toast() {}, setTimeout() {},
      clipboardFiles: async () => ({ paths: ['/source/A.txt'] }),
      viewItems: () => [{ label: '以直欄顯示', check: true, action() {} }],
      sortItems: () => [{ label: 'header', disabled: true }, { label: '依名稱', action() {} }],
      GROUPS: [['none', '無'], ['kind', '類型']], groupFor: () => 'none',
      viewMode: () => 'columns', undoStack: [], setGroup() {}, refresh() {}, paste() {}, undo() {},
      api: { nativeMenu: async (...args) => { calls.push(args); return ''; } },
    });
    vm.runInContext(nativeMenu, context);
    await context.nativeMenu(entries, { ...options,
      items: [{ label: 'Winfinder custom command', action() { throw Error('must not run'); } }],
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(Array.from(calls[0][0]), expected);
    assert.equal(calls[0][1], !!options.background);
    assert.equal(calls[0][2], !!options.shift);
    if (options.background) {
      assert.deepEqual(Array.from(calls[0][3], (i) => i.label), ['檢視', '排序方式', '分組依據', '重新整理', '貼上', '復原']);
      assert.equal(calls[0][3].find((i) => i.label === '貼上').disabled, false);
    } else assert.equal(calls[0][3].length, 0, 'item menus remain entirely native');
  });
}

test('[IT-017/CHG-018] native background actions route to the clicked folder and honor clipboard state', async () => {
  const calls = [];
  let choice = '貼上';
  let clip = { paths: ['/source/A.txt'] };
  const context = vm.createContext({
    state: { cwd: '/files/child', search: {} }, HOME: 'home', norm: (p) => p,
    closeMenu() {}, toast() {}, setTimeout() {}, clipboardFiles: async () => clip,
    viewItems: () => [{ label: '以直欄顯示', action: () => calls.push('view') }],
    sortItems: (dir) => [{ label: '依名稱', action: () => calls.push(['sort', dir]) }],
    GROUPS: [['none', '無'], ['kind', '類型']], groupFor: () => 'none',
    setGroup: (key, dir) => calls.push([key, dir]), viewMode: () => 'columns', undoStack: [],
    refresh: () => calls.push('refresh'), paste: () => calls.push('paste'), undo() {},
    api: { nativeMenu: async (paths, background, shift, extras) => {
      const item = extras.flatMap((i) => i.children.length ? i.children : [i]).find((i) => i.label === choice);
      assert.ok(item, choice);
      return item.disabled ? '' : `app:${item.id}`;
    } },
  });
  vm.runInContext(nativeMenu, context);
  for (choice of ['貼上', '重新整理', '以直欄顯示', '依名稱', '類型']) await context.nativeMenu([], { background: true });
  clip = null; choice = '貼上';
  await context.nativeMenu([], { background: true });
  assert.deepEqual(calls, ['paste', 'refresh', 'view', ['sort', '/files/child'], ['kind', '/files/child']]);
});

