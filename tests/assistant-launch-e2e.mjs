// Real Windows/WebView2/ConPTY check with local CLI stand-ins; no AI credentials or network needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const out = path.resolve('e2e-assistant-launch');
const root = path.join(out, 'workspace');
const alpha = path.join(root, 'Work & [Alpha]');
const beta = path.join(root, 'Work [Beta]');
const bin = path.join(out, 'bin');
for (const dir of [alpha, beta, bin]) fs.mkdirSync(dir, { recursive: true });
for (const tool of ['claude', 'codex']) {
  const marker = path.join(bin, tool + '.cwd');
  if (fs.existsSync(marker)) fs.unlinkSync(marker);
  const capture = tool === 'claude' ? `"${process.execPath}" "%~dp0capture.cjs"\r\n` : '';
  fs.writeFileSync(path.join(bin, tool + '.cmd'), '@echo off\r\n>"%~dp0' + tool + '.cwd" echo "%CD%"\r\necho WINFINDER_' + tool.toUpperCase() + '_READY\r\n' + capture);
}
const input = path.join(bin, 'claude.input');
const ready = path.join(bin, 'claude.input-ready');
for (const file of [input, ready]) if (fs.existsSync(file)) fs.unlinkSync(file);
fs.writeFileSync(path.join(bin, 'capture.cjs'), `
const fs = require('node:fs');
process.stdin.setRawMode(true);
process.stdin.on('data', data => fs.appendFileSync(${JSON.stringify(input)}, data));
process.stdin.resume();
fs.writeFileSync(${JSON.stringify(input)}, '');
fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
`);
fs.writeFileSync(path.join(bin, 'codex.ps1'), "throw 'Use the installed sibling cmd shim'\r\n");
const env = { ...process.env, WINFINDER_DEVTOOLS_PORT: '9231' };
const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
env[pathKey] = bin + path.delimiter + (env[pathKey] || '');
const proc = spawn(path.resolve('src-tauri/target/debug/Winfinder.exe'), ['--dir=' + root], { env, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let browser, page;
async function waitMarker(tool, dir) {
  const marker = path.join(bin, tool + '.cwd');
  for (let i = 0; i < 150 && !fs.existsSync(marker); i++) await sleep(200);
  if (!fs.existsSync(marker)) {
    const diagnostic = await page.evaluate(() => ({ calls: window.__launchCalls, terminals: window.__launchTerms.map(xt =>
      Array.from({length: xt.buffer.active.length}, (_, i) => xt.buffer.active.getLine(i)?.translateToString(true) || '').join('\n')) }));
    console.error('CLI_LAUNCH_DIAGNOSTIC', JSON.stringify(diagnostic));
  }
  assert.ok(fs.existsSync(marker), tool + ' startup command ran');
  const actual = fs.readFileSync(marker, 'utf8').trim().replace(/^"|"$/g, '');
  assert.equal(path.normalize(actual).toLowerCase(), dir.toLowerCase(), tool + ' correct working directory');
}
try {
  for (let i = 0; i < 120; i++) {
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:9231'); break; } catch { await sleep(500); }
  }
  assert.ok(browser, 'WebView2 connection');
  for (let i = 0; i < 120; i++) {
    page = browser.contexts().flatMap(c => c.pages()).find(p => !p.url().startsWith('devtools'));
    if (page) break;
    await sleep(250);
  }
  assert.ok(page, 'application page');
  await page.waitForSelector('#btn-terminal');
  // Wait for startup's session write before changing persisted preferences.
  await page.waitForFunction(root => {
    const prefs = JSON.parse(localStorage.getItem('winfinder:prefs') || '{}');
    return !!document.querySelector('#tabs .tab') && prefs.session?.tabs?.some(t => t.dir?.toLowerCase() === root.toLowerCase());
  }, root);
  await page.evaluate(({ alpha, beta, root }) => {
    const key = 'winfinder:prefs';
    const prefs = JSON.parse(localStorage.getItem(key) || '{}');
    Object.assign(prefs, { favorites: [alpha, beta], sidebarHidden: false, startup: 'custom', startDir: root, autoUpdate: false, shell: 'powershell', nativePreview: false });
    localStorage.setItem(key, JSON.stringify(prefs));
  }, { alpha, beta, root });
  await page.reload();
  await page.waitForSelector('#tabs .tab');
  await page.evaluate(() => {
    const Terminal = window.Terminal;
    window.__launchTerms = [];
    window.__launchCalls = [];
    window.Terminal = class extends Terminal { constructor(options) { super(options); window.__launchTerms.push(this); } };
    const open = window.fsApi.termOpen;
    window.fsApi.termOpen = async (...args) => {
      const result = await open(...args);
      window.__launchCalls.push({ args, result });
      return result;
    };
  });
  const folder = name => page.locator('#places .place').filter({ hasText: name }).first();
  await folder('Work & [Alpha]').waitFor();
  // [ST-020/CHG-016] Sidebar right click targets a folder without navigating there first.
  await folder('Work & [Alpha]').click({ button: 'right' });
  await page.locator('#menu').getByText('使用 Claude Code 開啟', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent.includes('Claude Code'));
  await waitMarker('claude', alpha);
  // [ST-023/BUG-019] Input reaches a real raw-mode Node CLI through xterm,
  // Tauri IPC and ConPTY. Shift+Enter must not send the submit byte (CR).
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await sleep(100);
  assert.ok(fs.existsSync(ready), 'raw CLI ready');
  await page.locator('.term.on .xterm-helper-textarea').focus();
  const start = fs.statSync(input).size;
  await page.keyboard.press('Shift+Enter');
  for (let i = 0; i < 100 && fs.statSync(input).size === start; i++) await sleep(100);
  assert.deepEqual([...fs.readFileSync(input).subarray(start)], [10], 'Shift+Enter reaches CLI as LF only');
  await page.keyboard.press('Enter');
  for (let i = 0; i < 100 && fs.statSync(input).size < start + 2; i++) await sleep(100);
  assert.deepEqual([...fs.readFileSync(input).subarray(start)], [10, 13], 'ordinary Enter remains CR');
  console.log('TERMINAL_KEY_PASS', JSON.stringify({ shiftEnter: 10, enter: 13 }));
  // [ST-029/BUG-020] Drive WebView2's actual composition events and selection.
  // The committed text must still reach the raw CLI only once.
  const cdp = await page.context().newCDPSession(page);
  const text = '中文測試';
  const caret = page.locator('.term.on .ime-caret');
  await cdp.send('Input.imeSetComposition', { text, selectionStart: 0, selectionEnd: 0 });
  await caret.waitFor({ state: 'visible' });
  const left = await caret.evaluate(el => el.getBoundingClientRect().left);
  await cdp.send('Input.imeSetComposition', { text, selectionStart: 2, selectionEnd: 2 });
  await page.waitForFunction(left => document.querySelector('.term.on .ime-caret')?.getBoundingClientRect().left > left + 5, left);
  const right = await caret.evaluate(el => el.getBoundingClientRect().left);
  await cdp.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 });
  await page.waitForFunction(right => document.querySelector('.term.on .ime-caret')?.getBoundingClientRect().left < right - 5, right);
  const beforeCommit = fs.statSync(input).size;
  await cdp.send('Input.insertText', { text });
  await caret.waitFor({ state: 'hidden' });
  for (let i = 0; i < 100 && fs.statSync(input).size < beforeCommit + Buffer.byteLength(text); i++) await sleep(100);
  assert.equal(fs.readFileSync(input).subarray(beforeCommit).toString('utf8'), text);
  await cdp.detach();
  console.log('IME_CARET_PASS', JSON.stringify({ left, right }));
  // [ST-032/BUG-023] A real right click must reach the raw CLI once.
  // Stub only the clipboard source to avoid desktop clipboard contention in CI.
  const clip = 'WINFINDER_PASTE_ONCE';
  await page.evaluate(clip => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { readText: async () => clip, writeText: async () => {} },
    });
  }, clip);
  const beforePaste = fs.statSync(input).size;
  const screen = page.locator('.term.on .xterm-screen');
  await screen.click({ button: 'right' });
  await screen.evaluate(el => {
    for (let i = 0; i < 2; i++) el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
  });
  for (let i = 0; i < 100 && fs.statSync(input).size < beforePaste + Buffer.byteLength(clip); i++) await sleep(100);
  await sleep(350);
  assert.equal(fs.readFileSync(input).subarray(beforePaste).toString('utf8'), clip, 'one right click sends clipboard once');
  await screen.click({ button: 'right' });
  for (let i = 0; i < 100 && fs.statSync(input).size < beforePaste + 2 * Buffer.byteLength(clip); i++) await sleep(100);
  await sleep(350);
  assert.equal(fs.readFileSync(input).subarray(beforePaste).toString('utf8'), clip.repeat(2), 'two distinct right clicks send two copies');
  await page.evaluate(() => { delete navigator.clipboard; });
  console.log('TERMINAL_RIGHT_PASTE_PASS');
  // [ST-021/CHG-016] The terminal has a real bottom inset.
  const spacing = await page.locator('.term.on').evaluate(el => ({
    padding: parseFloat(getComputedStyle(el).paddingBottom),
    bottom: el.getBoundingClientRect().bottom - el.querySelector('.xterm').getBoundingClientRect().bottom,
  }));
  assert.equal(spacing.padding, 24);
  assert.ok(spacing.bottom >= 23, 'terminal content does not touch the bottom');
  // [ST-035/CHG-028] Switch the running raw CLI to the bottom panel without restarting.
  await page.locator('.term.on .xterm-helper-textarea').focus();
  await page.keyboard.press('Control+,');
  // A recorded shortcut persists; reset restores the user's default.
  await page.locator('[data-terminal-shortcut]').focus();
  await page.keyboard.press('Control+Alt+j');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('winfinder:prefs')).terminalContextShortcut === 'Ctrl+Alt+J');
  await page.locator('[data-act="reset-terminal-shortcut"]').click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('winfinder:prefs')).terminalContextShortcut === 'Ctrl+Alt+I');
  await page.locator('select[data-pref="terminalPresentation"]').selectOption('panel');
  await page.locator('#dlg [data-act="close"]').click();
  await page.waitForSelector('body.term-panel-open #terminal-panel-header');
  await page.waitForSelector('#pane1', { state: 'visible' });
  assert.equal(await page.locator('#tabs .terminal-tabs .tab').count(), 0);
  assert.equal(await page.evaluate(() => window.__launchTerms.length), 1, 'same xterm instance');
  const layout = await page.evaluate(() => ({
    file: document.querySelector('#pane1').getBoundingClientRect().toJSON(),
    term: document.querySelector('#terms').getBoundingClientRect().toJSON(),
  }));
  assert.ok(layout.file.height > 0 && layout.term.height > 0 && layout.file.bottom < layout.term.top);
  const grip = await page.locator('#terminal-panel-grip').boundingBox();
  assert.ok(grip, 'resizable panel separator');
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 - 30, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('winfinder:prefs')).terminalPanelHeight > 280);
  // Folder navigation remains independent and the raw CLI receives the exact path without CR.
  await folder('Work [Beta]').click();
  await page.waitForFunction(() => document.querySelector('#title')?.textContent.includes('Work [Beta]'));
  const beforeContext = fs.statSync(input).size;
  await page.locator('#content').focus();
  await page.keyboard.press('Control+Alt+i');
  const expectedPath = '"' + beta + '"';
  for (let i = 0; i < 100 && fs.statSync(input).size < beforeContext + Buffer.byteLength(expectedPath); i++) await sleep(100);
  await sleep(150);
  assert.equal(fs.readFileSync(input).subarray(beforeContext).toString('utf8'), expectedPath);
  await page.locator('#terminal-panel-hide').click();
  await page.waitForSelector('#terms', { state: 'hidden' });
  await page.locator('#btn-terminal').click();
  await page.waitForSelector('.term.on .xterm');
  assert.equal(await page.evaluate(() => window.__launchTerms.length), 1, 'hide/reopen retains terminal instance');
  await page.locator('#btn-terminal').click({ button: 'right' });
  await page.locator('#menu').getByText('獨立分頁模式', { exact: true }).click();
  await page.waitForSelector('body.term-mode #tabs .terminal-tabs .tab.active');
  assert.equal(await page.evaluate(() => window.__launchTerms.length), 1, 'return to tab retains terminal instance');
  console.log('TERMINAL_PANEL_CONTEXT_PASS', JSON.stringify(layout));
  // [ST-024/CHG-020] New folder tabs stay in the left group even when a terminal is selected.
  await page.click('#tab-new');
  await page.waitForFunction(() => document.querySelectorAll('.folder-tabs .tab').length === 2);
  await page.locator('#tabs .tab').first().click();
  await folder('Work [Beta]').click();
  await page.waitForFunction(() => document.querySelector('#title')?.textContent.includes('Work [Beta]'));
  // [ST-022/CHG-016] Toolbar right click launches Codex in the current folder.
  await page.click('#btn-terminal', { button: 'right' });
  await page.locator('#menu').getByText('使用 Codex CLI 開啟', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent.includes('Codex CLI'));
  await waitMarker('codex', beta);
  await page.waitForSelector('.term.on .xterm');
  assert.equal(await page.locator('#tabs .tab').count(), 4, 'both CLI tabs retain the file tabs');
  const groups = await page.evaluate(() => {
    const folders = document.querySelector('.folder-tabs'), terminals = document.querySelector('.terminal-tabs');
    return { folders: [...folders.querySelectorAll('.tab')].map(t => t.textContent.trim()),
      terms: [...terminals.querySelectorAll('.tab')].map(t => t.textContent.trim()),
      left: folders.getBoundingClientRect().left, right: terminals.getBoundingClientRect().right,
      bar: document.querySelector('#tabs').getBoundingClientRect().toJSON() };
  });
  assert.equal(groups.folders.length, 2);
  assert.match(groups.terms[0], /Claude Code/); assert.match(groups.terms[1], /Codex CLI/);
  assert.ok(Math.abs(groups.left - groups.bar.left) <= 2 && Math.abs(groups.right - groups.bar.right) <= 2, 'groups align with opposite edges');
  // [ST-025/CHG-020] Lock prevents middle-click and bulk-close; unlocking allows closing.
  const folderTab = page.locator('.folder-tabs .tab').first();
  await folderTab.click({ button: 'right' });
  await page.locator('#menu').getByText('鎖定分頁', { exact: true }).click();
  await page.waitForSelector('.folder-tabs .tab.locked');
  await folderTab.click({ button: 'middle' });
  assert.equal(await page.locator('.folder-tabs .tab').count(), 2);
  const terminalTab = page.locator('.terminal-tabs .tab').last();
  await terminalTab.click({ button: 'right' });
  await page.locator('#menu').getByText('關閉其他分頁', { exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('#tabs .tab').length === 2);
  assert.equal(await page.locator('.folder-tabs .tab.locked').count(), 1);
  await folderTab.click({ button: 'right' });
  await page.locator('#menu').getByText('解除鎖定分頁', { exact: true }).click();
  await folderTab.click({ button: 'middle' });
  await page.waitForFunction(() => document.querySelectorAll('#tabs .tab').length === 1);
  console.log('TAB_GROUP_LOCK_PASS', JSON.stringify(groups));
  console.log('ASSISTANT_LAUNCH_PASS', JSON.stringify({ claude: alpha, codex: beta, spacing }));
} finally {
  await browser?.close().catch(() => {});
  spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
}


