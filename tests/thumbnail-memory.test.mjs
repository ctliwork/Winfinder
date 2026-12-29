import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const source = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  function iconHtml('), source.indexOf('  // OneDrive (cloud files)'));
function fixture() {
  const nodes = Array.from({ length: 900 }, (_, i) => ({
    dataset: { thumb: String(i), px: '128' }, isConnected: true, innerHTML: '',
    querySelector() { return this.innerHTML.includes('<img') ? { remove: () => { this.innerHTML = ''; } } : null; },
  }));
  let observer;
  class Observer {
    constructor(callback) { observer = this; this.callback = callback; this.targets = new Set(); }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); }
    emit(elements, isIntersecting) {
      this.callback(elements.filter(el => this.targets.has(el)).map(target => ({ target, isIntersecting })), this);
    }
  }
  const cache = new Map();
  const api = { thumb: async p => 'url-' + p };
  const app = new Function('IntersectionObserver', '$$', 'thumbCache', 'api', `
    let thumbObserver;
    const content = {}, view = {}, thumbPending = new Map(), isWin = true;
    const winIcons = () => false, entryOf = path => ({ path, ext: 'jpg' });
    const scheduleImageLoad = fn => Promise.resolve(fn()), esc = String, I = { file: () => 'svg' };
    ${code}
    return { observeThumbs, iconHtml };
  `)(Observer, () => nodes, cache, api);
  app.observeThumbs();
  return { nodes, api, app, observer };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('CHG-032: scrolling keeps only nearby thumbnails mounted', async () => {
  const { nodes, observer, app, api } = fixture();
  for (let i = 0; i < nodes.length; i += 30) {
    if (i) observer.emit(nodes.slice(i - 30, i), false);
    observer.emit(nodes.slice(i, i + 30), true);
    await settle();
  }
  const mounted = nodes.filter(el => el.innerHTML.includes('<img')).length;
  console.log({ mounted });
  assert.equal(mounted, 30);
  assert.doesNotMatch(app.iconHtml({ path: '0', ext: 'jpg' }, 128), /<img/);
  api.thumb = () => assert.fail('Expected a cache hit');
  observer.emit([nodes[0]], true);
  await settle();
  assert.match(nodes[0].innerHTML, /url-0/);
});

test('CHG-032: late thumbnail cannot repopulate an offscreen row', async () => {
  const { nodes, observer, api } = fixture();
  let finish;
  api.thumb = () => new Promise(resolve => { finish = resolve; });
  observer.emit([nodes[0]], true);
  observer.emit([nodes[0]], false);
  finish('late');
  await settle();
  assert.equal(nodes[0].innerHTML, '');
});
