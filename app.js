// 台中公有停車
// App 版本：每次推上去都要加一，並同步更新 version.json；頁面底部會顯示，用來確認手機上開的是不是最新版
const APP_VERSION = '1.7.1';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = 10;

const S = {
  data: null,   // { updated, source, lots: [...] }
  origin: null, // { lat, lng, label }
  shown: PAGE,
  showPrivate: false, // 是否列出民營停車場：每次打開都預設不列出，按了才列出
};

// ---------- 資料 ----------
async function loadData() {
  const r = await fetch('data/parking.json?t=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  S.data = await r.json();
  renderMeta();
}

function renderMeta() {
  const d = S.data;
  if (!d) return;
  const t = new Date(d.updated);
  const p = n => String(n).padStart(2, '0');
  $('#meta').innerHTML = `車位資料更新於 ${t.getMonth() + 1}/${t.getDate()} ${p(t.getHours())}:${p(t.getMinutes())}（${esc(d.source)}）· <button class="linkbtn" id="btn-reload">重新整理</button>`;
  $('#btn-reload').onclick = async () => {
    try { await loadData(); render(); } catch { setStatus('<span class="err">資料讀取失敗，請稍後再試</span>'); }
  };
}

// ---------- 距離 ----------
function distM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = m => m < 1000 ? `${Math.round(m / 10) * 10} 公尺` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} 公里`;

// ---------- 開車／步行距離（Google Routes API：Compute Route Matrix） ----------
// 先用直線距離挑出最近的一批，再向 Google 算路線距離與時間，依路線距離重新排序。
// 用「目前位置」→ 算從你這裡開車到停車場；搜尋目的地 → 算從停車場走路到目的地。
// 同一個起點算過的就記住，不重複計算（每月前 10,000 個「起點→停車場」免費）。
const ROUTE = { key: '', map: new Map(), pending: new Set(), failed: false };
const routeMode = o => o && o.label === '目前位置' ? 'DRIVE' : 'WALK';
const originKey = o => o ? `${routeMode(o)}:${o.lat.toFixed(5)},${o.lng.toFixed(5)}` : '';
const MODE_TXT = { DRIVE: '開車', WALK: '步行' };

async function computeRoutes(origin, lots, mode) {
  const pt = p => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
  // 開車：你 → 各停車場；步行：各停車場 → 目的地
  const body = mode === 'DRIVE'
    ? { origins: [pt(origin)], destinations: lots.map(pt), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' }
    : { origins: lots.map(pt), destinations: [pt(origin)], travelMode: 'WALK' };
  const r = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GOOGLE_KEY,
      'x-goog-fieldmask': 'originIndex,destinationIndex,distanceMeters,duration,condition',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('Routes HTTP ' + r.status);
  return r.json();
}

function ensureRoutes(pool) {
  if (!GOOGLE_KEY || ROUTE.failed) return;
  const key = originKey(S.origin);
  if (ROUTE.key !== key) { ROUTE.key = key; ROUTE.map = new Map(); ROUTE.pending = new Set(); }
  const need = pool.filter(l => !ROUTE.map.has(l.id) && !ROUTE.pending.has(l.id));
  if (!need.length) return;
  need.forEach(l => ROUTE.pending.add(l.id));
  const origin = S.origin, mode = routeMode(origin);
  computeRoutes(origin, need, mode).then(rows => {
    if (ROUTE.key !== key) return; // 起點已經換了
    for (const row of rows || []) {
      const l = need[mode === 'DRIVE' ? row.destinationIndex : row.originIndex];
      if (!l) continue;
      ROUTE.map.set(l.id, row.condition === 'ROUTE_EXISTS' && row.distanceMeters != null
        ? { m: row.distanceMeters, s: parseInt(row.duration, 10) || null, mode } : null);
    }
    need.forEach(l => { ROUTE.pending.delete(l.id); if (!ROUTE.map.has(l.id)) ROUTE.map.set(l.id, null); });
    render();
  }).catch(e => {
    console.warn(e);
    ROUTE.failed = true; // 失敗就改回直線距離，不一直重試
    need.forEach(l => ROUTE.pending.delete(l.id));
    render();
  });
}
const fmtDur = s => s < 3600 ? `${Math.max(1, Math.round(s / 60))} 分` : `${Math.floor(s / 3600)} 小時 ${Math.round((s % 3600) / 60)} 分`;

// ---------- 畫面 ----------
function setStatus(html) { $('#status').innerHTML = html; }

// 身障優惠標籤：公有（含委外）停車場才標；詳細規定在頁面上方「身障停車優惠說明」
function perkTag(lot) {
  if (lot.kind === 'private') return '';
  if (/^(未收費|免費|不收費)|交通局免費/.test(lot.fee || '')) return '<span class="tag perk-tag">免費停車</span>';
  return '<span class="tag perk-tag">♿ 身障優惠</span>';
}

// ---------- 即時更新單一停車場車位（台灣機房的 parking-live 服務，見 live/） ----------
const LIVE_URL = ((window.APP_CONFIG && window.APP_CONFIG.liveUrl) || '').replace(/\/$/, '');
const LIVE = new Map(); // id → { avail, total, time, at, busy, err }
const hhmmOf = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

function refreshHtml(lot) {
  if (!LIVE_URL || !String(lot.id).startsWith('tdx:')) return '';
  const st = LIVE.get(lot.id) || {};
  const note = st.busy ? '更新中…' : st.err ? `<span class="err">${esc(st.err)}</span>`
    : st.at ? `已更新（${st.time ? hhmmOf(new Date(st.time)) + ' 的資料' : hhmmOf(st.at)}）` : '';
  return `<button class="refresh" data-refresh="${esc(lot.id)}" ${st.busy ? 'disabled' : ''}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>
      更新車位</button>${note ? `<span class="live-note">${note}</span>` : ''}`;
}

async function refreshLot(id) {
  const st = { ...(LIVE.get(id) || {}), busy: true, err: '' };
  LIVE.set(id, st); render();
  try {
    const r = await fetch(`${LIVE_URL}/avail?id=${encodeURIComponent(id)}`, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) { LIVE.set(id, { ...st, busy: false, err: '這個停車場沒有提供即時車位' }); render(); return; }
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    LIVE.set(id, { avail: j.avail, total: j.total, time: j.time, at: new Date() });
  } catch (e) {
    LIVE.set(id, { ...st, busy: false, err: '更新失敗，請稍後再試' });
    console.warn(e);
  }
  render();
}

function availHtml(lot) {
  if (lot.avail === null || lot.avail === undefined || lot.avail < 0) return '<span class="avail na">剩餘車位：無即時資料</span>';
  const cls = lot.avail === 0 ? 'full' : (lot.avail <= 5 || (lot.total && lot.avail / lot.total < 0.1)) ? 'low' : 'ok';
  const label = lot.avail === 0 ? '已滿' : `剩 ${lot.avail}`;
  return `<span class="avail ${cls}">${label}${lot.total ? `<small>/ ${lot.total} 格</small>` : '<small>格</small>'}</span>`;
}

function navLinks(lot) {
  const dest = `${lot.lat},${lot.lng}`;
  return {
    google: `https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving`,
    apple: `https://maps.apple.com/?daddr=${dest}&dirflg=d&q=${encodeURIComponent(lot.name)}`,
  };
}

