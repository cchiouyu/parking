// 抓臺中市路外停車場（含剩餘車位），整理成 site/data/parking.json 給網頁讀。
// 由 GitHub Actions 定期執行（.github/workflows/update.yml），不需要伺服器。
//
// 資料來源，依序嘗試：
//   1. 臺中市政府資料開放平臺「臺中市路外剩餘車位」（data.gov.tw 83931）直接下載
//   2. 同一份檔案經 movie 專案的台灣機房代抓服務（RELAY_URL／RELAY_TOKEN）：市府主機常擋國外連線
//   3. 交通部 TDX 停車場 API（TDX_CLIENT_ID／TDX_CLIENT_SECRET）
// 有 TDX 金鑰時，另外用 TDX 的停車場基本資料補上收費說明、公有/民營。
// 金鑰只放在 GitHub secrets，不寫在程式裡。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fetchOfficialFees, normName, normDist, baseName } from './fees.mjs';

const OUT_DIR = process.argv[2] || 'site/data';
const DATASET_ID = '83931';
// data.gov.tw 上記載的下載網址；抓不到時會再查一次 data.gov.tw 看網址有沒有換
const FALLBACK_URL = 'https://newdatacenter.taichung.gov.tw/api/v1/no-auth/resource.download?rid=4f9c4d26-d826-4277-8f8a-6d2469fe9653';
const UA = 'Mozilla/5.0 (personal accessible-parking viewer; low frequency)';
const TDX = 'https://tdx.transportdata.tw';
const log = (...a) => console.log(...a);

