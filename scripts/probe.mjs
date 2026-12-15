// 一次性檢查：抓其他縣市的 TDX 路外停車場資料存成檔案，評估能不能擴充（不影響網站）
// 用法：node scripts/probe.mjs Taipei Tainan
import { writeFile, mkdir } from 'node:fs/promises';
const TDX = 'https://tdx.transportdata.tw';
const cities = process.argv.slice(2);
const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.TDX_CLIENT_ID, client_secret: process.env.TDX_CLIENT_SECRET });
const tok = (await (await fetch(`${TDX}/auth/realms/TDXConnect/protocol/openid-connect/token`, { method: 'POST', body })).json()).access_token;
if (!tok) throw new Error('TDX 權杖取得失敗');
await mkdir('probe', { recursive: true });
for (const c of cities) {
  for (const ep of ['CarPark', 'ParkingAvailability', 'ParkingRates']) {
    const url = `${TDX}/api/basic/v1/Parking/OffStreet/${ep}/City/${c}?%24format=JSON`;
    const r = await fetch(url, { headers: { authorization: `Bearer ${tok}` } });
    const t = await r.text();
    console.log(`${c} ${ep}: HTTP ${r.status}, ${t.length} bytes`);
    await writeFile(`probe/${c}-${ep}.json`, t);
    await new Promise(res => setTimeout(res, 1500));
  }
}
