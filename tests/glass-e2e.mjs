// Real Windows/WebView2 smoke checks for the glass chrome and responsive layout.
// Run after: npx tauri build --debug --no-bundle
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const out = path.resolve('e2e-glass');
const files = path.join(out, 'files');
fs.mkdirSync(path.join(files, 'Projects'), { recursive: true });
for (const name of ['A.txt', 'B.txt', 'C.txt']) fs.writeFileSync(path.join(files, name), name);
for (const name of ['01-folder', '02-folder', '03-folder']) fs.mkdirSync(path.join(files, name), { recursive: true });
fs.writeFileSync(path.join(files, 'Readme.txt'), 'Winfinder\nGlass interface preview\n');
const deepNames = Array.from({ length: 6 }, (_, i) => `Depth-${i + 1}`);
const deep = path.join(files, 'Projects', ...deepNames);
fs.mkdirSync(deep, { recursive: true });
fs.writeFileSync(path.join(deep, 'Deep-preview.txt'), 'Fixed preview width');
const exe = path.resolve('src-tauri/target/debug/Winfinder.exe');
const port = 9223;
const proc = spawn(exe, [`--dir=${files}`], {
  env: { ...process.env, WINFINDER_DEVTOOLS_PORT: String(port) },
  stdio: 'ignore',
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser;
const report = [];
const errors = [];
try {
  for (let i = 0; i < 60; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      break;
    } catch { await sleep(500); }
  }
  assert.ok(browser, 'WebView2 DevTools connection');
  // The DevTools port can be ready before WebView2 creates its first target.
  let page;
  for (let i = 0; i < 120; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
    if (page) break;
    await sleep(250);
  }
  assert.ok(page, 'app page');
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForSelector('#app');
  await page.evaluate(() => {
    const k = 'winfinder:prefs';
    const prefs = JSON.parse(localStorage.getItem(k) || '{}');
    Object.assign(prefs, { theme: 'light', view: 'columns', rememberView: false,
      autoUpdate: false, nativePreview: false, menuStyle: 'finder', colPreview: true, paneW: 320, colW: 220, colWidthV: 0, colWidths: {} });
    localStorage.setItem(k, JSON.stringify(prefs));
  });
  await page.reload();
  await page.waitForSelector('.crow');
  assert.equal(await page.locator('.colw').first().evaluate(el => el.offsetWidth), 200, 'old global default migrates to 200px');
  const cdp = await page.context().newCDPSession(page);
  const nativeMaterial = await page.evaluate(() => window.__finderEnv.material);
  assert.equal(await page.locator('#btn-trash').isDisabled(), true, 'delete disabled without a selection');
  for (const theme of ['light', 'dark', 'system']) {
    await page.evaluate((theme) => {
      const k = 'winfinder:prefs';
      const prefs = JSON.parse(localStorage.getItem(k));
      prefs.theme = theme;
      localStorage.setItem(k, JSON.stringify(prefs));
    }, theme);
    await page.reload();
    await page.waitForSelector('.crow');
    for (const width of [1180, 900, 680]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height: 740, deviceScaleFactor: 1, mobile: false,
      });
      await page.waitForTimeout(200);
      const layout = await page.evaluate(() => {
        const rect = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        const style = (selector) => getComputedStyle(document.querySelector(selector));
        return {
          width: innerWidth, height: innerHeight,
          main: rect('#main'), toolbar: rect('#toolbar'), more: rect('#btn-more'), trash: rect('#btn-trash'),
          close: rect('.cap.close'), pathbar: rect('#pathbar'), status: rect('#statusbar'),
          tab: rect('.tab.active'), content: rect('#content'),
          sidebarFilter: style('#sidebar').backdropFilter,
          bodyBackground: style('body').backgroundColor,
          contentBackground: style('#body').backgroundColor,
          text: style('body').color,
          tabRadius: style('.tab.active').borderRadius,
          outerPanels: ['#main', '#sidebar'].map((s) => ({
            radius: style(s).borderRadius, shadow: style(s).boxShadow,
            border: style(s).borderWidth, margin: style(s).margin,
          })),
          material: document.documentElement.dataset.material,
          theme: document.documentElement.dataset.theme || 'system',
        };
      });
      assert.equal(layout.theme, theme);
      assert.equal(layout.material, nativeMaterial);
      assert.ok(layout.sidebarFilter.includes('blur'), 'sidebar blur');
      assert.ok(layout.more.right <= layout.main.right + 1, 'more button fits');
      assert.ok(layout.trash.width > 0 && layout.trash.x >= layout.main.x && layout.trash.right <= layout.main.right + 1, 'delete button remains visible at both widths');
      assert.ok(layout.close.right <= layout.main.right + 1, 'caption fits');
      assert.ok(layout.more.x >= layout.main.x, 'more button remains visible');
      assert.ok(layout.pathbar.height > 0 && Math.abs(layout.pathbar.y - layout.toolbar.bottom) <= 1, 'path bar sits directly below toolbar');
      assert.ok(layout.pathbar.bottom <= layout.content.y + 1, 'path bar precedes file content');
      assert.ok(layout.status.y >= layout.content.bottom - 1 && layout.status.bottom <= layout.height + 1, 'status stays below content');
      assert.ok(layout.content.height > 200, 'usable file area');
      assert.equal(layout.tabRadius, '9px', 'floating rounded tab');
      for (const panel of layout.outerPanels) {
        assert.deepEqual(panel, { radius: '0px', shadow: 'none', border: '0px', margin: '0px' },
          'outer panels have no inset rounded frame');
      }
      if (nativeMaterial === 'acrylic') {
        assert.equal(layout.bodyBackground, 'rgba(0, 0, 0, 0)', 'desktop can show through shell');
      }
      const name = `${theme}-${width}`;
      const image = await page.screenshot({ path: path.join(out, `${name}.png`), type: 'png' });
      // Two small JPEG previews in the job log allow visual inspection without
      // downloading the artifact; full-resolution PNGs are kept in the artifact.
      if (width === 1180 && theme !== 'system') {
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 55, scale: 'css' });
        console.log(`GLASS_SHOT ${name} ${jpeg.toString('base64')}`);
      }
      report.push({ name, ...layout, screenshotBytes: image.length });
      // Expanding search must not push the new delete button off-screen.
      await page.click('#search');
      const trashFitsSearch = await page.evaluate(() => {
        const main = document.querySelector('#main').getBoundingClientRect();
        const trash = document.querySelector('#btn-trash').getBoundingClientRect();
        const more = document.querySelector('#btn-more').getBoundingClientRect();
        return trash.width > 0 && trash.left >= main.left && trash.right <= main.right + 1 &&
          more.right <= main.right + 1;
      });
      assert.ok(trashFitsSearch, 'delete and more remain visible with search expanded');
      await page.keyboard.press('Escape');
      // Menus must remain legible and wholly on-screen at both widths.
      await page.click('#btn-more');
      await page.waitForSelector('#menu:not([hidden])');
      const menu = await page.locator('#menu').boundingBox();
      assert.ok(menu.x >= 0 && menu.x + menu.width <= width + 1, 'menu horizontal fit');
      assert.ok(menu.y >= 0 && menu.y + menu.height <= 741, 'menu vertical fit');
      await page.keyboard.press('Escape');
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  // Shift+arrows must extend/shrink a range without navigating into folders.
  const selectedNames = () => page.locator('.crow.sel .nm').allTextContents();
  const expectSelection = async (names) => {
    await page.waitForFunction((names) => {
      const actual = [...document.querySelectorAll('.crow.sel .nm')].map((e) => e.textContent);
      return JSON.stringify(actual) === JSON.stringify(names);
    }, names);
    assert.deepEqual(await selectedNames(), names);
  };
  const selectA = () => page.locator('.crow .nm', { hasText: /^A[.]txt$/ }).first().click();
  await selectA();
  await page.keyboard.press('Shift+ArrowDown');
  await expectSelection(['A.txt', 'B.txt']);
  await page.keyboard.press('Shift+ArrowDown');
  await expectSelection(['A.txt', 'B.txt', 'C.txt']);
  await page.keyboard.press('Shift+ArrowUp');
  await expectSelection(['A.txt', 'B.txt']);
  await page.keyboard.press('Shift+ArrowUp');
  await expectSelection(['A.txt']);
  await page.keyboard.press('Shift+ArrowUp');
  // The anchor stays A.txt when extending in the opposite direction.
  await expectSelection(['Projects', 'A.txt']);
  await selectA();
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expectSelection(['A.txt', 'B.txt', 'C.txt']);
  await page.keyboard.press('ArrowDown');
  await expectSelection(['Readme.txt']);
  // Starting in an ancestor column, then shrinking to one folder, must not
  // reopen that folder or discard the anchor.
  await page.locator('.crow .nm', { hasText: /^01-folder$/ }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.col').length === 2);
  await page.keyboard.press('Shift+ArrowDown');
  await expectSelection(['01-folder', '02-folder']);
  assert.equal(await page.locator('.col').count(), 1);
  await page.keyboard.press('Shift+ArrowUp');
  await expectSelection(['01-folder']);
  assert.equal(await page.locator('.col').count(), 1);
  // Queue key repeats while navigating out of an ancestor column.
  await page.locator('.crow .nm', { hasText: /^01-folder$/ }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.col').length === 2);
  await page.keyboard.down('Shift');
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.up('Shift');
  await expectSelection(['01-folder', '02-folder', '03-folder']);
  // List view retains the same range semantics.
  await page.click('#view-seg [data-view="list"]');
  await page.locator('.lrow', { hasText: 'A.txt' }).first().click();
  await page.keyboard.press('Shift+ArrowDown');
  await page.waitForFunction(() => document.querySelectorAll('.lrow.sel').length === 2);
  assert.deepEqual(await page.locator('.lrow.sel .nm').allTextContents(), ['A.txt', 'B.txt']);
  await page.keyboard.press('Shift+ArrowUp');
  await page.waitForFunction(() => document.querySelectorAll('.lrow.sel').length === 1);
  await page.click('#view-seg [data-view="columns"]');
  report.push({ name: 'shift-arrow-selection', passed: true });
  // Toolbar delete uses the existing recycle-bin operation and remains undoable.
  await selectA();
  await page.keyboard.press('Shift+ArrowDown');
  await expectSelection(['A.txt', 'B.txt']);
  assert.equal(await page.locator('#btn-trash').isEnabled(), true, 'delete enabled for selected files');
  await page.click('#btn-trash');
  await page.waitForFunction(() => document.querySelector('#btn-trash').disabled &&
    ![...document.querySelectorAll('.crow .nm')].some((e) => ['A.txt', 'B.txt'].includes(e.textContent)) &&
    document.querySelector('#toast').textContent.includes('已將 2 個項目丟到資源回收筒'));
  assert.equal(fs.existsSync(path.join(files, 'A.txt')), false, 'A moved to recycle bin');
  assert.equal(fs.existsSync(path.join(files, 'B.txt')), false, 'B moved to recycle bin');
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => ['A.txt', 'B.txt'].every((name) =>
    [...document.querySelectorAll('.crow .nm')].some((e) => e.textContent === name)));
  assert.equal(fs.readFileSync(path.join(files, 'A.txt'), 'utf8'), 'A.txt', 'undo restores file contents');
  assert.equal(fs.readFileSync(path.join(files, 'B.txt'), 'utf8'), 'B.txt', 'undo restores both files');
  report.push({ name: 'toolbar-delete-and-undo', passed: true });
  // Check file navigation and preview after the shell/layout changes.
  await page.locator('.crow', { hasText: 'Projects' }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.col').length >= 2);
  await page.locator('.crow', { hasText: 'Readme.txt' }).first().click();
  await page.waitForFunction(() => document.querySelector('.col-preview .pv-name')?.textContent === 'Readme.txt');
  // [ST-019/CHG-015] A resized right preview is steady while only the folder
  // viewport moves into a deep hierarchy and back.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 740, deviceScaleFactor: 1, mobile: false });
  const grip = await page.locator('#pane-resizer').boundingBox();
  assert.ok(grip, 'preview resizer is available in column view');
  await page.mouse.move(grip.x + 2, grip.y + 40);
  await page.mouse.down();
  await page.mouse.move(grip.x - 98, grip.y + 40, { steps: 5 });
  await page.mouse.up();
  const fixed = await page.locator('.col-preview').boundingBox();
  assert.ok(Math.abs(fixed.width - 420) <= 1, 'user can resize the fixed preview');
  // [ST-023/CHG-017] A child inherits the parent width unless explicitly resized.
  const widths = () => page.locator('.colw').evaluateAll(cols => cols.map(w => w.offsetWidth));
  const dragColumn = async (index, delta, all = false) => {
    const grip = page.locator('.colw .col-grip').nth(index);
    await grip.scrollIntoViewIfNeeded();
    const rect = await grip.boundingBox();
    assert.ok(rect, 'column resize handle exists');
    await page.mouse.move(rect.x + rect.width / 2, rect.y + 40);
    if (all) await page.keyboard.down('Alt');
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width / 2 + delta, rect.y + 40, { steps: 5 });
    await page.mouse.up();
    if (all) await page.keyboard.up('Alt');
  };
  assert.deepEqual(await widths(), [200]);
  await dragColumn(0, 60);
  assert.deepEqual(await widths(), [260]);
  await page.locator('.crow .nm', { hasText: /^Projects$/ }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.colw').length === 2);
  assert.deepEqual(await widths(), [260, 260], 'unremembered child inherits parent');
  await dragColumn(1, 50);
  assert.deepEqual(await widths(), [260, 310]);
  await dragColumn(0, 20);
  assert.deepEqual(await widths(), [280, 310], 'remembered child stays independent');
  const checkFixed = async () => {
    const rect = await page.locator('.col-preview').boundingBox();
    assert.ok(rect && Math.abs(rect.width - fixed.width) <= 1 && Math.abs(rect.x - fixed.x) <= 1, 'preview stays fixed');
  };
  for (const name of deepNames) {
    await page.locator('.crow .nm', { hasText: new RegExp(`^${name}$`) }).click();
    await page.waitForFunction((name) => {
      const cols = document.querySelectorAll('.colw');
      const last = cols[cols.length - 1];
      if (!last?.dataset.dir.endsWith(name)) return false;
      const r = last.getBoundingClientRect(), viewport = document.querySelector('#content').getBoundingClientRect();
      return r.left >= viewport.left - 1 && r.right <= viewport.right + 1;
    }, name);
    await checkFixed();
    assert.equal((await widths()).at(-1), 310, 'each unremembered descendant inherits 310px');
  }
  assert.ok(await page.locator('#content').evaluate((el) => el.scrollLeft > 0), 'deep hierarchy scrolls horizontally');
  await page.locator('.crow .nm', { hasText: /^Deep-preview[.]txt$/ }).click();
  await page.waitForFunction(() => document.querySelector('.col-preview .pv-name')?.textContent === 'Deep-preview.txt');
  await checkFixed();
  await page.locator('#content').evaluate((el) => { el.scrollLeft = 0; });
  await page.waitForTimeout(400);
  await checkFixed();
  assert.equal(await page.locator('#content').evaluate((el) => el.scrollLeft), 0, 'manual horizontal scroll is retained');
  await page.click('#btn-preview');
  await page.waitForSelector('.col-preview', { state: 'hidden' });
  await page.click('#btn-preview');
  await page.waitForSelector('.col-preview', { state: 'visible' });
  await checkFixed();
  assert.equal(await page.evaluate(() => Math.round(JSON.parse(localStorage.getItem('winfinder:prefs')).paneW)), 420);
  report.push({ name: 'fixed-column-preview-width', passed: true });
  // Return to the fixture root before the remaining independent tests.
  await page.locator('.crow .nm', { hasText: /^Readme[.]txt$/ }).first().click();
  await page.waitForFunction(() => document.querySelector('.col-preview .pv-name')?.textContent === 'Readme.txt');
  await page.locator('.crow .nm', { hasText: /^Projects$/ }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.colw').length === 2);
  assert.deepEqual(await widths(), [280, 310], 'explicit width persists after closing and reopening');
  // Alt+drag remains a global setting and clears individual overrides.
  await dragColumn(0, -40, true);
  assert.deepEqual(await widths(), [240, 240], 'Alt drag changes all columns');
  const prefsAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('winfinder:prefs')));
  assert.equal(prefsAfter.colW, 240);
  assert.deepEqual(prefsAfter.colWidths, {});
  report.push({ name: 'column-width-inheritance-and-global-setting', passed: true });
  await page.locator('.crow .nm', { hasText: /^Readme[.]txt$/ }).first().click();
  await page.waitForFunction(() => document.querySelector('.col-preview .pv-name')?.textContent === 'Readme.txt');
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await page.keyboard.press('Control+t');
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  await page.keyboard.press('Control+w');
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 1);
  await page.keyboard.press('Control+,');
  await page.waitForSelector('#dlg-window.settings');
  await page.locator('[data-sec="look"]').click();
  await page.locator('[data-pref="theme"]').selectOption('dark');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.keyboard.press('Escape');
  // [ST-001/BUG-001] New folders keep their selected name and input focus
  // across watcher notifications until the user explicitly completes editing.
  // The native popup itself is outside WebView2; inject its command result.
  for (const [menuStyle, mode] of [['finder', 'columns'], ['windows', 'list']]) {
    await page.evaluate(({ menuStyle, mode }) => {
      const prefs = JSON.parse(localStorage.getItem('winfinder:prefs'));
      Object.assign(prefs, { menuStyle, view: mode, rememberView: false });
      localStorage.setItem('winfinder:prefs', JSON.stringify(prefs));
    }, { menuStyle, mode });
    await page.reload();
    await page.waitForSelector(mode === 'columns' ? '.crow' : '.lrow');
    if (menuStyle === 'windows') {
      await page.evaluate(() => { window.fsApi.nativeMenu = async () => 'newfolder'; });
    }
    const area = await page.locator(mode === 'columns' ? '.col' : '#content').first().boundingBox();
    await page.mouse.click(area.x + 20, area.y + area.height - 20, { button: 'right' });
    if (menuStyle === 'finder') {
      await page.locator('#menu .mi', { hasText: '新增資料夾' }).click();
    }
    const input = page.locator('input.rename');
    await input.waitFor({ state: 'visible' });
    const original = await input.inputValue();
    assert.ok(original.length > 0, 'new folder has an editable default name');
    assert.equal(fs.existsSync(path.join(files, original)), true, 'folder is created once before editing');
    assert.deepEqual(await input.evaluate((e) => [e.selectionStart, e.selectionEnd]),
      [0, original.length], 'whole folder name is selected');
    const typed = `Renamed-${menuStyle}`;
    await input.fill(typed);
    // A real filesystem notification during editing must not replace the input.
    fs.writeFileSync(path.join(files, `watch-${menuStyle}.txt`), 'watcher notification');
    await page.waitForTimeout(1200);
    assert.equal(await input.inputValue(), typed, 'draft survives watcher updates');
    assert.equal(await input.evaluate((e) => document.activeElement === e), true, 'rename keeps focus');
    assert.equal(fs.existsSync(path.join(files, typed)), false, 'typing alone does not commit');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('input.rename'));
    await page.waitForFunction((name) => [...document.querySelectorAll('.nm, .label')].some((e) => e.textContent === name), typed);
    assert.equal(fs.existsSync(path.join(files, typed)), true, 'Enter commits the folder name');
    assert.equal(fs.existsSync(path.join(files, original)), false, 'temporary name is replaced');
    report.push({ name: `new-folder-rename-${menuStyle}-${mode}`, passed: true });
  }
  // [ST-033/CHG-026] Top path bar keeps editable navigation and breadcrumbs.
  const projectPath = path.join(files, 'Projects');
  await page.keyboard.press('Control+l');
  await page.locator('#path-input').waitFor({ state: 'visible' });
  await page.locator('#path-input').fill(projectPath);
  await page.keyboard.press('Enter');
  await page.waitForFunction(p => document.querySelector('#pathbar .crumb:last-child')?.dataset.path?.toLowerCase() === p.toLowerCase(), projectPath);
  await page.locator('#pathbar .crumb').filter({ hasText: /^files$/ }).click();
  await page.waitForFunction(p => document.querySelector('#pathbar .crumb:last-child')?.dataset.path?.toLowerCase() === p.toLowerCase(), files);
  await page.keyboard.press('Control+l');
  await page.locator('#path-input').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#path-input').count(), 0, 'Escape restores breadcrumb mode');
  report.push({ name: 'top-address-bar-navigation', passed: true });
  console.log('TOP_PATHBAR_PASS');
  // [ST-034/CHG-027] Long paths fold their middle levels and expand on resize.
  const longNames = Array.from({ length: 5 }, (_, i) => 'Overflow-' + (i + 1) + '-long-folder-name');
  const longPath = path.join(files, ...longNames);
  fs.mkdirSync(longPath, { recursive: true });
  await page.keyboard.press('Control+l');
  await page.locator('#path-input').fill(longPath);
  await page.keyboard.press('Enter');
  await page.waitForFunction(p => document.querySelector('#pathbar .crumb:last-child')?.dataset.path?.toLowerCase() === p.toLowerCase(), longPath);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 740, deviceScaleFactor: 1, mobile: false });
  await page.locator('#pathbar .path-overflow').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const bar = document.querySelector('#pathbar'), current = bar.querySelector('.crumb:last-child');
    return innerWidth === 680 && current.getBoundingClientRect().right <= bar.getBoundingClientRect().right + 1;
  });
  const folded = await page.evaluate(() => {
    const bar = document.querySelector('#pathbar'), crumbs = [...bar.querySelectorAll('.crumb[data-path]')];
    const r = bar.getBoundingClientRect(), current = crumbs.at(-1).getBoundingClientRect();
    return { root: !crumbs[0].hidden, current: !crumbs.at(-1).hidden,
      currentFits: current.right <= r.right + 1,
      separators: bar.querySelectorAll('.crumb-sep:not([hidden])').length,
      visible: crumbs.filter(c => !c.hidden).length,
      hidden: crumbs.filter(c => c.hidden).map(c => ({ path: c.dataset.path, label: c.textContent.trim() })) };
  });
  assert.ok(folded.root && folded.current && folded.currentFits && folded.hidden.length > 0, 'root and current stay visible');
  assert.equal(folded.separators, folded.visible, 'no orphan separators in folded path');
  assert.equal(await page.locator('#pathbar .crumb:last-child').getAttribute('title'), longPath);
  await page.keyboard.press('Control+l');
  assert.equal(await page.locator('#path-input').inputValue(), longPath);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 2200, height: 740, deviceScaleFactor: 1, mobile: false });
  assert.equal(await page.locator('#path-input').inputValue(), longPath, 'resize preserves active input');
  await page.keyboard.press('Escape');
  await page.locator('#pathbar .path-overflow').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#pathbar .crumb[hidden]').count(), 0);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 740, deviceScaleFactor: 1, mobile: false });
  await page.locator('#pathbar .path-overflow').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const bar = document.querySelector('#pathbar'), current = bar.querySelector('.crumb:last-child');
    return innerWidth === 680 && current.getBoundingClientRect().right <= bar.getBoundingClientRect().right + 1;
  });
  const hiddenNow = await page.locator('#pathbar .crumb[hidden]').evaluateAll(cs => cs.map(c => c.dataset.path));
  assert.ok(hiddenNow.length > 0, 'second resize hides intermediate ancestors');
  await page.evaluate(() => {
    window.__breadcrumbEvents = [];
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      document.addEventListener(type, ev => {
        window.__breadcrumbEvents.push({ type, target: ev.target.className?.baseVal ?? ev.target.className, 
          x: ev.clientX, y: ev.clientY, path: ev.composedPath().map(el => el.id || el.className?.baseVal || el.className || el.nodeName).slice(0, 5) });
      }, { capture: true, once: true });
    }
  });
  await page.locator('#pathbar .path-overflow').click();
  const menu = await page.evaluate(() => ({ 
    events: window.__breadcrumbEvents,
    hidden: document.querySelector('#menu').hidden,
    paths: [...document.querySelectorAll('#menu .mi[title]')].map(el => el.title),
    actualHidden: [...document.querySelectorAll('#pathbar .crumb[hidden]')].map(c => c.dataset.path),
  }));
  console.log('BREADCRUMB_MENU', JSON.stringify(menu));
  assert.equal(menu.hidden, false, 'overflow menu opens');
  assert.deepEqual(errors, [], 'no renderer error while opening overflow menu');
  assert.deepEqual(menu.paths, menu.actualHidden, 'menu lists exactly the currently hidden ancestors');
  const target = { path: menu.paths.find(p => p.includes('Overflow-')) || menu.paths.at(-1) };
  const menuItem = page.locator('#menu .mi[title]').nth(menu.paths.indexOf(target.path));
  await menuItem.click();
  await page.waitForFunction(p => document.querySelector('#pathbar .crumb:last-child')?.dataset.path?.toLowerCase() === p.toLowerCase(), target.path);
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  report.push({ name: 'breadcrumb-overflow', passed: true, hidden: folded.hidden.length });
  console.log('BREADCRUMB_OVERFLOW_PASS');
  // [ST-031/BUG-022] Exercise real WebView2 preview lifecycle repeatedly.
  await cdp.send('HeapProfiler.collectGarbage');
  const heapBefore = await cdp.send('Runtime.getHeapUsage');
  const previewStress = await page.evaluate(async () => {
    const pane = document.createElement('div');
    document.body.appendChild(pane);
    const helpers = { fileUrl: () => 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="16" height="16"%3E%3Crect width="16" height="16" fill="blue"/%3E%3C/svg%3E' };
    let aborted = 0;
    try {
      for (let i = 0; i < 120; i++) {
        const prev = pane._zoomAbort;
        await window.Preview.fill(pane, { ext: 'svg', path: 'stress-' + i }, { helpers });
        if (prev?.signal.aborted) aborted++;
        if (!pane._zoomAbort || pane.querySelectorAll('img').length !== 1 || pane.querySelectorAll('.zbar').length !== 1) throw new Error('preview lifecycle');
      }
      const last = pane._zoomAbort;
      window.Preview.release(pane);
      if (last.signal.aborted) aborted++;
      return { aborted, children: pane.childElementCount };
    } finally {
      window.Preview.release(pane);
      pane.remove();
    }
  });
  await cdp.send('HeapProfiler.collectGarbage');
  const heapAfter = await cdp.send('Runtime.getHeapUsage');
  assert.deepEqual(previewStress, { aborted: 120, children: 0 });
  report.push({ name: 'preview-lifecycle-stress', passed: true, iterations: 120,
    jsHeapBefore: heapBefore.usedSize, jsHeapAfter: heapAfter.usedSize });
  console.log('PREVIEW_LIFECYCLE_PASS', JSON.stringify({ ...previewStress, heapBefore: heapBefore.usedSize, heapAfter: heapAfter.usedSize }));
  // Reduced transparency and high contrast must offer opaque readable surfaces.
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
  assert.equal(await page.locator('#sidebar').evaluate((e) => getComputedStyle(e).backdropFilter), 'none');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  assert.equal(await page.locator('#sidebar').evaluate((e) => getComputedStyle(e).backdropFilter), 'none');
  assert.deepEqual(errors, [], 'no renderer errors');
  console.log('GLASS_RESULT', JSON.stringify({ passed: true, nativeMaterial, report }));
} finally {
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ report, errors }, null, 2));
  await browser?.close().catch(() => {});
  spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
}