// ---------- 小工具 ----------
async function get(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { 'user-agent': UA, accept: 'application/json,*/*', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeout || 45000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 80)}`);
  return r.text();
}
const parseJson = t => JSON.parse(t.replace(/^﻿/, ''));
const num = v => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
};
// 採集時間 → 秒數（網頁用來判斷這個車位數是不是早就沒在更新）
const epoch = v => { const n = Date.parse(v || ''); return Number.isFinite(n) ? Math.floor(n / 1000) : null; };
// 只收月租、不能臨時停車的停車場不列出（收費說明只有月租、沒有任何計時／計次／當日收費）
const monthlyOnly = fee => /月租|月票|月繳|元\/月/.test(fee || '') && !/時|次|免費|元\/日|分|臨停|hr/i.test(fee);
// 不是給小客車臨時停的
const NOT_CAR = /(?<!汽)機車|大客車|遊覽車|拖吊|保管場/;
const str = v => (v && typeof v === 'object' ? (v.Zh_tw ?? v.zh_tw ?? Object.values(v)[0]) : v) ?? '';

// 找出 JSON 裡第一個「物件陣列」（資料有時包在 { data: [...] } 或 { CarParks: [...] } 裡）
function findRecords(j, depth = 0) {
  if (Array.isArray(j)) {
    if (j.length && typeof j[0] === 'object' && !Array.isArray(j[0])) return j;
    for (const x of j) { const r = findRecords(x, depth + 1); if (r) return r; }
    return null;
  }
  if (j && typeof j === 'object' && depth < 4) {
    for (const v of Object.values(j)) { const r = findRecords(v, depth + 1); if (r) return r; }
  }
  return null;
}

// 依欄位名稱（正規表示式，依優先順序）取值
function pick(rec, patterns, wantNumber = false) {
  const keys = Object.keys(rec);
  for (const p of patterns) {
    for (const k of keys) {
      if (!p.test(k)) continue;
      const v = rec[k];
      if (wantNumber) { const n = num(v); if (n !== null) return n; }
      else if (v !== null && v !== undefined && String(str(v)).trim() !== '') return String(str(v)).trim();
    }
  }
  return null;
}

// TWD97 二度分帶（TM2, 中央經線 121°）轉 WGS84
function twd97ToWgs84(x, y) {
  const a = 6378137, b = 6356752.314245, lon0 = 121 * Math.PI / 180, k0 = 0.9999, dx = 250000;
  const e = Math.sqrt(1 - (b * b) / (a * a));
  x -= dx;
  const M = y / k0;
  const mu = M / (a * (1 - e ** 2 / 4 - 3 * e ** 4 / 64 - 5 * e ** 6 / 256));
  const e1 = (1 - Math.sqrt(1 - e * e)) / (1 + Math.sqrt(1 - e * e));
  const fp = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const e2 = (e * a / b) ** 2;
  const C1 = e2 * Math.cos(fp) ** 2, T1 = Math.tan(fp) ** 2;
  const R1 = a * (1 - e * e) / (1 - e * e * Math.sin(fp) ** 2) ** 1.5;
  const N1 = a / Math.sqrt(1 - e * e * Math.sin(fp) ** 2);
  const D = x / (N1 * k0);
  const lat = fp - (N1 * Math.tan(fp) / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * e2) * D ** 4 / 24
    + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * e2 - 3 * C1 * C1) * D ** 6 / 720);
  const lon = lon0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * e2 + 24 * T1 * T1) * D ** 5 / 120) / Math.cos(fp);
  return [lat * 180 / Math.PI, lon * 180 / Math.PI];
}
// box：[最南緯度, 最北緯度, 最西經度, 最東經度]，預設臺中市範圍
const TAICHUNG_BOX = [23.9, 24.5, 120.4, 121.5];
function fixCoord(lat, lng, box = TAICHUNG_BOX) {
  if (lat === null || lng === null) return null;
  if (lat > 1000 || lng > 1000) { // TWD97 公尺座標
    const [x, y] = lat > lng ? [lng, lat] : [lat, lng];
    [lat, lng] = twd97ToWgs84(x, y);
  } else if (lat > lng) [lat, lng] = [lng, lat]; // 經緯度對調
  // 縣市範圍檢查
  if (lat < box[0] || lat > box[1] || lng < box[2] || lng > box[3]) return null;
  return [+lat.toFixed(6), +lng.toFixed(6)];
}
const dist = (a, b) => {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// ---------- 公有／委外／民營 ----------
// 判斷順序：overrides.json 手動指定 > 資料欄位 > 名稱關鍵字。判斷不出來時當作公有（市府路外資料以公有場為主），
// 但在網頁上不特別標「公營」。
function classify(lot, ov) {
  const has = list => (list || []).some(k => k === lot.id || (k && lot.name.includes(k)));
  if (has(ov.private)) return 'private';
  if (has(ov.outsourced)) return 'outsourced';
  if (has(ov.public)) return 'public';
  const t = `${lot.name} ${lot.opText || ''}`;
  if (/-民營-|^民營/.test(lot.name)) return 'private';
  if (lot.opKind === 'private') return 'private';
  if (/-(BOT|ROT|OT)[-(（]|委外/.test(lot.name) || lot.opKind === 'outsourced') return 'outsourced';
  if (lot.opKind === 'public') return 'public';
  if (/委外|公辦民營|BOT|OT案/.test(t)) return 'outsourced';
  if (/民營|私有|民辦/.test(t)) return 'private';
  if (lot.isPublic === false) return 'private';
  if (lot.isPublic === true || /公有|市立|市府|區公所|公園|運動中心|轉運/.test(t)) return 'public';
  return 'unknown';
}

// ---------- 來源 1、2：臺中市開放資料 ----------
async function taichungUrl() {
  try {
    const j = parseJson(await get(`https://data.gov.tw/api/v2/rest/dataset/${DATASET_ID}`, { timeout: 20000 }));
    const d = (j.result?.distribution || []).find(x => /json/i.test(x.resourceFormat)) || j.result?.distribution?.[0];
    if (d?.resourceDownloadUrl) return d.resourceDownloadUrl;
  } catch (e) { log('data.gov.tw 查詢失敗：', e.message); }
  return FALLBACK_URL;
}

async function fetchTaichung() {
  const url = await taichungUrl();
  const tries = [['直接', () => get(url)]];
  if (process.env.RELAY_URL && process.env.RELAY_TOKEN) {
    tries.push(['台灣代抓', () => get(`${process.env.RELAY_URL.replace(/\/$/, '')}/?url=${encodeURIComponent(url)}`,
      { headers: { 'x-relay-token': process.env.RELAY_TOKEN } })]);
  }
  for (const [how, fn] of tries) {
    try {
      const text = await fn();
      const recs = findRecords(parseJson(text));
      if (!recs?.length) throw new Error('找不到資料陣列');
      log(`臺中市開放資料（${how}）：${recs.length} 筆；第一筆欄位：${Object.keys(recs[0]).join(', ')}`);
      return { recs, how };
    } catch (e) { log(`臺中市開放資料（${how}）失敗：`, e.message); }
  }
  return null;
}