function lotCard(lot) {
  const nav = navLinks(lot);
  const kind = lot.kind === 'outsourced' ? '<span class="tag out">公有委外</span>' : lot.kind === 'public' ? '<span class="tag">公有</span>'
    : lot.kind === 'private' ? '<span class="tag priv">民營</span>' : '';
  const fee = lot.fee
    ? `收費：${esc(lot.fee)}${lot.feeFixed ? '（已依現場更正）' : ''}`
    : '收費：依現場公告（資料未提供）';
  return `<article class="lot${lot.kind === 'private' ? ' private' : ''}">
    <div class="lot-head">
      <div class="lot-name">${esc(lot.name)}</div>
      <div class="lot-dist">${lot.drive
        ? `${MODE_TXT[lot.drive.mode]} ${fmtDist(lot.drive.m)}${lot.drive.s ? `<small>${fmtDur(lot.drive.s)}</small>` : ''}`
        : `直線 ${fmtDist(lot.d)}`}</div>
    </div>
    ${lot.area ? `<div class="area">${esc(lot.area)}</div>` : ''}
    <div class="lot-row">${availHtml(LIVE.get(lot.id)?.at ? { ...lot, ...LIVE.get(lot.id) } : lot)} ${kind} ${perkTag(lot)}</div>
    ${refreshHtml(lot) ? `<div class="live-row">${refreshHtml(lot)}</div>` : ''}
    ${lot.address ? `<div class="fee">${esc(lot.address)}</div>` : ''}
    <div class="fee clamp" data-act="expand">${fee}</div>
    ${lot.fee && !lot.feeFixed ? `<div class="stale">${lot.feeSource === 'official' ? '收費依停車管理處收費表，以現場公告為準' : '收費資料可能非最新，以現場公告為準'}</div>` : ''}
    <div class="actions">
      <a class="nav" href="${nav.google}" target="_blank" rel="noopener">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M21.7 11.3l-9-9a1 1 0 0 0-1.4 0l-9 9a1 1 0 0 0 0 1.4l9 9a1 1 0 0 0 1.4 0l9-9a1 1 0 0 0 0-1.4zM14 14.5V12h-4v3H8v-4a1 1 0 0 1 1-1h5V7.5l3.5 3.5-3.5 3.5z"/></svg>
        導航
      </a>
      <button class="nav alt" data-share="${esc(lot.id)}">導航王</button>
      <a class="nav alt" href="${nav.apple}" target="_blank" rel="noopener">Apple</a>
    </div>
  </article>`;
}

