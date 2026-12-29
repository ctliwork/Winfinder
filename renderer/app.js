(() => {
  const api = window.fsApi;
  const P = window.pathApi;
  const W = window.winApi;
  const I = window.Icons;
  const esc = I.esc;

  // Tauri injects __finderEnv; the Electron shell passes the same values as URL params.
  const env = window.__finderEnv || Object.fromEntries(new URLSearchParams(location.search));
  const platform = env.platform;
  const isWin = platform === 'win32';
  const isTauri = !!window.__TAURI__;
  document.body.classList.add(`platform-${platform}`, `material-${env.material || 'none'}`);

  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });

  // ---------- preferences ----------
  const PREF_KEY = 'winfinder:prefs';
  const prefs = Object.assign({
    view: 'columns', icon: 72, sidebarW: 220, showHidden: false,
    sort: { key: 'name', dir: 1 }, accent: '#0a84ff', favorites: [], sidebarHidden: false,
    // Settings page
    startup: 'restore', startDir: '', newTab: 'home', theme: 'system', density: 'normal',
    showExt: true, foldersFirst: true, sizeBase: 1000, confirmTrash: false, autoUpdate: true, colPreview: true,
    rememberView: true, folderViews: {}, menuStyle: 'windows', calcSizes: false, smart: [], uiScale: 1, nativePreview: true,
    keepRunning: true, resetOnClose: true, runAtLogin: false,
    terminalFont: 'Cascadia Mono', terminalFontSize: 13, terminalPresentation: 'tab', terminalPanelHeight: 280, terminalContextShortcut: 'Ctrl+Alt+I',
  }, readPrefs());
  // Migrate the old 220px global default once; keep per-folder widths and
  // any other explicitly chosen global width.
  if (!prefs.colWidthV) {
    if (prefs.colW === 220) prefs.colW = 200;
    prefs.colWidthV = 1;
    savePrefs();
  }
  // Like Finder, reopen the last tabs. Earlier versions saved 'home' as the
  // default, so move that over once.
  if (!prefs.sessionV) { if (prefs.startup === 'home') prefs.startup = 'restore'; prefs.sessionV = 1; }
  function readPrefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } }
  function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* storage unavailable */ } }

  const ACCENTS = [
    ['#0a84ff', '藍色'], ['#a550a7', '紫色'], ['#f74f9e', '粉紅色'], ['#ff5257', '紅色'],
    ['#f7821b', '橘色'], ['#ffc600', '黃色'], ['#62ba46', '綠色'], ['#8c8c8c', '石墨色'],
  ];

  // ---------- state ----------
  const HOME = '::home';
  // Shared by all tabs.
  const G = { places: null, clip: null, renaming: null, dragging: null, space: new Map(), treeOpen: new Set(prefs.treeOpen || []) };
  // One per tab; `state` always points at the active tab.
  let tabSeq = 0;
  function newTabState() {
    return {
      id: ++tabSeq,
      cwd: null,
      history: [],
      hIndex: -1,
      entries: [],          // what the views show (sorted + filtered)
      homeItems: [],
      sel: new Set(),       // selected paths
      anchor: null,
      focus: null,
      colRoot: null,
      colActive: 0,
      colLists: [],
      search: { query: '', scope: 'folder', results: null, busy: false, filters: {} },
      scroll: 0,
      locked: false,
      view: null,           // this tab's view; null = the default (prefs.view)
    };
  }
  let state = newTabState();
  const tabs = [state];
  let panelTerm = null, panelOpen = false;
  // Bound derived caches by both count and estimated payload; active
  // directory listings remain complete, even when one folder is unusually large.
  function createBudgetCache(maxEntries, maxWeight, weigh, protect = () => false, retainNewest = false) {
    const map = new Map();
    let weight = 0;
    const remove = (key) => {
      const old = map.get(key);
      if (!old) return;
      weight -= old.weight;
      map.delete(key);
    };
    return {
      get size() { return map.size; },
      get weight() { return weight; },
      has: (key) => map.has(key),
      delete: remove,
      get(key) {
        const item = map.get(key);
        if (!item) return undefined;
        map.delete(key);
        map.set(key, item);
        return item.value;
      },
      set(key, value) {
        remove(key);
        const cost = weigh(value, key);
        if (cost > maxWeight && !retainNewest && !protect(key)) return;
        map.set(key, { value, weight: cost });
        weight += cost;
        for (const old of map.keys()) {
          if (map.size <= maxEntries && weight <= maxWeight) break;
          if ((retainNewest && key === old) || protect(old)) continue;
          remove(old);
        }
      },
      clear() { map.clear(); weight = 0; },
    };
  }
  const imageWeight = (url, key) => 2 * ((url?.length || 0) + key.length) + 64;
  const dirCache = createBudgetCache(160, 50000, (v) => Math.max(1, v.entries.length),
    (key) => key === (G.backgroundOwner || state).cwd);
  const treeChildren = new Map();
  function rememberChildren(dir, value) {
    if (!G.treeOpen.has(dir) || value.error) {
      treeChildren.delete(dir);
      return;
    }
    treeChildren.set(dir, value.entries.filter(e => e.isDir)
      .map(({ path, name, hidden, system }) => ({ path, name, hidden, system })));
  }
  const thumbCache = createBudgetCache(512, 32 * 1024 * 1024, imageWeight);
  // Only a handful of native image requests should be active at once.
  const imageJobs = [];
  let imageActive = 0;
  function scheduleImageLoad(load) {
    if (imageJobs.length >= 256) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      imageJobs.push({ load, resolve });
      pumpImageJobs();
    });
  }
  function pumpImageJobs() {
    while (imageActive < 4 && imageJobs.length) {
      const job = imageJobs.shift();
      imageActive++;
      Promise.resolve().then(job.load).then(job.resolve, () => job.resolve(null)).finally(() => {
        imageActive--;
        pumpImageJobs();
      });
    }
  }
  const thumbPending = new Map();

  const content = $('#content');
  const view = $('#view');
  const columnPreview = $('.col-preview');

  // ---------- helpers ----------
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  function isUnder(p, root) {
    if (!p || !root) return false;
    const a = norm(p); const b = norm(root);
    if (a === b) return true;
    return a.startsWith(b.endsWith(P.sep) ? b : b + P.sep);
  }
  // One spelling per folder: "C:\Users\me\" and "C:/Users/me" are both
  // "C:\Users\me" (a drive root keeps its separator). Mixed spellings made the
  // column view lose its first column and restart at the drive.
  function canon(p) {
    if (!p || p === HOME) return p;
    let q = isWin ? p.replace(/\//g, '\\') : p;
    const r = P.root(q);
    while (q.length > r.length && q.endsWith(P.sep)) q = q.slice(0, -1);
    return q;
  }
  function ancestors(dir, root) {
    dir = canon(dir);
    root = canon(root);
    const chain = [dir];
    let cur = dir;
    while (norm(cur) !== norm(root)) {
      const parent = P.dirname(cur);
      if (parent === cur) break;
      chain.unshift(parent);
      cur = parent;
    }
    return chain;
  }
  function baseName(p) { return P.basename(p) || p; }
  function namedPlaces() {
    const g = G.places;
    return g ? [...g.favorites, ...(g.pinned || []), ...(g.cloud || []), ...g.locations] : [];
  }
  function displayName(p) {
    const hit = namedPlaces().find((f) => norm(f.path) === norm(p));
    return hit ? hit.label : baseName(p);
  }
  // Folders pinned in the navigation pane: Explorer's Quick Access list plus
  // any pins kept by this app (used when Explorer's list can't be changed).
  function pinnedPlaces() {
    const list = [...(G.places?.pinned || [])];
    for (const p of prefs.favorites) {
      if (!list.some((f) => norm(f.path) === norm(p))) list.push({ path: p, label: baseName(p), icon: 'folder', custom: true });
    }
    return list;
  }
  function isPinned(p) { return pinnedPlaces().some((f) => norm(f.path) === norm(p)); }
  function specialBadge(p) {
    const fav = G.places?.favorites.find((f) => norm(f.path) === norm(p));
    return fav ? fav.icon : null;
  }

  // Name as shown in the views: without the extension when that's turned off.
  function shownName(e) {
    if (prefs.showExt || e.isDir || !e.ext) return e.name;
    const i = e.name.lastIndexOf('.');
    return i > 0 ? e.name.slice(0, i) : e.name;
  }

  function fmtSize(bytes) {
    if (bytes == null) return '--';
    const base = prefs.sizeBase === 1024 ? 1024 : 1000; // 1024 matches Explorer
    if (bytes < base) return `${bytes} 位元組`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = bytes; let u = -1;
    do { v /= base; u++; } while (v >= base && u < units.length - 1);
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
  }
  const timeFmt = new Intl.DateTimeFormat('zh-TW', { hour: 'numeric', minute: '2-digit' });
  const dateFmt = new Intl.DateTimeFormat('zh-TW', { year: 'numeric', month: 'long', day: 'numeric' });
  function fmtDate(ms) {
    if (!ms) return '--';
    const d = new Date(ms);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = (today - new Date(d).setHours(0, 0, 0, 0)) / 86400000;
    if (diff === 0) return `今天 ${timeFmt.format(d)}`;
    if (diff === 1) return `昨天 ${timeFmt.format(d)}`;
    return `${dateFmt.format(d)} ${timeFmt.format(d)}`;
  }
  const ERRORS = {
    EACCES: '沒有權限', EPERM: '沒有權限', ENOENT: '找不到項目', EBUSY: '檔案正在使用中',
    EXISTS: '已有相同名稱的項目', INVALID: '名稱包含無效字元', INTO_SELF: '不能把資料夾移到它自己裡面',
    ENOTDIR: '不是資料夾', timeout: '逾時',
    NO_7ZIP: '需要安裝 7-Zip', PASSWORD: '這個壓縮檔有密碼保護', BAD_ARCHIVE: '無法讀取這個壓縮檔',
  };
  const errText = (code) => ERRORS[code] || code;

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    t.classList.remove('closing');
    t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.classList.add('closing'); // fades out (styles.css), then goes
      toastTimer = setTimeout(() => { t.hidden = true; t.classList.remove('closing'); }, 200);
    }, 2600);
  }

  // ---------- data ----------
  async function listDir(dir, force = false) {
    if (!force && dirCache.has(dir)) return dirCache.get(dir);
    const res = await api.list(dir);
    const value = res.ok ? { entries: res.entries } : { entries: [], error: res.error };
    rememberChildren(dir, value);
    dirCache.set(dir, value);
    return value;
  }

  // Per-folder view and sort, like Explorer and Finder: a folder keeps the
  // view it was last shown in (Settings can turn that off); others use the defaults.
  function folderPref(dir = state.cwd) {
    return prefs.rememberView ? folderOwn(dir) : null;
  }
  // A folder's own sort, grouping and 資料夾排在前面: always its own, whatever
  // Settings says of views; folders never set use the defaults.
  function folderOwn(dir = state.cwd) {
    return dir && dir !== HOME && !String(dir).startsWith('shell:') ? prefs.folderViews[norm(dir)] : null;
  }
  function curView() { return state.view || prefs.view; }
  function curSort() { return (!state.search.results && folderOwn()?.sort) || prefs.sort; }
  // A folder's own sort: each column of the column view is in its folder's.
  function sortOf(dir) { return folderOwn(dir)?.sort || prefs.sort; }
  function rememberFolder(patch, dir = state.cwd) {
    const k = norm(dir);
    const next = { ...prefs.folderViews[k], ...patch };
    delete prefs.folderViews[k];
    prefs.folderViews[k] = next; // most recent last
    const keys = Object.keys(prefs.folderViews);
    if (keys.length > 500) delete prefs.folderViews[keys[0]];
  }
  // The folder a sort applies to: in the column view the column being worked in
  // (or right-clicked), elsewhere the folder shown; null for a search's results.
  function sortTarget(colDir = null) {
    if (state.search.results) return null;
    if (colDir) return colDir;
    if (inColumnsMode()) return ancestors(state.cwd, state.colRoot)[state.colActive] || state.cwd;
    return state.cwd === HOME ? null : state.cwd;
  }
  function setSort(sort, dir = sortTarget()) {
    sort = { ...(dir ? sortOf(dir) : curSort()), ...sort }; // keeps the folder's 資料夾排在前面
    if (dir && folderOwn(dir) !== null) rememberFolder({ sort }, dir); else prefs.sort = sort;
    savePrefs();
    flipIcons(async () => { computeEntries(); await render(); });
  }

  // Icon view (Finder): when the order or the icon size changes, items glide
  // from where they were to where they go instead of jumping.
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  async function flipIcons(change) {
    if (viewMode() !== 'icons' || calm.matches) { await change(); return; }
    const before = new Map();
    for (const el of $$('.gi[data-i]', view)) {
      const e = state.entries[Number(el.dataset.i)];
      if (e) before.set(e.path, el.getBoundingClientRect());
    }
    await change();
    if (viewMode() !== 'icons' || before.size > 600) return;
    for (const el of $$('.gi[data-i]', view)) {
      const e = state.entries[Number(el.dataset.i)];
      const b = e && before.get(e.path);
      if (!b) continue;
      const a = el.getBoundingClientRect();
      const dx = b.left - a.left; const dy = b.top - a.top; const k = b.width / a.width;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(k - 1) < 0.01) continue;
      el.animate([
        { transform: `translate(${dx}px, ${dy}px) scale(${k})`, transformOrigin: 'top left' },
        { transform: 'none', transformOrigin: 'top left' },
      ], { duration: 320, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }

  function sortEntries(list, sort = curSort()) {
    const { key, dir } = sort;
    const cmp = {
      name: (a, b) => collator.compare(a.name, b.name),
      date: (a, b) => (a.mtime || 0) - (b.mtime || 0),
      size: (a, b) => sizeOf(a) - sizeOf(b),
      kind: (a, b) => collator.compare(I.kindLabel(a), I.kindLabel(b)),
      created: (a, b) => (a.birth || 0) - (b.birth || 0),
      ext: (a, b) => collator.compare(a.ext || '', b.ext || ''),
    }[key] || ((a, b) => collator.compare(a.name, b.name));
    const foldersFirst = sort.foldersFirst ?? prefs.foldersFirst; // a folder's own choice, else Settings'
    return list.slice().sort((a, b) => {
      if (foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return (cmp(a, b) || collator.compare(a.name, b.name)) * dir;
    });
  }

  // Folder sizes computed on request (menu or preview pane), by path.
  const dirSizes = createBudgetCache(512, 512, () => 1);
  function sizeOf(e) { return e.isDir ? dirSizes.get(norm(e.path))?.size ?? -1 : e.size || 0; }

  // Like Explorer: hidden items follow "show hidden"; protected operating
  // system items (hidden + system) have their own, separate switch.
  function isShown(e) {
    if (e.system && !prefs.showSystem) return false;
    return prefs.showHidden || !e.hidden;
  }

  function visibleOf(entries, sort) {
    const list = entries.filter(isShown);
    return sortEntries(list, sort);
  }

  function computeEntries() {
    const q = state.search.query.trim().toLowerCase();
    if (state.cwd === HOME && !state.search.results) {
      state.entries = q ? state.homeItems.filter((e) => e.name.toLowerCase().includes(q)) : state.homeItems.slice();
    } else if (state.search.results) {
      state.entries = sortEntries(state.search.results.filter((e) => isShown(e) && passesFilters(e)));
    } else {
      let list = visibleOf(dirCache.get(state.cwd)?.entries || []);
      if (q) list = list.filter((e) => e.name.toLowerCase().includes(q));
      state.entries = list.filter(passesFilters);
    }
    // In groups (the column view's last column is these, in the same order; the gallery has none).
    if (state.cwd !== HOME && viewMode() !== 'gallery') state.entries = groupItems(state.entries, curGroup());
  }

  // Search filters (type, size, modified date) from the bar under the toolbar.
  const KIND_FILTER = {
    dir: (e) => e.isDir,
    image: (e) => I.category(e.ext) === 'image',
    video: (e) => I.category(e.ext) === 'video',
    audio: (e) => I.category(e.ext) === 'audio',
    docs: (e) => ['pdf', 'doc', 'sheet', 'slide', 'text'].includes(I.category(e.ext)),
    archive: (e) => I.category(e.ext) === 'archive',
    code: (e) => I.category(e.ext) === 'code',
    app: (e) => ['exe', 'msi', 'lnk', 'bat', 'cmd', 'appref-ms'].includes(e.ext),
  };
  const SIZE_FILTER = { lt100k: (n) => n < 100e3, gt1m: (n) => n > 1e6, gt100m: (n) => n > 100e6, gt1g: (n) => n > 1e9 };
  function passesFilters(e) {
    const f = state.search.filters || {};
    if (state.cwd === HOME && !state.search.results) return true;
    if (f.kind && !KIND_FILTER[f.kind](e)) return false;
    if (f.size && (e.isDir || !SIZE_FILTER[f.size](e.size || 0))) return false;
    if (f.date && (e.mtime || 0) < Date.now() - Number(f.date) * DAY) return false;
    return true;
  }
  function filtersOn() { return Object.values(state.search.filters || {}).some(Boolean); }

  // ---------- grouping (like Explorer's 分組依據) ----------
  // Per folder like the sort: the list and icon views, and each column of the
  // column view, show their items in groups under a header with the count.
  const GROUPS = [['none', '無'], ['kind', '類型'], ['date', '修改日期'], ['created', '建立日期'], ['size', '大小']];
  function groupFor(dir) { return (dir && folderOwn(dir)?.group) || prefs.groupBy || 'none'; }
  function curGroup() { return state.search.results ? prefs.groupBy || 'none' : groupFor(state.cwd); }
  function setGroup(group, dir = sortTarget()) {
    if (dir && folderOwn(dir) !== null) rememberFolder({ group }, dir); else prefs.groupBy = group;
    savePrefs();
    flipIcons(async () => { computeEntries(); await render(); });
  }
  // Each group together, in the groups' order (stable, so the sort holds inside).
  function groupItems(list, g) {
    if (g === 'none') return list;
    const keyed = list.map((e) => [groupOf(e, g), e]);
    keyed.sort((a, b) => a[0].order - b[0].order || collator.compare(a[0].label, b[0].label));
    return keyed.map(([, e]) => e);
  }
  const DAY = 86400000;
  function groupOf(e, g = curGroup()) {
    if (g === 'kind') return e.isDir ? { order: 0, label: '資料夾' } : { order: 1, label: I.kindLabel(e) };
    if (g === 'size') {
      if (e.isDir) return { order: 0, label: '資料夾' };
      const n = e.size || 0;
      const tiers = [[0, '空白'], [16e3, '微小（16 KB 以下）'], [1e6, '小（1 MB 以下）'], [128e6, '中（128 MB 以下）'], [1e9, '大（1 GB 以下）'], [4e9, '巨大（4 GB 以下）']];
      const i = tiers.findIndex(([max]) => n <= max);
      return i < 0 ? { order: 7, label: '超大（超過 4 GB）' } : { order: i + 1, label: tiers[i][1] };
    }
    // modified or created date: newest first, Explorer's buckets
    const t = (g === 'created' ? e.birth : e.mtime) || 0;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const t0 = today.getTime();
    const weekStart = t0 - ((today.getDay() + 6) % 7) * DAY; // Monday
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).getTime();
    const lastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1).getTime();
    const yearStart = new Date(today.getFullYear(), 0, 1).getTime();
    const buckets = [
      [t >= t0 + DAY, '未來'], [t >= t0, '今天'], [t >= t0 - DAY, '昨天'], [t >= weekStart, '本週稍早'],
      [t >= weekStart - 7 * DAY, '上週'], [t >= monthStart, '本月稍早'], [t >= lastMonth, '上個月'], [t >= yearStart, '今年稍早'],
    ];
    const i = buckets.findIndex(([hit]) => hit);
    return i < 0 ? { order: 9, label: '很久以前' } : { order: i, label: buckets[i][1] };
  }
  // Group header markup to put before item i (empty when the group continues);
  // data-g is the group's first item.
  function groupHead(items, i, counts, cls, g = curGroup()) {
    if (g === 'none' || state.cwd === HOME) return '';
    const label = groupOf(items[i], g).label;
    if (i > 0 && groupOf(items[i - 1], g).label === label) return '';
    return `<div class="${cls}" data-g="${i}">${esc(label)}<span>${counts.get(label)}</span></div>`;
  }
  function groupCounts(items, g = curGroup()) {
    const m = new Map();
    if (g !== 'none') for (const e of items) { const l = groupOf(e, g).label; m.set(l, (m.get(l) || 0) + 1); }
    return m;
  }
  // Clicking a group's header selects the group, as in Explorer.
  function selectGroup(start) {
    const g = curGroup();
    const label = groupOf(state.entries[start], g).label;
    let end = start;
    while (end < state.entries.length && groupOf(state.entries[end], g).label === label) end++;
    const paths = state.entries.slice(start, end).map((e) => e.path);
    state.anchor = paths[0];
    setSelection(paths);
  }

  // ---------- list columns ----------
  const LIST_COLS = {
    date: { label: '修改日期', w: 170, cell: (e) => fmtDate(e.mtime) },
    created: { label: '建立日期', w: 170, cell: (e) => fmtDate(e.birth) },
    size: { label: '大小', w: 96, cell: (e) => (e.isDir ? (dirSizes.has(norm(e.path)) ? fmtSize(dirSizes.get(norm(e.path)).size) : '--') : fmtSize(e.size)) },
    kind: { label: '類型', w: 150, cell: (e) => esc(I.kindLabel(e)) },
    ext: { label: '副檔名', w: 80, cell: (e) => (e.isDir ? '' : esc(e.ext)) },
  };
  function listCols() { return (prefs.listCols || ['date', 'size', 'kind']).filter((k) => LIST_COLS[k]); }
  function listTemplate() {
    const w = prefs.listW || {};
    return [w.name ? `${w.name}px` : 'minmax(200px, 1fr)', ...listCols().map((k) => `${w[k] || LIST_COLS[k].w}px`)].join(' ');
  }
  function toggleListCol(k) {
    const cols = listCols();
    prefs.listCols = cols.includes(k) ? cols.filter((c) => c !== k) : Object.keys(LIST_COLS).filter((c) => c === k || cols.includes(c));
    savePrefs();
    render();
  }
  function listHeaderMenu(x, y) {
    openMenu([
      ...(api.dirSize ? [{ label: '計算所有大小', check: !!prefs.calcSizes, action: toggleCalcSizes }, '-'] : []),
      { html: '<div class="mlabel">顯示的欄位</div>' },
      ...Object.entries(LIST_COLS).map(([k, c]) => ({ label: c.label, check: listCols().includes(k), action: () => toggleListCol(k) })),
      '-',
      { html: '<div class="mlabel">分組依據</div>' },
      ...GROUPS.map(([g, l]) => ({ label: l, check: curGroup() === g, action: () => setGroup(g) })),
      '-',
      { label: '還原欄寬', action: () => { prefs.listW = {}; savePrefs(); render(); } },
    ], x, y);
  }

  // Finder's 計算所有大小: the list view fills in folder sizes in the
  // background, two at a time, and stops when the folder is left.
  const sizeJob = { key: null, running: false };
  function sizeFresh(e) { const c = dirSizes.get(norm(e.path)); return c && c.mtime === e.mtime; }
  function queueFolderSizes() {
    const key = viewMode() === 'list' && prefs.calcSizes && api.dirSize && state.cwd !== HOME
      ? `${state.id}|${state.cwd}|${state.search.results ? state.search.query : ''}` : null;
    if (key === sizeJob.key && sizeJob.running) return;
    if (sizeJob.running) api.cancelDirSizes?.();
    sizeJob.key = key;
    sizeJob.running = false;
    if (!key) return;
    const todo = state.entries.filter((e) => e.isDir && !isVirtual(e) && !sizeFresh(e));
    if (!todo.length) return;
    sizeJob.running = true;
    let next = 0;
    let busy = 2;
    const worker = async () => {
      while (sizeJob.key === key && next < todo.length) {
        const e = todo[next++];
        const r = await api.dirSize(e.path, true);
        if (sizeJob.key !== key) return;
        if (r) { dirSizes.set(norm(e.path), { ...r, mtime: e.mtime }); paintSize(e); }
      }
      if (--busy === 0 && sizeJob.key === key) sizeJob.running = false;
    };
    worker(); worker();
  }
  // Fills one row's size cell; a list sorted by size re-sorts once things settle.
  function paintSize(e) {
    const i = listCols().indexOf('size');
    const row = i >= 0 && elForPath(e.path);
    if (row?.classList.contains('lrow')) row.children[i + 1].innerHTML = LIST_COLS.size.cell(e);
    if (curSort().key === 'size') {
      clearTimeout(paintSize.t);
      paintSize.t = setTimeout(() => { if (viewMode() === 'list') { computeEntries(); renderView(false); } }, 400);
    }
    if (state.focus === e.path) updatePane();
  }
  function toggleCalcSizes() {
    prefs.calcSizes = !prefs.calcSizes;
    savePrefs();
    queueFolderSizes();
  }

  function entryOf(p) {
    const parent = dirCache.get(P.dirname(p));
    const found = parent?.entries.find((e) => e.path === p);
    if (found) return found;
    const current = state.entries.find((e) => e.path === p);
    if (current) return current;
    // Visible parent columns can outlive their full cache entries.
    for (const list of state.colLists) {
      const match = list.find(e => e.path === p);
      if (match) return match;
    }
    return null;
  }

  // What the content area shows: Home has its own page, search results never use columns.
  function viewMode() {
    if (state.cwd === HOME && !state.search.results) return 'home';
    // Searching shows a list of what matches, as in Finder: columns would show the whole folders.
    if ((state.search.results || state.search.query.trim() || filtersOn()) && curView() === 'columns') return 'list';
    return curView();
  }
  function inColumnsMode() { return viewMode() === 'columns'; }
  const isVirtual = (e) => e.kind === 'pinned' || e.kind === 'drive';

  function selectedEntries() {
    if (inColumnsMode()) {
      const chain = ancestors(state.cwd, state.colRoot);
      if (state.colActive < chain.length - 1) {
        const e = entryOf(chain[state.colActive + 1]);
        return e ? [e] : [];
      }
    }
    return state.entries.filter((e) => state.sel.has(e.path));
  }

  // ---------- navigation ----------
  function guessRoot(dir) {
    let best = null;
    for (const f of [...namedPlaces().filter((f) => !G.places.locations.includes(f)), ...pinnedPlaces()]) {
      if (isUnder(dir, f.path) && (!best || f.path.length > best.length)) best = f.path;
    }
    return best || P.root(dir);
  }

  async function loadHome() {
    const favs = pinnedPlaces().map((f) => ({ path: f.path, name: f.label, badge: f.icon === 'folder' ? null : f.icon, custom: !!f.custom }));
    const pinned = favs.map((f) => ({ ...f, isDir: true, ext: '', kind: 'pinned' }));
    const drives = G.places.locations.map((l) => ({ name: l.label, path: l.path, isDir: true, ext: '', kind: 'drive' }));
    let recent = [];
    try { recent = (await api.recentFiles()).map((e) => ({ ...e, kind: 'recent' })); } catch { /* not available */ }
    state.homeItems = [...pinned, ...drives, ...recent];
  }

  async function navigate(dir, opts = {}) {
    if (state.term) return openTab(dir); // from a terminal tab (its menu's 打開): a folder tab of its own
    const { push = true, select = null, colActive = null, animate = true, silent = false } = opts;
    dir = canon(dir);
    const root = canon(opts.root || null);
    let listing;
    if (dir === HOME) {
      await loadHome();
    } else {
      // Reuse a cached listing during drag; the Shell drag loop is off the UI thread.
      const res = await listDir(dir, !(G.dragActive && dirCache.has(dir)));
      listing = res;
      if (res.error) {
        toast(`無法打開「${displayName(dir)}」：${errText(res.error)}`);
        return false;
      }
    }
    if (push && norm(dir) !== norm(state.cwd || '')) {
      state.history = state.history.slice(0, state.hIndex + 1);
      state.history.push(dir);
      state.hIndex = state.history.length - 1;
    }
    const prev = state.cwd;
    const changed = norm(prev || '') !== norm(dir);
    state.cwd = dir;
    // The previous active folder could have occupied the entire budget.
    if (listing && !G.backgroundOwner && !dirCache.has(dir)) dirCache.set(dir, listing);
    if (changed) clearSearch(false, silent);
    if (dir === HOME) state.colRoot = null;
    else if (root) state.colRoot = root;
    else if (!state.colRoot || !isUnder(dir, state.colRoot)) state.colRoot = guessRoot(dir);
    state.colRoot = canon(state.colRoot);

    // Clicking through columns keeps the column view; other navigation shows
    // the folder the way it was last left.
    if (colActive == null && dir !== HOME) state.view = folderPref(dir)?.view || prefs.view;
    const chainLen = dir === HOME ? 1 : ancestors(dir, state.colRoot).length;
    state.colActive = colActive ?? chainLen - 1;

    state.sel.clear();
    let target = select;
    if (!target && prev && prev !== HOME && dir !== HOME && changed && norm(P.dirname(prev)) === norm(dir)) target = prev; // went up: highlight where we came from
    if (target && !inColumnsMode()) { state.sel.add(target); state.anchor = target; state.focus = target; }
    else if (target && inColumnsMode() && state.colActive === chainLen - 1) { state.sel.add(target); state.anchor = target; state.focus = target; }
    else { state.anchor = null; state.focus = null; }

    computeEntries();
    if (dir !== HOME && prefs.lastDir !== dir) { prefs.lastDir = dir; savePrefs(); }
    if (silent) return true;
    await render({ animate: animate && changed });
    watchCurrent();
    return true;
  }

  function goBack() { if (state.hIndex > 0) { state.hIndex--; navigate(state.history[state.hIndex], { push: false }); } }
  function goForward() { if (state.hIndex < state.history.length - 1) { state.hIndex++; navigate(state.history[state.hIndex], { push: false }); } }
  function goUp() {
    if (state.cwd === HOME) return;
    const parent = P.dirname(state.cwd);
    if (parent === state.cwd) { navigate(HOME); return; } // drive root: up goes to Home, like Explorer
    navigate(parent, { select: state.cwd, root: isUnder(parent, state.colRoot) ? null : P.root(parent) });
  }

  function watchCurrent() {
    if (state.cwd === HOME) { api.watch([]); return; }
    const dirs = inColumnsMode() ? ancestors(state.cwd, state.colRoot) : [state.cwd];
    api.watch(dirs);
  }

  let refreshQueued = new Set();
  let refreshTimer = null;
  api.onChanged((dir) => {
    refreshQueued.add(dir);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(flushRefresh, 80);
  });
  async function flushRefresh() {
    if (G.renaming) { refreshTimer = setTimeout(flushRefresh, 400); return; }
    const dirs = [...refreshQueued];
    refreshQueued = new Set();
    await Promise.all(dirs.map((d) => listDir(d, true)));
    // Editing may have started while the filesystem read was in flight.
    if (G.renaming) {
      dirs.forEach((d) => refreshQueued.add(d));
      refreshTimer = setTimeout(flushRefresh, 400);
      return;
    }
    await refresh(false);
  }

  async function refresh(reload = true) {
    if (state.term) return;
    if (G.renaming) return;
    if (state.cwd === HOME) {
      if (reload) await loadHome();
      computeEntries();
      await render({ animate: false });
      return;
    }
    if (reload) await listDir(state.cwd, true);
    if (G.renaming) return;
    const valid = new Set((dirCache.get(state.cwd)?.entries || []).map((e) => e.path));
    if (!state.search.results) for (const p of [...state.sel]) if (!valid.has(p)) state.sel.delete(p);
    computeEntries();
    await render({ animate: false });
  }

  // ---------- rendering ----------
  let thumbObserver = null;

  async function render({ animate = false } = {}) {
    if (state.term) { renderTabs(); return; }
    document.body.className = document.body.className.replace(/\bview-\S+/g, '').trim();
    document.body.classList.add(`view-${viewMode()}`);
    renderTabs();
    renderToolbar();
    renderSidebar();
    await renderView(animate);
    // Do not start third-party preview handlers for unselected files.
    renderPathbar();
    renderStatus();
    updatePane();
    fillShellIcons();
  }

  function updateTrashButton() {
    $('#btn-trash').disabled = !selectedEntries().some((e) => !isVirtual(e));
  }

  function renderToolbar() {
    updateTrashButton();
    const title = $('#title');
    const text = tabTitle(state);
    if (title.textContent !== text) {
      title.textContent = text;
      title.classList.remove('anim'); void title.offsetWidth; title.classList.add('anim');
    }
    document.title = text;
    $('#btn-back').disabled = state.hIndex <= 0;
    $('#btn-fwd').disabled = state.hIndex >= state.history.length - 1;
    $('#btn-up').disabled = state.cwd === HOME || !!state.search.results;
    const buttons = $$('#view-seg [data-view]');
    buttons.forEach((b, i) => {
      const on = b.dataset.view === curView();
      b.classList.toggle('active', on);
      if (on) $('#view-seg .seg-pill').style.transform = `translateX(${i * 38}px)`;
    });
  }

  function subdirs(p) {
    const c = dirCache.get(p);
    if (G.treeOpen.has(p) && c && !treeChildren.has(p)) rememberChildren(p, c);
    const children = treeChildren.get(p) || (c && !c.error ? c.entries.filter(e => e.isDir) : null);
    if (!children) return null;
    return sortEntries(children.filter(isShown), { key: 'name', dir: 1 }); // the tree is by name, wherever you are
  }

  // Explorer-style navigation tree: Home, pinned folders, drives; folders expand in place.
  // Laid out like Explorer's navigation pane: Home, OneDrive, the Quick Access
  // pins, then This PC with its drives.
  const PC = '::pc';
  const treeAttempted = new Set();
  function renderSidebar() {
    if (!G.places) return;
    const nav = $('#places');
    const scroll = nav.scrollTop;
    const active = state.search.smart ? '' : norm(state.cwd || '');
    const chev = '<svg viewBox="0 0 10 10"><path d="M3.5 2l3 3-3 3"/></svg>';
    const pin = '<svg class="pin" viewBox="0 0 12 12"><path d="M7.6 1.5l2.9 2.9-1.4.5-1.9 1.9.2 2.4-.9.9-2-2-2.6 2.6M3.3 4.4l.9-.9 2.4.2 1.9-1.9z"/></svg>';
    const missing = [];
    const row = (p, label, icon, lvl, extra = '', tail = '') => {
      const open = G.treeOpen.has(p);
      const kids = subdirs(p);
      if (open && !kids && !treeAttempted.has(p) && missing.length < 8 && treeAttempted.size < 512) {
        treeAttempted.add(p);
        missing.push(p);
      }
      const leaf = kids && kids.length === 0;
      let html = `<div class="place${norm(p) === active ? ' active' : ''}" data-path="${esc(p)}" style="--lvl:${lvl}" ${extra}>
        <span class="twisty${open && !leaf ? ' open' : ''}${leaf ? ' none' : ''}" data-twisty="${esc(p)}">${chev}</span>
        ${winIcons() ? shellIco(p, 16, I.sidebar(icon)) : I.sidebar(icon)}<span>${esc(label)}</span>${tail}</div>`;
      if (open && kids) html += kids.map((k) => row(k.path, k.name, 'folder', lvl + 1)).join('');
      return html;
    };
    const cloud = (G.places.cloud || []).map((c) => row(c.path, c.label, 'cloud', 0)).join('');
    const pinned = pinnedPlaces().map((f) => row(f.path, f.label, f.icon, 0, `data-pinned="1"${f.custom ? ' data-custom="1"' : ''}`, pin)).join('');
    const smart = (prefs.smart || []).map((sf) => `<div class="place${state.search.smart === sf.id ? ' active' : ''}" data-smart="${esc(sf.id)}" style="--lvl:0" title="${esc(smartDesc(sf))}">
        <span class="twisty none"></span>${I.sidebar('smart')}<span>${esc(sf.name)}</span></div>`).join('');
    const pcOpen = !prefs.pcCollapsed;
    const drives = pcOpen ? G.places.locations.map((l) => row(l.path, l.label, 'drive', 1)).join('') : '';
    const before = new Set($$('.place', nav).map((el) => el.dataset.path || el.dataset.smart));
    nav.innerHTML = `
      <div class="place home-row${state.cwd === HOME ? ' active' : ''}" data-path="${HOME}">
        <span class="twisty none"></span>${folderIco(HOME, 16)}<span>常用</span></div>
      ${cloud}
      ${pinned ? `<div class="nav-sep"></div>${pinned}` : ''}
      ${smart ? `<div class="nav-sep"></div>${smart}` : ''}
      <div class="nav-sep"></div>
      <div class="place" data-path="${PC}"><span class="twisty${pcOpen ? ' open' : ''}" data-twisty="${PC}">${chev}</span>${shellIco(SHELL_PC, 16, I.sidebar('pc'))}<span>本機</span></div>
      ${drives}`;
    nav.scrollTop = scroll;
    // Rows that weren't there (a folder opened in the tree) slide in under their parent.
    if (before.size && !calm.matches) {
      const fresh = $$('.place', nav).filter((el) => !before.has(el.dataset.path || el.dataset.smart));
      if (fresh.length < 60) fresh.forEach((el, k) => el.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 220, delay: k * 14, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
    }
    fillShellIcons(nav);
    if (missing.length) Promise.all(missing.map((p) => listDir(p))).then(renderSidebar);
  }

  function toggleTree(p) {
    if (p === PC) { prefs.pcCollapsed = !prefs.pcCollapsed; savePrefs(); renderSidebar(); return; }
    treeAttempted.delete(p);
    G.treeOpen.has(p) ? G.treeOpen.delete(p) : G.treeOpen.add(p);
    if (!G.treeOpen.has(p)) treeChildren.delete(p);
    prefs.treeOpen = [...G.treeOpen];
    savePrefs();
    renderSidebar();
  }

  // Windows look: files, folders and drives show the icon Explorer shows (an
  // app's own icon, file-type icons, special or custom folder icons). Small
  // sizes always use the icon, like Explorer's details view; large views keep
  // thumbnails for photos, videos and documents. The ⋯ menu switches back to
  // the Finder look.
  function winIcons() { return isWin && !!api.shellIcon && prefs.folderIcons !== 'finder'; }
  // Most types share one icon per extension; these carry their own.
  const OWN_ICON = new Set(['exe', 'lnk', 'ico', 'url', 'cur', 'ani', 'scr', 'cpl', 'msc', 'appref-ms', 'website']);
  const shellCache = createBudgetCache(1024, 8 * 1024 * 1024, imageWeight);
  const shellPending = new Map();
  function shellKey(p, px, ext) { return ext && !OWN_ICON.has(ext) ? `.${ext}|${px}` : `${norm(p)}|${px}`; }
  // `ext` is set for files; folders, drives and shell places pass none.
  function shellIco(p, px, fallback, ext = '') {
    if (!winIcons() || !p) return fallback;
    const hit = shellCache.get(shellKey(p, px, ext));
    if (hit) return `<img class="fico" src="${hit}" draggable="false">`;
    if (hit === null) return fallback;
    return `<span class="fpend" data-ficon="${esc(p)}" data-px="${px}" data-ext="${esc(ext)}">${ext ? fallback : pendingFolder(p, px, fallback)}</span>`;
  }
  // Windows' usual folder icon, per size (folder_icon in lib.rs): plain folders
  // show it without asking for their own (see ownIcon), and any folder shows it
  // while its own icon loads, rather than the blue Finder folder (which flashed).
  // Kept for the next start, and asked for once per run in case Windows changed it.
  const GENERIC_KEY = 'winfinder:folder-icon';
  const genericFolder = (() => { try { return JSON.parse(localStorage.getItem(GENERIC_KEY)) || {}; } catch { return {}; } })();
  const genericAsked = new Map(); // px -> promise of the data URL
  function genericFolderUrl(px) {
    if (!api.folderIcon) return Promise.resolve(null);
    if (!genericAsked.has(px)) {
      genericAsked.set(px, api.folderIcon(Math.min(256, px * 2)).then((url) => {
        if (url && genericFolder[px] !== url) {
          delete genericFolder[px];
          genericFolder[px] = url;
          for (const old of Object.keys(genericFolder).slice(0, -8)) delete genericFolder[old]; // the 8 sizes used last
          try { localStorage.setItem(GENERIC_KEY, JSON.stringify(genericFolder)); } catch { /* storage unavailable */ }
        }
        return url || genericFolder[px] || null;
      }));
    }
    return genericAsked.get(px);
  }
  // Not a special folder, drive or shell place: Windows' usual icon is right for it.
  function plainFolder(p) { return !p.startsWith('shell:') && !specialBadge(p) && norm(P.root(p)) !== norm(p); }
  function genericImg(px) { return genericFolder[px] ? `<img class="fico" src="${genericFolder[px]}" draggable="false">` : ''; }
  // Shown until a folder's own icon arrives; nothing at all for special folders,
  // or before the usual icon is known.
  function pendingFolder(p, px, fallback) {
    genericFolderUrl(px);
    return (plainFolder(p) && genericImg(px)) || hideIcon(fallback);
  }
  function hideIcon(svg) { return svg.replace('<svg', '<svg style="visibility:hidden"'); }
  // Windows had no icon after all: show the Finder one held back meanwhile.
  function showFallback(el) { el.querySelector('svg[style*="visibility"]')?.style.removeProperty('visibility'); }
  function folderIco(p, px, badge = specialBadge(p)) {
    return shellIco(p === HOME ? SHELL_HOME : p, px, p === HOME ? I.sidebar('home') : I.folder(badge));
  }
  function fileIco(e, px) { return e.isDir ? folderIco(e.path, px) : shellIco(e.path, px, I.file(e.ext), e.ext || '.'); }
  const SHELL_HOME = 'shell:::{F874310E-B6B7-47DC-BC84-B9E6B38F5903}';
  const SHELL_PC = 'shell:::{20D04FE0-3AEA-1069-A2D8-08002B30309D}';
  async function shellIconUrl(p, px, ext = '') {
    const k = shellKey(p, px, ext);
    if (shellCache.has(k)) return shellCache.get(k);
    // Files of one type share a single request.
    if (!shellPending.has(k)) {
      shellPending.set(k, scheduleImageLoad(() => api.shellIcon(p, Math.min(256, px * 2))).then((u) => {
        if (u !== undefined) shellCache.set(k, u || null);
        return u;
      }).finally(() => shellPending.delete(k)));
    }
    return shellPending.get(k);
  }
  // Swaps placeholders left by shellIco() for the real icons.
  function fillShellIcons(root = document) {
    for (const el of $$('[data-ficon]', root)) {
      const p = el.dataset.ficon;
      el.removeAttribute('data-ficon');
      shellIconUrl(p, Number(el.dataset.px), el.dataset.ext).then((url) => {
        if (url && el.isConnected) el.outerHTML = `<img class="fico" src="${url}" draggable="false">`;
        else showFallback(el);
      });
    }
  }

  function iconHtml(e, px) {
    if (!winIcons()) {
      if (e.isDir) return `<span class="tw">${I.folder(specialBadge(e.path))}</span>`;
    } else if (e.isDir || px <= 48 || !canThumb(e)) {
      // A folder that can't have an icon of its own shows Windows' usual one without asking.
      if (e.isDir && e.ownIcon === false && api.folderIcon && plainFolder(e.path)) {
        const img = genericImg(px);
        if (img) return `<span class="tw">${img}</span>`;
        return `<span class="tw" data-thumb="${esc(e.path)}" data-px="${px}" data-generic="1">${hideIcon(I.folder(null))}</span>`;
      }
      const ext = e.isDir ? '' : e.ext || '.';
      const hit = shellCache.get(shellKey(e.path, px, ext));
      if (typeof hit === 'string') return `<span class="tw"><img class="fico" src="${hit}" draggable="false"></span>`;
      const fallback = e.isDir ? I.folder(specialBadge(e.path)) : I.file(e.ext);
      if (hit === null) return `<span class="tw">${fallback}</span>`;
      return `<span class="tw" data-thumb="${esc(e.path)}" data-px="${px}" data-icon="${esc(ext)}">${e.isDir ? pendingFolder(e.path, px, fallback) : fallback}</span>`;
    }
    const wantsThumb = canThumb(e);
    return `<span class="tw"${wantsThumb ? ` data-thumb="${esc(e.path)}" data-px="${px}"` : ''}>${I.file(e.ext)}</span>`;
  }

  const WEB_IMAGES = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']);
  const SHELL_THUMBS = new Set(['pdf', 'heic', 'heif', 'tif', 'tiff', 'psd', 'mp4', 'mov', 'mkv', 'avi', 'wmv', 'm4v', 'webm', 'docx', 'xlsx', 'pptx', 'raw', 'cr2', 'nef', 'arw', 'dng']);
  function canThumb(e) {
    if (e.isDir) return false;
    if (WEB_IMAGES.has(e.ext)) return true;
    if (platform === 'linux') return false;
    return SHELL_THUMBS.has(e.ext) || I.category(e.ext) === 'video';
  }
  function thumbKey(e, px) { return `${e.path}|${e.mtime}|${px}`; }

  const nearbyThumbs = new WeakSet();
  async function loadThumb(el) {
    const p = el.dataset.thumb;
    const px = Number(el.dataset.px);
    if (el.dataset.generic) {
      const url = await genericFolderUrl(px);
      if (url && el.isConnected) el.innerHTML = `<img class="fico" src="${url}" draggable="false">`;
      else showFallback(el);
      return;
    }
    if (el.dataset.icon != null) {
      const url = await shellIconUrl(p, px, el.dataset.icon);
      if (url && el.isConnected) el.innerHTML = `<img class="fico" src="${url}" draggable="false">`;
      else showFallback(el);
      return;
    }
    const e = entryOf(p);
    if (!e) return;
    const key = thumbKey(e, px);
    let url = thumbCache.get(key);
    if (url === undefined) {
      if (!thumbPending.has(key)) {
        thumbPending.set(key, scheduleImageLoad(() => el.isConnected ? api.thumb(p, Math.min(512, px * 2)) : undefined)
          .then((value) => {
            const result = !isWin && value === null && WEB_IMAGES.has(e.ext) && (e.size || 0) < 1.5e6 ? P.fileUrl(p) : value;
            if (result !== undefined) thumbCache.set(key, result || null);
            return result;
          }).finally(() => thumbPending.delete(key)));
      }
      url = await thumbPending.get(key);
      if (!el.isConnected || !nearbyThumbs.has(el) || url === undefined) return;
    }
    if (!url && winIcons()) {
      const icon = await shellIconUrl(p, px, e.ext || '.');
      if (icon && el.isConnected && nearbyThumbs.has(el)) el.innerHTML = `<img class="fico" src="${icon}" draggable="false">`;
      return;
    }
    if (url && el.isConnected) el.innerHTML = `<img src="${url}" decoding="async" draggable="false">`;
  }

  function observeThumbs() {
    thumbObserver?.disconnect();
    thumbObserver = new IntersectionObserver((items, observer) => {
      if (observer !== thumbObserver) return;
      for (const { target: el, isIntersecting } of items) {
        if (el.dataset.generic || el.dataset.icon != null) {
          if (!isIntersecting) continue;
          observer.unobserve(el);
        } else if (!isIntersecting) {
          // Drop decoded images outside the preload margin, even on cache hits.
          nearbyThumbs.delete(el);
          el.querySelector('img')?.remove();
          continue;
        } else {
          nearbyThumbs.add(el);
          if (el.querySelector('img')) continue;
        }
        loadThumb(el);
      }
    }, { root: content, rootMargin: '300px' });
    $$('[data-thumb]', view).forEach((el) => thumbObserver.observe(el));
  }

  // OneDrive (cloud files) status next to the name, with Explorer's icons and wording.
  const CLOUD = {
    online: { label: '僅在線上提供', svg: '<path d="M4.6 12.5h7a2.9 2.9 0 0 0 .4-5.8 4.1 4.1 0 0 0-7.9-.6 3.2 3.2 0 0 0 .5 6.4z" fill="none" stroke="currentColor" stroke-width="1.3"/>' },
    local: { label: '可在此裝置上使用', svg: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.3 8.2l1.8 1.8 3.6-3.8" fill="none" stroke="currentColor" stroke-width="1.4"/>' },
    pinned: { label: '一律在此裝置上提供', svg: '<circle cx="8" cy="8" r="6.6" fill="currentColor"/><path d="M5.3 8.2l1.8 1.8 3.6-3.8" fill="none" stroke="#fff" stroke-width="1.5"/>' },
    downloading: { label: '正在同步', svg: '<path d="M12.6 6.5A4.8 4.8 0 0 0 3.7 5.6M3.4 9.5a4.8 4.8 0 0 0 8.9.9" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3.2 3.2v2.9h2.9M12.8 12.8V9.9H9.9" fill="none" stroke="currentColor" stroke-width="1.3"/>' },
  };
  function cloudBadge(e) {
    const c = e.cloud && CLOUD[e.cloud];
    return c ? `<svg class="cloud ${e.cloud}" viewBox="0 0 16 16"><title>${c.label}</title>${c.svg}</svg>` : '';
  }

  // Render folders in slices so the first screen appears immediately; from
  // VIRTUAL_MIN items on, only what is on screen (renderVirtual).
  function renderRows(container, items, rowFn, prefix = '') {
    if (items.length >= VIRTUAL_MIN) { renderVirtual(container, items, rowFn, prefix); return; }
    const first = 600;
    container.innerHTML = prefix + items.slice(0, first).map(rowFn).join('');
    let i = first;
    const token = (container._token = (container._token || 0) + 1);
    const step = () => {
      if (container._token !== token || i >= items.length) { observeThumbs(); return; }
      container.insertAdjacentHTML('beforeend', items.slice(i, i + 1500).map((e, k) => rowFn(e, i + k)).join(''));
      i += 1500;
      requestAnimationFrame(step);
    };
    if (items.length > first) requestAnimationFrame(step);
  }

  // ---------- big folders: draw only what is on screen ----------
  // From VIRTUAL_MIN items on, the list and icon views keep only the rows in
  // and near the viewport in the DOM, between two spacers that hold the full
  // height, and draw the rest as they scroll into view. Rows are "slots": one
  // item in the list, one line of icons in the icon view, plus the group
  // header that starts a slot when grouping is on.
  const VIRTUAL_MIN = 1000;
  const OVERSCAN = 800; // px drawn beyond each edge of the viewport

  // Height of `html` laid out in `container`, margins included.
  function probe(container, html) {
    container.insertAdjacentHTML('beforeend', html);
    const el = container.lastElementChild;
    const cs = getComputedStyle(el);
    const h = el.getBoundingClientRect().height + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
    el.remove();
    return h;
  }

  function renderVirtual(container, items, rowFn, prefix) {
    const icons = container.classList.contains('grid');
    container.innerHTML = prefix;
    container.classList.add('virtual');
    const keep = container.children.length;
    const cs = getComputedStyle(container);
    const gap = icons ? parseFloat(cs.rowGap) || 0 : 0;
    const perRow = icons ? Math.max(1, cs.gridTemplateColumns.split(' ').length) : 1;
    // Icon cells all get the height of one with a two-line name, so every line is the same height.
    const rowH = icons
      ? probe(container, `<div class="gi item"><div class="thumb"></div><div class="label">${'檔'.repeat(80)}</div></div>`)
      : probe(container, '<div class="lrow item"><div class="name">檔</div></div>');
    if (icons) container.style.setProperty('--vcell', `${rowH}px`);
    const grouped = curGroup() !== 'none' && state.cwd !== HOME;
    const headH = grouped ? probe(container, `<div class="${icons ? 'ggroup' : 'lgroup'}">檔<span>1</span></div>`) : 0;
    const labels = grouped ? items.map((e) => groupOf(e).label) : null;
    const slots = [];
    for (let i = 0; i < items.length;) {
      let end = i + 1;
      while (end < items.length && end - i < perRow && !(grouped && labels[end] !== labels[i])) end++;
      slots.push([i, end, grouped && (i === 0 || labels[i - 1] !== labels[i])]);
      i = end;
    }
    const offs = new Float64Array(slots.length + 1);
    const heads = new Int32Array(slots.length + 1); // group headers before each slot
    slots.forEach(([, , head], k) => {
      offs[k + 1] = offs[k] + (head ? headH + gap : 0) + rowH + gap;
      heads[k + 1] = heads[k] + (head ? 1 : 0);
    });
    container._v = { items, rowFn, slots, offs, heads, gap, rowH, headH, perRow, icons, keep, a: 0, b: 0, base: null };
    paintWindow(true);
  }

  // First slot whose bottom edge is below y (in the slots' own coordinates).
  function slotAt(v, y) {
    let lo = 0; let hi = v.slots.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (v.offs[m + 1] <= y) lo = m + 1; else hi = m; }
    return lo;
  }
  function slotOf(v, i) {
    let lo = 0; let hi = v.slots.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (v.slots[m][0] <= i) lo = m; else hi = m - 1; }
    return lo;
  }

  function paintWindow(force = false) {
    const v = view._v;
    if (!v) return;
    const n = v.slots.length;
    const top = content.scrollTop - (v.base ?? 0);
    const h = content.clientHeight;
    if (!force && slotAt(v, top) >= v.a && Math.min(n, slotAt(v, top + h) + 1) <= v.b) return;
    const a = Math.min(n - 1, slotAt(v, top - OVERSCAN));
    const b = Math.min(n, slotAt(v, top + h + OVERSCAN) + 1);
    const html = [];
    for (let k = a; k < b; k++) for (let i = v.slots[k][0]; i < v.slots[k][1]; i++) html.push(v.rowFn(v.items[i], i));
    const pad = (px) => (px > 0 ? `<div class="vpad" style="height:${px}px"></div>` : '');
    const r = document.createRange();
    r.setStart(view, v.keep ? [...view.childNodes].indexOf(view.children[v.keep - 1]) + 1 : 0);
    r.setEnd(view, view.childNodes.length);
    r.deleteContents();
    let lead = pad(a ? v.offs[a] - v.gap : 0);
    if (!v.icons) {
      // List rows are striped by :nth-child, so keep each one at the same
      // odd/even position it has when the whole folder is drawn.
      const want = v.keep + v.slots[a][0] + v.heads[a];
      lead = `<div class="vpad" style="height:${a ? v.offs[a] : 0}px"></div>${(v.keep + 1) % 2 === want % 2 ? '' : '<div class="vpad"></div>'}`;
    }
    view.insertAdjacentHTML('beforeend', lead + html.join('') + pad(b < n ? v.offs[n] - v.offs[b] - v.gap : 0));
    v.a = a; v.b = b;
    if (!force) view.classList.remove('animate'); // rows drawn while scrolling don't pop in
    if (v.base == null) {
      // Where slot 0 starts in the scroller (below the padding and the list header).
      const first = view.children[v.keep];
      v.base = first ? first.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop : 0;
      paintWindow();
    }
    observeThumbs();
    fillShellIcons(view);
  }
  content.addEventListener('scroll', () => paintWindow(), { passive: true });
  // Icon lines follow the window width; keep the newest column in view if
  // the actual viewport narrows (window, sidebar or preview resize).
  let columnViewportWidth = content.clientWidth;
  new ResizeObserver(() => {
    const width = content.clientWidth;
    const narrowed = width < columnViewportWidth;
    columnViewportWidth = width;
    if (narrowed && inColumnsMode() && view.classList.contains('columns')) {
      revealColumn($$('.colw', view).at(-1));
    }
    const v = view._v;
    if (!v) return;
    if (v.icons && getComputedStyle(view).gridTemplateColumns.split(' ').length !== v.perRow) { renderView(false); return; }
    paintWindow();
  }).observe(content);
  new ResizeObserver(layoutPathbar).observe($('#pathbar'));

  // Every item's box in the scroller's coordinates (for the rubber band),
  // worked out from the layout rather than from elements that may not exist.
  function virtualRects(origin) {
    const v = view._v;
    const cs = getComputedStyle(view);
    const vr = view.getBoundingClientRect();
    const x0 = vr.left - origin.left + content.scrollLeft + parseFloat(cs.paddingLeft);
    const tracks = v.icons
      ? cs.gridTemplateColumns.split(' ').map(parseFloat)
      : [view.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)];
    const colGap = parseFloat(cs.columnGap) || 0;
    const lefts = tracks.map((_, c) => x0 + tracks.slice(0, c).reduce((x, w) => x + w + colGap, 0));
    const rects = [];
    v.slots.forEach(([start, end, head], k) => {
      const t = v.base + v.offs[k] + (head ? v.headH + v.gap : 0);
      for (let i = start; i < end; i++) {
        const c = i - start;
        rects.push({ i, l: lefts[c], r: lefts[c] + tracks[c], t, b: t + v.rowH });
      }
    });
    return rects;
  }

  // Scrolls an item into view (drawing it first in a big folder) and returns its element.
  function revealPath(p) {
    const v = view._v;
    if (v && !inColumnsMode()) {
      const i = state.entries.findIndex((e) => e.path === p);
      if (i >= 0) {
        const k = slotOf(v, i);
        const t = v.base + v.offs[k + 1] - v.gap - v.rowH;
        const b = t + v.rowH;
        if (t < content.scrollTop) content.scrollTop = t;
        else if (b > content.scrollTop + content.clientHeight) content.scrollTop = b - content.clientHeight;
        paintWindow();
      }
    }
    const el = elForPath(p);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return el;
  }

  // A scroller whose rows (or tiles, `horizontal`) all have the same pitch:
  // the column view's columns and the gallery strip. Keeps only those near
  // the visible part, between two spacers. `lead` is the scroller's padding
  // before the first one; `gap` the flex gap between them.
  function setStrip(box, opts) {
    box._strip = { ...opts, a: 0, b: 0 };
    if (!box._stripScroll) {
      box._stripScroll = true;
      box.addEventListener('scroll', () => { if (box._strip) paintStrip(box); }, { passive: true });
    }
  }
  function paintStrip(box, force = false, pos = null) {
    const s = box._strip;
    const at = pos ?? (s.horizontal ? box.scrollLeft : box.scrollTop);
    const size = (s.horizontal ? box.clientWidth : box.clientHeight) || 1000;
    const first = Math.max(0, Math.floor((at - s.lead) / s.pitch));
    const last = Math.min(s.n, Math.ceil((at - s.lead + size) / s.pitch));
    if (!force && first >= s.a && last <= s.b) return;
    const over = Math.ceil(OVERSCAN / s.pitch);
    const a = Math.max(0, first - over);
    const b = Math.min(s.n, last + over);
    const pad = (k) => (k > 0 ? `<div class="vpad" style="${s.horizontal ? 'width' : 'height'}:${k * s.pitch - s.gap}px"></div>` : '');
    let html = pad(a);
    for (let i = a; i < b; i++) html += s.html(i);
    box.innerHTML = html + pad(s.n - b);
    s.a = a; s.b = b;
    if (!force) { observeThumbs(); fillShellIcons(box); }
  }

  async function renderView(animate) {
    if (G.renaming) return;
    const mode = viewMode();
    if (mode !== 'gallery' || !state.entries.length) window.Preview.release($('.g-media', view));
    document.body.classList.toggle('pane-open', !!paneVisible());
    syncColumnPane(mode === 'columns' && !!prefs.colPreview);
    view._v = null;
    queueFolderSizes();
    if (mode !== 'columns') {
      state.colLists = [];
      view.className = '';
      view.style.minWidth = '';
      cancelAnimationFrame(glide);
    }
    $('#empty').hidden = true;
    const cut = new Set(G.clip?.op === 'move' ? G.clip.paths : []);

    if (mode === 'columns') { await renderColumns(); observeThumbs(); return; }
    if (mode === 'home') { renderHome(); observeThumbs(); return; }

    const items = state.entries;
    if (!items.length) {
      view.innerHTML = '';
      const empty = $('#empty');
      empty.innerHTML = `${I.folder()}<div>${state.search.query ? '沒有符合的項目' : '這個資料夾是空的'}</div>`;
      empty.hidden = false;
      return;
    }

    if (mode === 'icons') {
      view.className = `grid${animate ? ' animate' : ''}`;
      const counts = groupCounts(items);
      renderRows(view, items, (e, i) => `${groupHead(items, i, counts, 'ggroup')}
        <div class="gi item${state.sel.has(e.path) ? ' sel' : ''}${cut.has(e.path) ? ' cut' : ''}" data-i="${i}" style="--i:${Math.min(i, 40)}" draggable="true">
          <div class="thumb">${iconHtml(e, prefs.icon)}</div>
          <div class="label">${esc(shownName(e))}${cloudBadge(e)}</div>
        </div>`);
    } else if (mode === 'list') {
      view.className = `list${animate ? ' animate' : ''}`;
      view.style.setProperty('--lcols', listTemplate());
      const { key, dir } = curSort();
      const cols = listCols();
      const head = (k, label) => `<div data-sort="${k}" class="${key === k ? 'sorted' : ''}">${label}${key === k ? `<span class="arrow">${dir > 0 ? '▲' : '▼'}</span>` : ''}<span class="lgrip" data-col="${k}"></span></div>`;
      const header = `<div class="lhead">${head('name', '名稱')}${cols.map((k) => head(k, LIST_COLS[k].label)).join('')}</div>`;
      const counts = groupCounts(items);
      renderRows(view, items, (e, i) => `${groupHead(items, i, counts, 'lgroup')}
        <div class="lrow item${state.sel.has(e.path) ? ' sel' : ''}${cut.has(e.path) ? ' cut' : ''}" data-i="${i}" style="--i:${Math.min(i, 30)}" draggable="true">
          <div class="name">${iconHtml(e, 40)}<span class="nm">${esc(shownName(e))}</span>${cloudBadge(e)}</div>
          ${cols.map((k) => `<div>${LIST_COLS[k].cell(e)}</div>`).join('')}
        </div>`, header);
    } else if (mode === 'gallery') {
      renderGallery();
    }
    observeThumbs();
  }

  // A folder's explicit width wins, then its visible parent, then the default.
  const COL_MIN = 120; const COL_MAX = 640; const COL_DEFAULT = 200;
  function colWidth(dir, parentWidth) { return prefs.colWidths?.[norm(dir)] || parentWidth || prefs.colW || COL_DEFAULT; }
  function applyColumnWidth(w, parentWidth) {
    const width = colWidth(w.dataset.dir, parentWidth);
    w.style.width = `${width}px`;
    return width;
  }
  function updateColumnWidths() {
    let parentWidth;
    for (const w of $$('.colw', view)) parentWidth = applyColumnWidth(w, parentWidth);
  }
  function setColWidth(dir, w) {
    prefs.colWidths = prefs.colWidths || {};
    const k = norm(dir);
    delete prefs.colWidths[k];
    prefs.colWidths[k] = w;
    const keys = Object.keys(prefs.colWidths);
    if (keys.length > 300) delete prefs.colWidths[keys[0]]; // keep the most recent 300
  }

  // Updates the column DOM in place: unchanged columns are kept as-is (scroll
  // position, thumbnails, no entry animation), so selecting a file no longer
  // redraws and re-animates every column.
  const COL_SORTS = [['name', '名稱'], ['date', '日期'], ['size', '大小'], ['kind', '類型']];
  async function renderColumns() {
    const tab = state;
    const chain = ancestors(state.cwd, state.colRoot);
    const listings = await Promise.all(chain.map((d) => listDir(d)));
    if (G.renaming || state !== tab || !inColumnsMode() || canon(state.cwd) !== chain.at(-1)) return;
    state.colLists = chain.map((d, i) => groupItems(visibleOf(listings[i].entries, sortOf(d)), groupFor(d)));
    const n = chain.length - 1;
    const fresh = view._colsTab !== state.id || !view.classList.contains('columns');
    if (fresh) { view.innerHTML = ''; view.style.minWidth = ''; view._colsTab = state.id; }
    // Hold the current width while columns change, so removing columns
    // doesn't snap the view; glideTo() lets go once it has moved.
    else view.style.minWidth = `${content.scrollWidth}px`;
    view.className = 'columns';
    const wraps = $$('.colw', view);
    const previousCount = wraps.length;
    const previousLast = wraps.at(-1)?.dataset.dir;
    const previousActive = view._colActive;
    const preview = columnPreview;
    let parentWidth;
    chain.forEach((dir, j) => {
      const next = chain[j + 1];
      const list = state.colLists[j];
      const classes = list.map((e) => {
        if (next && norm(e.path) === norm(next)) return j === state.colActive ? 'crow item sel' : 'crow item path';
        return j === n && state.sel.has(e.path) ? 'crow item sel' : 'crow item';
      });
      // Thumbnails are left out of the key so a late-loading thumbnail
      // doesn't force the column to be rebuilt.
      const g = groupFor(dir);
      const rowsKey = `${j}|${g}|${list.map((e) => `${e.path}|${e.mtime}|${e.isDir}|${e.cloud || ''}`).join('\n')}`;
      let w = wraps[j];
      if (w && norm(w.dataset.dir) !== norm(dir)) { wraps.slice(j).forEach((x) => x.remove()); wraps.length = j; w = null; }
      if (!w) {
        w = document.createElement('div');
        w.className = 'colw enter'; // fades in once (styles.css)
        w.dataset.dir = dir;
        w.innerHTML = `<div class="chead"></div><div class="col" data-dir="${esc(dir)}"></div><div class="col-grip" title="拖曳調整欄寬（Alt：全部欄），按兩下自動調整"></div>`;
        view.appendChild(w);
        wraps[j] = w;
      }
      parentWidth = applyColumnWidth(w, parentWidth);
      // The folder 新增資料夾 and paste go into (the last column: the
      // selected folder's contents, or the folder of the selected files) is tinted.
      w.classList.toggle('active', j === n);
      // Its header sorts this folder only, like Explorer's: a click sorts by
      // that, a second click turns the order around.
      const so = sortOf(dir);
      const headKey = `${so.key}|${so.dir}`;
      const head = w.querySelector('.chead');
      if (head._key !== headKey) {
        head._key = headKey;
        head.innerHTML = COL_SORTS.map(([k, label]) => `<button data-csort="${k}" class="${so.key === k ? 'sorted' : ''}" title="依${label}排序${so.key === k ? `（再按一下改為${so.dir > 0 ? '遞減' : '遞增'}）` : ''}">${label}${so.key === k ? `<span class="arrow">${so.dir > 0 ? '▲' : '▼'}</span>` : ''}</button>`).join('');
      }
      const col = w.querySelector('.col');
      const rowHtml = (i) => `<div class="${classes[i]}" data-col="${j}" data-i="${i}" draggable="true">
          ${iconHtml(list[i], 36)}<span class="nm">${esc(shownName(list[i]))}</span>${cloudBadge(list[i])}
          ${list[i].isDir ? '<svg class="chev" viewBox="0 0 10 10"><path d="M3.5 2l3 3-3 3"/></svg>' : ''}
        </div>`;
      const big = list.length >= VIRTUAL_MIN;
      if (big) {
        // Big folder: only the rows near the visible part (see setStrip). Its
        // rows must all be the same height, so groups keep their order but get no headers.
        const top = col.scrollTop;
        if (col._rows !== rowsKey || !col._strip) {
          setStrip(col, { n: list.length, pitch: 0, lead: parseFloat(getComputedStyle(col).paddingTop) || 0, gap: 0 });
        }
        col._strip.pitch = probe(col, '<div class="crow item">檔</div>'); // follows the list density
        col._strip.html = rowHtml;
        col._focusRow = classes.findIndex((c, i) => c !== 'crow item' && (j < n || !state.focus || list[i].path === state.focus));
        paintStrip(col, true, top);
        col._rows = rowsKey;
        col.scrollTop = top;
      } else if (col._rows !== rowsKey || col._strip) {
        col._strip = null;
        const top = col.scrollTop;
        const counts = groupCounts(list, g);
        col.innerHTML = list.map((_, i) => groupHead(list, i, counts, 'cgroup', g) + rowHtml(i)).join('');
        col._rows = rowsKey;
        col.scrollTop = top;
      } else {
        // Same rows: only the highlight changed.
        const els = col.querySelectorAll('.crow');
        for (let i = 0; i < els.length; i++) if (els[i].className !== classes[i]) els[i].className = classes[i];
      }
    });
    wraps.slice(chain.length).forEach((x) => x.remove());

    // The fixed preview pane is independent of the scrolling folder columns.
    const sel = selectedEntries();
    const inLast = state.colActive === n && prefs.colPreview;
    const shown = inLast && sel.length === 1 && !sel[0].isDir ? sel[0] : null;
    const multi = inLast && sel.length > 1 ? sel : null;
    const key = shown ? `${shown.path}|${shown.mtime}|${shown.size}` : multi ? `multi|${multi.map((e) => e.path).join('|')}` : '';
    if (preview._key !== key) {
      preview._key = key;
      nativeHide();
      window.Preview.release($('.cp-media', preview));
      preview.innerHTML = shown ? previewCard(shown) : multi ? multiCard(multi) : '<div class="pv-hint">選取檔案即可預覽</div>';
      if (shown) {
        fillPreview($('.cp-media', preview), shown);
        addMediaInfo($('.pv-table', preview), shown, () => preview._key === key);
      }
      preview.classList.toggle('empty', !shown && !multi);
      fillShellIcons(preview);
    }
    for (const col of $$('.col', view)) {
      // In a big column the highlighted row may not be drawn yet: scroll by position.
      if (!col._strip || col._focusRow < 0) continue;
      const t = col._strip.lead + col._focusRow * col._strip.pitch;
      if (t < col.scrollTop) col.scrollTop = t - 6;
      else if (t + col._strip.pitch > col.scrollTop + col.clientHeight) col.scrollTop = t + col._strip.pitch - col.clientHeight + 6;
      paintStrip(col);
    }
    for (const el of $$('.crow.sel, .crow.path', view)) {
      const col = el.parentElement;
      if (col._strip) continue;
      if (el.offsetTop < col.scrollTop) col.scrollTop = el.offsetTop - 6;
      else if (el.offsetTop + el.offsetHeight > col.scrollTop + col.clientHeight) col.scrollTop = el.offsetTop + el.offsetHeight - col.clientHeight + 6;
    }
    // New folders take priority even if the parent and child cannot both
    // fit. A refresh or file selection must not undo a manual scroll.
    const last = wraps[chain.length - 1];
    view._colActive = state.colActive;
    const navigated = fresh || previousLast !== chain[n];
    if (fresh || (navigated && chain.length >= previousCount)) revealColumn(last, fresh);
    else if (navigated || previousActive !== state.colActive) revealColumn(wraps[state.colActive] || last);
  }

  function syncColumnPane(on) {
    document.body.classList.toggle('column-pane-open', on);
    if (on) return;
    if (native.el && columnPreview.contains(native.el)) nativeHide();
    columnPreview._key = undefined;
    window.Preview.release(columnPreview.querySelector('.cp-media'));
    columnPreview.innerHTML = '';
  }

  function revealColumn(column, fresh = false) {
    if (!column) return;
    const left = column.offsetLeft;
    const right = left + column.offsetWidth;
    const vw = content.clientWidth;
    let target = fresh ? Math.max(0, right - vw) : content.scrollLeft;
    if (right > target + vw) target = right - vw;
    if (left < target) target = left; // a wider column should show its names first
    glideTo(target, Math.max(right, target + vw));
  }

  let glide = 0;
  // Scrolls the column view to `target` with an ease-out; `width` is the
  // room to keep afterwards so the position never snaps.
  function glideTo(target, width) {
    cancelAnimationFrame(glide);
    const from = content.scrollLeft;
    const settle = () => { view.style.minWidth = width > content.clientWidth ? `${width}px` : ''; };
    if (Math.abs(target - from) < 1) { settle(); return; }
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / 300);
      content.scrollLeft = from + (target - from) * (1 - (1 - p) ** 3); // ease-out
      if (p < 1) glide = requestAnimationFrame(step); else settle();
    };
    glide = requestAnimationFrame(step);
  }

  // Width that fits the longest name in a column.
  function fitColumn(w) {
    const col = w.querySelector('.col');
    const nm = $('.crow .nm', col);
    if (!nm) return COL_MIN;
    const ctx = (fitColumn.ctx ||= document.createElement('canvas').getContext('2d'));
    const cs = getComputedStyle(nm);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    let max = 0;
    for (const e of state.colLists[$$('.colw', view).indexOf(w)] || []) max = Math.max(max, ctx.measureText(e.name).width);
    // row padding + icon + gaps + chevron + column padding + scrollbar
    return Math.round(Math.max(COL_MIN, Math.min(COL_MAX, max + 16 + 18 + 14 + 10 + 12 + 14)));
  }

  view.addEventListener('mousedown', (ev) => {
    const grip = ev.target.closest('.col-grip');
    if (!grip || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const w = grip.parentElement;
    const all = ev.altKey;
    const startX = ev.clientX; const startW = w.offsetWidth;
    document.body.classList.add('col-resizing');
    const move = (e) => {
      const width = Math.max(COL_MIN, Math.min(COL_MAX, startW + e.clientX - startX));
      if (all) { prefs.colW = width; prefs.colWidths = {}; }
      else setColWidth(w.dataset.dir, width);
      updateColumnWidths();
    };
    const up = () => {
      document.body.classList.remove('col-resizing');
      savePrefs();
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }, true);

  // List column widths: drag the edge of a header cell.
  view.addEventListener('mousedown', (ev) => {
    const grip = ev.target.closest('.lgrip');
    if (!grip || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const k = grip.dataset.col;
    const cell = grip.parentElement;
    const startX = ev.clientX; const startW = cell.getBoundingClientRect().width;
    document.body.classList.add('col-resizing');
    const move = (e) => {
      prefs.listW = { ...prefs.listW, [k]: Math.round(Math.max(k === 'name' ? 140 : 50, Math.min(900, startW + e.clientX - startX))) };
      view.style.setProperty('--lcols', listTemplate());
    };
    const up = () => {
      document.body.classList.remove('col-resizing');
      savePrefs();
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }, true);

  view.addEventListener('dblclick', (ev) => {
    const grip = ev.target.closest('.col-grip');
    if (!grip) return;
    ev.stopPropagation();
    const targets = ev.altKey ? $$('.colw', view) : [grip.parentElement];
    for (const w of targets) {
      const width = fitColumn(w);
      setColWidth(w.dataset.dir, width);
    }
    updateColumnWidths();
    savePrefs();
  }, true);

  function multiCard(items) {
    const files = items.filter((e) => !e.isDir);
    const total = files.reduce((n, e) => n + (e.size || 0), 0);
    return `
      <div class="cp-media" data-kind="info"><div class="pv-stack">${items.slice(0, 3).map((e, i) => `<span style="--k:${i}">${fileIco(e, 128)}</span>`).join('')}</div></div>
      <div class="pv-name">已選取 ${items.length} 個項目</div>
      <div class="pv-kind">${files.length ? `檔案大小合計 ${fmtSize(total)}` : ''}</div>`;
  }

  // Column view's preview column: the same live preview as the pane (images,
  // video, Word/Excel/PowerPoint, PDF, text), zoomable, then the details.
  function previewCard(e) {
    return `
      <div class="cp-media"></div>
      <div class="pv-name">${esc(e.name)}</div>
      <div class="pv-kind">${esc(I.kindLabel(e))}${e.isDir ? '' : ` — ${fmtSize(e.size)}`}</div>
      <div class="pv-table">
        <div><span>建立日期</span><span>${fmtDate(e.birth)}</span></div>
        <div><span>修改日期</span><span>${fmtDate(e.mtime)}</span></div>
        ${e.isDir ? '' : `<div><span>大小</span><span>${e.size?.toLocaleString() ?? '--'} 位元組</span></div>`}
        ${CLOUD[e.cloud] ? `<div><span>狀態</span><span>${CLOUD[e.cloud].label}</span></div>` : ''}
      </div>`;
  }

  // ---------- Explorer's preview handlers (Windows) ----------
  // The column view's preview column and the preview pane show what Explorer's
  // preview pane shows:
  // the file type's registered preview handler (Office, PDF, text, PowerToys…)
  // Prefer registered Windows preview handlers; built-in rendering is a fallback.
  const native = { el: null, gen: 0, rect: '', raf: 0, avail: new Map() };
  function nativeWanted(e) {
    return !!api.previewShow && prefs.nativePreview && !e.isDir && !!e.ext;
  }
  function nativeAvailable(ext) {
    if (!native.avail.has(ext)) {
      const pending = Promise.resolve(api.previewAvailable(ext)).then((available) => {
        if (!available) native.avail.delete(ext);
        return available;
      }, () => { native.avail.delete(ext); return false; });
      native.avail.set(ext, pending);
    }
    return native.avail.get(ext);
  }
  // Invalidate older requests before any asynchronous handler discovery.
  async function fillPreview(media, e) {
    const gen = ++native.gen;
    if (native.raf) cancelAnimationFrame(native.raf);
    native.el = media;
    const hidden = api.previewHide?.(gen);
    if (media.dataset.nativeError) media.removeAttribute?.('title');
    delete media.dataset.nativeStatus;
    delete media.dataset.nativeError;
    prefetchAround(e);
    const slides = !e.isDir && /^(ppt|pptx|pptm|pps|ppsx|ppsm|pot|potx|potm)$/i.test(e.ext);
    const fallback = () => window.Preview.fill(media, e, { helpers: previewHelpers, slideThumbnail: slides });
    if (slides) {
      window.Preview.release(media);
      media.innerHTML = '<div class="pv-kind">正在載入投影片預覽…</div>';
      media.dataset.kind = 'slide-loading';
    } else {
      fallback();
    }
    const isCurrent = () => gen === native.gen && media.isConnected;
    async function showNative() {
      await hidden;
      if (!isCurrent()) return 'STALE';
      if (!nativeWanted(e) || !(await nativeAvailable(e.ext))) return 'UNAVAILABLE';
      if (!isCurrent()) return 'STALE';
      native.rect = '';
      let r = nativeRects(media);
      if (slides && !r) {
        // Wait briefly for the preview pane to become visible after layout.
        const deadline = performance.now() + 400;
        while (!r && performance.now() < deadline) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (!isCurrent()) return 'STALE';
          r = nativeRects(media);
        }
      }
      return r ? api.previewShow(e.path, gen, r.host, r.inner, isDark()) : 'HIDDEN';
    }
    let timer;
    let res;
    try {
      const result = showNative();
      // Include handler discovery and IPC in the deadline, not just Show.
      res = slides ? await Promise.race([
        result,
        new Promise((resolve) => { timer = setTimeout(() => resolve('TIMEOUT'), 8000); }),
      ]) : await result;
    } catch {
      res = 'PREVIEW_ERROR';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!isCurrent()) return;
    if (res === 'TIMEOUT') {
      // The shell call can finish later. Advance its generation before using the fallback.
      api.previewHide?.(++native.gen);
    }
    if (res !== true) {
      native.el = null;
      if (!['HIDDEN', 'STALE', 'UNAVAILABLE'].includes(res)) {
        media.dataset.nativeError = String(res);
        media.dataset.nativeStatus = 'Windows 預覽無法載入，目前顯示替代預覽';
        media.title = String(res);
      }
      if (slides) await fallback();
      return;
    }
    window.Preview.release(media);
    media.dataset.kind = 'native';
    trackNative();
  }
  // Starts the handlers for the commonest previewable types in the folder
  // before the first click; starting one is most of a first preview's wait.
  const warmed = new Set();
  async function warmPreviews() {
    if (!api.previewWarm || !prefs.nativePreview || !(inColumnsMode() ? prefs.colPreview : prefs.previewPane)) return;
    const list = (inColumnsMode() ? state.colLists[state.colLists.length - 1] : state.entries) || [];
    const counts = new Map();
    for (const e of list) if (nativeWanted(e)) counts.set(e.ext, (counts.get(e.ext) || 0) + 1);
    const exts = [];
    for (const [ext] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
      if (warmed.has(ext)) continue;
      warmed.add(ext);
      if (await nativeAvailable(ext)) exts.push(ext);
    }
    if (exts.length) api.previewWarm(exts);
  }
  // While one file is looked at, the ones before and after it get their
  // previews ready, so the arrow keys show them at once.
  let prefetchTimer = 0;
  function prefetchAround(e) {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      const list = (inColumnsMode() ? state.colLists[state.colActive] : state.entries) || [];
      const i = list.findIndex((x) => x.path === e.path);
      if (i >= 0) for (const k of [i + 1, i - 1]) window.Preview.prefetch(list[k], previewHelpers);
    }, 150);
  }
  function nativeHide() {
    native.el = null;
    native.gen++;
    cancelAnimationFrame(native.raf);
    api.previewHide?.(native.gen);
  }
  function isDark() {
    const t = document.documentElement.dataset.theme;
    return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  }
  // Physical-pixel rectangles for the native window: `host` is the part of
  // the preview area that's on screen, `inner` the whole area relative to it.
  function nativeRects(el) {
    const b = el.getBoundingClientRect();
    const col = el.closest('.col-preview');
    const clips = [col || el.closest('#preview-pane') || el].map((x) => x.getBoundingClientRect());
    const x0 = Math.max(b.left, ...clips.map((c) => c.left)); const y0 = Math.max(b.top, ...clips.map((c) => c.top));
    const x1 = Math.min(b.right, ...clips.map((c) => c.right)); const y1 = Math.min(b.bottom, ...clips.map((c) => c.bottom));
    if (x1 - x0 < 8 || y1 - y0 < 8) return null;
    const d = devicePixelRatio;
    const px = (v) => Math.round(v * d);
    return {
      host: { x: px(x0), y: px(y0), w: px(x1) - px(x0), h: px(y1) - px(y0) },
      inner: { x: px(b.left) - px(x0), y: px(b.top) - px(y0), w: px(b.width), h: px(b.height) },
      box: { left: x0, top: y0, right: x1, bottom: y1 },
    };
  }
  function nativeCovered(box) {
    if (!$('#dlg').hidden || !$('#ql').hidden) return true;
    return ['#menu', '#toast', '#update', '#progress'].some((sel) => {
      const el = $(sel);
      if (!el || el.hidden) return false;
      const r = el.getBoundingClientRect();
      return r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top;
    });
  }
  // Follows the preview area every frame (column glides, resizes, scrolling).
  function trackNative() {
    cancelAnimationFrame(native.raf);
    const step = () => {
      if (!native.el) return;
      if (!native.el.isConnected) { nativeHide(); return; }
      const r = nativeRects(native.el);
      const show = r && !nativeCovered(r.box) && !document.hidden;
      const key = show ? JSON.stringify(r) : 'off';
      if (key !== native.rect) {
        native.rect = key;
        api.previewMove(show ? r.host : null, show ? r.inner : null);
      }
      native.raf = requestAnimationFrame(step);
    };
    native.raf = requestAnimationFrame(step);
  }

  // Gallery (Finder): the selected item's full preview on the stage — PDFs,
  // Word/Excel/PowerPoint, text, images, video — with the strip below. The
  // stage is kept while the same file stays selected, so a refresh doesn't
  // reload it (or lose a PDF's scroll position).
  function renderGallery() {
    const items = state.entries;
    let cur = selectedEntries()[0];
    if (!cur) { cur = items[0]; state.sel = new Set([cur.path]); state.focus = cur.path; state.anchor = cur.path; }
    const key = `${cur.path}|${cur.mtime}|${cur.size}`;
    const kept = view._gKey === key ? $('.g-stage', view) : null;
    view._gKey = key;
    if (!kept) window.Preview.release($('.g-media', view));
    view.className = 'gallery';
    view.innerHTML = `
      <div class="g-stage">${cur.isDir ? `<div class="hero">${fileIco(cur, 128)}</div>` : '<div class="cp-media g-media"></div>'}</div>
      <div class="g-caption"><b>${esc(shownName(cur))}</b><small>${esc(I.kindLabel(cur))}${cur.isDir ? '' : ` · ${fmtSize(cur.size)}`} · ${fmtDate(cur.mtime)}</small></div>
      <div class="g-strip"></div>`;
    const tile = (i) => `<div class="g-item item${state.sel.has(items[i].path) ? ' sel' : ''}" data-i="${i}" draggable="true" title="${esc(items[i].name)}">${iconHtml(items[i], 64)}</div>`;
    const strip = $('.g-strip', view);
    if (items.length >= VIRTUAL_MIN) {
      // Big folder: only the tiles near the visible part, starting around the current one.
      const cs = getComputedStyle(strip);
      const gap = parseFloat(cs.columnGap) || 0;
      const lead = parseFloat(cs.paddingLeft) || 0;
      const pitch = probe(strip, '<div class="g-item item"></div>') + gap;
      setStrip(strip, { n: items.length, pitch, lead, gap, horizontal: true, html: tile });
      const at = Math.max(0, lead + items.indexOf(cur) * pitch - strip.clientWidth / 2);
      paintStrip(strip, true, at);
      strip.scrollLeft = at;
    } else {
      strip.innerHTML = items.map((_, i) => tile(i)).join('');
    }
    if (kept) $('.g-stage', view).replaceWith(kept);
    else if (!cur.isDir) { window.Preview.fill($('.g-media', view), cur, { helpers: previewHelpers }); prefetchAround(cur); }
    fillShellIcons(view);
    $('.g-item.sel', view)?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  // Explorer-like Home: pinned folders, drives with capacity, recent files.
  function renderHome() {
    view.className = 'home';
    const items = state.entries;
    const cut = new Set(G.clip?.op === 'move' ? G.clip.paths : []);
    const sel = (e) => (state.sel.has(e.path) ? ' sel' : '');
    const at = (e) => items.indexOf(e);
    const chev = '<svg viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3"/></svg>';
    const sec = (key, title, body) => {
      const closed = prefs.homeCollapsed?.[key];
      return `<section class="h-sec${closed ? ' collapsed' : ''}" data-hsec="${key}"><button class="h-title">${chev}${title}</button><div class="h-body">${body}</div></section>`;
    };
    const pinned = items.filter((e) => e.kind === 'pinned');
    const drives = items.filter((e) => e.kind === 'drive');
    const recent = items.filter((e) => e.kind === 'recent');
    const where = (p) => (G.places.favorites.some((f) => norm(f.path) === norm(p)) ? '本機' : P.dirname(p));
    const qa = pinned.map((e) => `
      <div class="qa item${sel(e)}" data-i="${at(e)}">${folderIco(e.path, 48, e.badge)}<div><b>${esc(e.name)}</b><small>${esc(where(e.path))}</small></div></div>`).join('');
    const drv = drives.map((e) => `
      <div class="drv item${sel(e)}" data-i="${at(e)}" data-drive="${esc(e.path)}">${shellIco(e.path, 48, I.drive())}<div><b>${esc(e.name)}</b>
        <div class="bar"><i style="width:0%"></i></div><small class="space">&nbsp;</small></div></div>`).join('');
    const rec = recent.map((e) => `
      <div class="lrow item${sel(e)}${cut.has(e.path) ? ' cut' : ''}" data-i="${at(e)}" draggable="true">
        <div class="name">${iconHtml(e, 40)}<span class="nm">${esc(shownName(e))}</span>${cloudBadge(e)}</div>
        <div>${fmtDate(e.mtime)}</div><div>${esc(P.dirname(e.path))}</div></div>`).join('');
    view.innerHTML =
      sec('pinned', '快速存取', pinned.length ? `<div class="qa-grid">${qa}</div>` : '<div class="h-empty">沒有釘選的資料夾</div>') +
      sec('drives', '裝置與磁碟機', `<div class="drv-grid">${drv}</div>`) +
      sec('recent', '最近使用的檔案', recent.length ? `<div class="list">${rec}</div>` : '<div class="h-empty">沒有最近使用的檔案</div>');
    for (const el of $$('[data-drive]', view)) fillDriveSpace(el);
  }

  async function fillDriveSpace(el) {
    const p = el.dataset.drive;
    if (!G.space.has(p)) G.space.set(p, await api.diskSpace(p).catch(() => null));
    const sp = G.space.get(p);
    if (!sp || !sp.total || !el.isConnected) { if (el.isConnected) $('.space', el).textContent = ''; return; }
    const used = (sp.total - sp.free) / sp.total;
    const bar = $('.bar i', el);
    requestAnimationFrame(() => { bar.style.width = `${Math.round(used * 100)}%`; });
    bar.classList.toggle('full', used > 0.9);
    $('.space', el).textContent = `${fmtSize(sp.free)} 可用，共 ${fmtSize(sp.total)}`;
  }

  // ---------- tabs ----------
  function tabTitle(t) {
    if (t.term) return termTitle(t.term);
    if (t.search.smart) return smartById(t.search.smart)?.name || '智慧型資料夾';
    if (t.search.results) return `搜尋「${t.search.query}」`;
    if (t.cwd === HOME || !t.cwd) return '常用';
    return displayName(t.cwd);
  }

  // Only tabs that weren't on screen before get the entry animation; redrawing
  // the bar on every navigation used to make all tabs jump.
  const shownTabs = new Set();
  function insertTab(t) {
    const firstTerminal = tabs.findIndex(x => !!x.term);
    tabs.splice(t.term || firstTerminal < 0 ? tabs.length : firstTerminal, 0, t);
  }
  function moveTabWithinGroup(t, position) {
    const old = tabs.indexOf(t);
    if (old < 0) return;
    tabs.splice(old, 1);
    const firstTerminal = tabs.findIndex(x => !!x.term);
    const boundary = firstTerminal < 0 ? tabs.length : firstTerminal;
    const start = t.term ? boundary : 0;
    const count = t.term ? tabs.length - boundary : boundary;
    tabs.splice(start + Math.max(0, Math.min(position, count)), 0, t);
  }
  function toggleTabLock(t) {
    t.locked = !t.locked;
    renderTabs();
  }
  // Only derived lists are disposable. switchTab reloads them before rendering.
  const idleSince = new WeakMap();
  function releaseIdleLists(now) {
    if (G.booting || G.backgroundOwner) return;
    for (const t of tabs) {
      if (t === state || t.term || t.search.busy || t.search.results || t.search.smart) {
        idleSince.delete(t);
        continue;
      }
      if (!idleSince.has(t)) idleSince.set(t, now);
      if (now - idleSince.get(t) < 60000) continue;
      if (t.entries.length && t.cwd && t.cwd !== HOME && t.cwd !== state.cwd &&
          (!state.cwd || !isUnder(state.cwd, t.cwd))) dirCache.delete(t.cwd);
      if (t.entries.length) t.entries = [];
      if (t.colLists.length) t.colLists = [];
      if (t.homeItems.length) t.homeItems = [];
    }
  }
  setInterval(() => releaseIdleLists(performance.now()), 15000);

  function renderTabs() {
    idleSince.delete(state);
    const bar = $('#tabs');
    const oldScroll = [...bar.querySelectorAll('.tab-group')].map(el => el.scrollLeft);
    const tabHtml = (t) => `
      <div class="tab${t === state ? ' active' : ''}${shownTabs.has(t.id) ? '' : ' new'}${t.locked ? ' locked' : ''}" data-tab="${t.id}" title="${esc((t.locked ? '已鎖定 · ' : '') + (t.term ? `終端機：${t.term.dir}` : t.cwd === HOME ? '常用' : t.cwd || ''))}">
        ${t.term ? TERM_ICON : t.search.smart ? I.sidebar('smart') : !t.cwd ? I.sidebar('home') : folderIco(t.cwd, 16)}<span>${esc(tabTitle(t))}</span>${t.locked ? '<svg class="tab-lock" viewBox="0 0 16 16" aria-label="已鎖定"><rect x="4" y="7" width="8" height="6" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>' : ''}
      </div>`;
    bar.innerHTML = `<div class="tab-group folder-tabs">${tabs.filter(t => !t.term).map(tabHtml).join('')}</div><div class="tab-group terminal-tabs">${(terminalPanelMode() ? [] : tabs.filter(t => t.term)).map(tabHtml).join('')}</div>`;
    [...bar.querySelectorAll('.tab-group')].forEach((group, i) => {
      group.scrollLeft = oldScroll[i] || 0;
      if (group.querySelector('.tab.new')) group.scrollLeft = group.scrollWidth;
      const active = group.querySelector('.tab.active');
      if (active && !group.querySelector('.tab.new')) {
        const a = active.getBoundingClientRect(), g = group.getBoundingClientRect();
        if (a.left < g.left) group.scrollLeft -= g.left - a.left;
        else if (a.right > g.right) group.scrollLeft += a.right - g.right;
      }
    });
    saveSession();
    shownTabs.clear();
    tabs.forEach((t) => shownTabs.add(t.id));
    fillShellIcons($('#tabs'));
    renderTerminalPanel();
  }

  async function switchTab(t) {
    if (!t) return;
    if (terminalPanelMode() && t.term) { activatePanelTerm(t); return; }
    if (t === state) return;
    if (!state.term) state.scroll = content.scrollTop;
    state = t;
    if (showTerm(t)) return;
    syncSearchUi();
    if (t.cwd === HOME) await loadHome();
    else await listDir(t.cwd, true);
    if (state !== t) return;
    computeEntries();
    await render();
    if (state !== t) return;
    content.scrollTop = t.scroll;
    watchCurrent();
    if (t.search.smart && !t.search.results && t.search.scope !== 'folder') runDeepSearch(); // restored or opened in the background
  }

  // Reopens the last session's tabs (Settings > 啟動時打開).
  function saveSession() {
    if (G.booting) return;
    const kept = tabs.filter((t) => !t.term); // a terminal's shell doesn't outlive the app
    prefs.session = {
      active: Math.max(0, kept.indexOf(state)),
      tabs: kept.map((t) => ({ dir: t.cwd || HOME, ...(t.search.smart ? { smart: t.search.smart } : {}), locked: !!t.locked })),
    };
    savePrefs();
  }
  async function restoreSession() {
    const saved = prefs.session?.tabs || [];
    const restored = [];
    let active = null;
    for (const [i, s] of saved.entries()) {
      state = newTabState();
      state.locked = !!s.locked;
      const sf = s.smart && smartById(s.smart);
      const ok = sf ? await openSmart(sf, { silent: true }) : await navigate(s.dir, { root: s.dir, silent: true });
      if (!ok) continue; // folder gone or unreachable
      restored.push(state);
      if (i === prefs.session.active) active = state;
    }
    if (!restored.length) return false;
    tabs.splice(0, tabs.length, ...restored);
    const show = active || restored[0];
    state = { ...show, id: -1 };
    await switchTab(show);
    return true;
  }

  async function openTab(dir = HOME, { activate = true, smart = null } = {}) {
    const t = newTabState();
    const go = (silent) => (smart ? openSmart(smart, { silent }) : navigate(dir, { root: dir, silent }));
    insertTab(t);
    if (activate) {
      if (!state.term) state.scroll = content.scrollTop;
      state = t;
      showTerm(t);
      syncSearchUi();
      if (!(await go(false))) await navigate(HOME);
    } else {
      // Background tab: load it without touching the visible one.
      const cur = state;
      G.backgroundOwner = cur;
      state = t;
      try {
        const ok = await go(true);
        if (!ok) await navigate(HOME, { silent: true });
      } finally {
        if (state === t) state = cur;
        G.backgroundOwner = null;
      }
      renderTabs();
    }
  }

  // Closed tabs, newest last, for Ctrl+Shift+T.
  const closedTabs = [];
  function rememberClosed(t) {
    if (t.term || (t.cwd === HOME && !t.search.smart)) return;
    closedTabs.push({ dir: t.cwd || HOME, smart: t.search.smart || null });
    if (closedTabs.length > 20) closedTabs.shift();
  }
  async function reopenTab() {
    const c = closedTabs.pop();
    if (!c) return;
    await openTab(c.dir, { smart: c.smart && smartById(c.smart) });
  }

  async function closeTab(t, { processExited = false } = {}) {
    if (!tabs.includes(t)) return;
    if (t.locked && !processExited) { toast('分頁已鎖定，請先解除鎖定'); return; }
    if (tabs.length === 1 || (terminalPanelMode() && !t.term && tabs.filter(x => !x.term).length === 1)) { // keep a folder tab available: the last tab becomes Home
      rememberClosed(t);
      t.locked = false;
      endTerm(t);
      showTerm(t);
      t.history = []; t.hIndex = -1;
      await navigate(HOME);
      return;
    }
    // The tab folds away first, and the others close up.
    const el = $(`#tabs .tab[data-tab="${t.id}"]`);
    if (el && !calm.matches && !el.classList.contains('closing')) {
      el.classList.add('closing');
      await new Promise((r) => setTimeout(r, 150));
      if (!tabs.includes(t)) return;
      if (t.locked && !processExited) { renderTabs(); return; }
    }
    rememberClosed(t);
    const i = tabs.indexOf(t);
    tabs.splice(i, 1);
    endTerm(t);
    if (t === state) {
      state = { ...state, id: -1 }; // detached so switchTab doesn't early-return
      await switchTab(tabs[Math.min(i, tabs.length - 1)]);
    } else {
      renderTabs();
    }
  }

  async function closeOtherTabs(t) {
    if (!tabs.includes(t)) return;
    await switchTab(t);
    for (const other of [...tabs].reverse()) {
      if (other === t || other.locked || (terminalPanelMode() && !!other.term !== !!t.term)) continue;
      rememberClosed(other);
      tabs.splice(tabs.indexOf(other), 1);
      endTerm(other);
    }
    renderTabs();
  }

  // Closing the window (it stays running, see keepRunning) starts over: one tab,
  // in the folder the app opens at, so reopening it is like a fresh start.
  async function resetTabs() {
    const start = startupDir();
    const locked = tabs.filter(t => t.locked);
    if (locked.length) {
      for (const t of tabs) if (!t.locked) endTerm(t);
      tabs.splice(0, tabs.length, ...locked);
      if (terminalPanelMode() && !locked.some(t => !t.term)) await openTab(start);
      else if (!locked.includes(state)) await switchTab(terminalPanelMode() ? locked.find(t => !t.term) : locked[0]);
      else renderTabs();
      return;
    }
    tabs.forEach(endTerm);
    state = newTabState();
    tabs.splice(0, tabs.length, state);
    showTerm(state);
    syncSearchUi();
    if (!(await navigate(start, { root: start, animate: false }))) await navigate(HOME, { animate: false });
    content.scrollTop = 0;
  }

  // ---------- terminal tabs ----------
  // A tab can be a terminal: the shell (Settings: PowerShell, Command Prompt…)
  // started in a folder, run by term.rs in a pseudo console and drawn by
  // xterm.js. Each keeps its screen while another tab is shown; typing `exit`
  // closes the tab. They aren't restored at the next start.
  const TERM_ICON = '<svg class="ico term-ico" viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6l2.2 2-2.2 2M8.5 10.3h3"/></svg>';
  let termSeq = 0;
  const termsEl = $('#terms');
  // Windows Terminal's colour schemes: Campbell (dark), One Half Light (light),
  // so PowerShell's colours (errors, prompts, PSReadLine) look as they do there.
  const CAMPBELL = {
    black: '#0C0C0C', red: '#C50F1F', green: '#13A10E', yellow: '#C19C00', blue: '#0037DA', magenta: '#881798', cyan: '#3A96DD', white: '#CCCCCC',
    brightBlack: '#767676', brightRed: '#E74856', brightGreen: '#16C60C', brightYellow: '#F9F1A5', brightBlue: '#3B78FF', brightMagenta: '#B4009E', brightCyan: '#61D6D6', brightWhite: '#F2F2F2',
  };
  const ONE_HALF_LIGHT = {
    black: '#383A42', red: '#E45649', green: '#50A14F', yellow: '#C18301', blue: '#0184BC', magenta: '#A626A4', cyan: '#0997B3', white: '#A0A1A7',
    brightBlack: '#4F525D', brightRed: '#DF6C75', brightGreen: '#98C379', brightYellow: '#B8862F', brightBlue: '#61AFEF', brightMagenta: '#C577DD', brightCyan: '#56B5C1', brightWhite: '#7A7C82',
  };
  function termColors() {
    const cs = getComputedStyle(document.body);
    const v = (n) => cs.getPropertyValue(n).trim();
    const dark = isDark();
    return {
      ...(dark ? CAMPBELL : ONE_HALF_LIGHT),
      background: v('--content-bg') || (dark ? '#1e1e1e' : '#ffffff'),
      foreground: dark ? '#CCCCCC' : '#383A42',
      cursor: v('--accent') || '#0a84ff',
      selectionBackground: dark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.18)',
    };
  }
  // The tab says which shell and where: shells set the title to their own
  // path (C:\…\pwsh.exe), which says neither.
  function termTitle(term) {
    if (term.launcher) return `${term.launcher === 'claude' ? 'Claude Code' : 'Codex CLI'} · ${displayName(term.dir)}`;
    const raw = (term.title || '').trim();
    const exe = /([^\\/]+)\.exe$/i.exec(raw)?.[1]?.toLowerCase();
    const name = { pwsh: 'PowerShell', powershell: 'Windows PowerShell', cmd: '命令提示字元', wsl: 'WSL', bash: 'bash' }[exe];
    if (raw && !exe) return raw; // a title the shell or a program chose
    return `${name || '終端機'} · ${displayName(term.dir)}`;
  }
  // Where a terminal opened from the toolbar starts: the folder shown (Home: the user's folder).
  function termDir() {
    if (state.term) return state.term.dir;
    return state.cwd && state.cwd !== HOME && !state.search.results ? state.cwd : G.places?.home || '';
  }
  // Never pass an arbitrary shell command from a menu or a folder name.
  function assistantLauncherItems(dir) {
    if (!isWin || !isTauri || !api.termOpen || !dir || dir === HOME || dir === PC) return [];
    return [
      { label: '使用 Claude Code 開啟', action: () => openTerminalTab(dir, 'claude') },
      { label: '使用 Codex CLI 開啟', action: () => openTerminalTab(dir, 'codex') },
    ];
  }
  async function openTerminalTab(dir = termDir(), launcher = null) {
    if (launcher !== null && !['claude', 'codex'].includes(launcher)) return;
    if (!api.termOpen) { if (!launcher) openTerminal(dir); return; }
    const t = newTabState();
    t.cwd = dir;
    t.term = { id: ++termSeq, dir, title: '', launcher };
    insertTab(t);
    if (terminalPanelMode()) { activatePanelTerm(t); return; }
    if (!state.term) state.scroll = content.scrollTop;
    state = t;
    showTerm(t);
  }
  // Shows tab `t` (a terminal: true) or, for a folder tab, the folder views again.
  function terminalPanelMode() { return prefs.terminalPresentation === 'panel'; }
  function lastTerminal() {
    if (panelTerm?.term && tabs.includes(panelTerm)) return panelTerm;
    return tabs.findLast(t => t.term) || null;
  }
  function visibleTerminal() {
    return terminalPanelMode() ? (panelOpen ? lastTerminal() : null) : (state.term ? state : null);
  }
  function renderTerminalPanel() {
    const mode = terminalPanelMode();
    panelTerm = lastTerminal();
    if (!panelTerm) panelOpen = false;
    const shown = mode && panelOpen;
    document.body.classList.toggle('term-panel-mode', mode);
    document.body.classList.toggle('term-panel-open', shown);
    document.documentElement.style.setProperty('--term-panel-height', `${Math.max(100, Number(prefs.terminalPanelHeight) || 280)}px`);
    $('#btn-ai-context').disabled = !panelTerm;
    $('#btn-ai-context').title = `將選取的檔案或目前路徑加入終端機對話 (${prefs.terminalContextShortcut})`;
    if (!mode) return;
    document.body.classList.remove('term-mode');
    $('#terminal-panel-select').innerHTML = tabs.filter(t => t.term).map(t => `<option value="${t.id}"${t === panelTerm ? ' selected' : ''}>${esc((t.locked ? '已鎖定 · ' : '') + tabTitle(t))}</option>`).join('');
    $('#terminal-panel-close').disabled = !!panelTerm?.locked;
    $('#terminal-panel-lock').setAttribute('aria-pressed', String(!!panelTerm?.locked));
    for (const el of termsEl.children) el.classList.toggle('on', shown && el === panelTerm.term.el);
    if (shown) {
      if (!panelTerm.term.xt) startTerm(panelTerm);
      else fitTerm(panelTerm);
    }
  }
  function activatePanelTerm(t, focus = true) {
    if (!t?.term || !tabs.includes(t)) return;
    panelTerm = t;
    panelOpen = true;
    renderTabs();
    if (focus) setTimeout(() => { if (visibleTerminal() === t) t.term?.xt?.focus(); }, 0);
  }
  function hideTerminalPanel() {
    panelOpen = false;
    renderTerminalPanel();
    content.focus();
  }
  function toggleTerminalPanel() {
    if (!terminalPanelMode()) { openTerminalTab(); return; }
    if (panelOpen) { hideTerminalPanel(); return; }
    const t = lastTerminal();
    if (t) activatePanelTerm(t);
    else openTerminalTab();
  }
  async function changeTerminalPresentation(value) {
    const next = value === 'panel' ? 'panel' : 'tab';
    if (prefs.terminalPresentation === next) return;
    const previous = state.term ? state : lastTerminal();
    const wasOpen = panelOpen;
    prefs.terminalPresentation = next;
    savePrefs();
    if (next === 'panel') {
      panelTerm = previous;
      panelOpen = !!previous;
      if (state.term) {
        const folder = tabs.find(t => !t.term);
        if (folder) await switchTab(folder);
        else await openTab(previous.term.dir);
      }
      renderTabs();
    } else {
      panelOpen = false;
      renderTerminalPanel();
      if (wasOpen && previous?.term) await switchTab(previous);
      else { showTerm(state); renderTabs(); }
    }
  }
  function showTerm(t) {
    if (terminalPanelMode()) { renderTerminalPanel(); return false; }
    if (t.term) panelTerm = t;
    document.body.classList.remove('term-panel-mode', 'term-panel-open');
    document.body.classList.toggle('term-mode', !!t.term);
    for (const el of termsEl.children) el.classList.toggle('on', !!t.term && el === t.term.el);
    if (!t.term) return false;
    nativeHide?.();
    closeMenu();
    renderTabs();
    if (!t.term.xt) startTerm(t);
    else fitTerm(t);
    // after the click that switched tabs has settled, so the keys go to the shell
    setTimeout(() => { if (state === t) t.term?.xt?.focus(); }, 0);
    return true;
  }
  // Chinese (and Japanese, Korean) characters take two cells each, but the
  // system's CJK font at the letters' size is narrower than two cells of a
  // monospaced font, leaving a gap after each character (報 告 .docx). The
  // terminal uses that font under a name of its own, enlarged (size-adjust)
  // to fill two cells of the font chosen; one face per size it needs.
  const CJK_FACES = new Map();
  const CJK_LOCAL = ['Microsoft JhengHei', 'Microsoft JhengHei Regular', 'MicrosoftJhengHeiRegular', 'Microsoft JhengHei UI', 'PingFang TC', 'Noto Sans CJK TC', 'Noto Sans Mono CJK TC', 'WenQuanYi Zen Hei'];
  function cjkFace(letters, size) {
    if (!window.FontFace) return null;
    const ctx = (cjkFace.ctx ||= document.createElement('canvas').getContext('2d'));
    ctx.font = `${size}px ${letters}`;
    const cell = ctx.measureText('W').width;
    // two cells, less a hair so neighbours don't touch; the CJK font's characters are 1 em wide
    const pct = Math.round(Math.min(1.3, Math.max(1, (2 * cell * 0.95) / size)) * 100);
    const name = `Winfinder CJK ${pct}`;
    if (!CJK_FACES.has(name)) {
      const face = new FontFace(name, CJK_LOCAL.map((n) => `local("${n}")`).join(', '), {
        sizeAdjust: `${pct}%`,
        unicodeRange: 'U+2E80-9FFF, U+AC00-D7AF, U+F900-FAFF, U+FE30-FE4F, U+FF00-FF60, U+FFE0-FFE6, U+20000-2FFFF',
      });
      document.fonts.add(face);
      face.load().catch(() => {});
      CJK_FACES.set(name, face);
    }
    return name;
  }
  function terminalFontOptions() {
    const name = String(prefs.terminalFont || '').trim() || 'Cascadia Mono';
    const fontSize = Math.max(8, Math.min(48, Number(prefs.terminalFontSize) || 13));
    const letters = `${JSON.stringify(name)}, "Cascadia Code", Consolas, "Liberation Mono"`;
    const cjk = cjkFace(letters, fontSize);
    return {
      fontFamily: `${letters}, ${cjk ? `${JSON.stringify(cjk)}, ` : ''}"Microsoft JhengHei", monospace`,
      fontSize,
    };
  }
  function applyTerminalFonts(targets = tabs) {
    const options = terminalFontOptions();
    for (const t of targets) {
      if (!t.term?.xt) continue;
      t.term.xt.options.fontFamily = options.fontFamily;
      t.term.xt.options.fontSize = options.fontSize;
    }
    const refit = () => requestAnimationFrame(() => {
      for (const t of targets) {
        if (!t.term?.xt || !t.term.el.classList.contains('on')) continue;
        fitTerm(t);
        t.term.xt.refresh(0, t.term.xt.rows - 1);
      }
    });
    refit();
    // A newly selected font may finish loading after the first measurement.
    document.fonts?.load(`${options.fontSize}px ${JSON.stringify(String(prefs.terminalFont || '').trim() || 'Cascadia Mono')}`)
      .then(refit).catch(() => {});
  }
  // xterm displays composition text in a separate layer while hiding the
  // actual textarea. Preserve the IME's native selection position visually,
  // without altering its value, events, or the bytes sent to the shell.
  function terminalImeCaretOffset(text, value, start, end, direction, origin) {
    const focus = direction === 'backward' ? start : end;
    const match = value.lastIndexOf(text);
    const base = value.slice(origin, origin + text.length) === text ? origin : match >= 0 ? match : origin;
    return Math.max(0, Math.min(text.length, focus - base));
  }
  function attachTerminalImeCaret(xt, el) {
    const input = xt.textarea || el.querySelector('.xterm-helper-textarea');
    const view = el.querySelector('.composition-view');
    const helpers = view?.parentElement;
    if (!input || !view || !helpers) return;
    const caret = document.createElement('div');
    caret.className = 'ime-caret';
    caret.hidden = true;
    caret.setAttribute('aria-hidden', 'true');
    helpers.appendChild(caret);
    let origin = 0, frame = 0, previous = '';
    function stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0; previous = ''; caret.hidden = true;
    }
    function update() {
      frame = 0;
      if (!el.isConnected || document.activeElement !== input || !view.classList.contains('active')) { stop(); return; }
      const text = view.textContent || '';
      const offset = terminalImeCaretOffset(text, input.value, input.selectionStart, input.selectionEnd, input.selectionDirection, origin);
      const key = `${text}\0${offset}\0${view.style.cssText}`;
      if (key !== previous) {
        previous = key;
        const bounds = view.getBoundingClientRect(), parent = helpers.getBoundingClientRect();
        let x = bounds.left;
        if (offset && view.firstChild?.nodeType === 3) {
          const range = document.createRange();
          range.setStart(view.firstChild, 0);
          range.setEnd(view.firstChild, Math.min(offset, view.firstChild.length));
          x = range.getBoundingClientRect().right;
        }
        caret.style.left = `${x - parent.left}px`;
        caret.style.top = `${bounds.top - parent.top}px`;
        caret.style.height = `${Math.max(bounds.height, input.offsetHeight, 1)}px`;
        caret.hidden = false;
      }
      frame = requestAnimationFrame(update);
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    input.addEventListener('compositionstart', () => { origin = input.selectionStart ?? input.value.length; schedule(); });
    input.addEventListener('compositionupdate', schedule);
    input.addEventListener('compositionend', stop);
    input.addEventListener('blur', stop);
  }
  // A physical right-button gesture owns copy/paste. Never paste from
  // contextmenu: WebView and the native terminal may deliver it more than once.
  function attachTerminalClipboard(el, xt, term) {
    let pointer = null;
    const suppress = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
    el.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 2) return;
      suppress(ev);
      pointer = ev.pointerId;
    }, true);
    el.addEventListener('pointercancel', (ev) => {
      if (pointer === ev.pointerId) pointer = null;
    }, true);
    el.addEventListener('pointerup', async (ev) => {
      if (ev.button !== 2) return;
      suppress(ev);
      if (pointer === null || pointer !== ev.pointerId) return;
      pointer = null; // consume the gesture before awaiting the clipboard
      if (!term.alive) return;
      if (xt.hasSelection()) {
        navigator.clipboard?.writeText(xt.getSelection()).catch(() => {});
        xt.clearSelection();
        return;
      }
      const text = await navigator.clipboard?.readText().catch(() => '');
      if (text && term.alive) { xt.focus(); xt.paste(text); }
    }, true);
    el.addEventListener('contextmenu', suppress, true);
  }

  function startTerm(t) {
    const term = t.term;
    const el = document.createElement('div');
    el.className = 'term on';
    termsEl.appendChild(el);
    const xt = new window.Terminal({
      ...terminalFontOptions(),
      ...(isWin ? { windowsPty: { backend: 'conpty', buildNumber: Number(env.windowsBuild) || 0 } } : {}),
      lineHeight: 1.2, cursorBlink: true, scrollback: 5000, allowProposedApi: false,
      theme: termColors(), macOptionIsMeta: false,
    });
    const fit = new window.FitAddon.FitAddon();
    xt.loadAddon(fit);
    xt.open(el);
    attachTerminalImeCaret(xt, el);
    Object.assign(term, { el, xt, fit, alive: true });
    try { fit.fit(); } catch {}
    // Copy and paste as in Windows Terminal: Ctrl+C copies a selection (else
    // it interrupts), Ctrl+V and Ctrl+Shift+V paste, Ctrl+Shift+C copies.
    xt.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      // xterm's legacy Enter encoding does not preserve Shift. Send the
      // Ctrl+J (LF) multiline input accepted by Claude Code and Codex CLI,
      // including when they were started manually in an ordinary terminal.
      if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey &&
          !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        if (term.alive) api.termWrite(term.id, '\n');
        return false;
      }
      const k = ev.key.toLowerCase();
      if (ev.ctrlKey && (k === 'c' && (ev.shiftKey || xt.hasSelection()))) {
        navigator.clipboard?.writeText(xt.getSelection()).catch(() => {});
        xt.clearSelection();
        return false;
      }
      if (ev.ctrlKey && k === ',') return false; // app settings
      if (ev.ctrlKey && (k === '`' || ev.code === 'Backquote') && terminalPanelMode()) return false;
      if (ev.ctrlKey && k === 'v') return false; // the browser's paste reaches xterm's text box
      if (ev.ctrlKey && (ev.key === 'Tab' || ev.key === 'PageUp' || ev.key === 'PageDown')) return false; // tabs
      return true;
    });
    attachTerminalClipboard(el, xt, term);
    xt.onData((d) => term.alive && api.termWrite(term.id, d));
    xt.onResize(({ cols, rows }) => term.alive && api.termResize(term.id, cols, rows));
    xt.onTitleChange((title) => { term.title = title || ''; renderTabs(); });
    api.termOpen(term.id, term.dir, xt.cols, xt.rows, prefs.shell || 'auto', term.launcher).then((err) => {
      // Closing a tab while term_open is still starting used to leave an
      // orphaned shell: termClose could run before the session existed.
      // Once startup settles, always close a shell whose tab is gone.
      if (t.term !== term || !tabs.includes(t)) {
        if (!err) api.termClose?.(term.id);
        return;
      }
      if (err) { term.alive = false; xt.write(`\r\n無法開啟終端機：${err}\r\n`); }
    });
    applyTerminalFonts([t]);
    xt.focus();
  }
  function fitTerm(t) {
    if (!t?.term?.fit || !t.term.el.classList.contains('on') || !t.term.el.clientHeight || !t.term.el.clientWidth) return;
    try { t.term.fit.fit(); } catch {}
  }
  // Closes a terminal's shell and drops its screen (when its tab closes).
  function endTerm(t) {
    const term = t.term;
    if (!term) return;
    if (term.alive) api.termClose?.(term.id);
    term.alive = false;
    term.xt?.dispose();
    term.el?.remove();
    delete t.term;
    t.cwd = t.cwd || HOME;
  }
  function termById(id) { return tabs.find((t) => t.term?.id === id); }
  api.onTermData?.(({ id, data }) => {
    const t = termById(id);
    if (!t?.term?.xt) return;
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    t.term.xt.write(bytes);
  });
  // The shell ended (`exit`): its tab closes, as in Windows Terminal.
  api.onTermExit?.((id) => {
    const t = termById(id);
    if (!t) return;
    t.term.alive = false;
    closeTab(t, { processExited: true });
  });
  new ResizeObserver(() => fitTerm(visibleTerminal())).observe(termsEl);
  // Files dropped on a terminal are typed into it, quoted, as in Windows Terminal.
  function dropOnTerm(target, paths) {
    const t = visibleTerminal();
    if (!t || !target?.closest?.('#terms') || !paths.length) return false;
    return pasteTerminalPaths(t, paths);
  }
  // Use full paths because the CLI can change its own current directory.
  // Do not inject control characters or submit the input.
  function terminalPathText(paths) {
    return [...new Set(paths)].filter(p => typeof p === 'string' && p && p !== HOME && p !== PC && !/[\x00-\x1f\x7f]/.test(p))
      .map(p => '"' + p.replace(/"/g, '\\"') + '"').join(' ');
  }
  function pasteTerminalPaths(t, paths) {
    const text = terminalPathText(paths);
    if (!text || !t?.term?.alive || !t.term.xt) return false;
    t.term.xt.focus();
    t.term.xt.paste(text);
    return true;
  }
  function terminalContextChord(ev) {
    if (!ev.ctrlKey || ev.metaKey || ev.isComposing || (!ev.altKey && !ev.shiftKey)) return '';
    const letter = /^Key([A-Z])$/.exec(ev.code || '')?.[1];
    if (!letter) return '';
    // Leave existing file-manager actions and editing keys untouched.
    if ('ACDFLRTVWXZ'.includes(letter) || letter === 'N' || (letter === 'S' && ev.altKey)) return '';
    return 'Ctrl+' + (ev.altKey ? 'Alt+' : '') + (ev.shiftKey ? 'Shift+' : '') + letter;
  }
  async function sendTerminalContext(paths = null) {
    const items = selectedEntries();
    const selected = paths || (items.length ? items.map(e => e.path) : [state.cwd === HOME ? G.places?.home : state.cwd]);
    const t = lastTerminal();
    if (!t?.term?.alive || !terminalPathText(selected)) { toast('請先開啟終端機並選取檔案或資料夾'); return; }
    if (terminalPanelMode()) activatePanelTerm(t);
    else await switchTab(t);
    if (pasteTerminalPaths(t, selected)) toast('已將路徑加入終端機輸入');
  }

  function cycleTab(step) {
    const group = terminalPanelMode() ? tabs.filter(t => !t.term) : tabs;
    const i = group.indexOf(state);
    if (group.length) switchTab(group[(i + step + group.length) % group.length]);
  }

  function paintSelection() {
    updateTrashButton();
    const mode = viewMode();
    if (mode === 'gallery' || mode === 'columns') { renderView(false).then(() => { renderStatus(); }); return; }
    for (const el of $$('.item[data-i]', view)) {
      const e = state.entries[Number(el.dataset.i)];
      el.classList.toggle('sel', !!e && state.sel.has(e.path));
    }
    renderStatus();
    updatePane();
  }

  // Keep the root and the longest suffix that fits. A value of 1 means
  // every breadcrumb is visible; larger values hide [1, start).
  function breadcrumbStart(widths, budget, separator, overflow) {
    if (widths.length < 3 || widths.reduce((sum, w) => sum + w, 0) + (widths.length - 1) * separator <= budget) return 1;
    let start = widths.length - 1;
    let used = widths[0] + overflow + widths[start] + 2 * separator;
    while (start > 2 && used + widths[start - 1] + separator <= budget) {
      used += widths[--start] + separator;
    }
    return start;
  }

  function layoutPathbar() {
    const bar = $('#pathbar');
    if (!bar.clientWidth || bar.classList.contains('editing')) return;
    const crumbs = $$('.crumb[data-path]', bar);
    const overflow = $('.path-overflow', bar);
    const overflowSep = $('.path-overflow-sep', bar);
    if (!overflow || !crumbs.length) return;
    const seps = $$('.crumb-sep:not(.path-overflow-sep)', bar);
    // Measure all items in a single layout pass without flex shrink. Restore
    // hidden state before paint, keeping the actual path and click targets.
    bar.classList.add('measuring');
    for (const el of [...crumbs, ...seps, overflow, overflowSep]) el.removeAttribute('hidden');
    const style = getComputedStyle(bar);
    const gap = parseFloat(style.columnGap) || 0;
    const budget = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const widths = crumbs.map(el => el.getBoundingClientRect().width);
    const separator = (seps[0]?.getBoundingClientRect().width || 0) + 2 * gap;
    const start = breadcrumbStart(widths, budget, separator, overflow.getBoundingClientRect().width);
    for (let i = 1; i < crumbs.length; i++) {
      crumbs[i].hidden = i < start;
      seps[i - 1].toggleAttribute('hidden', i < start);
    }
    overflow.hidden = start === 1;
    overflowSep.toggleAttribute('hidden', start === 1);
    overflow.setAttribute('aria-label', `顯示 ${start - 1} 個上層資料夾`);
    bar.classList.remove('measuring');
    bar.scrollLeft = 0;
  }

  function renderPathbar() {
    const bar = $('#pathbar');
    if (bar.classList.contains('editing')) return;
    if (state.search.results || state.search.smart) {
      bar._pathKey = null;
      const label = state.search.smart ? tabTitle(state) : '搜尋結果';
      bar.innerHTML = `<span class="crumb">${I.sidebar(state.search.smart ? 'smart' : 'recent')}<span>${esc(label)}：${state.entries.length} 個項目</span></span>`;
      return;
    }
    if (state.cwd === HOME) { bar._pathKey = null; bar.innerHTML = `<span class="crumb">${folderIco(HOME, 16)}<span>常用</span></span>`; return; }
    const chain = ancestors(state.cwd, P.root(state.cwd));
    // Preserve the actual buttons across background watcher refreshes. A
    // replacement between pointer-down and pointer-up loses the click.
    const key = JSON.stringify([winIcons(), chain.map(p => [p, displayName(p)])]);
    if (bar._pathKey === key) return;
    bar._pathKey = key;
    const sep = (extra = '') => `<svg class="crumb-sep ${extra}" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3"/></svg>`;
    bar.innerHTML = chain.map((p, i) => `
      <button class="crumb" data-path="${esc(p)}" title="${esc(p)}"${i === chain.length - 1 ? ' aria-current="location"' : ''}>${i === 0 ? shellIco(p, 16, I.drive()) : folderIco(p, 16)}<span>${esc(displayName(p))}</span></button>${i === 0 && chain.length > 1 ? sep('path-overflow-sep') + '<button type="button" class="path-overflow" title="顯示隱藏的上層資料夾" aria-haspopup="menu">⋯</button>' : ''}`).join(sep());
    layoutPathbar();
  }

  const freeCache = new Map();
  async function renderStatus() {
    updateTrashButton();
    const n = state.entries.length;
    const s = selectedEntries().length;
    let text = s ? `已選取 ${s} 個項目，共 ${n} 個` : `${n} 個項目`;
    if (state.search.busy) text += '，搜尋中…';
    if (state.cwd === HOME) { $('#status-text').textContent = text; return; }
    const root = P.root(state.cwd || '/');
    $('#status-text').textContent = text + (freeCache.has(root) && freeCache.get(root) != null ? `，可用空間 ${fmtSize(freeCache.get(root))}` : '');
    if (!freeCache.has(root)) {
      freeCache.set(root, null);
      freeCache.set(root, await api.diskFree(root));
      renderStatus();
    }
  }

  // ---------- selection ----------
  function setSelection(paths, focus = paths[paths.length - 1]) {
    state.sel = new Set(paths);
    state.focus = focus || null;
    state.anchor = state.anchor && state.sel.has(state.anchor) ? state.anchor : state.focus;
    paintSelection();
    if (ql.isOpen) ql.update();
  }

  function itemFromEl(el) {
    const item = el?.closest?.('.item');
    if (!item) return null;
    if (item.dataset.col != null) {
      const col = Number(item.dataset.col);
      return { entry: state.colLists[col]?.[Number(item.dataset.i)], col, el: item };
    }
    return { entry: state.entries[Number(item.dataset.i)], el: item };
  }

  function elForPath(p) {
    if (inColumnsMode()) {
      for (const el of $$('.crow', view)) {
        const it = itemFromEl(el);
        if (it?.entry?.path === p) return el;
      }
      return null;
    }
    const i = state.entries.findIndex((e) => e.path === p);
    return i < 0 ? null : $(`.item[data-i="${i}"]`, view);
  }

  function clickSelect(entry, ev) {
    const paths = state.entries.map((e) => e.path);
    if (ev.shiftKey && state.anchor && paths.includes(state.anchor)) {
      const a = paths.indexOf(state.anchor); const b = paths.indexOf(entry.path);
      const range = paths.slice(Math.min(a, b), Math.max(a, b) + 1);
      const keep = ev.ctrlKey || ev.metaKey ? [...state.sel] : [];
      state.sel = new Set([...keep, ...range]);
      state.focus = entry.path;
      paintSelection();
    } else if (ev.ctrlKey || ev.metaKey) {
      const next = new Set(state.sel);
      next.has(entry.path) ? next.delete(entry.path) : next.add(entry.path);
      state.sel = next; state.anchor = entry.path; state.focus = entry.path;
      paintSelection();
    } else {
      state.anchor = entry.path;
      setSelection([entry.path]);
    }
  }

  async function columnClick(entry, col) {
    const chain = ancestors(state.cwd, state.colRoot);
    if (entry.isDir) {
      await navigate(entry.path, { colActive: col, animate: false });
    } else if (norm(chain[col]) === norm(state.cwd)) {
      state.colActive = col;
      state.anchor = entry.path;
      setSelection([entry.path]);
    } else {
      await navigate(chain[col], { select: entry.path, colActive: col, animate: false, push: true });
    }
    if (ql.isOpen) ql.update();
  }

  // Selection inside one column (Finder): several items, the whole column, or
  // nothing. Columns to the right of it close, as in Finder.
  async function selectInColumn(j, paths, { focus = paths[paths.length - 1] ?? null, anchor = null, openFolder = true } = {}) {
    const chain = ancestors(state.cwd, state.colRoot);
    const dir = chain[j];
    if (!dir) return;
    const list = state.colLists[j] || [];
    if (openFolder && paths.length === 1) {
      const e = list.find((x) => x.path === paths[0]);
      if (e?.isDir) { await columnClick(e, j); return; } // one folder: open it
    }
    if (norm(dir) !== norm(state.cwd)) await navigate(dir, { colActive: j, animate: false });
    state.colActive = j;
    state.sel = new Set(paths);
    state.focus = focus;
    state.anchor = anchor ?? focus;
    paintSelection();
    if (ql.isOpen) ql.update();
  }
  // What is selected in column j right now.
  function columnSelection(j) {
    const chain = ancestors(state.cwd, state.colRoot);
    const n = chain.length - 1;
    if (j === n) return [...state.sel];
    return j < n ? [chain[j + 1]] : [];
  }
  // Ctrl+click toggles, Shift+click selects a range (Ctrl+Shift adds one).
  function columnModifierClick(entry, j, ev) {
    const list = (state.colLists[j] || []).map((e) => e.path);
    const current = columnSelection(j);
    if (ev.shiftKey) {
      const n = ancestors(state.cwd, state.colRoot).length - 1;
      const anchor = (j === n && state.anchor && list.includes(state.anchor)) ? state.anchor : current[0] || entry.path;
      const a = list.indexOf(anchor); const b = list.indexOf(entry.path);
      const range = a < 0 ? [entry.path] : list.slice(Math.min(a, b), Math.max(a, b) + 1);
      const next = ev.ctrlKey || ev.metaKey ? [...new Set([...current, ...range])] : range;
      return selectInColumn(j, next, { focus: entry.path, anchor, openFolder: false });
    }
    const next = current.includes(entry.path) ? current.filter((p) => p !== entry.path) : [...current, entry.path];
    return selectInColumn(j, next, { focus: entry.path, anchor: entry.path, openFolder: false });
  }

  // Finder's slow click: click the name of the item that is already the only
  // one selected, wait a moment, and it goes into rename. A double-click, a
  // drag or any other click cancels it.
  let slowRename = null;
  function cancelSlowRename() { clearTimeout(slowRename?.timer); slowRename = null; }
  function armSlowRename(entry, ev) {
    cancelSlowRename();
    const sel = selectedEntries();
    const onName = ev.target.closest('.nm, .label');
    if (!onName || ev.ctrlKey || ev.shiftKey || ev.metaKey || ev.detail > 1) return;
    if (sel.length === 1 && sel[0].path === entry.path && !isVirtual(entry)) slowRename = { path: entry.path, timer: null };
  }
  document.addEventListener('mouseup', () => {
    if (!slowRename || slowRename.timer) return;
    const { path } = slowRename;
    slowRename.timer = setTimeout(() => {
      slowRename = null;
      const e = selectedEntries();
      if (!G.renaming && e.length === 1 && e[0].path === path) startRename(e[0]);
    }, 600);
  });
  document.addEventListener('dblclick', cancelSlowRename, true);
  document.addEventListener('keydown', cancelSlowRename, true);

  // ---------- opening ----------
  // A shortcut to a folder opens the folder here (like a Finder alias), not in Explorer.
  async function linkTarget(e) {
    return e && !e.isDir && e.ext === 'lnk' && api.resolveLink ? api.resolveLink(e.path) : null;
  }
  // Finder's 顯示原始項目: go to the folder holding the target and select it.
  async function showOriginal(e) {
    const t = await linkTarget(e);
    if (!t) { toast(`找不到「${e.name}」指向的項目`); return; }
    const dir = P.dirname(t.path);
    await navigate(dir, { root: guessRoot(dir), select: t.path });
  }

  async function openEntry(e) {
    if (!e) return;
    const target = await linkTarget(e);
    if (target?.isDir) { await navigate(target.path, { root: guessRoot(target.path) }); return; }
    if (e.isDir) {
      if (isVirtual(e)) await navigate(e.path, { root: e.path });
      else if (state.search.results || state.cwd === HOME) await navigate(e.path, { root: guessRoot(e.path) });
      else await navigate(e.path);
    } else {
      const err = await api.open(e.path);
      if (err) toast(`無法打開「${e.name}」：${err}`);
    }
  }

  // ---------- content events ----------
  let pendingSingle = null;
  let pendingCol = null;
  content.addEventListener('mousedown', async (ev) => {
    if (ev.button !== 0 || G.renaming) return;
    closeMenu();
    G.dragging = null;
    const it = itemFromEl(ev.target);
    if (ev.target.closest('.lhead, .chead')) return;
    if (!it?.entry) {
      cancelSlowRename();
      if (ev.target.closest('.g-stage, .col-preview, .g-caption')) return;
      const colw = ev.target.closest('.colw');
      if (colw && !ev.target.closest('.col-grip')) {
        // Empty part of a column (Finder): clear its selection, close the
        // columns after it, and allow a rubber-band selection in it.
        const j = $$('.colw', view).indexOf(colw);
        if (!ev.ctrlKey && !ev.shiftKey) await selectInColumn(j, []);
        startMarquee(ev, $$('.colw', view)[j]);
        return;
      }
      startMarquee(ev);
      return;
    }
    if (it.col != null) {
      // A double-click's second press must not hit whatever slid under the
      // pointer after the first one opened a column: only the first counts.
      if (ev.detail > 1) { cancelSlowRename(); return; }
      G.colDown = it.entry;
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey) { cancelSlowRename(); columnModifierClick(it.entry, it.col, ev); return; }
      // Keep a multi-selection until mouseup so it can be dragged as a whole.
      if (state.sel.size > 1 && state.sel.has(it.entry.path)) { pendingCol = { entry: it.entry, col: it.col }; return; }
      armSlowRename(it.entry, ev);
      columnClick(it.entry, it.col);
      return;
    }
    armSlowRename(it.entry, ev);
    // Keep a multi-selection intact until mouseup so it can be dragged.
    if (state.sel.has(it.entry.path) && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) {
      pendingSingle = it.entry.path;
      state.focus = it.entry.path;
      return;
    }
    clickSelect(it.entry, ev);
  });
  content.addEventListener('mouseup', () => {
    if (pendingCol) { const { entry, col } = pendingCol; pendingCol = null; columnClick(entry, col); }
    if (pendingSingle) { state.anchor = pendingSingle; setSelection([pendingSingle]); pendingSingle = null; }
  });
  content.addEventListener('dblclick', (ev) => {
    if (ev.target.closest('.chead')) return;
    const it = itemFromEl(ev.target);
    if (it?.col != null || (inColumnsMode() && ev.target.closest('.colw'))) {
      // Column view (like Finder): a folder already opened on the first click;
      // a file opens in its app. Use what the first click hit.
      const e = G.colDown;
      if (e && !e.isDir) openEntry(e);
      return;
    }
    if (it?.entry) openEntry(it.entry);
  });
  content.addEventListener('click', (ev) => {
    const gh = ev.target.closest('.lgroup, .ggroup');
    if (gh && !ev.ctrlKey && !ev.shiftKey) { selectGroup(Number(gh.dataset.g)); return; }
    const ch = ev.target.closest('.chead [data-csort]');
    if (ch) {
      const dir = ch.closest('.colw').dataset.dir;
      const k = ch.dataset.csort;
      const cur = sortOf(dir);
      setSort(cur.key === k ? { key: k, dir: -cur.dir } : { key: k, dir: k === 'name' || k === 'kind' ? 1 : -1 }, dir);
      return;
    }
    const h = ev.target.closest('.lhead [data-sort]');
    if (!h || ev.target.closest('.lgrip')) return;
    const k = h.dataset.sort;
    const cur = curSort();
    setSort(cur.key === k ? { key: k, dir: -cur.dir } : { key: k, dir: k === 'name' || k === 'kind' ? 1 : -1 });
  });

  // rubber-band selection
  // `scope`: one column of the column view (its rows index state.entries,
  // since selectInColumn made that column the current folder).
  function startMarquee(ev, scope = null) {
    const mode = viewMode();
    if (!scope && mode !== 'icons' && mode !== 'list') { if (!ev.ctrlKey) setSelection([]); return; }
    const base = ev.ctrlKey || ev.shiftKey ? new Set(state.sel) : new Set();
    if (!scope && !ev.ctrlKey && !ev.shiftKey) setSelection([]);
    const box = $('#marquee');
    const origin = content.getBoundingClientRect();
    const sx = ev.clientX - origin.left + content.scrollLeft;
    const sy = ev.clientY - origin.top + content.scrollTop;
    const rects = view._v && !scope ? virtualRects(origin) : $$('.item', scope || view).map((el) => {
      const r = el.getBoundingClientRect();
      return { i: Number(el.dataset.i), l: r.left - origin.left + content.scrollLeft, t: r.top - origin.top + content.scrollTop, r: r.right - origin.left + content.scrollLeft, b: r.bottom - origin.top + content.scrollTop };
    });
    let moved = false;
    const move = (e) => {
      const x = e.clientX - origin.left + content.scrollLeft;
      const y = e.clientY - origin.top + content.scrollTop;
      if (!moved && Math.hypot(x - sx, y - sy) < 4) return;
      moved = true;
      const l = Math.min(sx, x); const t = Math.min(sy, y); const w = Math.abs(x - sx); const h = Math.abs(y - sy);
      Object.assign(box.style, { left: `${l - content.scrollLeft}px`, top: `${t - content.scrollTop}px`, width: `${w}px`, height: `${h}px` });
      box.hidden = false;
      const next = new Set(base);
      for (const it of rects) {
        if (it.r > l && it.l < l + w && it.b > t && it.t < t + h) next.add(state.entries[it.i].path);
      }
      state.sel = next;
      paintSelection();
      // auto-scroll near edges
      if (e.clientY > origin.bottom - 20) content.scrollTop += 16;
      else if (e.clientY < origin.top + 20) content.scrollTop -= 16;
    };
    const up = () => {
      box.hidden = true;
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (moved && state.sel.size) { const last = [...state.sel].pop(); state.focus = last; state.anchor = last; }
      if (moved) cancelSlowRename();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  // ---------- drag and drop ----------
  if (W.clearDragActivation) {
    document.addEventListener('pointerup', (ev) => {
      if (ev.isTrusted && ev.button === 0 && ev.isPrimary) W.clearDragActivation();
    }, true);
  }
  content.addEventListener('dragstart', (ev) => {
    const it = itemFromEl(ev.target);
    ev.preventDefault();
    if (G.dragActive || !it?.entry || isVirtual(it.entry)) return;
    pendingSingle = null;
    if (it.col == null && !state.sel.has(it.entry.path)) setSelection([it.entry.path]);
    cancelSlowRename();
    pendingCol = null;
    const multiInColumn = it.col != null && state.sel.size > 1 && state.sel.has(it.entry.path);
    const paths = it.col != null && !multiInColumn ? [it.entry.path] : selectedEntries().map((e) => e.path);
    G.dragging = paths;
    startNativeDrag(paths);
  });

  async function startNativeDrag(paths) {
    G.dragActive = true;
    try { await api.startDrag(paths); } finally { G.dragActive = false; }
  }

  function dropTargetFor(target) {
    if (!target?.closest) return null;
    const place = target.closest('.place, .crumb');
    if (place) return place.dataset.path ? { dir: place.dataset.path, el: place } : null;
    // A tab takes files into the folder it shows.
    const tabEl = target.closest('.tab');
    if (tabEl) {
      const t = tabs.find((x) => x.id === Number(tabEl.dataset.tab));
      return t?.cwd && t.cwd !== HOME && !t.search.results ? { dir: t.cwd, el: tabEl } : null;
    }
    const it = itemFromEl(target);
    if (it?.entry?.isDir) return { dir: it.entry.path, el: it.el };
    if (target.closest('.col')) { const dir = target.closest('.col').dataset.dir; return { dir, el: target.closest('.col') }; }
    if (target.closest('#content') && !state.search.results && state.cwd !== HOME) return { dir: state.cwd, el: content };
    return null;
  }
  let dropEl = null;
  function setDropEl(el) {
    if (dropEl === el) return;
    dropEl?.classList.remove('drop-target', 'drop-here');
    dropEl = el;
    if (el) el.classList.add(el === content ? 'drop-here' : 'drop-target');
  }
  function dropPaths(ev) {
    const files = [...(ev.dataTransfer?.files || [])].map((f) => { try { return api.pathForFile(f); } catch { return ''; } }).filter(Boolean);
    return files.length ? files : (G.dragging || []);
  }
  async function dropInto(target, rawPaths, ctrl) {
    const t = dropTargetFor(target);
    setDropEl(null);
    if (!t) return;
    const paths = rawPaths.filter((p) => norm(p) !== norm(t.dir));
    G.dragging = null;
    if (!paths.length) return;
    // Same drive moves, another drive copies; Ctrl forces a copy (Windows Explorer rules).
    const sameRoot = paths.every((p) => norm(P.root(p)) === norm(P.root(t.dir)));
    const op = ctrl || !sameRoot ? 'copy' : 'move';
    if (op === 'move' && paths.every((p) => norm(P.dirname(p)) === norm(t.dir))) return;
    await transfer(op, paths, t.dir);
  }
  document.addEventListener('dragover', (ev) => {
    const t = dropTargetFor(ev.target);
    if (!t) { setDropEl(null); return; }
    ev.preventDefault();
    const sameRoot = (G.dragging || []).every((p) => norm(P.root(p)) === norm(P.root(t.dir)));
    ev.dataTransfer.dropEffect = ev.ctrlKey || !sameRoot ? 'copy' : 'move';
    setDropEl(t.el);
  });
  document.addEventListener('dragleave', (ev) => { if (!ev.relatedTarget) setDropEl(null); });
  document.addEventListener('drop', (ev) => {
    if (!dropTargetFor(ev.target)) return;
    ev.preventDefault();
    dropInto(ev.target, dropPaths(ev), ev.ctrlKey);
  });
  // Tauri delivers native drag-and-drop with window coordinates instead of DOM events.
  let ctrlHeld = false;
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Control') ctrlHeld = true; });
  window.addEventListener('keyup', (ev) => { if (ev.key === 'Control') ctrlHeld = false; });
  window.addEventListener('blur', () => { ctrlHeld = false; });
  // Holding a drag over a tab for a moment switches to it, as in browsers.
  let tabHover = { el: null, timer: null };
  function hoverTab(target) {
    const el = target?.closest?.('.tab') || null;
    if (el === tabHover.el) return;
    clearTimeout(tabHover.timer);
    tabHover = { el, timer: el && setTimeout(() => switchTab(tabs.find((t) => t.id === Number(el.dataset.tab))), 700) };
  }
  // Spring-loaded folders (Finder): hold a drag over a folder and it blinks
  // and opens, so files can be carried down several levels in one drag.
  const spring = { el: null, timer: null };
  function springOver(target) {
    const t = target ? dropTargetFor(target) : null;
    const el = t && t.el !== content && !t.el.classList.contains('col') && !t.el.closest('.tab') ? t.el : null;
    if (el === spring.el) return;
    clearTimeout(spring.timer);
    spring.el?.classList.remove('springing');
    spring.el = el;
    // Not into a folder that is itself being dragged, nor the one already open.
    if (!el || (G.dragging || []).some((p) => isUnder(t.dir, p)) || norm(t.dir) === norm(state.cwd || '')) return;
    el.classList.add('springing');
    spring.timer = setTimeout(async () => {
      el.classList.remove('springing');
      el.classList.add('sprung');
      await new Promise((r) => setTimeout(r, 320)); // the double blink
      el.classList.remove('sprung');
      spring.el = null;
      const it = itemFromEl(el);
      if (it?.col != null) await columnClick(it.entry, it.col);
      else if (el.closest('#places')) await navigate(t.dir, { root: t.dir });
      else await navigate(t.dir);
    }, 700);
  }
  document.addEventListener('dragover', (ev) => { hoverTab(ev.target); springOver(ev.target); });
  document.addEventListener('drop', () => springOver(null), true);
  document.addEventListener('dragend', () => springOver(null));
  window.__finderDnd = {
    over: (x, y) => {
      const target = document.elementFromPoint(x, y);
      hoverTab(target);
      springOver(target);
      setDropEl(dropTargetFor(target)?.el || null);
    },
    drop: (x, y, paths) => {
      springOver(null);
      if (dropOnTerm(document.elementFromPoint(x, y), paths.length ? paths : (G.dragging || []))) return;
      dropInto(document.elementFromPoint(x, y), paths.length ? paths : (G.dragging || []), ctrlHeld);
    },
    leave: () => { springOver(null); setDropEl(null); },
  };

  function conflictDialog(op, clash, dest) {
    return new Promise((resolve) => {
      let answer = null;
      const list = clash.slice(0, 5).map((p) => `<li>${esc(P.basename(p))}</li>`).join('') + (clash.length > 5 ? `<li>…還有 ${clash.length - 5} 個</li>` : '');
      const w = openDialog(`
        <div class="dlg-title">「${esc(displayName(dest))}」已有 ${clash.length} 個同名的項目</div>
        <ul class="dlg-list">${list}</ul>
        <div class="dlg-actions">
          <button data-act="cancel">取消</button>
          <button data-act="skip">略過這些項目</button>
          <button data-act="keep">保留兩者</button>
          <button class="primary" data-act="replace">取代</button>
        </div>`, { cls: 'conflict', onClose: () => resolve(answer) });
      $('[data-act="replace"]', w).focus();
      w.onclick = (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (!a) return;
        answer = a === 'cancel' ? null : a;
        closeDialog();
      };
    });
  }

  // Shown for copies that take a moment; cancellable.
  const progress = {
    timer: null,
    start(op) {
      clearTimeout(this.timer);
      $('#prog-title').textContent = op === 'move' ? '正在搬移…' : '正在拷貝…';
      $('#prog-sub').textContent = '';
      $('#progress .up-bar i').style.width = '0%';
      this.timer = setTimeout(() => { $('#progress').hidden = false; }, 400);
    },
    update([done, total, name]) {
      if (!total) return;
      $('#progress .up-bar i').style.width = `${Math.min(100, (done / total) * 100)}%`;
      $('#prog-sub').textContent = `${name ? `${name}　` : ''}${fmtSize(done)} / ${fmtSize(total)}`;
    },
    end() { clearTimeout(this.timer); $('#progress').hidden = true; },
  };
  api.onTransferProgress?.((p) => progress.update(p));
  $('#prog-cancel').addEventListener('click', () => api.cancelTransfer?.());

  // ---------- undo ----------
  // Each entry puts one action back; `run` resolves to false if that only
  // partly worked.
  const undoStack = [];
  function pushUndo(label, run) {
    undoStack.push({ label, run });
    if (undoStack.length > 50) undoStack.shift();
  }
  // File actions still running: their undo isn't on the stack yet, so Ctrl+Z
  // waits for them (else it would put back the action before: Ctrl+Z while a
  // paste was still copying renamed the new folder back to 未命名資料夾).
  const working = new Set();
  function track(p) {
    working.add(p);
    p.finally(() => working.delete(p)).catch(() => {});
    return p;
  }
  async function undo() {
    while (working.size) await Promise.allSettled([...working]);
    // A create may have opened its editor while undo was waiting for it.
    await G.cancelRename?.();
    const u = undoStack.pop();
    if (!u) { toast('沒有可以復原的動作'); return; }
    let ok = false;
    try { ok = (await u.run()) !== false; } catch { ok = false; }
    dirCache.clear();
    treeChildren.clear();
    if (typeof treeAttempted !== 'undefined') treeAttempted.clear();
    await refresh(true);
    toast(ok ? `已復原${u.label}` : `無法完全復原${u.label}`);
  }
  const trashUndo = (paths) => async () => (await api.trash(paths)).length === 0;

  function transfer(op, paths, dest) { return track(transferNow(op, paths, dest)); }
  async function transferNow(op, paths, dest) {
    // Name clashes: ask once, like Explorer (duplicates in the same folder never ask).
    let conflict = 'keep';
    const incoming = paths.filter((p) => norm(P.dirname(p)) !== norm(dest));
    if (incoming.length) {
      const there = await api.list(dest);
      const names = new Set((there.ok ? there.entries : []).map((e) => e.name.toLowerCase()));
      const clash = incoming.filter((p) => names.has(P.basename(p).toLowerCase()));
      if (clash.length) {
        conflict = await conflictDialog(op, clash, dest);
        if (!conflict) return;
      }
    }
    progress.start(op);
    let results;
    try { results = await api.transfer(op, paths, dest, conflict); } finally { progress.end(); }
    const failed = results.filter((r) => r.error && r.error !== 'SKIPPED' && r.error !== 'CANCELLED');
    const done = results.filter((r) => !r.error);
    const skipped = results.filter((r) => r.error === 'SKIPPED').length;
    const verb = op === 'move' ? '搬移' : '拷貝';
    if (results.some((r) => r.error === 'CANCELLED')) toast(`已取消，完成 ${done.length} 個項目`);
    else if (failed.length) toast(`${failed.length} 個項目失敗：${errText(failed[0].error)}`);
    else if (!done.length && skipped) toast(`已略過 ${skipped} 個同名的項目`);
    else toast(`已${verb} ${done.length} 個項目到「${displayName(dest)}」${skipped ? `，略過 ${skipped} 個` : ''}`);
    // Replacing overwrote files, so there's nothing safe to undo then.
    const moved = done.filter((r) => r.path !== r.src);
    if (moved.length && conflict !== 'replace') {
      pushUndo(verb, op === 'move'
        ? async () => {
          let ok = true;
          for (const r of moved.reverse()) {
            const [back] = await api.transfer('move', [r.path], P.dirname(r.src));
            if (back?.error) { ok = false; continue; }
            if (norm(P.basename(back.path)) !== norm(P.basename(r.src))) ok = (await api.rename(back.path, P.basename(r.src))).ok && ok;
          }
          return ok;
        }
        : async () => (await api.trash(moved.map((r) => r.path))).length === 0);
    }
    await Promise.all([listDir(dest, true), ...paths.map((p) => listDir(P.dirname(p), true))]);
    if (norm(dest) === norm(state.cwd)) state.sel = new Set(done.map((r) => r.path));
    await refresh(false);
  }

  // ---------- file actions ----------
  function newFolder() { return track(newFolderNow()); }
  async function newFolderNow() {
    if (state.search.results || state.cwd === HOME) return;
    const res = await api.mkdir(state.cwd);
    if (!res.ok) { toast(`無法新增資料夾：${errText(res.error)}`); return; }
    pushUndo('新增資料夾', trashUndo([res.path]));
    await listDir(state.cwd, true);
    state.sel = new Set([res.path]); state.focus = res.path; state.anchor = res.path;
    if (inColumnsMode()) state.colActive = ancestors(state.cwd, state.colRoot).length - 1;
    computeEntries();
    await render();
    startRename(entryOf(res.path));
  }

  function newFile() { return track(newFileNow()); }
  async function newFileNow() {
    if (state.search.results || state.cwd === HOME || !api.newFile) return;
    const res = await api.newFile(state.cwd);
    if (!res.ok) { toast(`無法新增檔案：${errText(res.error)}`); return; }
    pushUndo('新增文字文件', trashUndo([res.path]));
    await listDir(state.cwd, true);
    state.sel = new Set([res.path]); state.focus = res.path; state.anchor = res.path;
    if (inColumnsMode()) state.colActive = ancestors(state.cwd, state.colRoot).length - 1;
    computeEntries();
    await render();
    startRename(entryOf(res.path));
  }

  async function openTerminal(dir) {
    const err = await api.openTerminal(dir);
    if (err) toast(`無法開啟終端機：${err}`);
  }

  async function calcSize(e) {
    toast(`正在計算「${e.name}」的大小…`);
    const r = await api.dirSize(e.path);
    if (!r) { toast('無法計算大小'); return null; }
    dirSizes.set(norm(e.path), { ...r, mtime: e.mtime });
    toast(`「${e.name}」：${fmtSize(r.size)}，${r.files.toLocaleString()} 個檔案、${r.dirs.toLocaleString()} 個資料夾`);
    if (viewMode() === 'list') renderView(false);
    updatePane();
    return r;
  }

  async function compressSelected(entries) {
    const items = entries.filter((e) => !isVirtual(e));
    if (!items.length) return;
    toast('正在壓縮…');
    const res = await api.compress(items.map((e) => e.path));
    if (!res.ok) { toast(`無法壓縮：${errText(res.error)}`); return; }
    pushUndo('壓縮', trashUndo([res.path]));
    await afterCreate(res.path, `已建立「${P.basename(res.path)}」`);
  }

  // Extracted with the zip crate, or 7-Zip / Windows' tar for the rest (archive.rs).
  const ARCHIVES = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', 'iso', 'cab']);
  const archiveStem = (name) => name.replace(/\.[^.]+$/, '').replace(/\.tar$/i, '');
  async function extractZip(e) {
    toast('正在解壓縮…');
    const res = await api.extract(e.path);
    if (!res.ok) { toast(`無法解壓縮：${errText(res.error)}`); return; }
    pushUndo('解壓縮', trashUndo([res.path]));
    await afterCreate(res.path, `已解壓縮到「${P.basename(res.path)}」`);
  }

  // Refreshes the folder a new item landed in and selects it.
  async function afterCreate(path, msg) {
    toast(msg);
    const dir = P.dirname(path);
    await listDir(dir, true);
    if (norm(dir) === norm(state.cwd)) {
      state.sel = new Set([path]); state.focus = path; state.anchor = path;
      if (inColumnsMode()) state.colActive = ancestors(state.cwd, state.colRoot).length - 1;
    }
    await refresh(false);
  }

  function trashSelected() { return track(trashSelectedNow()); }
  async function trashSelectedNow() {
    const items = selectedEntries().filter((e) => !isVirtual(e));
    if (!items.length) return;
    if (prefs.confirmTrash && !(await confirmDialog(
      items.length === 1 ? `要將「${items[0].name}」丟到資源回收筒嗎？` : `要將 ${items.length} 個項目丟到資源回收筒嗎？`, '丟到資源回收筒'))) return;
    const failed = await api.trash(items.map((e) => e.path));
    const ok = items.length - failed.length;
    const gone = items.map((e) => e.path).filter((p) => !failed.includes(p));
    await vanish(gone);
    if (gone.length && api.restoreTrash) pushUndo('丟到資源回收筒', async () => (await api.restoreTrash(gone)).length === 0);
    if (ok) toast(`已將 ${ok} 個項目丟到資源回收筒`);
    if (failed.length) toast(`有 ${failed.length} 個項目無法刪除`);
    const deletedAncestor = gone.filter((p) => isUnder(state.cwd, p)).sort((a, b) => a.length - b.length)[0];
    if (deletedAncestor) {
      await navigate(P.dirname(deletedAncestor), { push: false });
      return;
    }
    state.sel.clear();
    await refresh();
  }

  // What was deleted shrinks away before the folder is drawn without it.
  async function vanish(paths) {
    if (calm.matches || !paths.length) return;
    const els = paths.slice(0, 200).map(elForPath).filter(Boolean);
    await Promise.all(els.map((el) => el.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(0.9)' }],
      { duration: 180, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' },
    ).finished.catch(() => {})));
  }

  function copySelected(op) {
    const items = selectedEntries().filter((e) => op === 'copy' || !isVirtual(e));
    if (!items.length) return;
    const clip = { op, paths: items.map((e) => e.path) };
    G.clip = clip;
    // Keep quick copy/cut/paste commands ordered across asynchronous IPC.
    G.clipWrite = (G.clipWrite || Promise.resolve()).then(() => api.clipboardWrite?.(clip.paths, op === 'move'));
    toast(op === 'move' ? `已剪下 ${items.length} 個項目` : `已拷貝 ${items.length} 個項目`);
    if (op === 'move') render();
  }

  // Files on the clipboard: on Windows the system clipboard (so files copied
  // in Explorer paste here and the other way round), elsewhere our own.
  async function clipboardFiles() {
    await G.clipWrite;
    if (!api.clipboardRead) return G.clip;
    const c = await api.clipboardRead();
    return c?.paths?.length ? { op: c.cut ? 'move' : 'copy', paths: c.paths } : null;
  }

  async function paste() {
    if (state.search.results || state.cwd === HOME) return;
    const clip = await clipboardFiles();
    if (!clip) return;
    if (clip.op === 'move') { G.clip = null; api.clipboardClear?.(); }
    await transfer(clip.op, clip.paths, state.cwd);
  }

  async function duplicateSelected() {
    const items = selectedEntries().filter((e) => !isVirtual(e));
    for (const dir of new Set(items.map((e) => P.dirname(e.path)))) {
      await transfer('copy', items.filter((e) => P.dirname(e.path) === dir).map((e) => e.path), dir);
    }
  }

  function copyPath() {
    const items = selectedEntries();
    const text = (items.length ? items.map((e) => e.path) : [state.cwd === HOME ? '' : state.cwd]).join('\n');
    navigator.clipboard.writeText(text).then(() => toast('已拷貝路徑'), () => toast('無法存取剪貼簿'));
  }

  // Pins go to Explorer's Quick Access when possible, so both apps stay in sync.
  async function toggleFavorite(p) {
    const own = prefs.favorites.findIndex((f) => norm(f) === norm(p));
    const pin = !isPinned(p);
    if (own >= 0) prefs.favorites.splice(own, 1);
    else if (G.places.pinnedLive && api.pinHome && await api.pinHome(p, pin).then(() => true, () => false)) {
      G.places = await api.places();
    } else if (pin) prefs.favorites.push(p);
    else toast('無法從快速存取取消釘選，請在檔案總管中操作');
    savePrefs();
    if (state.cwd === HOME) refresh(true); else renderSidebar();
  }

  function startRename(e) {
    if (!e || isVirtual(e)) return;
    const el = revealPath(e.path);
    if (!el) return;
    const label = $('.label, .nm', el);
    if (!label) return;
    G.renaming = e.path;
    const input = document.createElement('input');
    input.className = 'rename';
    input.value = e.name;
    input.spellcheck = false;
    label.replaceWith(input);
    input.focus();
    const dot = e.isDir ? -1 : e.name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : e.name.length);
    el.draggable = false;
    let done = false;
    const finish = async (commit) => {
      if (done) return;
      done = true;
      G.renaming = null;
      G.cancelRename = null;
      // Put the name back now: the column view keeps unchanged rows as they
      // are, so it wouldn't redraw this one and the box would stay behind.
      if (input.isConnected) input.replaceWith(label);
      el.draggable = true;
      const name = input.value.trim();
      if (commit && name && name !== e.name) {
        const renamed = track(api.rename(e.path, name).then((res) => {
          if (res.ok) pushUndo('重新命名', async () => (await api.rename(res.path, e.name)).ok);
          return res;
        }));
        const res = await renamed;
        if (!res.ok) toast(`無法重新命名：${errText(res.error)}`);
        else {
          await listDir(P.dirname(e.path), true);
          if (inColumnsMode() && e.isDir && isUnder(state.cwd, e.path)) { await navigate(res.path, { push: false, colActive: state.colActive }); return; }
          state.sel = new Set([res.path]); state.focus = res.path; state.anchor = res.path;
        }
      }
      await refresh(false);
      if (!document.activeElement?.matches('input, textarea, select')) content.focus();
    };
    G.cancelRename = () => finish(false);
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') finish(true);
      else if (ev.key === 'Escape') finish(false);
    });
    // Clicking elsewhere in the page names it. Focus leaving the page isn't the
    // user being done: on Windows a preview window being hidden takes it along
    // (the box then vanished under the default name), so take it back; when
    // another app comes to the front, carry on once this window is back.
    input.addEventListener('blur', () => setTimeout(async () => {
      if (done || !input.isConnected) return;
      if (document.hasFocus()) { if (document.activeElement !== input) finish(true); return; }
      if (await W.reclaimFocus?.()) input.focus();
      else window.addEventListener('focus', () => { if (!done && input.isConnected) input.focus(); }, { once: true });
    }));
    input.addEventListener('mousedown', (ev) => ev.stopPropagation());
    input.addEventListener('dblclick', (ev) => ev.stopPropagation());
  }

  // ---------- menus ----------
  const menuEl = $('#menu');
  let menuActions = [];
  function openMenu(items, x, y, kind = '') {
    menuEl.classList.toggle('path-menu', kind === 'path');
    menuActions = [];
    menuEl.innerHTML = items.map((it) => {
      if (it === '-') return '<div class="msep"></div>';
      if (it.html) return it.html;
      const idx = menuActions.push(it.action) - 1;
      return `<div class="mi${it.disabled ? ' disabled' : ''}" data-a="${idx}"${it.title ? ` title="${esc(it.title)}"` : ''}>
        <span class="check">${it.check ? '✓' : ''}</span><span>${esc(it.label)}</span>${it.kbd ? `<span class="kbd">${it.kbd}</span>` : ''}
      </div>`;
    }).join('');
    clearTimeout(menuEl._closing);
    if (menuEl.classList.contains('closing')) { menuEl.classList.remove('closing'); menuEl.style.animation = 'none'; void menuEl.offsetWidth; menuEl.style.animation = ''; }
    menuEl.hidden = false;
    // Its laid-out size: the opening animation scales the box down at first.
    const r = { width: menuEl.offsetWidth, height: menuEl.offsetHeight };
    const left = Math.min(x, innerWidth - r.width - 8);
    const top = Math.min(y, innerHeight - r.height - 8);
    menuEl.style.left = `${Math.max(8, left)}px`;
    menuEl.style.top = `${Math.max(8, top)}px`;
    menuEl.style.transformOrigin = `${x - left}px ${y - top}px`;
  }
  // Fades out (styles.css), already counting as closed.
  function closeMenu() {
    if (menuEl.hidden || menuEl.classList.contains('closing')) return;
    if (calm.matches) { menuEl.hidden = true; return; }
    menuEl.classList.add('closing');
    menuEl._closing = setTimeout(() => { menuEl.hidden = true; menuEl.classList.remove('closing'); }, 120);
  }
  function menuOpen() { return !menuEl.hidden && !menuEl.classList.contains('closing'); }
  menuEl.addEventListener('mousedown', (ev) => ev.stopPropagation());
  menuEl.addEventListener('click', (ev) => {
    const sw = ev.target.closest('[data-accent]');
    if (sw) { setAccent(sw.dataset.accent); closeMenu(); return; }
    const th = ev.target.closest('[data-theme-pick]');
    if (th) { setPref('theme', th.dataset.themePick); closeMenu(); return; }
    const mi = ev.target.closest('.mi');
    if (!mi || mi.classList.contains('disabled')) return;
    closeMenu();
    menuActions[Number(mi.dataset.a)]?.();
  });
  document.addEventListener('mousedown', (ev) => { if (!menuEl.contains(ev.target)) closeMenu(); });
  window.addEventListener('blur', closeMenu);

  const viewItems = () => [
    { label: '以圖像顯示', kbd: 'Ctrl+1', check: curView() === 'icons', action: () => setView('icons') },
    { label: '以列表顯示', kbd: 'Ctrl+2', check: curView() === 'list', action: () => setView('list') },
    { label: '以直欄顯示', kbd: 'Ctrl+3', check: curView() === 'columns', action: () => setView('columns') },
    { label: '以圖庫顯示', kbd: 'Ctrl+4', check: curView() === 'gallery', action: () => setView('gallery') },
  ];
  // Sort menu (toolbar button, ⋯ menu, right-click): says which folder it
  // sorts (in the column view, which column), what by and which way.
  const SORTS = [['name', '名稱'], ['kind', '類型'], ['date', '修改日期'], ['created', '建立日期'], ['size', '大小']];
  // One line in the longer menus (⋯, right-click), opening the sort menu there.
  function sortEntry(x, y, colDir = null) {
    const dir = sortTarget(colDir);
    const cur = dir ? sortOf(dir) : curSort();
    const by = SORTS.find(([k]) => k === cur.key)?.[1] || '名稱';
    const g = GROUPS.find(([k]) => k === (dir ? groupFor(dir) : curGroup()) && k !== 'none')?.[1];
    return { label: `排序方式：依${by}，${cur.dir === 1 ? '升冪' : '降冪'}${g ? `；依${g}分組` : ''}…`, action: () => openMenu(sortItems(colDir), x, y) };
  }
  // `groups`: with 分組依據 at the end (Windows' own menu has it as a menu of its own).
  function sortItems(colDir = null, { groups = true } = {}) {
    const dir = sortTarget(colDir);
    const cur = dir ? sortOf(dir) : curSort();
    const set = (sort) => setSort(sort, dir);
    const title = state.search.results ? '搜尋結果的排序方式'
      : dir && folderOwn(dir) !== null ? `「${displayName(dir)}」的排序方式` : '所有資料夾的排序方式';
    return [
      { label: title, disabled: true },
      ...SORTS.map(([k, l]) => ({
        label: `依${l}`, check: cur.key === k,
        action: () => set({ key: k, dir: cur.key === k ? cur.dir : k === 'name' || k === 'kind' ? 1 : -1 }),
      })),
      '-',
      { label: '升冪（A→Z、舊→新、小→大）', check: cur.dir === 1, action: () => set({ key: cur.key, dir: 1 }) },
      { label: '降冪（Z→A、新→舊、大→小）', check: cur.dir === -1, action: () => set({ key: cur.key, dir: -1 }) },
      '-',
      // Per folder like the order (Finder has one switch for all, in its settings).
      { label: '資料夾排在前面', check: cur.foldersFirst ?? prefs.foldersFirst, action: () => (dir && folderOwn(dir) !== null
        ? set({ foldersFirst: !(cur.foldersFirst ?? prefs.foldersFirst) }) : setPref('foldersFirst', !prefs.foldersFirst)) },
      // Grouping, for the same folder (the gallery shows no groups).
      ...(groups && state.cwd !== HOME && viewMode() !== 'gallery' ? ['-', { html: '<div class="mlabel">分組依據</div>' },
        ...GROUPS.map(([k, l]) => ({ label: l, check: (dir ? groupFor(dir) : curGroup()) === k, action: () => setGroup(k, dir) }))] : []),
    ];
  }

  function itemMenu(entries, x, y) {
    const one = entries.length === 1 ? entries[0] : null;
    const isFav = one?.isDir && isPinned(one.path);
    const virt = entries.some(isVirtual);
    openMenu([
      { label: '打開', kbd: 'Enter', action: () => entries.forEach(openEntry) },
      ...(one?.isDir ? [{ label: '在新分頁中打開', kbd: '滑鼠中鍵', action: () => openTab(one.path, { activate: false }) }] : []),
      { label: one ? `快速查看「${one.name}」` : `快速查看 ${entries.length} 個項目`, kbd: 'Space', action: () => ql.open() },
      '-',
      one
        ? { label: '重新命名', kbd: 'F2', disabled: virt, action: () => startRename(one) }
        : { label: `批次重新命名 ${entries.length} 個項目…`, kbd: 'F2', disabled: virt, action: () => batchRename(entries) },
      { label: '製作副本', kbd: 'Ctrl+D', disabled: virt, action: duplicateSelected },
      { label: '拷貝', kbd: 'Ctrl+C', action: () => copySelected('copy') },
      { label: '剪下', kbd: 'Ctrl+X', disabled: virt, action: () => copySelected('move') },
      { label: '拷貝路徑', kbd: 'Ctrl+Alt+C', action: copyPath },
      ...(lastTerminal() ? [{ label: '加入終端機對話', kbd: prefs.terminalContextShortcut, action: () => sendTerminalContext(entries.map(e => e.path)) }] : []),
      '-',
      ...(api.compress && !virt ? [{ label: '壓縮成 ZIP 檔', action: () => compressSelected(entries) }] : []),
      ...(one && ARCHIVES.has(one.ext) && api.extract ? [{ label: `解壓縮到「${archiveStem(one.name)}」`, action: () => extractZip(one) }] : []),
      ...(one?.isDir && !isVirtual(one) && api.dirSize ? [{ label: '計算大小', action: () => calcSize(one) }] : []),
      ...(one?.isDir && !isVirtual(one) && api.openTerminal ? [{ label: '在終端機中開啟', kbd: 'Ctrl+`', action: () => openTerminalTab(one.path) }] : []),
      ...cloudItems(entries),
      '-',
      ...(one?.isDir && one.kind !== 'drive' ? [{ label: isFav ? '從快速存取取消釘選' : '釘選到快速存取', action: () => toggleFavorite(one.path) }] : []),
      ...(one?.ext === 'lnk' && api.resolveLink ? [{ label: '顯示原始項目', action: () => showOriginal(one) }] : []),
      { label: isWin ? '在檔案總管中顯示' : '在系統檔案管理員中顯示', action: () => api.reveal(entries[0].path) },
      '-',
      { label: '丟到資源回收筒', kbd: 'Delete', disabled: virt, action: trashSelected },
      ...(api.nativeMenu ? ['-',
        { label: '內容', kbd: 'Alt+Enter', disabled: virt, action: () => showProperties(entries.map((e) => e.path)) },
        { label: '顯示更多選項', kbd: 'Shift+F10', disabled: virt, action: () => nativeMenu(entries) }] : []),
    ], x, y);
  }

  // OneDrive's two commands, as in Explorer's menu (which has them itself).
  function cloudItems(entries) {
    if (!api.cloudPin || !entries.some((e) => e.cloud)) return [];
    const pinned = entries.every((e) => e.cloud === 'pinned');
    return ['-',
      { label: '一律保留在此裝置', check: pinned, action: () => setPinState(entries, pinned ? 'unspecified' : 'pinned') },
      { label: '釋放空間', action: () => setPinState(entries, 'unpinned') }];
  }
  async function setPinState(entries, pinState) {
    const failed = await api.cloudPin(entries.map((e) => e.path), pinState);
    if (failed.length) toast(failed.length === 1 ? `無法變更「${P.basename(failed[0])}」的同步狀態` : `有 ${failed.length} 個項目無法變更同步狀態`);
    refresh(true);
  }

  // Right-click on Windows shows Explorer's own menu unless Settings say otherwise.
  function useWinMenu() { return !!api.nativeMenu && prefs.menuStyle !== 'finder'; }

  // The shell supplies extensions and file verbs, but an Explorer folder view
  // owns its view commands. Supply only those missing commands on its HMENU.
  async function nativeBackgroundItems(dir) {
    const clip = await clipboardFiles().catch(() => null);
    return [
      { label: '檢視', aliases: ['View', '查看'], children: viewItems() },
      { label: '排序方式', aliases: ['Sort by', 'Sort'], children: sortItems(dir, { groups: false }).filter((i) => !i.disabled) },
      ...(viewMode() !== 'gallery' ? [{ label: '分組依據', aliases: ['Group by', 'Group', '分組方式'], children: GROUPS.map(([key, label]) => ({
        label, check: groupFor(dir) === key, action: () => setGroup(key, dir),
      })) }] : []),
      { label: '重新整理', aliases: ['Refresh', '刷新'], action: () => refresh(true) },
      { label: '貼上', aliases: ['Paste', '粘贴'], disabled: !clip, action: paste },
      { label: '復原', aliases: ['Undo', '撤銷'], disabled: !undoStack.length, action: undo },
    ];
  }

  function nativeExtras(items) {
    const actions = [];
    const convert = (it) => it === '-' ? { label: '-' } : {
      id: it.action ? actions.push(it.action) - 1 : 0,
      label: it.label, checked: !!it.check, disabled: !!it.disabled,
      aliases: it.aliases || [], children: (it.children || []).map(convert),
    };
    return { extras: items.map(convert), actions };
  }

  async function nativeMenu(entries, { background = false, shift = false } = {}) {
    if (!api.nativeMenu) return false;
    let paths = [state.cwd];
    if (!background) {
      const items = entries.filter((e) => !isVirtual(e));
      if (!items.length) return false;
      // The shell builds one menu per folder.
      const dir = norm(P.dirname(items[0].path));
      paths = items.filter((e) => norm(P.dirname(e.path)) === dir).map((e) => e.path);
    } else if (state.cwd === HOME || state.search.results) return false;
    const tab = state;
    const { extras, actions } = nativeExtras(background ? await nativeBackgroundItems(paths[0]) : []);
    if (background && (state !== tab || norm(state.cwd) !== norm(paths[0]))) return true;
    closeMenu();
    let verb = '';
    // Item menus remain entirely native. Background-only view commands are
    // merged into the very same Windows popup, skipping existing shell items.
    try { verb = await api.nativeMenu(paths, background, shift, extras); } catch (err) { toast(`無法顯示選單：${err}`); return true; }
    if (background && (state !== tab || norm(state.cwd) !== norm(paths[0]))) return true;
    if (background && verb.startsWith('app:')) {
      await actions[Number(verb.slice(4))]?.();
      return true;
    }
    // Shell cannot request inline editing in our custom view. Create here so
    // the native menu and Ctrl+Shift+N share selection, rename, and undo.
    if (background && verb === 'newfolder') { await newFolder(); return true; }
    if (verb === 'rename') {
      const items = entries.filter((e) => paths.includes(e.path));
      if (items.length === 1) startRename(items[0]); else batchRename(items);
      return true;
    }
    // Copy/Cut in that menu fill the shared clipboard; other commands may
    // change files, which the folder watcher picks up.
    setTimeout(() => refresh(true), 500);
    return true;
  }

  async function showProperties(paths) {
    if (!api.properties || !paths.length) return;
    const dir = norm(P.dirname(paths[0]));
    try { await api.properties(paths.filter((p) => norm(P.dirname(p)) === dir)); } catch (err) { toast(`無法顯示內容：${err}`); }
  }

  async function backgroundMenu(x, y, colDir = null) {
    const clip = state.cwd === HOME ? null : await clipboardFiles();
    if (state.cwd === HOME) {
      openMenu([
        { label: '新分頁', kbd: 'Ctrl+T', action: () => openTab(newTabDir()) },
        { label: '重新整理', kbd: 'F5', action: () => refresh(true) },
      ], x, y);
      return;
    }
    openMenu([
      { label: '新增資料夾', kbd: 'Ctrl+Shift+N', disabled: !!state.search.results, action: newFolder },
      ...(api.newFile ? [{ label: '新增文字文件', kbd: 'Ctrl+Alt+N', disabled: !!state.search.results, action: newFile }] : []),
      { label: clip ? `貼上 ${clip.paths.length} 個項目` : '貼上', kbd: 'Ctrl+V', disabled: !clip || !!state.search.results, action: paste },
      ...(undoStack.length ? [{ label: `復原${undoStack[undoStack.length - 1].label}`, kbd: 'Ctrl+Z', action: undo }] : []),
      '-',
      ...viewItems(),
      '-',
      sortEntry(x, y, colDir),
      '-',
      { label: '顯示隱藏的項目', kbd: 'Ctrl+Shift+.', check: prefs.showHidden, action: toggleHidden },
      ...(api.openTerminal ? [{ label: '在終端機中開啟', kbd: 'Ctrl+`', action: () => openTerminalTab(state.cwd) }] : []),
      ...(isWin && api.openTerminal ? [{ label: '在 Windows Terminal 中開啟', action: () => openTerminal(state.cwd) }] : []),
      { label: isWin ? '在檔案總管中打開' : '在系統檔案管理員中打開', action: () => api.open(state.cwd) },
      ...(api.nativeMenu ? ['-',
        { label: '內容', kbd: 'Alt+Enter', disabled: !!state.search.results, action: () => showProperties([state.cwd]) },
        { label: '顯示更多選項', kbd: 'Shift+F10', disabled: !!state.search.results, action: () => nativeMenu([], { background: true }) }] : []),
    ], x, y);
  }

  content.addEventListener('contextmenu', async (ev) => {
    ev.preventDefault();
    if (ev.target.closest('.lhead')) { listHeaderMenu(ev.clientX, ev.clientY); return; }
    const it = itemFromEl(ev.target);
    // Windows: Explorer's menu (Shift adds its extended items); otherwise ours.
    const native = useWinMenu() || (ev.shiftKey && api.nativeMenu);
    if (it?.entry) {
      // Right-clicking inside the selection keeps it, so the menu acts on all of
      // it (as in Finder and Explorer); elsewhere it selects just that item.
      const inSel = state.sel.has(it.entry.path) && (it.col == null || it.col === state.colActive);
      if (it.col != null && !inSel) await selectInColumn(it.col, [it.entry.path], { focus: it.entry.path, anchor: it.entry.path, openFolder: false });
      else if (!inSel) { state.anchor = it.entry.path; setSelection([it.entry.path]); }
      const entries = it.col != null && !inSel ? [it.entry] : selectedEntries();
      if (!(native && await nativeMenu(entries, { shift: ev.shiftKey }))) itemMenu(entries, ev.clientX, ev.clientY);
    } else {
      const colDir = inColumnsMode() ? ev.target.closest('.col')?.dataset.dir || null : null; // that column's folder
      // Background commands act on the column under the pointer, including
      // when columns to its right are showing a descendant folder.
      if (colDir && norm(colDir) !== norm(state.cwd)) {
        const tab = state;
        if (!(await navigate(colDir, { animate: false })) || state !== tab) return;
      }
      if (!(native && await nativeMenu([], { background: true, shift: ev.shiftKey }))) backgroundMenu(ev.clientX, ev.clientY, colDir);
    }
  });

  $('#btn-more').addEventListener('click', (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    // What the toolbar has a button for (views, sort, preview, refresh) isn't repeated
    // here, except the views when a narrow window hides their buttons; instead
    // the settings used most, a click away.
    const themes = [['system', '跟隨系統'], ['light', '淺色'], ['dark', '深色']];
    const narrow = getComputedStyle($('#view-seg')).display === 'none';
    openMenu([
      ...(narrow ? [...viewItems(), '-'] : []),
      { label: '顯示隱藏的項目', kbd: 'Ctrl+Shift+.', check: prefs.showHidden, action: toggleHidden },
      { label: '顯示副檔名', check: !!prefs.showExt, action: () => setPref('showExt', !prefs.showExt) },
      { label: prefs.sidebarHidden ? '顯示側邊欄' : '隱藏側邊欄', kbd: 'Ctrl+Alt+S', action: toggleSidebar },
      ...(viewMode() === 'list' && api.dirSize ? [{ label: '計算所有大小', check: !!prefs.calcSizes, action: toggleCalcSizes }] : []),
      '-',
      { html: '<div class="mlabel">主題</div>' },
      { html: `<div class="mrow mseg">${themes.map(([t, l]) => `<button data-theme-pick="${t}" class="${prefs.theme === t ? 'on' : ''}">${l}</button>`).join('')}</div>` },
      { html: '<div class="mlabel">強調色</div>' },
      { html: `<div class="mrow">${ACCENTS.map(([c, n]) => `<button class="swatch${prefs.accent === c ? ' on' : ''}" style="background:${c};color:${c}" data-accent="${c}" title="${n}"></button>`).join('')}</div>` },
      '-',
      ...(api.checkUpdate ? [{ label: '檢查更新…', kbd: appVersion ? `v${appVersion}` : '', action: () => checkUpdates(true) }] : []),
      { label: '設定…', kbd: 'Ctrl+,', action: () => openSettings() },
      ...(api.quit && prefs.keepRunning ? [{ label: '結束 Winfinder', action: () => api.quit() }] : []),
    ], r.right - 230, r.bottom + 6);
  });

  // sidebar
  $('#places').addEventListener('click', (ev) => {
    const tw = ev.target.closest('[data-twisty]');
    if (tw && !tw.classList.contains('none')) { toggleTree(tw.dataset.twisty); return; }
    const sec = ev.target.closest('[data-sec]');
    if (sec) {
      prefs.secCollapsed = { ...prefs.secCollapsed, [sec.dataset.sec]: !prefs.secCollapsed?.[sec.dataset.sec] };
      savePrefs();
      renderSidebar();
      return;
    }
    const p = ev.target.closest('.place');
    // In a terminal tab the sidebar is only to look around: a folder opens or
    // closes in the tree, and the terminal keeps the keyboard.
    if (state.term) {
      if (p?.dataset.path && p.dataset.path !== HOME && !p.querySelector('.twisty.none')) toggleTree(p.dataset.path);
      state.term.xt?.focus();
      return;
    }
    if (p?.dataset.smart) { const sf = smartById(p.dataset.smart); if (sf) openSmart(sf); return; }
    if (p?.dataset.path === PC) { toggleTree(PC); return; }
    if (p) navigate(p.dataset.path, { root: p.dataset.path });
  });
  // In a terminal tab, pressing in the sidebar leaves the keyboard with the
  // terminal (no focus lost and back, which the shell would be told of).
  $('#places').addEventListener('mousedown', (ev) => { if (state.term && ev.button === 0) ev.preventDefault(); });
  $('#places').addEventListener('dblclick', (ev) => {
    const p = ev.target.closest('.place');
    if (p?.dataset.path && p.dataset.path !== HOME && p.dataset.path !== PC && !ev.target.closest('[data-twisty]')) toggleTree(p.dataset.path);
  });
  $('#places').addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const p = ev.target.closest('.place');
    if (!p) return;
    if (p.dataset.smart) { smartMenu(smartById(p.dataset.smart), ev.clientX, ev.clientY); return; }
    const path = p.dataset.path;
    if (path === PC) return;
    if (path === HOME) {
      openMenu([{ label: '在新分頁中打開', action: () => openTab(HOME, { activate: false }) }], ev.clientX, ev.clientY);
      return;
    }
    const pinnedRow = !!p.dataset.pinned;
    openMenu([
      { label: '打開', action: () => navigate(path, { root: path }) },
      { label: '在新分頁中打開', kbd: '滑鼠中鍵', action: () => openTab(path, { activate: false }) },
      { label: G.treeOpen.has(path) ? '摺疊' : '展開', action: () => toggleTree(path) },
      '-',
      ...(api.termOpen || api.openTerminal ? [{ label: '在終端機中開啟', action: () => openTerminalTab(path) }, ...assistantLauncherItems(path), ...(lastTerminal() ? [{ label: '加入終端機對話', action: () => sendTerminalContext([path]) }] : []), '-'] : []),
      { label: isWin ? '在檔案總管中打開' : '在系統檔案管理員中打開', action: () => api.open(path) },
      '-',
      { label: pinnedRow || isPinned(path) ? '從快速存取取消釘選' : '釘選到快速存取', action: () => toggleFavorite(path) },
    ], ev.clientX, ev.clientY);
  });

  // ---------- tab bar & middle-click ----------
  // Middle-click: close a tab, or open a folder in a new background tab.
  document.addEventListener('mousedown', (ev) => { if (ev.button === 1) ev.preventDefault(); }); // no autoscroll
  document.addEventListener('auxclick', (ev) => {
    if (ev.button !== 1) return;
    const tab = ev.target.closest('.tab');
    if (tab) { closeTab(tabs.find((t) => t.id === Number(tab.dataset.tab))); return; }
    const place = ev.target.closest('.place, .crumb');
    if (place?.dataset.smart) { const sf = smartById(place.dataset.smart); if (sf) openTab(sf.root, { activate: false, smart: sf }); return; }
    if (place?.dataset.path) { openTab(place.dataset.path, { activate: false }); return; }
    const it = itemFromEl(ev.target);
    if (it?.entry?.isDir) openTab(it.entry.path, { activate: false });
  });
  // Click a tab to switch to it; drag it sideways to reorder.
  $('#tabs').addEventListener('mousedown', (ev) => {
    const tab = ev.target.closest('.tab');
    if (ev.button !== 0 || !tab) return;
    ev.preventDefault(); // keeps the focus where switchTab puts it (a terminal's input)
    const t = tabs.find((x) => x.id === Number(tab.dataset.tab));
    switchTab(t);
    const startX = ev.clientX;
    let dragging = false;
    let el = null;
    const move = (e) => {
      if (!dragging && Math.abs(e.clientX - startX) < 6) return;
      el ||= $(`.tab[data-tab="${t.id}"]`);
      if (!el) return;
      dragging = true;
      el.classList.add('dragging');
      el.style.transform = `translateX(${e.clientX - startX}px)`;
    };
    const up = (e) => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (!dragging) return;
      // Drop position: before the first tab whose middle is right of the pointer.
      const others = $$('.tab', el.parentElement).filter((x) => x !== el);
      let idx = others.findIndex((x) => { const r = x.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
      if (idx < 0) idx = others.length;
      moveTabWithinGroup(t, idx);
      renderTabs();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  $('#tabs').addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const el = ev.target.closest('.tab');
    if (!el) return;
    const t = tabs.find((x) => x.id === Number(el.dataset.tab));
    openMenu([
      { label: '新分頁', kbd: 'Ctrl+T', action: () => openTab(newTabDir()) },
      { label: '複製分頁', action: () => openTab(t.cwd || HOME, { smart: smartById(t.search.smart) }) },
      '-',
      { label: t.locked ? '解除鎖定分頁' : '鎖定分頁', action: () => toggleTabLock(t) },
      { label: '關閉分頁', kbd: '滑鼠中鍵', disabled: !!t.locked, action: () => closeTab(t) },
      { label: '關閉其他分頁', disabled: !tabs.some(x => x !== t && !x.locked && (!terminalPanelMode() || !!x.term === !!t.term)), action: () => closeOtherTabs(t) },
      '-',
      { label: '重新打開關閉的分頁', kbd: 'Ctrl+Shift+T', disabled: !closedTabs.length, action: reopenTab },
    ], ev.clientX, ev.clientY);
  });
  $('#tab-new').addEventListener('click', () => openTab(newTabDir()));
  $('#tabbar').addEventListener('dblclick', (ev) => {
    if (ev.target.closest('.tab, button')) return;
    if (!isTauri) W.toggleMaximize(); // Tauri drag regions maximize on their own
  });
  // Address bar: click the empty part of the path bar (or Ctrl+L / Alt+D / F4)
  // to type a path, like Explorer and OneCommander.
  function editPath() {
    if (state.search.results) return;
    const bar = $('#pathbar');
    bar.classList.add('editing');
    bar._pathKey = null;
    bar.innerHTML = `<input id="path-input" spellcheck="false" placeholder="輸入路徑，按 Enter 前往" value="${esc(state.cwd === HOME ? '' : state.cwd)}">`;
    const input = $('#path-input');
    input.focus();
    input.select();
    let done = false;
    const finish = (go) => {
      if (done) return;
      done = true;
      bar.classList.remove('editing');
      renderPathbar();
      if (go) goToPath(input.value); else content.focus();
    };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') finish(true);
      else if (ev.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(false));
  }

  async function goToPath(raw) {
    let p = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!p) return;
    if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = G.places.home + p.slice(1);
    if (isWin) {
      p = p.replace(/\//g, '\\');
      if (/^[a-z]:$/i.test(p)) p += '\\';
    }
    if ((await api.list(p)).ok) { await navigate(p, { root: guessRoot(p) }); content.focus(); return; }
    // A file: open its folder with the file selected.
    const parent = P.dirname(p);
    const res = parent && parent !== p ? await api.list(parent) : null;
    const hit = res?.ok && res.entries.find((e) => norm(e.path) === norm(p));
    if (hit) { await navigate(parent, { root: guessRoot(parent), select: hit.path }); content.focus(); return; }
    toast(`找不到「${p}」`);
  }

  $('#pathbar').addEventListener('click', (ev) => {
    const overflow = ev.target.closest('.path-overflow');
    if (overflow) {
      const hidden = $$('.crumb[data-path][hidden]', ev.currentTarget).map(el => el.dataset.path);
      const rect = overflow.getBoundingClientRect();
      if (hidden.length) openMenu(hidden.map(p => ({
        label: displayName(p), title: p, action: () => navigate(p),
      })), rect.left, rect.bottom + 3, 'path');
      return;
    }
    if (ev.target === ev.currentTarget) { editPath(); return; }
    const c = ev.target.closest('.crumb');
    if (c?.dataset.path) navigate(c.dataset.path);
  });

  // ---------- view / prefs ----------
  // `asDefault` (from Settings) changes the default view instead of this folder's.
  function setView(v, { asDefault = false } = {}) {
    if (asDefault) { prefs.view = v; savePrefs(); }
    if (curView() === v) return;
    state.view = v;
    if (!asDefault) {
      if (folderPref() !== null && !state.search.results) rememberFolder({ view: v });
      else prefs.view = v;
      savePrefs();
    }
    if (v === 'columns' && state.cwd !== HOME) state.colActive = ancestors(state.cwd, state.colRoot).length - 1;
    computeEntries();
    // The new view fades in (the icon view's icons also pop in, see styles.css).
    render({ animate: true }).then(() => { if (!calm.matches) view.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' }); });
    watchCurrent();
  }
  function toggleHidden() {
    prefs.showHidden = !prefs.showHidden;
    savePrefs();
    toast(prefs.showHidden ? '顯示隱藏的項目' : '不顯示隱藏的項目');
    computeEntries();
    render();
  }
  function toggleSidebar() {
    prefs.sidebarHidden = !prefs.sidebarHidden;
    savePrefs();
    document.body.classList.toggle('sidebar-hidden', !!prefs.sidebarHidden);
  }
  function setAccent(c) {
    prefs.accent = c;
    savePrefs();
    applyAccent();
  }
  function applyAccent() {
    const c = prefs.accent;
    const rgb = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).join(', ');
    document.documentElement.style.setProperty('--accent', c);
    document.documentElement.style.setProperty('--accent-rgb', rgb);
  }
  function setIconSize(v) {
    prefs.icon = Math.max(48, Math.min(160, v));
    savePrefs();
    flipIcons(() => document.documentElement.style.setProperty('--icon', `${prefs.icon}px`));
    $('#zoom').value = prefs.icon;
    clearTimeout(setIconSize.t);
    setIconSize.t = setTimeout(() => { if (viewMode() === 'icons') renderView(false); }, 250);
  }

  $('#view-seg').addEventListener('click', (ev) => { const b = ev.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
  $('#btn-back').addEventListener('click', goBack);
  $('#btn-fwd').addEventListener('click', goForward);
  $('#btn-up').addEventListener('click', goUp);
  $('#btn-sort').addEventListener('click', (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    openMenu(sortItems(), r.left, r.bottom + 6);
  });
  $('#btn-newfolder').addEventListener('click', newFolder);
  $('#btn-trash').addEventListener('click', trashSelected);
  $('#btn-terminal').addEventListener('click', () => terminalPanelMode() ? toggleTerminalPanel() : openTerminalTab());
  $('#btn-ai-context').addEventListener('click', () => sendTerminalContext());
  $('#terminal-panel-select').addEventListener('change', ev => activatePanelTerm(tabs.find(t => t.id === Number(ev.target.value))));
  $('#terminal-panel-new').addEventListener('click', () => openTerminalTab());
  $('#terminal-panel-hide').addEventListener('click', hideTerminalPanel);
  $('#terminal-panel-lock').addEventListener('click', () => { const t = lastTerminal(); if (t) toggleTabLock(t); });
  $('#terminal-panel-close').addEventListener('click', () => { const t = lastTerminal(); if (t) closeTab(t); });
  $('#terminal-panel-grip').addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const grip = ev.currentTarget, y = ev.clientY, height = termsEl.clientHeight;
    grip.setPointerCapture(ev.pointerId);
    const move = e => {
      prefs.terminalPanelHeight = Math.max(100, Math.min($('#panes').clientHeight * 0.65, height + y - e.clientY));
      document.documentElement.style.setProperty('--term-panel-height', `${prefs.terminalPanelHeight}px`);
    };
    const finish = () => { grip.removeEventListener('pointermove', move); savePrefs(); };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', finish, { once: true });
  });
  $('#btn-terminal').addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const dir = state.term?.dir || state.cwd;
    openMenu([
      { label: '在終端機中開啟', kbd: 'Ctrl+`', action: () => openTerminalTab() },
      ...assistantLauncherItems(dir),
      '-',
      { label: '獨立分頁模式', check: !terminalPanelMode(), action: () => changeTerminalPresentation('tab') },
      { label: '底部面板模式', check: terminalPanelMode(), action: () => changeTerminalPresentation('panel') },
    ], ev.clientX, ev.clientY);
  });
  // The arrow turns once while the folder is read again.
  $('#btn-refresh').addEventListener('click', (ev) => {
    const svg = ev.currentTarget.firstElementChild;
    if (!calm.matches) svg.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }], { duration: 500, easing: 'cubic-bezier(.4,0,.2,1)' });
    refresh(true);
  });
  $('#zoom').addEventListener('input', (ev) => setIconSize(Number(ev.target.value)));

  // ---------- search ----------
  const searchInput = $('#search');
  // Narrow, the box is just its icon (see styles.css): a click anywhere on it opens it.
  $('#search-box').addEventListener('mousedown', (ev) => { if (ev.target !== searchInput && !ev.target.closest('#search-clear')) { ev.preventDefault(); searchInput.focus(); } });
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    state.search.query = searchInput.value;
    $('#search-box').classList.toggle('has-text', !!searchInput.value);
    $('#search-scope').hidden = !searchInput.value && !filtersOn();
    $('[data-scope="folder"]').textContent = `「${tabTitle({ ...state, search: { results: null } })}」`;
    clearTimeout(searchTimer);
    if (state.search.scope !== 'folder') searchTimer = setTimeout(runDeepSearch, 300);
    else { state.search.results = null; computeEntries(); renderView(false).then(() => { renderStatus(); renderPathbar(); renderToolbar(); }); }
  });
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { setScope('deep'); }
    else if (ev.key === 'Escape') { clearSearch(true); content.focus(); }
    else if (ev.key === 'ArrowDown') { content.focus(); moveSelection('down', ev); ev.preventDefault(); }
  });
  $('#search-clear').addEventListener('click', () => clearSearch(true));
  $('#search-save').addEventListener('click', saveSmart);
  $('#search-scope').addEventListener('click', (ev) => { const b = ev.target.closest('[data-scope]'); if (b) setScope(b.dataset.scope); });
  $('#search-scope').addEventListener('change', (ev) => {
    const sel = ev.target.closest('.sf');
    if (!sel) return;
    state.search.filters = { ...state.search.filters, [sel.id.slice(3)]: sel.value };
    sel.classList.toggle('on', !!sel.value);
    // Searches below this folder filter while walking (so the result limit counts only matches).
    if (state.search.scope !== 'folder') { runDeepSearch(); return; }
    computeEntries();
    render();
  });
  // Everything (whole-PC search) shows up when its command-line client is installed.
  api.everythingAvailable?.().then((ok) => { $('[data-scope="pc"]').hidden = !ok; });
  $('[data-scope="content"]').hidden = !api.contentSearch;

  function setScope(scope) {
    state.search.scope = scope;
    $$('#search-scope [data-scope]').forEach((b) => b.classList.toggle('active', b.dataset.scope === scope));
    if (scope !== 'folder') runDeepSearch();
    else { state.search.results = null; $('#search-status').textContent = ''; computeEntries(); render(); }
  }

  // The type / size / date filters in the form the search backends take.
  const KIND_CATS = { image: ['image'], video: ['video'], audio: ['audio'], docs: ['pdf', 'doc', 'sheet', 'slide', 'text'], archive: ['archive'], code: ['code'] };
  function kindExts(kind) {
    if (kind === 'app') return ['exe', 'msi', 'lnk', 'bat', 'cmd', 'appref-ms'];
    return (KIND_CATS[kind] || []).flatMap((c) => I.CATS[c].exts.split(' '));
  }
  const SIZE_RANGE = { lt100k: { smaller: 100e3 }, gt1m: { larger: 1e6 }, gt100m: { larger: 100e6 }, gt1g: { larger: 1e9 } };
  function searchFilter(f) {
    const out = {};
    if (f.kind === 'dir') out.dirs = true;
    else if (f.kind) out.exts = kindExts(f.kind);
    if (f.size) Object.assign(out, SIZE_RANGE[f.size]);
    if (f.date) out.after = Date.now() - Number(f.date) * DAY;
    return out;
  }
  // Everything takes the same filters as search modifiers.
  function everythingQuery(q, f) {
    const parts = [q];
    if (f.kind === 'dir') parts.push('folder:');
    else if (f.kind) parts.push(`ext:${kindExts(f.kind).join(';')}`);
    if (f.size) parts.push({ lt100k: 'size:<100kb', gt1m: 'size:>1mb', gt100m: 'size:>100mb', gt1g: 'size:>1gb' }[f.size]);
    return parts.filter(Boolean).join(' ');
  }

  async function runDeepSearch() {
    const tab = state;
    const search = tab.search;
    const request = Symbol('search');
    const scope = search.scope;
    search.request = request;
    const q = search.query.trim();
    if (!q && !filtersOn()) {
      search.busy = false;
      search.results = null;
      $('#search-status').textContent = '';
      computeEntries();
      render();
      return;
    }
    search.busy = true;
    $('#search-status').textContent = '搜尋中…';
    renderStatus();
    const pc = scope === 'pc';
    const inside = scope === 'content';
    const f = search.filters || {};
    const root = tab.cwd === HOME ? G.places.home : tab.cwd;
    let res;
    if (pc) res = await api.everything(everythingQuery(q, f));
    else if (inside && api.contentSearch) res = q ? await api.contentSearch(root, q, searchFilter(f)) : { entries: [], indexed: true };
    else res = await api.search(root, q, prefs.showHidden, searchFilter(f));
    // Query text alone cannot identify a request: filters or scope can change
    // while an older read is still running, even with the same search text.
    if (tab.search !== search || search.request !== request || search.query.trim() !== q || search.scope !== scope) {
      if (search.request === request) search.busy = false;
      return;
    }
    search.busy = false;
    if (tab !== state) {
      if (res && !res.error && res.indexed !== false) search.results = res.entries;
      return;
    }
    if (!res || res.error || res.indexed === false) {
      $('#search-status').textContent = pc ? '無法使用 Everything（請確認它正在執行）'
        : res?.indexed === false ? '這個資料夾沒有 Windows 搜尋索引，無法搜尋內容（可在 Windows 設定 →「搜尋 Windows」加入）'
          : res?.error ? `無法搜尋內容：${res.error}` : '';
      if (inside) { search.results = []; computeEntries(); render(); } else renderStatus();
      return;
    }
    search.results = res.entries;
    $('#search-status').textContent = res.partial ? `顯示前 ${res.entries.length} 個結果` : `${res.entries.length} 個結果`;
    state.sel.clear();
    computeEntries();
    render({ animate: true });
  }

  // ---------- smart folders (Finder's saved searches) ----------
  function smartById(id) { return (id && (prefs.smart || []).find((x) => x.id === id)) || null; }
  function smartDesc(sf) {
    const f = sf.filters || {};
    const opt = (id, v) => (v ? $(`#sf-${id} option[value="${v}"]`)?.textContent : null);
    const where = sf.scope === 'pc' ? '整台電腦' : `${displayName(sf.root)}${{ deep: '（包含子資料夾）', content: '（檔案內容）' }[sf.scope] || ''}`;
    return [sf.query && `「${sf.query}」`, opt('kind', f.kind), opt('size', f.size), opt('date', f.date), `位置：${where}`].filter(Boolean).join('，');
  }
  async function openSmart(sf, { silent = false } = {}) {
    if (!(await navigate(sf.root, { root: sf.root, silent: true }))) return false;
    state.search = { query: sf.query, scope: sf.scope, results: null, busy: false, filters: { ...sf.filters }, smart: sf.id };
    if (silent) return true;
    syncSearchUi();
    computeEntries();
    await render({ animate: true });
    watchCurrent();
    if (sf.scope !== 'folder') runDeepSearch();
    return true;
  }
  // 儲存 in the search bar: a new smart folder, or saves the criteria of the open one.
  async function saveSmart() {
    const crit = { root: state.cwd, query: state.search.query.trim(), scope: state.search.scope, filters: { ...state.search.filters } };
    if (!crit.query && !filtersOn()) return;
    const cur = smartById(state.search.smart);
    if (cur) {
      Object.assign(cur, crit);
      savePrefs();
      renderSidebar();
      toast(`已更新「${cur.name}」`);
      return;
    }
    const name = await promptDialog('儲存為智慧型資料夾', crit.query || '智慧型資料夾', '加入側邊欄');
    if (!name) return;
    const sf = { id: Date.now().toString(36), name, ...crit };
    prefs.smart = [...(prefs.smart || []), sf];
    savePrefs();
    state.search.smart = sf.id;
    render();
    toast(`已將「${name}」加入側邊欄`);
  }
  function smartMenu(sf, x, y) {
    if (!sf) return;
    openMenu([
      { label: '打開', action: () => openSmart(sf) },
      { label: '在新分頁中打開', kbd: '滑鼠中鍵', action: () => openTab(sf.root, { activate: false, smart: sf }) },
      '-',
      { label: '重新命名…', action: async () => {
        const name = await promptDialog('重新命名智慧型資料夾', sf.name, '重新命名');
        if (!name) return;
        sf.name = name;
        savePrefs();
        render();
      } },
      { label: '從側邊欄移除', action: () => {
        prefs.smart = prefs.smart.filter((x) => x !== sf);
        tabs.forEach((t) => { if (t.search.smart === sf.id) delete t.search.smart; });
        savePrefs();
        render();
      } },
    ], x, y);
  }

  function clearSearch(rerender, silent = false) {
    const had = state.search.query || state.search.results || filtersOn();
    state.search = { query: '', scope: 'folder', results: null, busy: false, filters: {} };
    if (silent) return; // background tab: leave the visible search box alone
    syncSearchUi();
    if (rerender && had) { computeEntries(); render(); }
  }

  // The search box shows the active tab's search.
  function syncSearchUi() {
    const q = state.search.query;
    searchInput.value = q;
    $('#search-box').classList.toggle('has-text', !!q);
    $('#search-scope').hidden = !q && !filtersOn();
    $('#search-status').textContent = '';
    $('[data-scope="folder"]').textContent = `「${tabTitle({ ...state, search: { results: null } })}」`;
    for (const sel of $$('#search-scope .sf')) {
      sel.value = state.search.filters?.[sel.id.slice(3)] || '';
      sel.classList.toggle('on', !!sel.value);
    }
    $$('#search-scope [data-scope]').forEach((b) => b.classList.toggle('active', b.dataset.scope === state.search.scope));
  }

  // ---------- keyboard ----------
  let typeBuf = ''; let typeTimer = null;
  let columnMoveQueue = Promise.resolve();

  function moveSelection(dir, ev) {
    const mode = viewMode();
    if (mode === 'columns') {
      // Folder navigation is asynchronous. Keep key repeats in order and retain
      // the modifier state of each keypress, even after Shift has been released.
      const tab = state;
      const shiftKey = !!ev?.shiftKey;
      columnMoveQueue = columnMoveQueue.then(() => {
        if (state === tab && inColumnsMode()) return moveColumns(dir, { shiftKey });
      }).catch((err) => { console.error(err); toast('無法變更選取項目'); });
      return;
    }
    const list = state.entries;
    if (!list.length) return;
    let idx = list.findIndex((e) => e.path === state.focus);
    let step = 0;
    if (mode === 'icons') {
      const items = $$('.gi', view);
      const top0 = items[0]?.offsetTop;
      let perRow = view._v?.perRow || items.findIndex((el) => el.offsetTop !== top0);
      if (perRow < 1) perRow = items.length;
      step = { left: -1, right: 1, up: -perRow, down: perRow }[dir];
    } else if (mode === 'gallery') {
      step = { left: -1, right: 1, up: -1, down: 1 }[dir];
    } else if (mode === 'home') {
      step = { left: -1, right: 1, up: -1, down: 1 }[dir];
    } else {
      if (dir === 'left' || dir === 'right') return;
      step = dir === 'up' ? -1 : 1;
    }
    let next = idx < 0 ? 0 : Math.max(0, Math.min(list.length - 1, idx + step));
    const target = list[next];
    if (ev?.shiftKey && state.anchor) {
      const paths = list.map((e) => e.path);
      const a = paths.indexOf(state.anchor);
      state.sel = new Set(paths.slice(Math.min(a, next), Math.max(a, next) + 1));
      state.focus = target.path;
      paintSelection();
    } else {
      state.anchor = target.path;
      setSelection([target.path]);
    }
    revealPath(target.path);
    if (ql.isOpen) ql.update();
  }

  async function moveColumns(dir, ev) {
    const chain = ancestors(state.cwd, state.colRoot);
    const n = chain.length - 1;
    const a = state.colActive;
    if (dir === 'up' || dir === 'down') {
      const list = state.colLists[a] || [];
      if (!list.length) return;
      const curPath = a === n ? state.focus : chain[a + 1];
      let idx = list.findIndex((e) => e.path === curPath);
      idx = idx < 0 ? 0 : Math.max(0, Math.min(list.length - 1, idx + (dir === 'up' ? -1 : 1)));
      const target = list[idx];
      if (ev?.shiftKey) {
        const paths = list.map((e) => e.path);
        const anchor = a === n && paths.includes(state.anchor) ? state.anchor : curPath || target.path;
        const start = paths.indexOf(anchor);
        const range = paths.slice(Math.min(start, idx), Math.max(start, idx) + 1);
        // Range selection stays in this column, including when it shrinks to
        // one folder. Opening that folder here would lose the range anchor.
        await selectInColumn(a, range, { focus: target.path, anchor, openFolder: false });
      } else {
        await columnClick(target, a);
      }
      revealPath(target.path);
    } else if (dir === 'right') {
      if (a === n - 1 || (a === n && state.focus && entryOf(state.focus)?.isDir)) {
        const list = state.colLists[n] || [];
        if (a === n) return;
        if (list[0]) await columnClick(list[0], n);
      }
    } else if (dir === 'left') {
      if (a === n && n > 0) {
        state.colActive = n - 1;
        state.sel.clear(); state.focus = null;
        await render();
      } else if (a < n && a > 0) {
        await navigate(chain[a], { colActive: a - 1, animate: false });
      } else if (a === 0 && n > 0) {
        // Already at the leftmost column: widen the root to its parent.
        const parent = P.dirname(state.colRoot);
        if (parent !== state.colRoot) { state.colRoot = parent; await navigate(chain[a + 1] ? chain[1] : chain[0], { colActive: 0, animate: false }); }
      }
    }
    if (ql.isOpen) ql.update();
  }

  document.addEventListener('keydown', async (ev) => {
    if (G.renaming) return;
    // Reserve settings and tab switching; other keys go to the terminal.
    if (ev.target.closest?.('#terms')) {
      if (ev.ctrlKey && terminalPanelMode() && (ev.key === '`' || ev.code === 'Backquote')) { ev.preventDefault(); toggleTerminalPanel(); }
      else if (ev.ctrlKey && ev.key === ',') {
        ev.preventDefault();
        openSettings('terminal');
      } else if (ev.ctrlKey && (ev.key === 'Tab' || ev.key === 'PageUp' || ev.key === 'PageDown')) {
        ev.preventDefault();
        cycleTab(ev.key === 'PageUp' || (ev.key === 'Tab' && ev.shiftKey) ? -1 : 1);
      }
      return;
    }
    const inInput = ev.target.matches?.('input, textarea, select');
    const ctrl = ev.ctrlKey || ev.metaKey;
    const k = ev.key;
    // Dialogs handle their own keys (also the one that closes them, while it fades out).
    if (dialogOpen() || ev.target.closest?.('#dlg')) { if (k === 'Escape') closeDialog(); return; }

    if (k === 'Escape') {
      if (menuOpen()) { closeMenu(); return; }
      if (ql.isOpen) { ql.close(); return; }
      if (state.search.query) { clearSearch(true); return; }
      return;
    }
    if (ctrl && k.toLowerCase() === 'f') { ev.preventDefault(); searchInput.focus(); searchInput.select(); return; }
    if (ctrl && k === ',') { ev.preventDefault(); openSettings(); return; }
    if (inInput) return;
    if ((ctrl && k.toLowerCase() === 'l') || (ev.altKey && k.toLowerCase() === 'd') || k === 'F4') { ev.preventDefault(); editPath(); return; }
    if (ctrl && ev.altKey && k.toLowerCase() === 'n') { ev.preventDefault(); newFile(); return; }
    if (ctrl && (k === '`' || ev.code === 'Backquote') && !inInput) { ev.preventDefault(); toggleTerminalPanel(); return; }
    if (lastTerminal() && terminalContextChord(ev) === prefs.terminalContextShortcut) { ev.preventDefault(); if (!ev.repeat) sendTerminalContext(); return; }
    if (ev.altKey && !ctrl && k.toLowerCase() === 'p') { ev.preventDefault(); togglePane(); return; }
    if (ctrl && ev.shiftKey && k.toLowerCase() === 't') { ev.preventDefault(); reopenTab(); return; }
    if (ctrl && k.toLowerCase() === 't') { ev.preventDefault(); openTab(newTabDir()); return; }
    if (ctrl && k.toLowerCase() === 'w') { ev.preventDefault(); closeTab(state); return; }
    if (ctrl && k === 'Tab') { ev.preventDefault(); cycleTab(ev.shiftKey ? -1 : 1); return; }
    if (ctrl && ['1', '2', '3', '4'].includes(k)) { ev.preventDefault(); setView(['icons', 'list', 'columns', 'gallery'][Number(k) - 1]); return; }
    if (ctrl && ev.shiftKey && k.toLowerCase() === 'n') { ev.preventDefault(); newFolder(); return; }
    if (ctrl && ev.shiftKey && (k === '.' || k === '>')) { ev.preventDefault(); toggleHidden(); return; }
    if (ctrl && ev.altKey && k.toLowerCase() === 's') { ev.preventDefault(); toggleSidebar(); return; }
    if (ctrl && ev.altKey && k.toLowerCase() === 'c') { ev.preventDefault(); copyPath(); return; }
    if (ctrl && k.toLowerCase() === 'a') {
      ev.preventDefault();
      if (!inColumnsMode()) setSelection(state.entries.map((e) => e.path));
      else selectInColumn(state.colActive, (state.colLists[state.colActive] || []).map((e) => e.path));
      return;
    }
    if (ctrl && k.toLowerCase() === 'c') { ev.preventDefault(); copySelected('copy'); return; }
    if (ctrl && k.toLowerCase() === 'x') { ev.preventDefault(); copySelected('move'); return; }
    if (ctrl && k.toLowerCase() === 'v') { ev.preventDefault(); paste(); return; }
    if (ctrl && !ev.shiftKey && k.toLowerCase() === 'z') { ev.preventDefault(); undo(); return; }
    if (ev.altKey && k === 'Enter') {
      ev.preventDefault();
      const s = selectedEntries().filter((e) => !isVirtual(e));
      showProperties(s.length ? s.map((e) => e.path) : state.cwd !== HOME ? [state.cwd] : []);
      return;
    }
    if ((ev.shiftKey && k === 'F10') || k === 'ContextMenu') {
      ev.preventDefault();
      const s = selectedEntries();
      if (s.length) nativeMenu(s); else nativeMenu([], { background: true });
      return;
    }
    if (ctrl && k.toLowerCase() === 'd') { ev.preventDefault(); duplicateSelected(); return; }
    // Quick Look zoom: Ctrl+= / Ctrl+- / Ctrl+0 (also plain + and -).
    if (ql.isOpen && $('#ql-body')._zoom && ((ctrl && ['=', '+', '-', '0'].includes(k)) || (!ctrl && ['+', '-', '='].includes(k)))) {
      ev.preventDefault();
      $('#ql-body')._zoom.step(k === '0' ? 0 : k === '-' ? -1 : 1);
      return;
    }
    if (ctrl && (k === '=' || k === '+')) { ev.preventDefault(); setIconSize(prefs.icon + 8); return; }
    if (ctrl && k === '-') { ev.preventDefault(); setIconSize(prefs.icon - 8); return; }
    if (k === 'F5' || (ctrl && k.toLowerCase() === 'r')) { ev.preventDefault(); refresh(true); return; }
    if (k === 'F2') {
      ev.preventDefault();
      const s = selectedEntries().filter((e) => !isVirtual(e));
      if (s.length === 1) startRename(s[0]); else if (s.length > 1) batchRename(s);
      return;
    }
    if (k === 'Delete' || (ctrl && k === 'Backspace')) { ev.preventDefault(); trashSelected(); return; }
    if (k === ' ') { ev.preventDefault(); ql.isOpen ? ql.close() : ql.open(); return; }
    if (k === 'Enter' || (ctrl && k === 'ArrowDown')) {
      ev.preventDefault();
      const s = selectedEntries();
      if (ql.isOpen) ql.close();
      if (s.length === 1) openEntry(s[0]); else s.filter((e) => !e.isDir).forEach(openEntry);
      return;
    }
    if ((ev.altKey && k === 'ArrowLeft') || k === 'BrowserBack' || (k === 'Backspace' && !ctrl)) { ev.preventDefault(); goBack(); return; }
    if ((ev.altKey && k === 'ArrowRight') || k === 'BrowserForward') { ev.preventDefault(); goForward(); return; }
    if ((ev.altKey || ctrl) && k === 'ArrowUp') { ev.preventDefault(); goUp(); return; }
    const arrows = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
    if (arrows[k]) { ev.preventDefault(); moveSelection(arrows[k], ev); return; }

    // type-to-select
    if (k.length === 1 && !ctrl && !ev.altKey) {
      typeBuf += k.toLowerCase();
      clearTimeout(typeTimer);
      typeTimer = setTimeout(() => { typeBuf = ''; }, 800);
      const list = inColumnsMode() ? state.colLists[state.colActive] || [] : state.entries;
      const hit = list.find((e) => e.name.toLowerCase().startsWith(typeBuf));
      if (hit) {
        if (inColumnsMode()) await columnClick(hit, state.colActive);
        else { state.anchor = hit.path; setSelection([hit.path]); revealPath(hit.path); }
      }
    }
  });

  window.addEventListener('mouseup', (ev) => {
    if (ev.button === 3) goBack();
    if (ev.button === 4) goForward();
  });

  // ---------- preview pane ----------
  const previewHelpers = {
    fileUrl: (p) => P.fileUrl(p), fmtSize, fmtDate, badge: specialBadge,
    icon: (e) => (winIcons() ? fileIco(e, 128) : null),
    canThumb,
    after: (el) => fillShellIcons(el),
  };
  const pane = $('#preview-pane');
  let paneTimer = null;
  let paneShown = null;

  function paneVisible() {
    const mode = viewMode();
    return prefs.previewPane && (mode === 'icons' || mode === 'list' || mode === 'home');
  }

  // Debounced so holding an arrow key doesn't load every file on the way.
  function updatePane() {
    const on = !!paneVisible();
    document.body.classList.toggle('pane-open', on);
    $('#btn-preview').classList.toggle('on', inColumnsMode() ? !!prefs.colPreview : !!prefs.previewPane);
    if (!on) { clearTimeout(paneTimer); if (paneShown) { const media = $('#pv-media'); if (native.el === media) nativeHide(); window.Preview.release(media); paneShown = null; } return; }
    clearTimeout(paneTimer);
    paneTimer = setTimeout(renderPane, 90);
  }

  function infoRows(rows) {
    return `<div class="pv-table">${rows.filter(([, v]) => v != null && v !== '').map(([k, v]) => `<div><span>${k}</span><span>${esc(v)}</span></div>`).join('')}</div>`;
  }

  // Photo, video and music details (size in pixels, date taken, camera, length…),
  // as Explorer's details pane shows them; added under `after` once read, if
  // `current()` still says the same file is shown.
  const mediaCache = createBudgetCache(300, 2 * 1024 * 1024, (rows, key) => 2 * (JSON.stringify(rows).length + key.length));
  async function addMediaInfo(after, e, current) {
    if (!api.mediaInfo || e.isDir || !['image', 'video', 'audio'].includes(I.category(e.ext))) return;
    const key = `${e.path}|${e.mtime}`;
    let rows = mediaCache.get(key);
    if (!rows) {
      rows = await api.mediaInfo(e.path);
      mediaCache.set(key, rows);
    }
    if (!rows.length || !current() || !after.isConnected) return;
    after.insertAdjacentHTML('afterend', infoRows(rows).replace('pv-table', 'pv-table pv-media-info'));
  }

  async function renderPane() {
    if (!paneVisible()) return;
    const sel = selectedEntries();
    const media = $('#pv-media');
    const info = $('#pv-info');
    if (sel.length === 1) {
      const e = sel[0];
      const key = `${e.path}|${e.mtime}`;
      if (paneShown !== key) {
        paneShown = key;
        nativeHide();
        fillPreview(media, e);
      }
      info.innerHTML = `
        <div class="pv-name">${esc(e.name)}</div>
        <div class="pv-kind">${esc(I.kindLabel(e))}</div>
        ${infoRows([
          ['大小', e.isDir ? null : e.size == null ? null : e.size < 1000 ? fmtSize(e.size) : `${fmtSize(e.size)}（${e.size.toLocaleString()} 位元組）`],
          ['建立日期', e.birth ? fmtDate(e.birth) : null],
          ['修改日期', e.mtime ? fmtDate(e.mtime) : null],
          ['位置', isVirtual(e) ? null : P.dirname(e.path)],
          ['狀態', CLOUD[e.cloud]?.label],
        ])}
        ${e.isDir && !isVirtual(e) && api.dirSize ? `<div class="pv-table"><div><span>大小</span><span>${dirSizes.has(norm(e.path))
          ? esc(`${fmtSize(dirSizes.get(norm(e.path)).size)}，${dirSizes.get(norm(e.path)).files.toLocaleString()} 個檔案`)
          : '<button class="pv-calc">計算</button>'}</span></div></div>` : ''}
        <button class="pv-open">${e.isDir ? '打開' : '以預設 App 打開'}</button>`;
      $('.pv-open', info).onclick = () => openEntry(e);
      addMediaInfo($('.pv-table', info), e, () => paneShown === key);
      const calc = $('.pv-calc', info);
      if (calc) calc.onclick = () => { calc.disabled = true; calc.textContent = '計算中…'; calcSize(e); };
      return;
    }
    paneShown = null;
    nativeHide();
    window.Preview.release(media);
    if (sel.length > 1) {
      const files = sel.filter((e) => !e.isDir);
      const total = files.reduce((n, e) => n + (e.size || 0), 0);
      setTimeout(() => fillShellIcons(media));
      media.innerHTML = `<div class="pv-stack">${sel.slice(0, 3).map((e, i) => `<span style="--k:${i}">${fileIco(e, 128)}</span>`).join('')}</div>`;
      media.dataset.kind = 'info';
      info.innerHTML = `<div class="pv-name">已選取 ${sel.length} 個項目</div>${infoRows([['檔案大小合計', files.length ? fmtSize(total) : null]])}`;
      return;
    }
    media.dataset.kind = 'info';
    if (state.cwd === HOME) {
      media.innerHTML = `<div class="ql-info">${I.sidebar('home')}</div>`;
      info.innerHTML = '<div class="pv-name">常用</div><div class="pv-kind">選取檔案即可預覽</div>';
      return;
    }
    media.innerHTML = `<div class="ql-info">${folderIco(state.cwd, 128)}</div>`;
      fillShellIcons(media);
    info.innerHTML = `<div class="pv-name">${esc(displayName(state.cwd))}</div><div class="pv-kind">${state.entries.length} 個項目</div>
      <div class="pv-hint">選取檔案即可預覽</div>`;
  }

  // Alt+P: the preview column in the column view (Finder's Show Preview),
  // the preview pane elsewhere.
  function togglePane() {
    if (inColumnsMode()) {
      prefs.colPreview = !prefs.colPreview;
      savePrefs();
      renderView(false);
      updatePane();
      return;
    }
    prefs.previewPane = !prefs.previewPane;
    savePrefs();
    if (prefs.previewPane && !paneVisible()) toast('預覽窗格在圖像、列表與常用頁中顯示');
    updatePane();
  }
  $('#btn-preview').addEventListener('click', togglePane);

  $('#pane-resizer').addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = (inColumnsMode() ? columnPreview : pane).getBoundingClientRect().width;
    const move = (e) => {
      prefs.paneW = Math.max(240, Math.min(720, startW - (e.clientX - startX)));
      document.documentElement.style.setProperty('--pane-w', `${prefs.paneW}px`);
    };
    const up = () => { savePrefs(); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // ---------- quick look ----------
  // Where an item's icon is on screen: Quick Look grows out of it and shrinks
  // back into it, like Finder (the whole row would be far too wide).
  function iconRect(path) {
    const el = elForPath(path);
    if (!el) return null;
    const icon = $('.thumb, .tw, img, svg', el) || el;
    const r = icon.getBoundingClientRect();
    return r.width && r.height ? r : null;
  }

  const ql = {
    isOpen: false,
    current: null,
    async open() {
      const s = selectedEntries();
      const e = s[0];
      if (!e) return;
      this.isOpen = true;
      const root = $('#ql');
      root.hidden = false;
      root.classList.remove('closing');
      await this.show(e);
      const win = $('#ql-window');
      const from = iconRect(e.path);
      const to = win.getBoundingClientRect();
      const kf = from
        ? [{ transform: `translate(${from.left + from.width / 2 - (to.left + to.width / 2)}px, ${from.top + from.height / 2 - (to.top + to.height / 2)}px) scale(${Math.max(0.05, from.width / to.width)})`, opacity: 0.2 }, { transform: 'none', opacity: 1 }]
        : [{ transform: 'scale(.9)', opacity: 0 }, { transform: 'none', opacity: 1 }];
      win.animate(kf, { duration: 320, easing: 'cubic-bezier(.2,.9,.25,1.05)' });
    },
    async update() {
      const e = selectedEntries()[0];
      if (e && e.path !== this.current?.path) await this.show(e);
    },
    async show(e) {
      this.current = e;
      $('#ql-title').textContent = e.name;
      prefetchAround(e);
      await window.Preview.fill($('#ql-body'), e, { autoplay: true, helpers: previewHelpers });
    },
    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      const root = $('#ql');
      const win = $('#ql-window');
      root.classList.add('closing');
      const from = this.current && iconRect(this.current.path);
      const to = win.getBoundingClientRect();
      const end = from
        ? { transform: `translate(${from.left + from.width / 2 - (to.left + to.width / 2)}px, ${from.top + from.height / 2 - (to.top + to.height / 2)}px) scale(${Math.max(0.05, from.width / to.width)})`, opacity: 0 }
        : { transform: 'scale(.92)', opacity: 0 };
      const anim = win.animate([{ transform: 'none', opacity: 1 }, end], { duration: 220, easing: 'cubic-bezier(.4,0,.6,1)' });
      anim.onfinish = () => {
        if (this.isOpen) return;
        root.hidden = true;
        window.Preview.release($('#ql-body'));
        this.current = null;
      };
    },
  };
  $('#ql-close').addEventListener('click', () => ql.close());
  $('#ql-backdrop').addEventListener('mousedown', () => ql.close());
  $('#ql-open').addEventListener('click', () => { if (ql.current) { const e = ql.current; ql.close(); openEntry(e); } });

  // ---------- updates ----------
  const updater = {
    busy: false,
    async check(manual = false) {
      if (!api.checkUpdate || this.busy) { if (manual && !api.checkUpdate) toast('這個版本不支援自動更新'); return; }
      this.busy = true;
      try {
        const info = await api.checkUpdate();
        if (info) this.offer(info);
        else if (manual) toast(`已是最新版本（${await api.appVersion()}）`);
      } catch (err) {
        if (manual) toast(/release JSON|404/i.test(String(err)) ? '目前還沒有發布的新版本' : `無法檢查更新：${err}`);
      } finally {
        this.busy = false;
      }
    },
    offer(info) {
      if (!manual && prefs.skipVersion === info.version) return;
      $('#up-title').textContent = `有新版本 ${info.version}`;
      $('#up-sub').textContent = info.notes?.trim() || `目前版本 ${info.current}`;
      $('#update .up-bar').hidden = true;
      $('#up-go').disabled = false;
      $('#up-later').disabled = false;
      $('#update').hidden = false;
      this.info = info;
    },
    async install() {
      $('#up-go').disabled = true;
      $('#up-later').disabled = true;
      $('#up-title').textContent = `正在下載 ${this.info.version}…`;
      $('#up-sub').textContent = '完成後會自動安裝並重新啟動';
      $('#update .up-bar').hidden = false;
      try {
        await api.installUpdate();
      } catch (err) {
        $('#up-title').textContent = '更新失敗';
        $('#up-sub').textContent = String(err);
        $('#up-later').disabled = false;
      }
    },
  };
  let manual = false;
  api.onUpdateProgress?.(([got, total]) => {
    if (total) $('#update .up-bar i').style.width = `${Math.min(100, (got / total) * 100)}%`;
  });
  $('#up-go').addEventListener('click', () => updater.install());
  $('#up-later').addEventListener('click', () => {
    $('#update').hidden = true;
    if (updater.info) { prefs.skipVersion = updater.info.version; savePrefs(); }
  });
  // Shown next to 檢查更新 in the ⋯ menu.
  let appVersion = null;
  api.appVersion?.().then((v) => { appVersion = v; }).catch(() => {});
  function checkUpdates(isManual) { manual = isManual; updater.check(isManual); }

  // ---------- dialogs ----------
  const dlg = { el: $('#dlg'), win: $('#dlg-window'), onClose: null };
  function openDialog(html, { cls = '', onClose = null } = {}) {
    // A fresh element per dialog, so listeners from the previous one go away.
    const fresh = dlg.win.cloneNode(false);
    dlg.win.replaceWith(fresh);
    dlg.win = fresh;
    dlg.win.className = `glass ${cls}`;
    clearTimeout(dlg.closing);
    dlg.el.classList.remove('closing');
    dlg.win.innerHTML = html;
    dlg.el.hidden = false;
    closeMenu();
    dlg.onClose = onClose;
    // Keys go to the dialog, even when it was asked for from the right-hand pane.
    dlg.win.tabIndex = -1;
    dlg.win.focus({ preventScroll: true });
    return dlg.win;
  }
  function closeDialog() {
    if (!dialogOpen()) return;
    // It fades out (styles.css) and is taken down after, unless another opens meanwhile.
    if (calm.matches) { dlg.el.hidden = true; dlg.win.innerHTML = ''; } else {
      dlg.el.classList.add('closing');
      dlg.closing = setTimeout(() => { dlg.el.hidden = true; dlg.el.classList.remove('closing'); dlg.win.innerHTML = ''; }, 160);
    }
    const f = dlg.onClose;
    dlg.onClose = null;
    f?.();
    if (state.term?.xt) state.term.xt.focus();
    else content.focus();
  }
  function dialogOpen() { return !dlg.el.hidden && !dlg.el.classList.contains('closing'); }
  $('#dlg-backdrop').addEventListener('mousedown', closeDialog);

  function confirmDialog(message, okLabel, { defaultCancel = false } = {}) {
    return new Promise((resolve) => {
      let answer = false;
      const w = openDialog(`
        <div class="dlg-msg">${esc(message)}</div>
        <div class="dlg-actions"><button data-act="cancel">取消</button><button class="primary" data-act="ok">${esc(okLabel)}</button></div>`,
      { cls: 'small', onClose: () => resolve(answer) });
      $(`[data-act="${defaultCancel ? 'cancel' : 'ok'}"]`, w).focus();
      w.onclick = (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (a === 'ok') answer = true;
        if (a) closeDialog();
      };
      if (!defaultCancel) w.onkeydown = (ev) => { if (ev.key === 'Enter') { answer = true; closeDialog(); } };
    });
  }

  function promptDialog(title, value, okLabel) {
    return new Promise((resolve) => {
      let answer = null;
      const w = openDialog(`
        <div class="dlg-title">${esc(title)}</div>
        <input class="dlg-input" value="${esc(value)}" spellcheck="false">
        <div class="dlg-actions"><button data-act="cancel">取消</button><button class="primary" data-act="ok">${esc(okLabel)}</button></div>`,
      { cls: 'small', onClose: () => resolve(answer) });
      const input = $('input', w);
      input.focus();
      input.select();
      const ok = () => { answer = input.value.trim() || null; closeDialog(); };
      w.onclick = (ev) => { const a = ev.target.closest('[data-act]')?.dataset.act; if (a === 'ok') ok(); else if (a) closeDialog(); };
      w.onkeydown = (ev) => { if (ev.key === 'Enter') ok(); };
    });
  }

  // ---------- batch rename ----------
  function batchRename(entries) {
    const items = entries.filter((e) => !isVirtual(e));
    if (items.length < 2) { if (items[0]) startRename(items[0]); return; }
    const opt = { mode: 'replace', find: '', repl: '', cs: false, re: false, base: '', start: 1, digits: 2, keepExt: true };
    const w = openDialog(`
      <div class="dlg-title">批次重新命名 ${items.length} 個項目</div>
      <div class="br-modes">
        <label><input type="radio" name="br-mode" value="replace" checked> 尋找與取代</label>
        <label><input type="radio" name="br-mode" value="number"> 名稱加上編號</label>
      </div>
      <div class="br-fields" data-for="replace">
        <input data-k="find" placeholder="尋找" spellcheck="false">
        <input data-k="repl" placeholder="取代為" spellcheck="false">
        <label><input type="checkbox" data-k="cs"> 區分大小寫</label>
        <label><input type="checkbox" data-k="re"> 正規表示式</label>
      </div>
      <div class="br-fields" data-for="number" hidden>
        <input data-k="base" placeholder="名稱，例如：照片" spellcheck="false">
        <label>起始 <input data-k="start" type="number" value="1" min="0"></label>
        <label>位數 <input data-k="digits" type="number" value="2" min="1" max="6"></label>
        <label><input type="checkbox" data-k="keepExt" checked> 保留副檔名</label>
      </div>
      <div class="br-preview"></div>
      <div class="dlg-actions"><span class="br-note"></span><button data-act="cancel">取消</button><button class="primary" data-act="ok">重新命名</button></div>`, { cls: 'wide' });
    const names = () => items.map((e, i) => {
      if (opt.mode === 'number') {
        const dot = e.isDir ? -1 : e.name.lastIndexOf('.');
        const ext = opt.keepExt && dot > 0 ? e.name.slice(dot) : '';
        const n = String(Number(opt.start || 0) + i).padStart(Number(opt.digits) || 1, '0');
        return `${opt.base || '未命名'} ${n}${ext}`;
      }
      if (!opt.find) return e.name;
      try {
        const pat = opt.re ? opt.find : opt.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return e.name.replace(new RegExp(pat, opt.cs ? 'g' : 'gi'), opt.repl);
      } catch { return null; }
    });
    const bad = /[\\/:*?"<>|]/;
    const update = () => {
      const next = names();
      const seen = new Map();
      next.forEach((n, i) => { const k = `${P.dirname(items[i].path)}|${(n || '').toLowerCase()}`; seen.set(k, (seen.get(k) || 0) + 1); });
      let changes = 0; let errors = 0;
      const rows = items.slice(0, 300).map((e, i) => {
        const n = next[i];
        const dup = n != null && seen.get(`${P.dirname(e.path)}|${n.toLowerCase()}`) > 1;
        const err = n == null ? '規則錯誤' : !n.trim() || bad.test(n) ? '名稱無效' : dup ? '名稱重複' : '';
        if (err) errors++; else if (n !== e.name) changes++;
        return `<div class="br-row${err ? ' err' : n !== e.name ? ' chg' : ''}"><span>${esc(e.name)}</span><span>→</span><span>${esc(n ?? '')}${err ? ` <em>${err}</em>` : ''}</span></div>`;
      });
      $('.br-preview', w).innerHTML = rows.join('');
      $('.br-note', w).textContent = errors ? `${errors} 個名稱有問題` : `${changes} 個項目會改名`;
      $('[data-act="ok"]', w).disabled = !!errors || !changes;
    };
    w.addEventListener('input', (ev) => {
      const t = ev.target;
      if (t.name === 'br-mode') {
        opt.mode = t.value;
        $$('.br-fields', w).forEach((f) => { f.hidden = f.dataset.for !== opt.mode; });
      } else if (t.dataset.k) opt[t.dataset.k] = t.type === 'checkbox' ? t.checked : t.value;
      update();
    });
    w.addEventListener('click', async (ev) => {
      const a = ev.target.closest('[data-act]')?.dataset.act;
      if (a === 'cancel') closeDialog();
      if (a !== 'ok') return;
      const next = names();
      closeDialog();
      const done = []; const renamed = []; let failed = 0;
      for (const [i, e] of items.entries()) {
        if (next[i] === e.name) { done.push(e.path); continue; }
        const res = await api.rename(e.path, next[i]);
        if (res.ok) { done.push(res.path); renamed.push([res.path, e.name]); } else failed++;
      }
      if (renamed.length) {
        pushUndo('批次重新命名', async () => {
          let ok = true;
          for (const [p, old] of renamed.reverse()) ok = (await api.rename(p, old)).ok && ok;
          return ok;
        });
      }
      await Promise.all([...new Set(items.map((e) => P.dirname(e.path)))].map((d) => listDir(d, true)));
      state.sel = new Set(done);
      await refresh(false);
      toast(failed ? `${failed} 個項目無法重新命名` : `已重新命名 ${items.length} 個項目`);
    });
    update();
    $('[data-k="find"]', w).focus();
  }

  // ---------- settings ----------
  function newTabDir() { return prefs.newTab === 'current' && state.cwd ? state.cwd : HOME; }
  function startupDir() {
    if (prefs.startup === 'last' && prefs.lastDir) return prefs.lastDir;
    if (prefs.startup === 'custom' && prefs.startDir) return prefs.startDir;
    return HOME;
  }
  function applyTheme(initial = false) {
    if (prefs.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = prefs.theme;
    // The window opens in the saved theme (see save_theme); only a change
    // needs to reach it.
    if (!initial) W.setTheme?.(prefs.theme);
    api.saveTheme?.(prefs.theme);
    if (!initial) requestAnimationFrame(() => tabs.forEach((t) => { if (t.term?.xt) t.term.xt.options.theme = termColors(); }));
  }
  function applyDensity() {
    document.body.classList.toggle('density-compact', prefs.density === 'compact');
    document.body.classList.toggle('density-roomy', prefs.density === 'roomy');
  }
  // Re-renders everything that depends on how items are listed.
  function rerenderItems() {
    view._colsTab = null;
    computeEntries();
    render();
  }

  let settingsSec = 'general';
  const SHORTCUTS = [
    ['Ctrl+T／Ctrl+W', '新分頁／關閉分頁'], ['Ctrl+Shift+T', '重新打開關閉的分頁'], ['Ctrl+1～4', '圖像／列表／直欄／圖庫'], ['Ctrl+L、Alt+D、F4', '輸入路徑'],
    ['Ctrl+Shift+N', '新增資料夾'], ['Ctrl+Alt+N', '新增文字文件'], ['F2', '重新命名（多選時批次重新命名）'],
    ['空白鍵', '快速查看'], ['Alt+P', '預覽窗格'], ['Ctrl+Shift+.', '顯示隱藏的項目'], ['Ctrl+F', '搜尋'],
    ['Ctrl+Alt+C', '拷貝路徑'], ['Ctrl+`', '開啟終端機／顯示或隱藏底部面板'], ['terminal-context', '將選取路徑加入終端機對話'], ['Alt+←／→／↑', '上一頁／下一頁／上層'], ['Ctrl+,', '設定'],
    ['Ctrl+Z', '復原'], ['Alt+Enter', '內容'], ['Shift+F10、Shift+右鍵', 'Windows 原生右鍵選單'],
  ];
  function settingsSections() {
    const sel = (key, options) => `<select data-pref="${key}">${options.map(([v, l]) => `<option value="${v}"${String(prefs[key]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const sw = (key, invert = false) => `<label class="sw"><input type="checkbox" data-pref="${key}"${invert ? ' data-invert="1"' : ''}${!prefs[key] !== !invert ? ' checked' : ''}><i></i></label>`;
    const swatches = `<div class="mrow">${ACCENTS.map(([c, n]) => `<button class="swatch${prefs.accent === c ? ' on' : ''}" style="background:${c};color:${c}" data-accent="${c}" title="${n}"></button>`).join('')}</div>`;
    return [
      { id: 'general', title: '一般', rows: [
        ['啟動時打開', null, sel('startup', [['restore', '上次的所有分頁'], ['home', '常用'], ['last', '上次的位置'], ['custom', '指定的資料夾']])],
        prefs.startup === 'custom' && ['指定的資料夾', null, `<div class="set-path"><input data-pref="startDir" value="${esc(prefs.startDir)}" placeholder="例如 D:\\Projects" spellcheck="false"><button data-act="use-cwd"${state.cwd === HOME ? ' disabled' : ''}>使用目前的資料夾</button></div>`],
        ['新分頁打開', null, sel('newTab', [['home', '常用'], ['current', '目前的資料夾']])],
        ['預設檢視', '沒有記住檢視方式的資料夾使用這個', sel('view', [['icons', '圖像'], ['list', '列表'], ['columns', '直欄'], ['gallery', '圖庫']])],
        ['每個資料夾記住自己的檢視方式', '圖像／列表／直欄／圖庫只套用到那個資料夾。排序、分組與「資料夾排在前面」一律每個資料夾各自記住', sw('rememberView')],
        Object.keys(prefs.folderViews).length && ['', `目前 ${Object.keys(prefs.folderViews).length} 個資料夾有自己的設定`, '<button data-act="reset-views">全部改回預設</button>'],
        ['丟到資源回收筒前先確認', null, sw('confirmTrash')],
        api.checkUpdate && ['自動檢查更新', '啟動後在背景檢查一次', sw('autoUpdate')],
        api.setKeepRunning && ['關閉視窗後在背景執行', '按 × 只把視窗藏起來，程式留在通知區域，再打開就不用等待；要完全結束請在通知區域的圖示上按右鍵 →「結束」', sw('keepRunning')],
        api.setKeepRunning && prefs.keepRunning && ['關閉視窗時清除分頁', '再打開時只有一個分頁，在「啟動時打開」設定的資料夾（設為「上次的所有分頁」時是「常用」）', sw('resetOnClose')],
        api.setRunAtLogin && ['登入 Windows 時在背景啟動', '開機後第一次打開也不用等待', sw('runAtLogin')],
      ] },
      { id: 'look', title: '外觀', rows: [
        ['主題', null, sel('theme', [['system', '跟隨系統'], ['light', '淺色'], ['dark', '深色']])],
        ['強調色', null, swatches],
        api.nativeMenu && ['右鍵選單', '直接顯示檔案總管「顯示更多選項」的傳統完整選單，保留系統與第三方擴充項目', sel('menuStyle', [['windows', 'Windows（傳統完整選單）'], ['finder', 'Finder 風格']])],
        isWin && api.shellIcon && ['使用 Windows 圖示', '應用程式、檔案類型、資料夾與磁碟機都用檔案總管的圖示', sw('folderIcons')],
        api.setUiScale && ['介面與字體大小', '整個視窗的文字、按鈕與圖示一起放大或縮小', sel('uiScale', [[0.9, '90%'], [1, '100%（預設）'], [1.1, '110%'], [1.25, '125%'], [1.4, '140%'], [1.5, '150%'], [1.75, '175%']])],
        ['列表密度', '列表與直欄的行高', sel('density', [['compact', '精簡'], ['normal', '標準'], ['roomy', '寬鬆']])],
        ['顯示側邊欄', null, sw('sidebarHidden', true)],
        ['預覽窗格', '在圖像、列表與常用頁的右側顯示', sw('previewPane')],
        api.previewShow && ['使用檔案總管的預覽', '直欄的預覽欄與預覽窗格：優先使用 Windows 註冊的預覽處理程式；未提供或載入失敗時才使用內建替代預覽', sw('nativePreview')],
      ] },
      { id: 'files', title: '檔案與資料夾', rows: [
        ['顯示隱藏的項目', null, sw('showHidden')],
        ['顯示受保護的作業系統檔案', '例如「Application Data」「My Documents」這類無法打開的相容性捷徑（檔案總管預設也隱藏）', sw('showSystem')],
        ['顯示副檔名', null, sw('showExt')],
        ['資料夾排在檔案前面', '預設值；個別資料夾可在排序選單（工具列的排序按鈕）另外設定', sw('foldersFirst')],
        api.dirSize && ['計算所有大小', '列表檢視在背景算出每個資料夾的大小（Finder 的「計算所有大小」）', sw('calcSizes')],
        ['檔案大小單位', null, sel('sizeBase', [[1000, '1 KB = 1000 位元組（macOS）'], [1024, '1 KB = 1024 位元組（Windows）']])],
        ['直欄寬度', '依序使用記憶、上一層或預設 200px；目前記住了 ' + Object.keys(prefs.colWidths || {}).length + ' 個資料夾的欄寬', '<button data-act="reset-cols">全部還原為預設寬度</button>'],
      ] },
      ...(api.termOpen ? [{ id: 'terminal', title: '終端機', rows: [
        ['顯示位置', '切換時保留正在執行的終端機', sel('terminalPresentation', [['tab', '獨立分頁'], ['panel', '底部面板']])],
        ['加入終端機對話快捷鍵', '點選欄位後按 Ctrl+Alt 或 Ctrl+Shift 加英文字母；避免使用既有快捷鍵', `<input data-terminal-shortcut readonly aria-label="加入終端機對話快捷鍵" value="${esc(prefs.terminalContextShortcut)}"><button data-act="reset-terminal-shortcut">還原</button>`],
        ['殼層', '新開啟的終端機使用此殼層', sel('shell', isWin
          ? [['auto', '自動（有 PowerShell 7 就用它）'], ['pwsh', 'PowerShell 7'], ['powershell', 'Windows PowerShell'], ['cmd', '命令提示字元']]
          : [['auto', '預設的殼層']])],
        ['字型', '輸入已安裝的等寬字型名稱；變更會立即套用到所有終端機分頁', `<input data-pref="terminalFont" list="terminal-fonts" value="${esc(prefs.terminalFont)}" placeholder="Cascadia Mono" spellcheck="false" aria-label="終端機字型"><datalist id="terminal-fonts">${['Cascadia Mono', 'Cascadia Code', 'Consolas', 'Courier New', 'JetBrains Mono', 'Fira Code', 'CaskaydiaCove Nerd Font', 'MesloLGS NF'].map((name) => `<option value="${name}"></option>`).join('')}</datalist>`],
        ['字體大小', '立即套用；未安裝的字型會使用替代字型', sel('terminalFontSize', [8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48].map((size) => [size, `${size} px`]))],
      ] }] : []),
      { id: 'about', title: '關於', rows: [
        ['版本', null, '<span class="set-version">…</span>'],
        api.checkUpdate && ['更新', null, '<button data-act="check-update">檢查更新</button>'],
        ['重設', '把所有設定還原為預設值', '<button data-act="reset-all">重設所有設定…</button>'],
      ], extra: `<h3>快捷鍵</h3><div class="set-keys">${SHORTCUTS.map(([k, d]) => `<kbd>${k === 'terminal-context' ? esc(prefs.terminalContextShortcut) : k}</kbd><span>${d}</span>`).join('')}</div>` },
    ];
  }
  // prefs.folderIcons is stored as 'finder' / 'windows'; the switch shows it as on/off.
  const PREF_GET = { folderIcons: () => winIcons() };
  function renderSettings(w) {
    const saved = { ...prefs };
    Object.entries(PREF_GET).forEach(([k, f]) => { prefs[k] = f(); });
    const secs = settingsSections();
    const sec = secs.find((x) => x.id === settingsSec) || secs[0];
    w.innerHTML = `
      <nav class="set-nav"><div class="set-head">設定</div>${secs.map((x) => `<button data-sec="${x.id}" class="${x === sec ? 'on' : ''}">${x.title}</button>`).join('')}</nav>
      <div class="set-main">
        <h2>${sec.title}</h2>
        ${sec.rows.filter(Boolean).map(([label, hint, ctl]) => `
          <div class="set-row"><div class="set-text"><div>${label}</div>${hint ? `<small>${esc(hint)}</small>` : ''}</div><div class="set-ctl">${ctl}</div></div>`).join('')}
        ${sec.extra || ''}
      </div>
      <button class="set-close" data-act="close" title="關閉 (Esc)"><svg viewBox="0 0 10 10"><path d="M.5.5l9 9M9.5.5l-9 9"/></svg></button>`;
    Object.keys(PREF_GET).forEach((k) => { prefs[k] = saved[k]; });
    const v = $('.set-version', w);
    if (v) (api.appVersion ? api.appVersion() : Promise.resolve('開發版')).then((x) => { v.textContent = x; });
  }
  function setPref(key, value) {
    if (key === 'view') { setView(value, { asDefault: true }); return; }
    if (key === 'terminalPresentation') { changeTerminalPresentation(value); return; }
    if (key === 'folderIcons') value = value ? 'windows' : 'finder';
    if (key === 'terminalFont') value = String(value).trim() || 'Cascadia Mono';
    if (key === 'terminalFontSize') value = Math.max(8, Math.min(48, Number(value) || 13));
    prefs[key] = value;
    savePrefs();
    if (key === 'terminalFont' || key === 'terminalFontSize') applyTerminalFonts();
    else if (key === 'theme') applyTheme();
    else if (key === 'density') applyDensity();
    else if (key === 'sidebarHidden') document.body.classList.toggle('sidebar-hidden', !!value);
    else if (key === 'previewPane') updatePane();
    else if (key === 'calcSizes') queueFolderSizes();
    else if (key === 'uiScale') api.setUiScale?.(value);
    else if (key === 'keepRunning') api.setKeepRunning?.(value);
    else if (key === 'runAtLogin') api.setRunAtLogin?.(value).then((err) => { if (err) toast(`無法設定登入時啟動：${err}`); });
    else if (key === 'nativePreview') { nativeHide(); paneShown = null; rerenderItems(); }
    else if (['folderIcons', 'showHidden', 'showSystem', 'showExt', 'foldersFirst', 'sizeBase'].includes(key)) rerenderItems();
  }
  function openSettings(section) {
    if (section) settingsSec = section;
    const w = openDialog('', { cls: 'settings' });
    renderSettings(w);
    w.addEventListener('keydown', (ev) => {
      if (!ev.target.matches('[data-terminal-shortcut]') || ev.key === 'Escape' || ev.key === 'Tab') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(ev.key)) return;
      const chord = terminalContextChord(ev);
      if (!chord) { toast('請選擇未被使用的 Ctrl+Alt 或 Ctrl+Shift 加英文字母'); return; }
      prefs.terminalContextShortcut = chord;
      ev.target.value = chord;
      savePrefs();
      renderTerminalPanel();
    });
    w.addEventListener('change', (ev) => {
      const t = ev.target;
      const key = t.dataset.pref;
      if (!key) return;
      let value = t.type === 'checkbox' ? t.checked !== !!t.dataset.invert : t.value;
      if (key === 'sizeBase' || key === 'uiScale') value = Number(value);
      setPref(key, value);
      if (t.tagName === 'SELECT' || key === 'keepRunning') renderSettings(w); // rows can depend on a choice
    });
    w.addEventListener('click', async (ev) => {
      const sec = ev.target.closest('[data-sec]');
      if (sec) { settingsSec = sec.dataset.sec; renderSettings(w); return; }
      const sw = ev.target.closest('[data-accent]');
      if (sw) { setAccent(sw.dataset.accent); renderSettings(w); return; }
      const a = ev.target.closest('[data-act]')?.dataset.act;
      if (a === 'close') closeDialog();
      else if (a === 'reset-terminal-shortcut') { prefs.terminalContextShortcut = 'Ctrl+Alt+I'; savePrefs(); renderTerminalPanel(); renderSettings(w); }
      else if (a === 'use-cwd') { setPref('startDir', state.cwd); renderSettings(w); }
      else if (a === 'reset-views') { prefs.folderViews = {}; savePrefs(); state.view = null; rerenderItems(); renderSettings(w); toast('所有資料夾已改回預設的檢視、排序與分組'); }
      else if (a === 'reset-cols') { prefs.colWidths = {}; prefs.colW = COL_DEFAULT; savePrefs(); rerenderItems(); renderSettings(w); toast('已還原所有直欄寬度'); }
      else if (a === 'check-update') checkUpdates(true);
      else if (a === 'reset-all') {
        if (!(await confirmDialog('要把所有設定還原為預設值嗎？釘選的資料夾不受影響。', '重設'))) return;
        const keep = { favorites: prefs.favorites, treeOpen: prefs.treeOpen };
        await api.setUiScale?.(1);
        try { localStorage.setItem(PREF_KEY, JSON.stringify(keep)); } catch { /* storage unavailable */ }
        location.reload();
      }
    });
  }

  // ---------- window chrome ----------
  let closePromptPending = false;
  async function requestWindowClose() {
    if (closePromptPending) return;
    closePromptPending = true;
    try {
      const count = tabs.filter(t => t.term).length;
      if (count) {
        if (dialogOpen()) { toast('請先關閉目前的對話框'); return; }
        const confirmed = await confirmDialog(`目前有 ${count} 個終端機工作階段，關閉視窗可能中斷終端機工作。確定要關閉嗎？`, '關閉視窗', { defaultCancel: true });
        if (!confirmed) return;
      }
      await (W.finishClose ? W.finishClose() : W.close());
    } catch (err) { toast(`無法關閉視窗：${err}`); }
    finally { closePromptPending = false; }
  }
  $('#caption').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'close') { requestWindowClose(); return; }
    if (b.dataset.act !== 'max') document.body.classList.add('caption-idle');
    ({ min: W.minimize, max: W.toggleMaximize })[b.dataset.act]();
  });
  // Windows 11: resting on the maximize button shows the snap layouts, as on
  // other windows (see snap_layouts in lib.rs).
  if (W.snapLayouts) {
    const max = $('#caption [data-act="max"]');
    let timer = 0;
    max.addEventListener('pointerenter', (ev) => { if (!ev.buttons) timer = setTimeout(W.snapLayouts, 450); });
    for (const t of ['pointerleave', 'pointerdown']) max.addEventListener(t, () => clearTimeout(timer));
  }
  window.addEventListener('pointermove', () => document.body.classList.remove('caption-idle'));
  W.onState((s) => document.body.classList.toggle('maximized', !!s.maximized));
  // Tauri drag regions already maximize on double-click.
  if (!isTauri) $('#toolbar').addEventListener('dblclick', (ev) => { if (!ev.target.closest('button, input')) W.toggleMaximize(); });
  window.addEventListener('blur', () => document.body.classList.add('blurred'));
  window.addEventListener('focus', () => document.body.classList.remove('blurred'));

  // sidebar resize
  $('#sidebar-resizer').addEventListener('mousedown', (ev) => {
    const startX = ev.clientX; const startW = prefs.sidebarW;
    const sidebar = $('#sidebar');
    sidebar.style.transition = 'none';
    const move = (e) => {
      prefs.sidebarW = Math.max(160, Math.min(360, startW + e.clientX - startX));
      document.documentElement.style.setProperty('--sidebar-w', `${prefs.sidebarW}px`);
    };
    const up = () => {
      sidebar.style.transition = '';
      savePrefs();
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // ---------- boot ----------
  (async function boot() {
    applyAccent();
    applyTheme(true);
    applyDensity();
    document.documentElement.style.setProperty('--icon', `${prefs.icon}px`);
    document.documentElement.style.setProperty('--sidebar-w', `${prefs.sidebarW}px`);
    document.documentElement.style.setProperty('--pane-w', `${prefs.paneW || 320}px`);
    document.body.classList.toggle('sidebar-hidden', !!prefs.sidebarHidden);
    $('#zoom').value = prefs.icon;
    api.setUiScale?.(prefs.uiScale); // the window opens at the saved size already (lib.rs); this keeps the two in step
    api.setKeepRunning?.(prefs.keepRunning);
    if (prefs.runAtLogin) api.setRunAtLogin?.(true); // keeps the path right after the app moves or updates
    // Launching the app again shows this window; a folder it was given opens in a new tab.
    api.onOpenDir?.((dir) => openTab(dir || newTabDir()));
    api.onHidden?.(() => {
      ql.close(); closeMenu(); document.body.classList.add('caption-idle');
      if (prefs.resetOnClose) resetTabs();
    });
    try {
      if (W.onCloseRequested) await W.onCloseRequested(requestWindowClose).catch(err => console.warn('Close guard registration failed', err));
      G.places = await api.places();
      // A folder passed in wins; otherwise the startup setting.
      G.booting = true;
      const restored = !env.dir && prefs.startup === 'restore' && await restoreSession();
      G.booting = false;
      const start = env.dir || startupDir();
      if (!restored && !(await navigate(start, { root: start }))) await navigate(HOME);
      saveSession();
      content.focus();
    } finally {
      window.__finderReady?.();
    }
    // Quietly look for a new version once the window is up.
    if (prefs.autoUpdate) setTimeout(() => checkUpdates(false), 4000);
  })();
})();