function normTaichung(r) {
  const coord = fixCoord(
    pick(r, [/^lat$/i, /latitude/i, /^緯度/, /緯度|Y座標|^y$/i], true),
    pick(r, [/^lng$/i, /^lon$/i, /longitude/i, /^經度/, /經度|X座標|^x$/i], true));
  if (!coord) return null;
  const name = pick(r, [/^position$/i, /^(car)?park(ing)?name$/i, /^name$/i, /停車場名稱|名稱/]);
  if (!name) return null;
  return {
    id: String(pick(r, [/^id$/i, /^seqno$/i, /編號|代碼/]) ?? name),
    name,
    lat: coord[0], lng: coord[1],
    // 剩餘汽車位：AvailableCar（有些版本只有 AvailableCarRGB 色碼，不是數字就不採用）
    avail: pick(r, [/^availablecar$/i, /^availablecar(?!rgb)/i, /^(car)?avail/i, /剩餘.*汽車|汽車.*剩餘|剩餘車位/], true),
    total: pick(r, [/^totalcar$/i, /^total(car|space)/i, /汽車.*總|總.*汽車|總車位/], true),
    fee: pick(r, [/fare|fee|charge|price|rate/i, /收費|費率/]),
    address: pick(r, [/^address$/i, /地址/]),
    opText: [pick(r, [/^keyword$/i]), pick(r, [/type|類別|經營|營運/i])].filter(Boolean).join(' '),
    updated: pick(r, [/update|datetime|time|更新/i]),
  };
}

// ---------- 來源 3：TDX ----------
async function tdxToken() {
  const id = process.env.TDX_CLIENT_ID, secret = process.env.TDX_CLIENT_SECRET;
  if (!id || !secret) return null;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret });
  const j = parseJson(await get(`${TDX}/auth/realms/TDXConnect/protocol/openid-connect/token`, {
    method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }));
  return j.access_token;
}
// TDX 免費會員：每月 3 點（1,500 次＝1 點、傳輸 150MB＝1 點，壓縮後計），用到 105% 就停到月底；每分鐘最多 5 次。
// 所以每次請求至少隔 13 秒，並由 PLAN 控制各縣市多久抓一次
let lastCall = 0, tdxCalls = 0, tdxBlocked = false;
async function tdx(token, path, city = 'Taichung') {
  const wait = lastCall + 13000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now(); tdxCalls++;
  const j = parseJson(await get(`${TDX}/api/basic/v1/Parking/OffStreet/${path}/City/${city}?%24format=JSON`,
    { headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'br,gzip' } }));
  return findRecords(j) || [];
}
// 多久抓一次剩餘車位（小時）；半夜 0～8 點不自動抓（網頁上的「更新車位」照樣可用）。停車場名單一天抓一次
const EVERY_H = { taichung: 1, yilan: 1, taipei: 2, tainan: 2 };
const LIST_H = 24;
const taipeiHour = () => (new Date().getUTCHours() + 8) % 24;
const night = () => taipeiHour() < 8;
async function fetchTdx() {
  let token;
  try { token = await tdxToken(); } catch (e) { log('TDX 取得權杖失敗：', e.message); return null; }
  if (!token) { log('沒有設定 TDX_CLIENT_ID／TDX_CLIENT_SECRET，略過 TDX'); return null; }
  try {
    const parks = await tdxRetry(token, 'CarPark', 'Taichung');
    let avail = [];
    try { avail = await tdxRetry(token, 'ParkingAvailability', 'Taichung'); } catch (e) { log('TDX 剩餘車位失敗：', e.message); }
    log(`TDX：停車場 ${parks.length} 筆、剩餘車位 ${avail.length} 筆`);
    if (parks[0]) log('TDX 停車場欄位：', Object.keys(parks[0]).join(', '));
    // 診斷：各類別的筆數與範例名稱、車位種類、收費範例
    const groups = {};
    for (const p of parks) {
      const k = `IsPublic=${p.IsPublic} OperationType=${p.OperationType} CarParkType=${p.CarParkType}`;
      (groups[k] ||= []).push(str(p.CarParkName));
    }
    for (const [k, v] of Object.entries(groups)) log(`  ${k}：${v.length} 筆，例：${v.slice(0, 6).join('、')}`);
    const st = {};
    for (const a of avail) for (const s of a.Availabilities || []) st[s.SpaceType] = (st[s.SpaceType] || 0) + 1;
    log('  剩餘車位 SpaceType 分布：', JSON.stringify(st));
    if (avail[0]) log('  剩餘車位範例：', JSON.stringify(avail[0]).slice(0, 600));
    log('  收費範例：', parks.slice(0, 4).map(p => str(p.FareDescription)).join(' ／ ').slice(0, 600));
    const av = new Map(avail.map(a => [a.CarParkID, a]));
    return parks.map(p => {
      const pos = p.CarParkPosition || {};
      const coord = fixCoord(num(pos.PositionLat), num(pos.PositionLon));
      if (!coord) return null;
      const a = av.get(p.CarParkID) || {};
      // SpaceType 1＝汽車、2＝機車；只有機車格的停車場不列入
      const carSpace = (a.Availabilities || []).find(s => s.SpaceType === 1);
      const motoOnly = (carSpace && !carSpace.NumberOfSpaces && (a.Availabilities || []).some(s => s.SpaceType === 2 && s.NumberOfSpaces > 0))
        || NOT_CAR.test(str(p.CarParkName));
      if (motoOnly) return null;
      // OperationType：1 公有公營、2 公有委外、3 民營（依 TDX 資料實際內容判讀）
      const opKind = { 1: 'public', 2: 'outsourced', 3: 'private' }[Number(p.OperationType)];
      const isPublic = p.IsPublic === undefined ? undefined : !!Number(p.IsPublic === true ? 1 : p.IsPublic);
      return {
        id: 'tdx:' + p.CarParkID,
        name: str(p.CarParkName),
        lat: coord[0], lng: coord[1],
        avail: num(carSpace?.AvailableSpaces ?? a.AvailableSpaces),
        total: num(carSpace?.NumberOfSpaces ?? a.TotalSpaces),
        fee: String(str(p.FareDescription) || '').trim() || null,
        address: String(str(p.Address) || '').trim() || null,
        isPublic,
        opKind,
        opText: [p.OperationType, p.OperatorName && str(p.OperatorName)].filter(Boolean).join(' '),
        updated: a.DataCollectTime || null,
      };
    }).filter(Boolean);
  } catch (e) { log('TDX 失敗：', e.message); return null; }
}