function render() {
  const list = $('#list');
  if (!S.data) { list.innerHTML = ''; return; }
  if (!S.origin) {
    setStatus('按「用我的位置」或輸入目的地，列出附近的公有停車場。');
    list.innerHTML = '';
    return;
  }
  const lots = S.data.lots.filter(l => S.showPrivate || l.kind !== 'private').map(l => ({ ...l, d: distM(S.origin, l) })).sort((a, b) => a.d - b.d);
  const near = lots.filter(l => l.d < 30000);
  if (!near.length) {
    setStatus(`<b>${esc(S.origin.label)}</b> 附近 30 公里內沒有台中公有停車場資料。`);
    list.innerHTML = '';
    return;
  }
  // 直線最近的一批（多抓 5 個，避免直線稍遠但路線較近的被漏掉）再依開車／步行距離排序
  const pool = near.slice(0, S.shown + 5);
  ensureRoutes(pool);
  const useDrive = GOOGLE_KEY && !ROUTE.failed && ROUTE.key === originKey(S.origin);
  const calcing = useDrive && pool.some(l => ROUTE.pending.has(l.id));
  if (useDrive) {
    for (const l of pool) l.drive = ROUTE.map.get(l.id) || null;
    pool.sort((a, b) => (a.drive ? a.drive.m : 1e9 + a.d) - (b.drive ? b.drive.m : 1e9 + b.d));
  }
  const mt = MODE_TXT[routeMode(S.origin)];
  const how = !useDrive ? '直線距離' : calcing ? `計算${mt}距離中…` : routeMode(S.origin) === 'WALK' ? '依停車後步行到目的地的距離排序' : '依開車距離排序';
  setStatus(`離 <b>${esc(S.origin.label)}</b> 最近的${S.showPrivate ? '' : '公有'}停車場（${how}）`);
  const shown = pool.slice(0, S.shown);
  list.innerHTML = shown.map(lotCard).join('') +
    (near.length > S.shown ? `<button class="more" id="btn-more">再顯示 ${Math.min(PAGE, near.length - S.shown)} 個</button>` : '');
  const more = $('#btn-more');
  if (more) more.onclick = () => { S.shown += PAGE; render(); };
}

