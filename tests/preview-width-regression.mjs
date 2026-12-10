import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (name) => fs.readFileSync(new URL(`../renderer/${name}`, import.meta.url), 'utf8');
const source = read('app.js');
const html = read('index.html');
const css = read('styles.css');
function fn(name) {
  const start = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `${name} exists`);
  const rest = source.slice(start + 1);
  const end = rest.search(/\n  (?:async )?function \w+\(/);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}

test('[IT-035/CHG-015] column preview is a non-shrinking sibling of the folder viewport', () => {
  assert.match(html, /<\/section>\s*<div id="pane-resizer"><\/div>\s*<aside[^>]+class="col-preview"/);
  assert.match(css, /\.col-preview\s*\{[^}]*width:\s*var\(--pane-w, 320px\)[^}]*flex:\s*none/s);
  assert.doesNotMatch(fn('renderColumns'), /view\.insertBefore\(w, preview\)/);
});

test('[IT-036/CHG-015] native preview is not clipped by the folder viewport', () => {
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
  const content = { getBoundingClientRect: () => rect(0, 0, 600, 500) };
  const col = { getBoundingClientRect: () => rect(600, 0, 1000, 500) };
  const media = { getBoundingClientRect: () => rect(620, 20, 980, 420), closest: (s) => s === '.col-preview' ? col : null };
  const ctx = vm.createContext({ content, devicePixelRatio: 1 });
  vm.runInContext(fn('nativeRects'), ctx);
  const result = ctx.nativeRects(media);
  assert.ok(result, 'native preview remains visible outside the folder scroller');
  assert.deepEqual(JSON.parse(JSON.stringify(result.host)), { x: 620, y: 20, w: 360, h: 400 });
});

test('[IT-037/CHG-015] the newest column is revealed even when its parent cannot fit', () => {
  const targets = [];
  const content = { clientWidth: 260, scrollLeft: 0 };
  const ctx = vm.createContext({ content, glideTo: (...args) => targets.push(args) });
  vm.runInContext(fn('revealColumn'), ctx);
  ctx.revealColumn({ offsetLeft: 1100, offsetWidth: 220 });
  assert.deepEqual(targets.pop(), [1060, 1320]);
  content.clientWidth = 120;
  ctx.revealColumn({ offsetLeft: 1100, offsetWidth: 220 });
  assert.deepEqual(targets.pop(), [1100, 1320], 'show the names at the start of a too-wide column');
  content.clientWidth = 600;
  content.scrollLeft = 1000;
  ctx.revealColumn({ offsetLeft: 440, offsetWidth: 220 });
  assert.deepEqual(targets.pop(), [440, 1040], 'keyboard navigation can reveal an earlier column');
});

test('[IT-038/CHG-015] closing the fixed pane invalidates its pending native preview', () => {
  let closed = 0, hidden = 0;
  const media = {};
  const columnPreview = { contains: (e) => e === media, _key: 'file', innerHTML: 'preview' };
  const ctx = vm.createContext({
    columnPreview, native: { el: media }, nativeHide: () => { hidden++; },
    document: { body: { classList: { toggle: (_, on) => { if (!on) closed++; } } } },
  });
  vm.runInContext(fn('syncColumnPane'), ctx);
  ctx.syncColumnPane(true);
  assert.equal(columnPreview._key, 'file');
  assert.equal(hidden, 0);
  ctx.syncColumnPane(false);
  assert.equal(closed, 1);
  assert.equal(hidden, 1);
  assert.equal(columnPreview._key, undefined);
  assert.equal(columnPreview.innerHTML, '');
});