// ---------- 其他縣市（目前：宜蘭縣），直接用 TDX ----------
// 和台中不同：沒有另外的收費表，公有/民營看 TDX 的 OperationType，再用名稱判斷委外業者。
const EXTRA_CITIES = [
  { code: 'Taipei', city: 'taipei', label: '臺北市', box: [24.95, 25.22, 121.45, 121.67],
    towns: /(中正區|大同區|中山區|松山區|大安區|萬華區|信義區|士林區|北投區|內湖區|南港區|文山區)/ },
  { code: 'Tainan', city: 'tainan', label: '臺南市', box: [22.85, 23.42, 120.0, 120.66],
    towns: /(新營區|鹽水區|白河區|柳營區|後壁區|東山區|麻豆區|下營區|六甲區|官田區|大內區|佳里區|學甲區|西港區|七股區|將軍區|北門區|新化區|善化區|新市區|安定區|山上區|玉井區|楠西區|南化區|左鎮區|仁德區|歸仁區|關廟區|龍崎區|永康區|安南區|安平區|中西區|東區|南區|北區)/ },
  { code: 'YilanCounty', city: 'yilan', label: '宜蘭縣',
    box: [24.3, 25.0, 121.3, 122.0],
    towns: /(宜蘭市|羅東鎮|蘇澳鎮|頭城鎮|礁溪鄉|壯圍鄉|員山鄉|冬山鄉|五結鄉|三星鄉|大同鄉|南澳鄉)/ },
];
const OPERATOR_BRAND = /TIMES|Times|嘟嘟房|台灣聯通|城市車旅|CITY PARKING|俥亭|博客|管得寬|有限公司|企業社|股份/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// TDX 回 429（太頻繁）或空資料：等 30 秒再試一次。還是 4xx（可能是點數用完）就整輪不再打 TDX
async function tdxRetry(token, path, city) {
  if (tdxBlocked) throw new Error('這一輪 TDX 已被擋，略過');
  for (let i = 0; ; i++) {
    const wait = [30][i];
    try {
      const r = await tdx(token, path, city);
      if (r.length || !wait) return r;
      log(`${city} ${path} 回傳 0 筆，${wait} 秒後重試`);
    } catch (e) {
      if (!wait) { if (/HTTP 4/.test(e.message)) tdxBlocked = true; throw e; }
      log(`${city} ${path} 失敗（${e.message}），${wait} 秒後重試`);
    }
    await sleep(wait * 1000);
  }
}