function setOrigin(o) {
  S.origin = o;
  S.shown = PAGE;
  try { localStorage.setItem('origin', JSON.stringify(o)); } catch {}
  $('#cands').hidden = true;
  render();
  if (typeof syncClear === 'function') syncClear();
  window.scrollTo({ top: $('#status').offsetTop - 80, behavior: 'smooth' });
}

// ---------- 分享到導航王等 App ----------
// 導航王沒有公開的網頁開啟方式，改叫出系統分享選單，選「導航王」即可；連結用 Apple 地圖格式（內含座標）
async function shareLot(id) {
  const lot = S.data?.lots.find(l => l.id === id);
  if (!lot) return;
  const url = `https://maps.apple.com/?ll=${lot.lat},${lot.lng}&q=${encodeURIComponent(lot.name)}`;
  if (navigator.share) {
    try { await navigator.share({ title: lot.name, text: lot.name, url }); } catch {}
  } else {
    try { await navigator.clipboard.writeText(`${lot.name} ${url}`); alert('這個瀏覽器不支援分享，已複製位置連結'); } catch { prompt('複製位置連結', url); }
  }
}

// ---------- 定位 ----------
function locate() {
  if (!navigator.geolocation) { setStatus('<span class="err">這個瀏覽器不支援定位，請改輸入目的地。</span>'); return; }
  setStatus('定位中…');
  navigator.geolocation.getCurrentPosition(
    p => setOrigin({ lat: p.coords.latitude, lng: p.coords.longitude, label: '目前位置' }),
    e => setStatus(`<span class="err">${e.code === 1 ? '沒有定位權限：請到「設定 → 隱私權 → 定位服務」允許 Safari 使用位置，或改輸入目的地。' : '定位失敗，請再試一次或改輸入目的地。'}</span>`),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
  );
}

// ---------- 目的地搜尋 ----------
// 有 Google 金鑰（發布時由 GitHub secret 寫進 config.js）就用 Google 地點搜尋（Places API Text Search），
// 沒有或失敗時改用 OpenStreetMap（Nominatim）；另外也比對停車場名稱
const GOOGLE_KEY = (window.APP_CONFIG && window.APP_CONFIG.googleMapsKey) || '';
const TAICHUNG = { lat: 24.15, lng: 120.67 };

async function googleSearch(q) {
  const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GOOGLE_KEY,
      'x-goog-fieldmask': 'places.displayName,places.formattedAddress,places.location',
    },
    body: JSON.stringify({
      textQuery: q, languageCode: 'zh-TW', regionCode: 'TW', pageSize: 8,
      locationBias: { circle: { center: { latitude: TAICHUNG.lat, longitude: TAICHUNG.lng }, radius: 50000 } },
    }),
  });
  if (!r.ok) throw new Error('Google HTTP ' + r.status);
  const j = await r.json();
  return (j.places || []).filter(p => p.location).map(p => ({
    lat: p.location.latitude, lng: p.location.longitude,
    label: p.displayName?.text || p.formattedAddress,
    sub: (p.formattedAddress || '').replace(/^\d{3,6}/, '').replace(/^台灣/, ''),
  }));
}

async function osmSearch(q) {
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.search = new URLSearchParams({
    q, format: 'jsonv2', limit: '6', countrycodes: 'tw', 'accept-language': 'zh-TW',
    viewbox: '120.45,24.45,121.45,23.98', bounded: '1',
  });
  const r = await fetch(u);
  if (!r.ok) return [];
  return (await r.json()).map(x => {
    const parts = x.display_name.split(',').map(s => s.trim());
    return { lat: +x.lat, lng: +x.lon, label: x.name || parts[0], sub: parts.slice(1, 4).reverse().join('') };
  });
}

