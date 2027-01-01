// 一次性檢查：抓其他縣市的 TDX 路外停車場資料存成檔案，評估能不能擴充（不影響網站）
// 用法：node scripts/probe.mjs Taipei Tainan
import { writeFile, mkdir } from 'node:fs/promises';
const TDX = 'https://tdx.transportdata.tw';
const cities = process.argv.slice(2).filter(c => /^[A-Za-z]+$/.test(c)); // 「-」＝不抓任何縣市
const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.TDX_CLIENT_ID, client_secret: process.env.TDX_CLIENT_SECRET });
const tok = !cities.length ? 'none' : (await (await fetch(`${TDX}/auth/realms/TDXConnect/protocol/openid-connect/token`, { method: 'POST', body })).json()).access_token;
if (!tok) throw new Error('TDX 權杖取得失敗');
await mkdir('probe', { recursive: true });
for (const c of cities) {
  for (const ep of ['CarPark', 'ParkingAvailability']) {
    const url = `${TDX}/api/basic/v1/Parking/OffStreet/${ep}/City/${c}?%24format=JSON`;
    const r = await fetch(url, { headers: { authorization: `Bearer ${tok}` } });
    const t = await r.text();
    console.log(`${c} ${ep}: HTTP ${r.status}, ${t.length} bytes`);
    await writeFile(`probe/${c}-${ep}.json`, t);
    await new Promise(res => setTimeout(res, 6000));
  }
}