async function fetchExtraCity(token, c, ov) {
  let parks = [];
  try { parks = await tdxRetry(token, 'CarPark', c.code); } catch (e) { log(`${c.label} 停車場名單失敗：`, e.message); }
  let avail = [];
  try { avail = await tdxRetry(token, 'ParkingAvailability', c.code); } catch (e) { log(`${c.label} 剩餘車位失敗：`, e.message); }
  const av = new Map(avail.map(a => [a.CarParkID, a]));
  const carOf = a => (a?.Availabilities || []).find(s => s.SpaceType === 1);
  // 停車場名單抓不到、但剩餘車位有：沿用網站上的停車場名單，只更新車位數
  if (!parks.length) return avail.length ? { lots: applyAvail(await previousLots(c.city), avail), gotAvail: true } : null;
  const cov = ov[c.code] || {};
  const lots = [];
  let monthly = 0;
  const push = (id, name, lat, lng, address, fee, kind) => {
    if (NOT_CAR.test(name) || (cov.exclude || []).includes(name)) return;
    if (monthlyOnly(fee)) { monthly++; return; }
    const a = av.get(id), car = carOf(a);
    // 只有機車格的停車場不列入
    const moto = (a?.Availabilities || []).find(s => s.SpaceType === 2);
    if (car && !car.NumberOfSpaces && moto?.NumberOfSpaces > 0) return;
    // 收費說明只有機車、沒有汽車的，也是機車停車場
    if (fee && /機車/.test(fee) && !/小型車|汽車|小客車|大型重型機車/.test(fee) && !car?.NumberOfSpaces) return;
    if (cov.private?.includes(name)) kind = 'private';
    else if (cov.outsourced?.includes(name)) kind = 'outsourced';
    else if (cov.public?.includes(name)) kind = 'public';
    const town = (address || '').match(c.towns)?.[1] || (name.match(c.towns)?.[1]) || '';
    lots.push({
      id: `tdx:${c.code}:${id}`, name, area: town ? `${town} · ${c.label}` : c.label,
      lat, lng, avail: car ? num(car.AvailableSpaces) : null, total: car ? num(car.NumberOfSpaces) : null, t: car ? epoch(a.DataCollectTime) : null,
      fee: fee && !/^(未知|無|-)$/.test(fee) ? fee : null, address: address || null, kind,
      progressive: false, feeFixed: false, feeSource: fee && !/^(未知|無|-)$/.test(fee) ? 'tdx' : null, city: c.city,
    });
  };
  for (const p of parks) {
    const pos = p.CarParkPosition || {};
    const coord = fixCoord(num(pos.PositionLat), num(pos.PositionLon), c.box);
    const name = String(str(p.CarParkName)).trim();
    if (!coord) { log(`  ${c.label} 座標不對，略過：${name} ${pos.PositionLat},${pos.PositionLon}`); continue; }
    const op = Number(p.OperationType);
    // OperationType 1 公營：名稱是業者品牌的，多半是公有土地委外經營
    const kind = op === 3 ? 'private' : op === 2 || OPERATOR_BRAND.test(name) ? 'outsourced' : 'public';
    push(p.CarParkID, name, coord[0], coord[1], String(str(p.Address) || '').trim(), String(str(p.FareDescription) || '').trim(), kind);
  }
  // TDX 停車場名單缺漏、但有即時車位的：用 data/extra-lots.json 人工確認過的座標補上
  let extra = [];
  try { extra = JSON.parse(await readFile('data/extra-lots.json', 'utf8'))[c.code] || []; } catch {}
  const have = new Set(parks.map(p => p.CarParkID));
  for (const e of extra) if (!have.has(e.id)) push(e.id, e.name, e.lat, e.lng, e.address, '', e.kind);
  if (!avail.length) await keepPrevAvail(lots, c.city, c.label);
  const kinds = {}; for (const l of lots) kinds[l.kind] = (kinds[l.kind] || 0) + 1;
  log(`${c.label}：略過只收月租的 ${monthly} 個`);
  log(`${c.label}：TDX 停車場 ${parks.length}、剩餘車位 ${avail.length}，輸出 ${lots.length}（${JSON.stringify(kinds)}，有即時車位 ${lots.filter(l => l.avail !== null).length}）`);
  return { lots, gotList: true, gotAvail: avail.length > 0 };
}

