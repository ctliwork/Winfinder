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
let probe;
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
  const marker = path.join(out, 'drop-marker.txt');
  if (fs.existsSync(marker)) fs.unlinkSync(marker);
  probe = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command',
    "& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath 'tests/native-drag-probe.ps1'))) " +
      `-Source ${handle} -ClientX ${point.x} -ClientY ${point.y} -File '${file.replaceAll("'", "''")}' -DropMarker '${marker.replaceAll("'", "''")}'`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  probe.stdout.on('data', data => { stdout += data; });
  probe.stderr.on('data', data => { stderr += data; });
  const completion = new Promise(resolve => probe.on('close', status => resolve({status, stdout, stderr})));
  // [ST-030/BUG-021] While the target's Drop handler is blocked, main-thread
  // IPC must still complete. This command intentionally runs on the UI thread.
  for (let i = 0; i < 150 && !fs.existsSync(marker) && probe.exitCode === null; i++) await pause(100);
  if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== 'busy') {
    console.log('PROBE DIAGNOSTIC', JSON.stringify({ exitCode: probe.exitCode, stdout, stderr }));
    console.log('SOURCE TRACE', sourceTrace);
    console.log('SOURCE EVENTS', await Promise.race([page.evaluate(() => window.__dragEvents), pause(2000).then(() => 'renderer blocked')]));
  }
  assert.equal(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8'), 'busy', 'target is inside its slow drop callback');
  const response = await Promise.race([page.evaluate(async () => { await window.winApi.clearDragActivation(); return true; }), pause(1300).then(() => false)]);
  assert.equal(response, true, 'main UI thread responds during a slow external drop');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'busy', 'response precedes the external drop completion');
  console.log('NATIVE DRAG RESPONSIVE PASS');
  const result = await Promise.race([completion, pause(15000).then(() => ({status:-1,stdout,stderr:'drop probe timed out'}))]);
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
  if (probe?.exitCode === null) probe.kill();
  if (page) await page.screenshot({ path: path.join(out, 'page.png'), timeout: 3000 }).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
}