// ---------- 分析，印在紀錄裡 ----------
const recs = j => Array.isArray(j) ? j : (Object.values(j).find(Array.isArray) || []);
const str = v => (v && typeof v === 'object' ? (v.Zh_tw ?? Object.values(v)[0]) : v) ?? '';
for (const c of cities) {
  let parks, avail;
  try { parks = recs(JSON.parse(await (await import('node:fs/promises')).readFile(`probe/${c}-CarPark.json`, 'utf8'))); } catch { console.log(c, '停車場資料無法解析'); continue; }
  try { avail = recs(JSON.parse(await (await import('node:fs/promises')).readFile(`probe/${c}-ParkingAvailability.json`, 'utf8'))); } catch { avail = []; }
  console.log(`\n===== ${c}：停車場 ${parks.length}、剩餘車位 ${avail.length} =====`);
  console.log('欄位：', Object.keys(parks[0] || {}).join(', '));
  const g = {};
  for (const p of parks) (g[`IsPublic=${p.IsPublic} OperationType=${p.OperationType} CarParkType=${p.CarParkType}`] ||= []).push(str(p.CarParkName));
  for (const [k, v] of Object.entries(g).sort((a, b) => b[1].length - a[1].length)) console.log(`  ${k}：${v.length}，例：${v.slice(0, 8).join('、')}`);
  const hasPos = parks.filter(p => p.CarParkPosition?.PositionLat).length;
  const hasFare = parks.filter(p => String(str(p.FareDescription)).trim()).length;
  console.log(`  有座標 ${hasPos}、有收費說明 ${hasFare}`);
  console.log('  收費範例：'); for (const p of parks.filter(p => str(p.FareDescription)).slice(0, 6)) console.log('    ', str(p.CarParkName), '｜', String(str(p.FareDescription)).slice(0, 150));
  const ops = {}; for (const p of parks) { const o = str(p.OperatorName) || '(空)'; ops[o] = (ops[o] || 0) + 1; }
  console.log('  經營者前 10：', Object.entries(ops).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k}×${v}`).join('、'));
  const ids = new Set(parks.map(p => p.CarParkID));
  const matched = avail.filter(a => ids.has(a.CarParkID)).length;
  const st = {}; let withCar = 0;
  for (const a of avail) { for (const s of a.Availabilities || []) st[s.SpaceType] = (st[s.SpaceType] || 0) + 1; if ((a.Availabilities || []).some(s => s.SpaceType === 1 && s.AvailableSpaces >= 0)) withCar++; }
  console.log(`  剩餘車位：對得上停車場 ${matched}、有汽車剩餘數 ${withCar}、SpaceType 分布 ${JSON.stringify(st)}`);
  const times = avail.map(a => a.DataCollectTime).filter(Boolean).sort();
  console.log(`  車位資料時間：最舊 ${times[0]}、最新 ${times.at(-1)}`);
  // 採集時間離現在多久：太舊的車位數不能當即時資料
  const kindOf = { 1: '公有', 2: '委外', 3: '民營' }, pm = new Map(parks.map(p => [p.CarParkID, p]));
  const ageH = a => (Date.now() - new Date(a.DataCollectTime)) / 3600e3;
  const bucket = h => !Number.isFinite(h) ? '無時間' : h < 0.5 ? '<30分' : h < 2 ? '<2時' : h < 6 ? '<6時' : h < 24 ? '<1天' : h < 168 ? '<7天' : '>7天';
  const hist = {};
  for (const a of avail) { const k = kindOf[pm.get(a.CarParkID)?.OperationType] || '名單外', b = bucket(ageH(a)); (hist[k] ||= {})[b] = (hist[k][b] || 0) + 1; }
  console.log('  車位採集時間分布：', JSON.stringify(hist));
  const old = avail.filter(a => !(ageH(a) < 2) && pm.get(a.CarParkID)?.OperationType !== 3);
  console.log(`  公有／委外、超過 2 小時沒更新的 ${old.length} 個：`);
  for (const a of old.sort((x, y) => ageH(y) - ageH(x)).slice(0, 80)) { const car = (a.Availabilities || []).find(s => s.SpaceType === 1); console.log(`    ${str(a.CarParkName)} ${car ? car.AvailableSpaces + '/' + car.NumberOfSpaces : '-'} ${a.DataCollectTime}`); }
  const stat = {}; for (const a of avail) { const k = `Service=${a.ServiceStatus} Full=${a.FullStatus} Charge=${a.ChargeStatus}`; stat[k] = (stat[k] || 0) + 1; }
  console.log('  狀態欄位分布：', JSON.stringify(stat));
  if (avail[0]) console.log('  車位範例：', JSON.stringify(avail[0]).slice(0, 400));
  // 依 OperationType 統計有即時車位的比例
  const byOp = {}; const av = new Set(avail.filter(a => (a.Availabilities || []).some(s => s.SpaceType === 1)).map(a => a.CarParkID));
  for (const p of parks) { const k = p.OperationType; byOp[k] ||= [0, 0]; byOp[k][0]++; if (av.has(p.CarParkID)) byOp[k][1]++; }
  console.log('  各 OperationType（總數／有即時汽車車位）：', JSON.stringify(byOp));
}

// 小縣市：列出全部停車場與對不上的即時車位，方便人工檢查分類
if (process.env.DUMP) for (const c of cities) {
  const fs = await import('node:fs/promises');
  const parks = recs(JSON.parse(await fs.readFile(`probe/${c}-CarPark.json`, 'utf8')));
  const avail = recs(JSON.parse(await fs.readFile(`probe/${c}-ParkingAvailability.json`, 'utf8')));
  const am = new Map(avail.map(a => [a.CarParkID, a]));
  console.log(`\n----- ${c} 全部停車場 -----`);
  for (const p of parks) {
    const a = am.get(p.CarParkID), car = a && (a.Availabilities || []).find(s => s.SpaceType === 1);
    console.log(`  [${p.CarParkID}] op=${p.OperationType} ${str(p.CarParkName)}｜${str(p.Address)}｜${str(p.Description).slice(0, 60)}｜${car ? `車位 ${car.AvailableSpaces}/${car.NumberOfSpaces}` : '無即時'}`);
  }
  const ids = new Set(parks.map(p => p.CarParkID));
  console.log(`----- ${c} 有即時車位但停車場名單沒有的 -----`);
  for (const a of avail.filter(a => !ids.has(a.CarParkID))) console.log(`  [${a.CarParkID}] ${str(a.CarParkName)} ${a.TotalSpaces}`);
}

// 對不上的即時車位：用 Google 地點搜尋找座標（只印出來，人工確認後再寫進 data/extra-lots.json）
if (process.env.GEOCODE && process.env.GOOGLE_MAPS_KEY) for (const c of cities) {
  const fs = await import('node:fs/promises');
  const parks = recs(JSON.parse(await fs.readFile(`probe/${c}-CarPark.json`, 'utf8')));
  const avail = recs(JSON.parse(await fs.readFile(`probe/${c}-ParkingAvailability.json`, 'utf8')));
  const ids = new Set(parks.map(p => p.CarParkID));
  const prefix = process.env.GEOCODE;
  console.log(`\n----- ${c} 地點搜尋 -----`);
  for (const a of avail.filter(a => !ids.has(a.CarParkID))) {
    const name = str(a.CarParkName);
    const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GOOGLE_MAPS_KEY, 'x-goog-fieldmask': 'places.displayName,places.formattedAddress,places.location', referer: 'https://cchiouyu.github.io/parking/' },
      body: JSON.stringify({ textQuery: `${prefix} ${name}`, languageCode: 'zh-TW', regionCode: 'TW', pageSize: 2 }),
    });
    const j = await r.json();
    const ps = (j.places || []).map(p => `${p.displayName?.text}｜${p.formattedAddress}｜${p.location?.latitude?.toFixed(6)},${p.location?.longitude?.toFixed(6)}`);
    console.log(`  [${a.CarParkID}] ${name} → ${r.status} ${ps.join(' ／ ') || '(無)'}`);
  }
}

// 找特定停車場的原始資料（FIND＝名稱關鍵字）
if (process.env.FIND) for (const c of cities) {
  const fs = await import('node:fs/promises');
  const parks = recs(JSON.parse(await fs.readFile(`probe/${c}-CarPark.json`, 'utf8')));
  const avail = recs(JSON.parse(await fs.readFile(`probe/${c}-ParkingAvailability.json`, 'utf8')));
  for (const p of parks.filter(p => str(p.CarParkName).includes(process.env.FIND))) {
    console.log('\n停車場：', JSON.stringify(p).slice(0, 1500));
    console.log('即時車位：', JSON.stringify(avail.filter(a => a.CarParkID === p.CarParkID)));
  }
}

// 檢查即時車位服務各縣市是否可用（LIVECHECK＝1）
if (process.env.LIVECHECK && process.env.LIVE_URL) {
  const base = process.env.LIVE_URL.replace(/[\s"']/g, '').replace(/\/$/, '');
  console.log('\n----- 即時車位服務 -----');
  // 2026-12-24 之後的新版：沒有來源的查詢回 403、/raw/ 已移除回 404（新版兩個都不會用到 TDX 點數）
  const noOrigin = (await fetch(`${base}/avail?id=tdx:01P0C0001E`)).status;
  const raw = (await fetch(`${base}/raw/taichung-avail`, { headers: { origin: 'https://cchiouyu.github.io' } })).status;
  console.log(`  沒有來源 → HTTP ${noOrigin}，/raw/ → HTTP ${raw}（新版應為 403、404）`);
  for (const id of ['tdx:01P0C0001E', 'tdx:07P0C0003A', 'tdx:YilanCounty:58', 'tdx:Taipei:TPE0096', 'tdx:Tainan:00343229']) {
    const r = await fetch(`${base}/avail?id=${encodeURIComponent(id)}`, { headers: { origin: 'https://cchiouyu.github.io' } });
    console.log(`  ${id} → HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    await new Promise(res => setTimeout(res, 3000));
  }
}
