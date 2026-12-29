import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const src = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return src.slice(a, b);
}
function fixture() {
  const G = { treeOpen: new Set() };
  const state = { cwd: 'active' };
  const api = {};
  const app = new Function('G', 'state', 'api', `
    const isUnder = (p, root) => p === root, isShown = e => !e.hidden, sortEntries = a => a;
    ${section('  function createBudgetCache', '  const thumbCache')}
    ${section('  async function listDir', '  // Per-folder view')}
    ${section('  function subdirs', '  // Explorer-style')}
    return { dirCache, listDir, subdirs };
  `)(G, state, api);
  return { ...app, G, state, api };
}

test('CHG-033: expanded folders keep their children without pinning full listings', async () => {
  const { G, api, listDir, dirCache, subdirs } = fixture();
  api.list = async path => ({ ok: true, entries: [
    { path: path + '/child', name: 'child', isDir: true },
    { path: path + '/hidden', isDir: true, hidden: true },
    ...Array(4998).fill({ isDir: false }),
  ] });
  for (let i = 0; i < 20; i++) {
    G.treeOpen.add(String(i));
    await listDir(String(i));
  }
  assert.equal(dirCache.weight, 50000);
  assert.equal(dirCache.size, 10);
  assert.deepEqual(subdirs('0').map(e => e.path), ['0/child']);
  api.list = async () => ({ ok: true, entries: [] });
  await listDir('0', true);
  assert.deepEqual(subdirs('0'), []);
});

test('CHG-033: only the active folder may exceed the entry budget', async () => {
  const { api, listDir, dirCache } = fixture();
  api.list = async () => ({ ok: true, entries: Array(60000).fill({}) });
  await listDir('active');
  assert.equal((await listDir('other')).entries.length, 60000);
  assert.equal(dirCache.get('active').entries.length, 60000);
  assert.equal(dirCache.size, 1);
});

test('CHG-033: idle tabs release derived data and restore selection and scroll', async () => {
  const tab = cwd => ({ cwd, entries: [1], colLists: [[1]], homeItems: [1], search: {}, scroll: 125, sel: new Set(['file']) });
  const tabs = ['active', 'idle', 'terminal', 'search', 'busy', 'smart'].map(tab);
  tabs[2].term = { alive: true };
  tabs[3].search.results = [1];
  tabs[4].search.busy = true;
  tabs[5].search.smart = 'saved';
  const dropped = [];
  const content = { scrollTop: 50 };
  const app = new Function('tabs', 'content', 'dropped', `
    let state = tabs[0];
    const G = {}, HOME = 'home', isUnder = () => false;
    const dirCache = { delete: path => dropped.push(path) };
    const terminalPanelMode = () => false, showTerm = () => false, syncSearchUi = () => {};
    const watchCurrent = () => {}, render = async () => {};
    const listDir = async path => { state.loaded = path; };
    const computeEntries = () => { state.entries = [state.loaded]; };
    ${section('  const idleSince', '  setInterval(() => releaseIdleLists')}
    ${section('  async function switchTab', '  // Reopens the last session')}
    return { releaseIdleLists, switchTab };
  `)(tabs, content, dropped);
  app.releaseIdleLists(0);
  app.releaseIdleLists(59999);
  assert.equal(tabs[1].entries.length, 1);
  app.releaseIdleLists(60000);
  assert.deepEqual(dropped, ['idle']);
  assert.deepEqual(tabs.map(t => t.entries.length), [1, 0, 1, 1, 1, 1]);
  assert.deepEqual(tabs[1].colLists, []);
  assert.deepEqual(tabs[1].homeItems, []);
  await app.switchTab(tabs[1]);
  assert.deepEqual(tabs[1].entries, ['idle']);
  assert.equal(content.scrollTop, 125);
  assert.ok(tabs[1].sel.has('file'));
});

test('CHG-033: leaving columns drops old column lists', async () => {
  const state = { search: {}, entries: [], colLists: [[1]] };
  const render = new Function('state', `
    const I = { folder: () => "" }, G = {}, view = { style: {} }, glide = 0, window = { Preview: { release() {} } };
    const document = { body: { classList: { toggle() {} } } };
    const viewMode = () => 'list', $ = () => ({}), paneVisible = () => false;
    const syncColumnPane = () => {}, queueFolderSizes = () => {}, cancelAnimationFrame = () => {};
    ${section('  async function renderView', '  // A folder\'s explicit width')}
    return renderView;
  `)(state);
  await render(false);
  assert.deepEqual(state.colLists, []);
});

test('CHG-033: a visible parent column remains usable after cache eviction', async () => {
  const state = { cwd: 'child', entries: [] };
  const app = new Function('state', `
    const G = {}, ancestors = () => ['parent', 'child'], inColumnsMode = () => true;
    const canon = p => p, sortOf = () => ({}), groupFor = () => null;
    const groupItems = a => a, visibleOf = a => a;
    const dirCache = new Map(), P = { dirname: () => 'parent' };
    const listDir = async path => ({ entries: [{ path: path + '/item' }] });
    ${section('  async function renderColumns', '    const n = chain.length - 1;')}
    }
    ${section('  function entryOf', '  // What the content area shows')}
    return { renderColumns, entryOf };
  `)(state);
  await app.renderColumns();
  assert.equal(state.colLists.length, 2);
  assert.equal(app.entryOf('parent/item').path, 'parent/item');
});
