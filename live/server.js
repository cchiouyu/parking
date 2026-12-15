// 即時車位查詢服務：網頁按「更新車位」時呼叫，向交通部 TDX 查臺中路外停車場的最新剩餘車位
// 部署在 Google Cloud Run 台灣機房（asia-east1），TDX 金鑰放在環境變數，不會出現在網頁裡
//   GET /avail?id=<CarParkID>  → { id, avail, total, time }
//   GET /health                → ok
// 為了不頻繁打 TDX：整份臺中剩餘車位快取 60 秒，所有人共用
import http from 'node:http';

const clean = v => String(v || '').replace(/[\s"']/g, '');
const ID = clean(process.env.TDX_CLIENT_ID), SECRET = clean(process.env.TDX_CLIENT_SECRET);
const ORIGINS = (process.env.ALLOW_ORIGINS || 'https://cchiouyu.github.io').split(',').map(s => s.trim());
const TDX = 'https://tdx.transportdata.tw';
const CACHE_MS = 60_000;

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

let cache = null, cacheAt = 0, pending = null;
async function availability() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  if (pending) return pending;
  pending = (async () => {
    const t = await getToken();
    const r = await fetch(`${TDX}/api/basic/v1/Parking/OffStreet/ParkingAvailability/City/Taichung?%24format=JSON`, {
      headers: { authorization: `Bearer ${t}`, 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(20000),
    });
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
    cache = map; cacheAt = Date.now();
    return map;
  })().finally(() => { pending = null; });
  return pending;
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
  const id = (u.searchParams.get('id') || '').replace(/^tdx:/, '');
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(id)) { res.writeHead(400); return res.end('bad id'); }
  try {
    const m = await availability();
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