// 只更新車位數，名單、收費沿用（省 TDX 點數）
function applyAvail(lots, avail) {
  const av = new Map(avail.map(a => [a.CarParkID, a]));
  return lots.map(l => {
    if (!l.id.startsWith('tdx:')) return l;
    const a = av.get(l.id.split(':').pop()), car = (a?.Availabilities || []).find(s => s.SpaceType === 1);
    const all = l.city === 'taichung' ? a : null; // 台中有些只給全場總數；其他縣市的全場總數可能含機車，不採用
    const n = num(car ? car.AvailableSpaces : all?.AvailableSpaces);
    return { ...l, avail: n, total: num(car ? car.NumberOfSpaces : all?.TotalSpaces) ?? l.total, t: n === null ? null : epoch(a.DataCollectTime) };
  });
}

// 抓不到時沿用網站上目前的資料，避免某個縣市整個消失
let prev = null; // { lots, availAt: { 縣市: 秒 }, listAt: { 縣市: 秒 } }
async function loadPrevious() {
  if (prev) return prev;
  try { prev = parseJson(await get('https://cchiouyu.github.io/parking/data/parking.json?t=' + Date.now(), { timeout: 20000 })); }
  catch (e) { log('網站上的舊資料讀取失敗：', e.message); prev = {}; }
  prev.lots ||= []; prev.availAt ||= {}; prev.listAt ||= {};
  return prev;
}
const previousLots = async city => (await loadPrevious()).lots.filter(l => l.city === city);
// 只有剩餘車位抓不到時：沿用上次的車位數（連同當時的採集時間，網頁會標示是幾點的資料）
async function keepPrevAvail(lots, city, label) {
  const prev = new Map((await previousLots(city)).map(l => [l.id, l]));
  let n = 0;
  for (const l of lots) {
    const p = prev.get(l.id);
    if (l.avail !== null || !p?.t || p.avail === null) continue;
    l.avail = p.avail; l.total ??= p.total; l.t = p.t; n++;
  }
  log(`${label}：剩餘車位抓不到，沿用上次的車位數 ${n} 個`);
}

