import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const out = path.resolve('e2e-native-drag');
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, 'Drag.txt');
fs.writeFileSync(file, 'Native drag fixture');
const child = spawn(path.resolve('src-tauri/target/debug/Winfinder.exe'), [`--dir=${out}`], {
  env: { ...process.env, WINFINDER_DEVTOOLS_PORT: '9239' }, stdio: ['ignore', 'ignore', 'pipe'],
});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser, page;
let sourceTrace = '';
child.stderr.on('data', (chunk) => { sourceTrace = (sourceTrace + chunk).slice(-15000); });
try {
  for (let i = 0; i < 100 && !page; i++) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:9239');
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
    } catch { /* Wait for WebView2. */ }
    if (!page) await pause(200);
  }
  assert.ok(page, 'real Winfinder WebView is available');
  await page.waitForSelector('#app');
  await page.evaluate((dir) => {
    const key = 'winfinder:prefs';
    const prefs = JSON.parse(localStorage.getItem(key) || '{}');
    localStorage.setItem(key, JSON.stringify({ ...prefs, view: 'list', rememberView: false,
      autoUpdate: false, nativePreview: false, startup: 'custom', startDir: dir }));
  }, out);
  await page.reload();
  const row = page.locator('.lrow .nm').filter({ hasText: /^Drag[.]txt$/ });
  await row.waitFor();
  await page.evaluate(() => {
    window.__dragEvents = [];
    for (const type of ['pointerdown', 'mousedown', 'dragstart', 'pointercancel', 'pointerup']) {
      document.addEventListener(type, (event) => {
        window.__dragEvents.push({ type, trusted: event.isTrusted,
          target: event.target?.className, item: !!event.target?.closest?.('.item') });
      }, true);
    }
  });
  const point = await row.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return { x: Math.ceil((b.left + 8) * devicePixelRatio), y: Math.round((b.top + b.height / 2) * devicePixelRatio) };
  });
  const hwnd = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-Process -Id ${child.pid}).MainWindowHandle.ToInt64()`], { encoding: 'utf8' });
  const handle = hwnd.stdout.trim();
  assert.match(handle, /^[1-9]\d*$/, hwnd.stderr);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
    "& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath 'tests/native-drag-probe.ps1'))) " +
      `-Source ${handle} -ClientX ${point.x} -ClientY ${point.y} -File '${file.replaceAll("'", "''")}'`], { encoding: 'utf8', timeout: 25000 });
  console.log(result.stdout);
  await new Promise((resolve) => setImmediate(resolve));
  if (result.status !== 0) {
    console.log('SOURCE EVENTS', await page.evaluate(() => window.__dragEvents));
    console.log('SOURCE TRACE', sourceTrace);
  }
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.match(result.stdout, /NATIVE DRAG PASS/);
  assert.match(result.stdout, /NATIVE CLICK PASS/);
} finally {
  if (page) await page.screenshot({ path: path.join(out, 'page.png'), timeout: 3000 }).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
}
