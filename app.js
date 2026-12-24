// 公有停車場
// App 版本：每次推上去都要加一，並同步更新 version.json；頁面底部會顯示，用來確認手機上開的是不是最新版
const APP_VERSION = '2.4.1';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = 10;

const S = {
  data: null,   // { updated, source, lots: [...] }
  origin: null, // { lat, lng, label }
  shown: PAGE,
  act: 0,       // 每次按定位、搜尋、清除就加一；慢回來的舊結果就不採用
  showPrivate: false, // 是否列出民營停車場：每次打開都預設不列出，按了才列出
};

// 連線太久沒回應就當作失敗，避免畫面一直停在「更新中…」
const timeout = ms => (AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

// ---------- 資料 ----------
async function loadData() {
  try {
    const r = await fetch('data/parking.json?t=' + Date.now(), { cache: 'no-store', signal: timeout(30_000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    S.data = await r.json();
    S.loadErr = false;
  } catch (e) { S.loadErr = true; throw e; }
  renderMeta();
}

// 各縣市更新時間不同：用你正在看的縣市的時間
const dataAt = city => new Date(S.data.availAt?.[city] ? S.data.availAt[city] * 1000 : S.data.updated);

function renderMeta() {
  const d = S.data;
  if (!d) return;
  const t = dataAt(S.city);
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
const fmtDist = m => m < 995 ? `${Math.round(m / 10) * 10} 公尺` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} 公里`;

// ---------- 開車／步行距離（Google Routes API：Compute Route Matrix） ----------
// 先用直線距離挑出最近的一批，再向 Google 算路線距離與時間，依路線距離重新排序。
// 用「目前位置」→ 算從你這裡開車到停車場，依開車距離排序。
// 搜尋目的地 → 算從停車場走路到目的地（依此排序），有你的位置時另外算從你這裡開車到停車場。
// 同一個點算過的就記住，不重複計算（每月前 10,000 個「起點→停車場」免費）。
const ROUTE = { DRIVE: { key: '', map: new Map(), pending: new Set() }, WALK: { key: '', map: new Map(), pending: new Set() }, failedAt: 0 };
// 失敗後 30 秒內先用直線距離，之後（或換起點、重新開 App）自動再試
const routeDown = () => Date.now() - ROUTE.failedAt < 30_000;
const isMe = o => o && o.label === '目前位置';
const ptKey = o => o ? `${o.lat.toFixed(5)},${o.lng.toFixed(5)}` : '';
const MODE_TXT = { DRIVE: '開車', WALK: '步行' };

async function computeRoutes(anchor, lots, mode) {
  const pt = p => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
  // 開車：你 → 各停車場；步行：各停車場 → 目的地
  const body = mode === 'DRIVE'
    ? { origins: [pt(anchor)], destinations: lots.map(pt), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' }
    : { origins: lots.map(pt), destinations: [pt(anchor)], travelMode: 'WALK' };
  const r = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GOOGLE_KEY,
      'x-goog-fieldmask': 'originIndex,destinationIndex,distanceMeters,duration,condition',
    },
    body: JSON.stringify(body),
    signal: timeout(15_000),
  });
  if (!r.ok) throw new Error('Routes HTTP ' + r.status);
  return r.json();
}

// 回傳這個模式的快取是否對應目前的點（可以拿來用）
function ensureRoutes(mode, anchor, pool) {
  if (!GOOGLE_KEY || routeDown() || !anchor) return false;
  const C = ROUTE[mode], key = ptKey(anchor);
  if (C.key !== key) { C.key = key; C.map = new Map(); C.pending = new Set(); }
  const need = pool.filter(l => !C.map.has(l.id) && !C.pending.has(l.id));
  if (!need.length) return true;
  need.forEach(l => C.pending.add(l.id));
  computeRoutes(anchor, need, mode).then(rows => {
    if (C.key !== key) return; // 點已經換了
    for (const row of rows || []) {
      const l = need[mode === 'DRIVE' ? row.destinationIndex : row.originIndex];
      if (!l) continue;
      C.map.set(l.id, row.condition === 'ROUTE_EXISTS' && row.distanceMeters != null
        ? { m: row.distanceMeters, s: parseInt(row.duration, 10) || null } : null);
    }
    need.forEach(l => { C.pending.delete(l.id); if (!C.map.has(l.id)) C.map.set(l.id, null); });
    render();
  }).catch(e => {
    console.warn(e);
    need.forEach(l => C.pending.delete(l.id));
    if (C.key !== key) return; // 起點已經換了，這次失敗不算
    ROUTE.failedAt = Date.now(); // 暫時改回直線距離
    setTimeout(render, 31_000); // 30 秒後自動再試
    render();
  });
  return true;
}
const fmtDur = s => {
  const min = Math.max(1, Math.round(s / 60));
  return min < 60 ? `${min} 分` : `${Math.floor(min / 60)} 小時${min % 60 ? ` ${min % 60} 分` : ''}`;
};

// ---------- 畫面 ----------
function setStatus(html) { $('#status').innerHTML = html; }

// 身障優惠標籤：公有（含委外）停車場才標；詳細規定在頁面上方「身障停車優惠說明」
function perkTag(lot) {
  if (lot.kind === 'private') return '';
  if (/^(未收費|免費|不收費)|交通局免費/.test(lot.fee || '')) return '<span class="tag perk-tag">免費停車</span>';
  // 宜蘭公有路外停車場的身障優惠由各場自訂，不一定有
  // 臺南委外經營的、臺北醫院機場學校等其他機關自管的，優惠以現場為準
  if (lot.city === 'yilan' || (lot.city === 'tainan' && lot.kind === 'outsourced')
    || (lot.city === 'taipei' && /醫院|航空站|大學|國立|國中|國小|高中|高級中學/.test(lot.name))) return '<span class="tag perk-tag">♿ 優惠依現場</span>';
  return '<span class="tag perk-tag">♿ 身障優惠</span>';
}

// ---------- 即時更新單一停車場車位（台灣機房的 parking-live 服務，見 live/） ----------
const LIVE_URL = ((window.APP_CONFIG && window.APP_CONFIG.liveUrl) || '').replace(/\/$/, '');
const LIVE = new Map(); // id → { avail, total, t, at, busy, err }；t＝停車場回報的時間（秒）
const hhmmOf = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

// 停車場回報的車位數有多舊。超過 12 小時就不當即時資料；超過 2 小時標出時間
const ageH = t => t ? (Date.now() / 1000 - t) / 3600 : 0;
const isOld = t => ageH(t) > 12;
function whenOf(t) {
  const d = new Date(t * 1000), now = new Date();
  if (d.toDateString() === now.toDateString()) return hhmmOf(d);
  return `${d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '/'}${d.getMonth() + 1}/${d.getDate()}${ageH(t) < 48 ? ' ' + hhmmOf(d) : ''}`;
}

function refreshHtml(lot) {
  if (!LIVE_URL || !String(lot.id).startsWith('tdx:')) return '';
  const st = LIVE.get(lot.id) || {};
  const note = st.busy ? '更新中…' : st.err ? `<span class="err">${esc(st.err)}</span>`
    : !liveNewer(lot) ? '' : isOld(st.t) ? '停車場沒有回報新的車位數' : `已更新（${st.t ? whenOf(st.t) + ' 的資料' : hhmmOf(st.at)}）`;
  return `<button class="refresh" data-refresh="${esc(lot.id)}" ${st.busy ? 'disabled' : ''}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>
      更新車位</button>${note ? `<span class="live-note">${note}</span>` : ''}`;
}

async function refreshLot(id) {
  const st = { ...(LIVE.get(id) || {}), busy: true, err: '' };
  LIVE.set(id, st); render();
  try {
    const r = await fetch(`${LIVE_URL}/avail?id=${encodeURIComponent(id)}`, { cache: 'no-store', signal: timeout(30_000) });
    // 400：舊版服務還不認得其他縣市的停車場代碼
    if (r.status === 400) { LIVE.set(id, { ...st, busy: false, err: '這個停車場暫時無法即時更新' }); render(); return; }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) { LIVE.set(id, { ...st, busy: false, err: '這個停車場沒有提供即時車位' }); render(); return; }
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    LIVE.set(id, { avail: j.avail, total: j.total, t: Math.floor(Date.parse(j.time) / 1000) || null, at: new Date() });
  } catch (e) {
    console.warn(e);
    // 即時查詢失敗（例如交通部暫時擋連線）：改抓網站上最新的整批資料（約 1～2 小時更新一次）
    let msg = '更新失敗，請稍後再試';
    try {
      await loadData();
      const t = dataAt(S.data.lots.find(l => l.id === id)?.city);
      msg = `即時查詢暫時失敗，改顯示 ${hhmmOf(t)} 的資料`;
    } catch {}
    LIVE.set(id, { ...st, busy: false, err: msg });
  }
  render();
}

// 按「更新車位」拿到的數字，比網站資料新才用（網站資料之後更新了就用網站的）
function liveNewer(lot) {
  const v = LIVE.get(lot.id);
  if (!v?.at) return false;
  if (v.t && lot.t) return v.t >= lot.t;
  return !S.data?.updated || v.at >= dataAt(lot.city);
}

function availHtml(lot) {
  if (liveNewer(lot)) { const v = LIVE.get(lot.id); lot = { ...lot, avail: v.avail, total: v.total ?? lot.total, t: v.t }; }
  if (lot.avail === null || lot.avail === undefined || lot.avail < 0) return '<span class="avail na">剩餘車位：無即時資料</span>';
  if (!lot.avail && !lot.total) return '<span class="avail na">剩餘車位：無即時資料</span>'; // 0/0：沒有真的在回報
  // 停車場很久沒回報了：舊數字不能當現在的車位
  if (isOld(lot.t)) return `<span class="avail na">剩餘車位：無即時資料<small>（停在 ${whenOf(lot.t)}）</small></span>`;
  // 剩餘比總車位多一點點（進出計數的誤差）當作全空；多很多表示停車場的計數器有問題，數字不可信
  if (lot.total && lot.avail > lot.total && lot.avail <= lot.total * 1.05 + 1) lot = { ...lot, avail: lot.total };
  if (lot.total && lot.avail > lot.total) return '<span class="avail na">剩餘車位：資料異常，請以現場為準</span>';
  const cls = lot.avail === 0 ? 'full' : (lot.avail <= 5 || (lot.total && lot.avail / lot.total < 0.1)) ? 'low' : 'ok';
  const label = lot.avail === 0 ? '已滿' : `剩 ${lot.avail}`;
  const when = ageH(lot.t) > 2 ? `<small>（${whenOf(lot.t)} 回報）</small>` : '';
  return `<span class="avail ${cls}">${label}${lot.total ? `<small>/ ${lot.total} 格</small>` : lot.avail ? '<small>格</small>' : ''}${when}</span>`;
}

function navLinks(lot) {
  const dest = `${lot.lat},${lot.lng}`;
  return {
    google: `https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving`,
    apple: `https://maps.apple.com/?daddr=${dest}&dirflg=d&q=${encodeURIComponent(lot.name)}`,
  };
}

// 右上角距離：主要的那個（排序依據）放大，另一個小字放下面
function distHtml(lot) {
  const one = (mode, r) => `${MODE_TXT[mode]} ${fmtDist(r.m)}${r.s ? ` · ${fmtDur(r.s)}` : ''}`;
  const main = lot.walk ? one('WALK', lot.walk) : lot.drive ? one('DRIVE', lot.drive) : `直線 ${fmtDist(lot.d)}`;
  const sub = lot.walk && lot.drive ? `<small>${one('DRIVE', lot.drive)}</small>` : '';
  return main + sub;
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
      <div class="lot-dist">${distHtml(lot)}</div>
    </div>
    ${lot.area ? `<div class="area">${esc(lot.area)}</div>` : ''}
    <div class="lot-row">${availHtml(lot)} ${kind} ${perkTag(lot)}</div>
    ${refreshHtml(lot) ? `<div class="live-row">${refreshHtml(lot)}</div>` : ''}
    ${lot.address ? `<div class="fee">${esc(lot.address)}</div>` : ''}
    <div class="fee clamp" data-act="expand">${fee}</div>
    ${lot.fee && !lot.feeFixed ? `<div class="stale">${lot.feeSource === 'official' ? '收費依停車管理處收費表，以現場公告為準' : '收費資料可能非最新，以現場公告為準'}</div>` : ''}
    <div class="actions">
      <button class="nav" data-share="${esc(lot.id)}">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M21.7 11.3l-9-9a1 1 0 0 0-1.4 0l-9 9a1 1 0 0 0 0 1.4l9 9a1 1 0 0 0 1.4 0l9-9a1 1 0 0 0 0-1.4zM14 14.5V12h-4v3H8v-4a1 1 0 0 1 1-1h5V7.5l3.5 3.5-3.5 3.5z"/></svg>
        <span class="nav-txt">導航<small>導航王</small></span>
      </button>
      <a class="nav alt" href="${nav.google}" target="_blank" rel="noopener">Google<small>Map</small></a>
      <a class="nav alt" href="${nav.apple}" target="_blank" rel="noopener">Apple<small>Map</small></a>
    </div>
  </article>`;
}

function render() {
  const list = $('#list');
  if (!S.data) {
    list.innerHTML = '';
    setStatus(S.loadErr ? '<span class="err">停車場資料讀取失敗。</span> <button class="linkbtn" data-act="retry">再試一次</button>' : '讀取停車場資料…');
    return;
  }
  const picking = !$('#cands').hidden; // 正在選目的地：別蓋掉「請選擇目的地」
  if (!S.origin) {
    setStatus('按「用我的位置」或輸入目的地，列出附近的公有停車場。');
    list.innerHTML = '';
    return;
  }
  const lots = S.data.lots.filter(l => S.showPrivate || l.kind !== 'private').map(l => ({ ...l, d: distM(S.origin, l) })).sort((a, b) => a.d - b.d);
  const near = lots.filter(l => l.d < 30000);
  if (!near.length) {
    setStatus(`<b>${esc(S.origin.label)}</b> 附近 30 公里內沒有停車場資料（目前有台中市、臺北市、臺南市、宜蘭縣）。`);
    list.innerHTML = '';
    return;
  }
  if (S.city !== near[0].city) { S.city = near[0].city; renderMeta(); }
  // 直線最近的一批（多抓 5 個，避免直線稍遠但路線較近的被漏掉）再依開車／步行距離排序
  const pool = near.slice(0, S.shown + 5);
  const primary = isMe(S.origin) ? 'DRIVE' : 'WALK';
  const okMain = ensureRoutes(primary, S.origin, pool);
  // 搜尋目的地時，如果知道你的位置，另外算從你這裡開車過去多遠（只顯示，不影響排序）
  // 你的位置可能已經變了（S.locStale）就不算，免得拿舊位置當現在的位置
  const meOk = S.me && !S.locStale;
  const meAnchor = !isMe(S.origin) && meOk && distM(S.me, S.origin) > 300 ? S.me : null;
  const okDrive = !isMe(S.origin) && ensureRoutes('DRIVE', meAnchor, pool);
  const useRoute = okMain && !routeDown();
  const calcing = useRoute && pool.some(l => ROUTE[primary].pending.has(l.id));
  for (const l of pool) {
    if (useRoute) l[primary === 'DRIVE' ? 'drive' : 'walk'] = ROUTE[primary].map.get(l.id) || null;
    if (okDrive && !routeDown()) l.drive = ROUTE.DRIVE.map.get(l.id) || null;
  }
  if (useRoute) {
    const k = primary === 'DRIVE' ? 'drive' : 'walk';
    pool.sort((a, b) => (a[k] ? a[k].m : 1e9 + a.d) - (b[k] ? b[k].m : 1e9 + b.d));
  }
  const how = !useRoute ? (GOOGLE_KEY && routeDown() ? '直線距離；路線距離暫時算不出來，稍後自動重試' : '直線距離') : calcing ? `計算${MODE_TXT[primary]}距離中…` : primary === 'WALK' ? '依停車後步行到目的地的距離排序' : '依開車距離排序';
  // 距離說明：搜尋目的地時才同時有開車＋步行
  const stale = isMe(S.origin) && S.locStale ? '<div class="hint">📍 位置可能已改變，按「用我的位置」更新</div>' : '';
  const hint = !GOOGLE_KEY || routeDown() ? ''
    : isMe(S.origin) ? '💡 搜尋目的地，可同時看：<br>🚗 從你這裡開到停車場<br>🚶 停好車走到目的地'
    : `🚗 開車：你現在的位置 → 停車場<br>🚶 步行：停車場 → ${esc(S.origin.label)}${meOk ? '' : `<br>${S.locErr ? esc(S.locErr) + '<br>' : ''}<button class="linkbtn" data-act="findme">${S.me ? '位置可能已改變，點這裡更新開車距離' : '點這裡允許定位，才會顯示開車距離'}</button>`}`;
  if (!picking) setStatus(`離 <b>${esc(S.origin.label)}</b> 最近的${S.showPrivate ? '' : '公有'}停車場（${how}）${stale}${hint ? `<div class="hint">${hint}</div>` : ''}`);
  const shown = pool.slice(0, S.shown);
  list.innerHTML = shown.map(lotCard).join('') +
    (near.length > S.shown ? `<button class="more" id="btn-more">再顯示 ${Math.min(PAGE, near.length - S.shown)} 個</button>` : '');
  const more = $('#btn-more');
  if (more) more.onclick = () => { S.shown += PAGE; render(); };
}

const LOC_FRESH = 5 * 60_000; // 定位超過 5 分鐘就當作可能已經移動
const locOld = () => Date.now() - (S.meAt || 0) > LOC_FRESH;
const saveOrigin = () => { try { localStorage.setItem('origin', JSON.stringify(isMe(S.origin) ? { ...S.origin, at: S.meAt } : S.origin)); } catch {} };
function setOrigin(o, noScroll = false) {
  if (!isMe(o) && S.me && locOld()) S.locStale = true;
  S.origin = o;
  ROUTE.failedAt = 0; // 換起點就重新試算路線距離
  S.shown = PAGE;
  saveOrigin();
  $('#cands').hidden = true;
  render();
  if (!isMe(o) && (!S.me || S.locStale)) findMe(true); // 沒有你的位置、或位置太舊才重新定位
  if (typeof syncDest === 'function') syncDest();
  if (!noScroll) window.scrollTo({ top: $('#status').offsetTop - 80, behavior: 'smooth' });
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
// 自動定位只在已經允許定位時才做；iPhone 常常不記住網頁的定位權限，沒允許就不主動跳出詢問
async function geoGranted() {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; }
  catch { return false; }
}
const GEO_DENIED = '沒有定位權限：請到「設定 → 隱私權 → 定位服務」允許 Safari 使用位置';
function gotMe(p) {
  S.me = { lat: p.coords.latitude, lng: p.coords.longitude };
  S.meAt = Date.now(); S.locStale = false; S.locErr = '';
}
// 搜尋目的地時取得你的位置，用來算「從你這裡開車過去多遠」；沒權限就算了
// ask：你剛按了搜尋（自己的操作）才可以跳出詢問；重新打開 App 時只在已允許時悄悄抓
async function findMe(ask = false) {
  if (!navigator.geolocation || !GOOGLE_KEY) return;
  if (!ask && !(await geoGranted())) { if (S.me) S.locStale = true; render(); return; }
  navigator.geolocation.getCurrentPosition(
    p => { gotMe(p); render(); },
    e => { if (S.me && locOld()) S.locStale = true; if (ask) S.locErr = e.code === 1 ? GEO_DENIED : ''; render(); },
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 },
  );
}
// quiet：自動重新定位（開 App、回到 App 時），移動不到 100 公尺就不重畫，也不捲動畫面
async function locate(quiet = false) {
  const act = quiet ? S.act : ++S.act;
  if (quiet && !(await geoGranted())) { S.locStale = locOld(); render(); return; }
  if (!navigator.geolocation) { if (!quiet) setStatus('<span class="err">這個瀏覽器不支援定位，請改輸入目的地。</span>'); return; }
  if (!quiet) { $('#cands').hidden = true; setStatus('定位中…'); }
  navigator.geolocation.getCurrentPosition(
    p => {
      const wasStale = S.locStale;
      const moved = !S.me || distM(S.me, { lat: p.coords.latitude, lng: p.coords.longitude }) > 100;
      gotMe(p);
      if (act !== S.act || (quiet && !isMe(S.origin))) { // 等定位時你已經改做別的（例如搜尋目的地）
        if (isMe(S.origin)) { S.origin = { ...S.me, label: '目前位置' }; saveOrigin(); }
        render(); return;
      }
      if (quiet && !moved) { saveOrigin(); if (wasStale) render(); return; }
      setOrigin({ ...S.me, label: '目前位置' }, quiet);
    },
    e => {
      if (act !== S.act) return;
      if (quiet) { S.locStale = locOld(); render(); return; }
      setStatus(`<span class="err">${e.code === 1 ? GEO_DENIED + '，或改輸入目的地。' : '定位失敗，請再試一次或改輸入目的地。'}</span>`);
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: quiet ? 60000 : 0 },
  );
}

// ---------- 目的地搜尋 ----------
// 有 Google 金鑰（發布時由 GitHub secret 寫進 config.js）就用 Google 地點搜尋（Places API Text Search），
// 沒有或失敗時改用 OpenStreetMap（Nominatim）；另外也比對停車場名稱
const GOOGLE_KEY = (window.APP_CONFIG && window.APP_CONFIG.googleMapsKey) || '';
const TAICHUNG = { lat: 24.15, lng: 120.67 };

async function googleSearch(q) {
  const bias = S.me || (S.origin && { lat: S.origin.lat, lng: S.origin.lng }) || TAICHUNG; // 優先找你附近的
  const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GOOGLE_KEY,
      'x-goog-fieldmask': 'places.displayName,places.formattedAddress,places.location',
    },
    body: JSON.stringify({
      textQuery: q, languageCode: 'zh-TW', regionCode: 'TW', pageSize: 8,
      locationBias: { circle: { center: { latitude: bias.lat, longitude: bias.lng }, radius: 50000 } },
    }),
    signal: timeout(12_000),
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
    viewbox: '119.9,25.35,122.1,22.8', bounded: '1', // 台灣本島北中南
  });
  const r = await fetch(u, { signal: timeout(12_000) });
  if (!r.ok) return [];
  return (await r.json()).map(x => {
    const parts = x.display_name.split(',').map(s => s.trim());
    return { lat: +x.lat, lng: +x.lon, label: x.name || parts[0], sub: parts.slice(1, 4).reverse().join('') };
  });
}

async function searchDest(q) {
  q = q.trim();
  if (!q) return;
  const act = ++S.act;
  $('#cands').hidden = true;
  setStatus('搜尋中…');
  let found = [];
  if (GOOGLE_KEY) { try { found = await googleSearch(q); } catch (e) { console.warn(e); } }
  if (!found.length) { try { found = await osmSearch(q); } catch {} }
  if (act !== S.act) return; // 等結果時又按了別的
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
$('#btn-locate').onclick = () => locate();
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
// 搜尋欄顯示目前的目的地；用「我的位置」時清空
const syncDest = () => { destInput.value = S.origin && !isMe(S.origin) ? S.origin.label : ''; syncClear(); };
clearBtn.onclick = () => {
  destInput.value = '';
  $('#cands').hidden = true;
  S.act++;
  if (S.origin && S.origin.label !== '目前位置') {
    S.origin = null;
    try { localStorage.removeItem('origin'); } catch {}
  }
  render();
  syncClear();
  destInput.focus();
};
$('#dest-form').onsubmit = e => { e.preventDefault(); $('#dest').blur(); searchDest($('#dest').value); };
$('#list').onclick = e => { const rf = e.target.closest('[data-refresh]'); if (rf) { refreshLot(rf.dataset.refresh); return; } const sh = e.target.closest('[data-share]'); if (sh) { shareLot(sh.dataset.share); return; } const f = e.target.closest('[data-act="expand"]'); if (f) f.classList.toggle('clamp'); };
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  checkNewVersion();
  for (const v of LIVE.values()) v.err = ''; // 上次的「更新失敗」訊息不留到現在
  loadData().then(render, render);
  if (locOld()) autoLocate();
});

// 上次定位超過 5 分鐘：開 App、回到 App 時悄悄重新定位（沒允許定位就只提示，不跳出詢問）
function autoLocate() {
  if (!S.origin) return;
  if (isMe(S.origin)) locate(true); else findMe();
}
$('#status').onclick = e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'findme') findMe(true);
  if (act === 'retry') { S.loadErr = false; render(); loadData().then(render, render); }
};

(async () => {
  try {
    const o = JSON.parse(localStorage.getItem('origin'));
    if (Number.isFinite(o?.lat) && Number.isFinite(o?.lng) && o.label) S.origin = o;
  } catch {}
  if (isMe(S.origin)) { S.me = { lat: S.origin.lat, lng: S.origin.lng }; S.meAt = S.origin.at || 0; }
  syncDest();
  render();
  try { await loadData(); } catch {}
  render();
  autoLocate();
  checkNewVersion();
})();
