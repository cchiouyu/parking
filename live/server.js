// 即時車位查詢服務：網頁按「更新車位」時呼叫，向交通部 TDX 查路外停車場的最新剩餘車位（台中、台北、台南、宜蘭）
// 部署在 Google Cloud Run 台灣機房（asia-east1），TDX 金鑰放在環境變數，不會出現在網頁裡
//   GET /avail?id=<CarParkID>              → 台中 { id, avail, total, time }
//   GET /avail?id=tdx:YilanCounty:<ID>     → 其他縣市
//   GET /health                → ok
// TDX 免費會員每月只有 3 點，和網站的定時更新共用，所以：
//   - 只回應自己的網頁（檢查 Origin）
//   - 每個縣市整份剩餘車位快取 3 分鐘，所有人共用
//   - 每天最多向 TDX 查 DAILY_MAX 次（台灣時間換日），用完就回錯誤，網頁會改用網站上的資料
const CITIES = ['Taichung', 'Taipei', 'Tainan', 'YilanCounty'];
import http from 'node:http';

const clean = v => String(v || '').replace(/[\s"']/g, '');
const ID = clean(process.env.TDX_CLIENT_ID), SECRET = clean(process.env.TDX_CLIENT_SECRET);
const ORIGINS = (process.env.ALLOW_ORIGINS || 'https://cchiouyu.github.io').split(',').map(s => s.trim());
const TDX = 'https://tdx.transportdata.tw';
const CACHE_MS = 3 * 60_000;
const DAILY_MAX = Number(process.env.DAILY_MAX) || 60;
const RETRY_MS = Number(process.env.RETRY_MS) || 12_000;

let day = '', used = 0;
function spend() {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  if (today !== day) { day = today; used = 0; }
  if (used >= DAILY_MAX) throw new Error('今天的即時查詢次數已用完');
  used++;
}

let token = null, tokenExp = 0;
async function getToken() {
  if (token && Date.now() < tokenExp - 60_000) return token;
  const r = await fetch(`${TDX}/auth/realms/TDXConnect/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: ID, client_secret: SECRET }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('TDX token HTTP ' + r.status);
  const j = await r.json();
  token = j.access_token; tokenExp = Date.now() + (j.expires_in || 3600) * 1000;
  return token;
}

const caches = new Map(); // city → { map, at, pending }
async function availability(city) {
  const c = caches.get(city) || {};
  caches.set(city, c);
  if (c.map && Date.now() - c.at < CACHE_MS) return c.map;
  if (c.pending) return c.pending;
  c.pending = (async () => {
    let r;
    // TDX 每分鐘最多 5 次：被擋（429）時等 12 秒再試一次。權杖失效（401）就換新的再試
    for (let i = 0; i < 2; i++) {
      const t = await getToken();
      spend();
      r = await fetch(`${TDX}/api/basic/v1/Parking/OffStreet/ParkingAvailability/City/${city}?%24format=JSON`, {
        headers: { authorization: `Bearer ${t}`, 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(12000),
      });
      if (r.status === 401) token = null;
      else if (r.status === 429 && !i) await new Promise(res => setTimeout(res, RETRY_MS));
      else break;
    }
    if (!r.ok) throw new Error('TDX HTTP ' + r.status);
    const j = await r.json();
    const map = new Map();
    for (const a of j.ParkingAvailabilities || []) {
      const car = (a.Availabilities || []).find(s => s.SpaceType === 1);
      map.set(a.CarParkID, {
        avail: car ? car.AvailableSpaces : a.AvailableSpaces,
        total: car ? car.NumberOfSpaces : a.TotalSpaces,
        time: a.DataCollectTime || j.UpdateTime || null,
      });
    }
    c.map = map; c.at = Date.now();
    return map;
  })().catch(e => {
    // 查詢失敗時，15 分鐘內的舊資料仍可用（回傳的 time 是資料原本的時間）
    if (c.map && Date.now() - c.at < 15 * 60_000) return c.map;
    throw e;
  }).finally(() => { c.pending = null; });
  return c.pending;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://live');
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (u.pathname === '/health') return res.end('ok');
  if (u.pathname !== '/avail' || req.method !== 'GET') { res.writeHead(404); return res.end('not found'); }
  if (!origin || !ORIGINS.includes(origin)) { res.writeHead(403); return res.end('forbidden'); }
  let id = (u.searchParams.get('id') || '').replace(/^tdx:/, ''), city = 'Taichung';
  const m2 = id.match(/^([A-Za-z]+):(.+)$/);
  if (m2) { city = m2[1]; id = m2[2]; }
  if (!CITIES.includes(city)) { res.writeHead(400); return res.end('bad city'); }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) { res.writeHead(400); return res.end('bad id'); }
  try {
    const m = await availability(city);
    const a = m.get(id);
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    if (!a) { res.writeHead(404); return res.end(JSON.stringify({ id, error: '沒有這個停車場的即時車位' })); }
    res.end(JSON.stringify({ id, ...a }));
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '查詢失敗：' + e.message }));
  }
}).listen(process.env.PORT || 8080);
