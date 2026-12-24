// 更新 data/official-fees.json（臺中市停車管理處收費表快照）。由 .github/workflows/monthly.yml 執行
import { writeFile } from 'node:fs/promises';
import { fetchOfficialFees } from './fees.mjs';

const fees = await fetchOfficialFees();
if (fees.length < 100) throw new Error(`只有 ${fees.length} 筆，數量不對，不更新`);
const updated = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
await writeFile('data/official-fees.json', JSON.stringify({ updated, note: '臺中市停車管理處收費表快照（GitHub Actions 抓不到停車管理處網站時使用）', fees }, null, 1) + '\n');
console.log(`收費表快照 ${updated}：${fees.length} 筆`);