async function searchDest(q) {
  q = q.trim();
  if (!q) return;
  setStatus('搜尋中…');
  let found = [];
  if (GOOGLE_KEY) { try { found = await googleSearch(q); } catch (e) { console.warn(e); } }
  if (!found.length) { try { found = await osmSearch(q); } catch {} }
  const lots = [];
  for (const l of S.data?.lots || []) {
    if (l.name.includes(q) || (l.area || '').includes(q)) lots.push({ lat: l.lat, lng: l.lng, label: l.name, sub: `停車場 · ${l.area || ''}` });
    if (lots.length >= 3) break;
  }
  const cands = [...found, ...lots];
  if (!cands.length) { setStatus(`<span class="err">找不到「${esc(q)}」，換個說法試試（例如加上路名或區名）。</span>`); return; }
  if (cands.length === 1) { setOrigin(cands[0]); return; }
  setStatus('請選擇目的地：');
  const box = $('#cands');
  box.innerHTML = cands.map((c, i) => `<button data-i="${i}">${esc(c.label)}${c.sub ? `<small>${esc(c.sub)}</small>` : ''}</button>`).join('');
  box.hidden = false;
  box.onclick = e => {
    const b = e.target.closest('button');
    if (b) setOrigin(cands[+b.dataset.i]);
  };
}

// ---------- 新版本檢查 ----------
const newerThan = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
async function checkNewVersion() {
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const { version } = await r.json();
    if (version && newerThan(version, APP_VERSION)) {
      // 網址加上版本號，避開手機快取的舊 index.html；同一版只自動跳一次，避免重複重新整理
      const url = location.pathname + '?v=' + encodeURIComponent(version);
      $('#ver').innerHTML = `v${APP_VERSION} · <a class="linkbtn" href="${url}">有新版 v${esc(version)}，點此更新</a>`;
      let tried = '';
      try { tried = sessionStorage.getItem('upd'); sessionStorage.setItem('upd', version); } catch {}
      if (tried !== version) location.replace(url);
    }
  } catch {}
}

// ---------- 啟動 ----------
$('#ver').textContent = `v${APP_VERSION}`;
$('#btn-locate').onclick = locate;
const privBtn = $('#btn-private');
const syncPriv = () => {
  // 只切換樣式，不重畫按鈕內容（重畫會讓開關跳動）
  privBtn.classList.toggle('on', S.showPrivate);
  privBtn.setAttribute('aria-pressed', S.showPrivate ? 'true' : 'false');
};
syncPriv();
privBtn.onclick = () => {
  S.showPrivate = !S.showPrivate;
  syncPriv(); S.shown = PAGE; render();
};
// 搜尋欄的 × 清除鍵：清掉文字、候選地點與這次的搜尋結果
const destInput = $('#dest'), clearBtn = $('#btn-clear');
const syncClear = () => { clearBtn.hidden = !destInput.value && !(S.origin && S.origin.label !== '目前位置'); };
destInput.addEventListener('input', syncClear);
clearBtn.onclick = () => {
  destInput.value = '';
  $('#cands').hidden = true;
  if (S.origin && S.origin.label !== '目前位置') {
    S.origin = null;
    try { localStorage.removeItem('origin'); } catch {}
    render();
  }
  syncClear();
  destInput.focus();
};
$('#dest-form').onsubmit = e => { e.preventDefault(); $('#dest').blur(); searchDest($('#dest').value); };
$('#list').onclick = e => { const rf = e.target.closest('[data-refresh]'); if (rf) { refreshLot(rf.dataset.refresh); return; } const sh = e.target.closest('[data-share]'); if (sh) { shareLot(sh.dataset.share); return; } const f = e.target.closest('[data-act="expand"]'); if (f) f.classList.toggle('clamp'); };
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  checkNewVersion();
  loadData().then(render).catch(() => {});
});

(async () => {
  try { S.origin = JSON.parse(localStorage.getItem('origin')); } catch {}
  syncClear();
  setStatus('讀取停車場資料…');
  try {
    await loadData();
  } catch {
    setStatus('<span class="err">停車場資料讀取失敗，請稍後再試。</span>');
    return;
  }
  render();
  checkNewVersion();
})();