// ---------- 臺中市：完整整理（名單＋車位＋收費） ----------
let sample = null, source = '交通部 TDX';
async function buildTaichung(ov) {
  const tc = await fetchTaichung();
  const td = await fetchTdx();
  let lots;

  if (tc) {
    lots = tc.recs.map(normTaichung).filter(Boolean);
    source = '臺中市政府開放資料';
    if (td?.length) { // 用 TDX 補收費、地址、公有/民營（同名或 60 公尺內視為同一場）
      for (const l of lots) {
        const m = td.find(t => t.name === l.name) || td.find(t => dist([l.lat, l.lng], [t.lat, t.lng]) < 60);
        if (!m) continue;
        l.fee ??= m.fee; l.address ??= m.address; l.isPublic ??= m.isPublic; l.opKind ??= m.opKind;
        l.opText = [l.opText, m.opText].filter(Boolean).join(' ');
        if (l.avail === null) { l.avail = m.avail; l.total ??= m.total; l.updated = m.updated; }
      }
      source += '＋交通部 TDX';
    }
  } else if (td?.length) {
    lots = td; source = '交通部 TDX';
  } else return null; // 台中抓不到：由 main 沿用網站上的資料
  sample = { source, taichung: tc?.recs.slice(0, 3) ?? null, tdx: td?.slice(0, 3) ?? null };

  const out = [];
  const seen = new Set();
  let monthly = 0;
  for (const l of lots) l.kind = classify(l, ov);
  // 停車管理處收費表（比 TDX 收費說明新）：抓不到時用 repo 裡的快照 data/official-fees.json
  let official = null, officialFrom = '';
  try { official = await fetchOfficialFees(); officialFrom = '即時'; }
  catch (e) { log('停車管理處收費表抓取失敗：', e.message); }
  if (!official?.length) {
    try { const snap = JSON.parse(await readFile('data/official-fees.json', 'utf8')); official = snap.fees; officialFrom = `快照 ${snap.updated}`; } catch {}
  }
  if (official?.length) {
    const cands = lots.map(l => {
      const parts = l.name.split('-');
      const dist = normDist(parts.length >= 3 ? parts[0] : '');
      let n = normName(parts.length >= 3 ? parts.slice(2).join('-') : l.name);
      if (dist && n.startsWith(dist) && n.length > dist.length + 1) n = n.slice(dist.length); // 「大雅永興」→「永興」
      return { l, dist, n };
    });
    let hit = 0; const miss = [];
    for (const f of official) {
      let fn = normName(f.name);
      if (fn.startsWith(f.dist) && fn.length > f.dist.length + 1) fn = fn.slice(f.dist.length); // 和 TDX 名稱一樣去掉開頭的區名
      if (fn.length < 2) continue;
      const same = c => c.dist === f.dist && c.l.kind !== 'private';
      let m = cands.filter(c => same(c) && c.n === fn);
      if (!m.length) m = cands.filter(c => same(c) && (c.n.startsWith(fn) || fn.startsWith(c.n)) && c.n.length >= 2);
      // 名稱完全相同的多個場（如同一公園的分區）收費相同，一起套用；只是開頭相同的有多個就不套用，避免套錯
      const exact = m.length > 1 && m.every(c => c.n === fn || baseName(c.n) === fn);
      if (!m.length || (m.length > 1 && !exact)) {
        const near = cands.filter(c => c.dist === f.dist && c.n.includes(fn.slice(0, 2))).map(c => c.n).slice(0, 4);
        miss.push(`${f.dist}${f.name}${m.length > 1 ? `（${m.length} 個：${m.map(c => c.n).join('/')}）` : near.length ? `（TDX 近似：${near.join('/')}）` : ''}`);
        continue;
      }
      for (const { l } of m) {
        l.fee = /^\d/.test(f.fee) ? `汽車 ${f.fee}` : f.fee;
        l.feeSource = 'official';
        hit++;
      }
    }
    log(`停車管理處收費表（${officialFrom}）：${official.length} 筆，對到 ${hit} 個停車場；沒對到 ${miss.length} 筆：${miss.slice(0, 40).join('、')}`);
  }

  // 收費手動修正（TDX 收費說明常沒跟著調漲更新）
  const feeHits = {};
  for (const [k, fee] of Object.entries(ov.fees || {})) {
    for (const l of lots) if (l.id === k || l.name.includes(k)) { l.fee = fee; l.feeFixed = true; l.feeSource = 'manual'; (feeHits[k] ||= []).push(l.name); }
  }
  for (const k of Object.keys(ov.fees || {})) log(`收費修正「${k}」對到：${(feeHits[k] || ['（沒有）']).join('、')}`);

  for (const l of lots) {
    const kind = classify(l, ov);
    // 民營也輸出（kind=private），網頁預設隱藏，可切換顯示
    const key = l.id + '|' + l.name;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!l.feeFixed && monthlyOnly(l.fee)) { monthly++; continue; }
    // TDX 名稱格式「北區-交通局-育強P」：拆成 區、管理單位、名稱
    const parts = l.name.split('-');
    const short = parts.length >= 3 ? parts.slice(2).join('-') : l.name;
    out.push({
      id: l.id, name: short.replace(/P(?=$|[(（])/, '停車場'),
      area: parts.length >= 3 ? `${parts[0]} · ${parts[1]}` : null, lat: l.lat, lng: l.lng,
      avail: l.avail, total: l.total, t: l.avail === null ? null : epoch(l.updated),
      fee: l.fee || null, address: l.address || null,
      kind, // public | outsourced | private | unknown
      progressive: /累進/.test(l.fee || ''),
      feeFixed: !!l.feeFixed,
      feeSource: l.feeSource || (l.fee ? 'tdx' : null), // manual | official | tdx
    });
  }
  for (const l of out) l.city = 'taichung';
  log(`臺中市：略過只收月租的 ${monthly} 個`);
  const gotAvail = out.some(l => l.avail !== null);
  if (!gotAvail) await keepPrevAvail(out, 'taichung', '臺中市');
  return out.length ? { lots: out, gotList: true, gotAvail } : null;
}

