// Query the actual Tauri window; a process handle is not a visibility assertion.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const exe = path.resolve('src-tauri/target/debug/Winfinder.exe');
const out = path.resolve('e2e-visibility');
const files = path.join(out, 'files');
fs.mkdirSync(files, { recursive: true });
const env = { ...process.env, WINFINDER_DEVTOOLS_PORT: '9225' };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let proc, browser, page;
const results = [];
async function boot(args) {
  proc = spawn(exe, args, { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:9225');
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
      if (page) break;
    } catch { /* WebView2 is still starting. */ }
    await pause(200);
  }
  assert.ok(page, 'app page');
  await page.waitForSelector('#pathbar .crumb');
}
async function visible(value) {
  let actual;
  for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
    actual = await page.evaluate(() => window.__TAURI__.window.getCurrentWindow().isVisible());
    if (actual === value) break;
    await pause(100);
  }
  assert.equal(actual, value);
}
async function stop() {
  await browser?.close().catch(() => {});
  if (proc) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  browser = page = null;
}
async function openBackgroundTerminal() {
  await page.click('#btn-terminal');
  await page.waitForSelector('.terminal-tabs .tab.active');
  await page.locator('.folder-tabs .tab').first().click();
  await page.waitForSelector('.folder-tabs .tab.active');
}
async function closeConfirmation() {
  const dialog = page.locator('#dlg:not([hidden]):not(.closing) #dlg-window');
  await dialog.getByText(/目前有 \d+ 個終端機工作階段/).waitFor();
  await visible(true);
  return dialog;
}
try {
  await boot([`--dir=${files}`]);
  await page.evaluate((files) => {
    const prefs = JSON.parse(localStorage.getItem('winfinder:prefs') || '{}');
    Object.assign(prefs, { keepRunning: true, resetOnClose: true, autoUpdate: false,
      startup: 'custom', startDir: files });
    localStorage.setItem('winfinder:prefs', JSON.stringify(prefs));
  }, files);
  await page.reload();
  await page.waitForSelector('#pathbar .crumb');
  await visible(true);
  await page.click('#caption [data-act="close"]');
  await visible(false);
  assert.equal(proc.exitCode, null, 'close keeps the process running');
  results.push({ name: 'close hides the native window', passed: true });
  spawn(exe, [], { env, stdio: 'ignore' }).unref();
  await visible(true);
  assert.equal(proc.exitCode, null);
  results.push({ name: 'second launch reopens the native window', passed: true });
  // [ST-026/CHG-021] An inactive terminal still requires confirmation.
  await openBackgroundTerminal();
  await page.click('#caption [data-act="close"]');
  await closeConfirmation();
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), 'cancel');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#dlg').hidden || document.querySelector('#dlg').classList.contains('closing'));
  await visible(true);
  assert.equal(await page.locator('.terminal-tabs .tab').count(), 1);
  results.push({ name: 'cancel preserves terminal and native window', passed: true });
  // [ST-036/CHG-028] A hidden panel session still requires confirmation.
  await page.locator('#btn-terminal').click({ button: 'right' });
  await page.locator('#menu').getByText('底部面板模式', { exact: true }).click();
  await page.waitForSelector('body.term-panel-open #terminal-panel-header');
  await page.locator('#terminal-panel-hide').click();
  await page.waitForSelector('#terms', { state: 'hidden' });
  await page.click('#caption [data-act="close"]');
  const hiddenPanelConfirm = await closeConfirmation();
  await hiddenPanelConfirm.getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#dlg').hidden || document.querySelector('#dlg').classList.contains('closing'));
  await visible(true);
  await page.click('#btn-terminal');
  await page.waitForSelector('.term.on .xterm');
  await page.locator('#btn-terminal').click({ button: 'right' });
  await page.locator('#menu').getByText('獨立分頁模式', { exact: true }).click();
  await page.waitForSelector('.terminal-tabs .tab.active');
  results.push({ name: 'hidden panel retains the window-close guard and terminal', passed: true });
  // [ST-027/CHG-021] Native CloseRequested (also used by Alt+F4) must not bypass the guard.
  await page.evaluate(() => window.__TAURI__.window.getCurrentWindow().close());
  const confirm = await closeConfirmation();
  await confirm.getByRole('button', { name: '關閉視窗', exact: true }).click();
  await visible(false);
  assert.equal(proc.exitCode, null);
  spawn(exe, [], { env, stdio: 'ignore' }).unref();
  await visible(true);
  await page.waitForFunction(() => document.querySelectorAll('.terminal-tabs .tab').length === 0);
  results.push({ name: 'native close prompts before applying background close and reset', passed: true });
  await stop();

  await boot(['--background']);
  assert.equal(await page.evaluate(() => window.__finderEnv.background), true);
  await visible(false);
  assert.equal(proc.exitCode, null);
  results.push({ name: 'background launch remains hidden after page readiness', passed: true });
  spawn(exe, [], { env, stdio: 'ignore' }).unref();
  await visible(true);
  results.push({ name: 'normal launch reveals the background instance', passed: true });
  // [ST-028/CHG-021] When keep-running is disabled, actual process exit also waits for consent.
  await openBackgroundTerminal();
  await page.evaluate(() => window.__TAURI__.core.invoke('set_keep_running', { on: false }));
  await page.evaluate(() => window.__TAURI__.window.getCurrentWindow().close());
  const quit = await closeConfirmation();
  await quit.getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#dlg').hidden || document.querySelector('#dlg').classList.contains('closing'));
  await visible(true);
  assert.equal(proc.exitCode, null);
  await page.click('#caption [data-act="close"]');
  await closeConfirmation();
  await page.locator('#dlg-window').getByRole('button', { name: '關閉視窗', exact: true }).click().catch(error => {
    if (proc.exitCode === null) throw error;
  });
  for (let i = 0; i < 100 && proc.exitCode === null; i++) await pause(100);
  assert.equal(proc.exitCode, 0, 'confirmed close exits when keep-running disabled');
  results.push({ name: 'process exit only after confirmation', passed: true });
  console.log('WINDOW RESULT', JSON.stringify({ passed: true, results }));
} catch (error) {
  results.push({ passed: false, error: error.stack || String(error) });
  console.error('WINDOW FAILED', error);
  await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(results, null, 2));
  await stop();
}