// ---------- 主程式 ----------
async function main() {
  let ov = {};
  try { ov = JSON.parse(await readFile('data/overrides.json', 'utf8')); } catch {}
  await loadPrevious();
  const full = process.env.FULL === '1'; // 改了整理程式或資料時：全部重抓
  const now = Math.floor(Date.now() / 1000), hours = t => t ? (now - t) / 3600 : Infinity;
  const availAt = { ...prev.availAt }, listAt = { ...prev.listAt };
  const out = [];
  let token = null, listDone = false;
  for (const c of [{ code: 'Taichung', city: 'taichung', label: '臺中市' }, ...EXTRA_CITIES]) {
    const old = await previousLots(c.city);
    // 名單到期：每輪最多更新一個縣市（分散請求）；從沒抓過的一定要抓
    const needList = full || !old.length || !listAt[c.city] || (!night() && !listDone && hours(listAt[c.city]) > LIST_H);
    // GitHub 排程不準時，提早 15 分鐘就算到期
    const needAvail = needList || (!night() && hours(availAt[c.city]) > EVERY_H[c.city] - 0.25);
    let r = null;
    if (needAvail) {
      try { token ??= await tdxToken(); } catch (e) { log('TDX 取得權杖失敗：', e.message); }
      try {
        if (needList) { listDone = true; r = c.city === 'taichung' ? await buildTaichung(ov) : token && await fetchExtraCity(token, c, ov); }
        if (!r && token && old.length) {
          const avail = await tdxRetry(token, 'ParkingAvailability', c.code);
          if (avail.length) r = { lots: applyAvail(old, avail), gotAvail: true };
        }
      } catch (e) { log(`${c.label} 失敗：`, e.message); }
    }
    if (r?.gotList) listAt[c.city] = now;
    if (r?.gotAvail) availAt[c.city] = now;
    const lots = r?.lots || old;
    log(`【${c.label}】${!needAvail ? '還沒到更新時間，沿用' : !r ? '抓不到，沿用舊資料' : r.gotList ? '名單＋車位更新' : '只更新車位'}：${lots.length} 個，有即時車位 ${lots.filter(l => l.avail !== null).length}`);
    // 舊資料讀不到、這次又抓不到：不能發布少一個縣市的檔案，讓網站維持原樣
    if (!lots.length) throw new Error(`${c.label}沒有任何資料`);
    out.push(...lots);
  }
  log(`本輪 TDX 請求 ${tdxCalls} 次`);
  log(`輸出 ${out.length} 筆（其中民營 ${out.filter(l => l.kind === 'private').length} 筆）`);
  if (!out.length) throw new Error('整理後沒有任何停車場');
  const kinds = {}; for (const l of out) kinds[l.kind] = (kinds[l.kind] || 0) + 1;
  log('類別：', JSON.stringify(kinds), '；有剩餘車位數：', out.filter(l => l.avail >= 0 && l.avail !== null).length,
    '；有收費說明：', out.filter(l => l.fee).length, '；累進：', out.filter(l => l.progressive).length);
  for (const l of out.filter((_, i) => i % 80 === 0)) log('  範例：', JSON.stringify(l));

  await mkdir(OUT_DIR, { recursive: true });
  // updated＝最近一次真的抓到車位的時間（都沿用時不變）
  const last = Math.max(0, ...Object.values(availAt));
  const data = { updated: new Date((last || now) * 1000).toISOString(), source, count: out.length, availAt, listAt, lots: out };
  await writeFile(`${OUT_DIR}/parking.json`, JSON.stringify(data));
  if (sample) await writeFile(`${OUT_DIR}/source-sample.json`, JSON.stringify(sample, null, 1)); // 除錯用：原始資料前 3 筆
}

main().catch(e => { console.error('失敗：', e.message); process.exit(1); });
