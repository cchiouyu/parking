// 臺中市停車管理處公布的公有路外停車場收費（比 TDX 的收費說明新）
//   - 「臺中市公有路外停車場委外經營廠商暨預告標案一覽表」(ods)：每個委外停車場的汽車臨停費率
//   - 「臺中市停車收費範圍路段：公有自營路外場」(ods)：公有自營停車場的費率
// 檔案網址會隨更新改變，所以每次先讀「停車相關資訊」頁面找連結。
import { inflateRawSync } from 'node:zlib';

const BASE = 'https://tcparking.taichung.gov.tw';
const PAGE = `${BASE}/ParkWeb/Pages/PublicService/ParkingRelated`;
const UA = 'Mozilla/5.0 (personal accessible-parking viewer; low frequency)';

async function getBuf(url, fetcher) {
  const r = await fetcher(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 90)}`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------- 讀 zip 裡的一個檔案（ods 是 zip） ----------
function unzipEntry(buf, name) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('不是 zip 檔');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const fname = buf.toString('utf8', p + 46, p + 46 + nlen);
    if (fname === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return method === 0 ? data : inflateRawSync(data);
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error(`zip 裡沒有 ${name}`);
}

// ---------- ods → 每個工作表的列（合併儲存格的值填到涵蓋的每一格） ----------
const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function cellText(xml) {
  const ps = [...xml.matchAll(/<text:p\b[^>]*>([\s\S]*?)<\/text:p>|<text:p\b[^>]*\/>/g)].map(m =>
    unesc((m[1] || '').replace(/<text:s\b[^>]*\/>/g, ' ').replace(/<text:line-break\/>/g, '\n').replace(/<[^>]+>/g, '')));
  return ps.join('\n').trim();
}
export function odsRows(buf) {
  const xml = unzipEntry(buf, 'content.xml').toString('utf8');
  const sheets = [];
  for (const tm of xml.matchAll(/<table:table [^>]*>([\s\S]*?)<\/table:table>/g)) {
    const spans = new Map(); // 欄 → [值, 剩幾列]
    const rows = [];
    for (const rm of tm[1].matchAll(/<table:table-row\b[^>]*?(?:\/>|>([\s\S]*?)<\/table:table-row>)/g)) {
      const cells = [];
      let col = 0;
      for (const cm of (rm[1] || '').matchAll(/<table:(covered-table-cell|table-cell)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:\1>)/g)) {
        const attrs = cm[2];
        const rep = +(attrs.match(/number-columns-repeated="(\d+)"/)?.[1] || 1);
        if (rep > 60) break;
        const txt = cellText(cm[3] || '');
        const rs = +(attrs.match(/number-rows-spanned="(\d+)"/)?.[1] || 1);
        for (let k = 0; k < rep; k++, col++) {
          if (cm[1] === 'covered-table-cell' && spans.has(col)) {
            const [v, left] = spans.get(col);
            cells.push(v);
            if (left <= 1) spans.delete(col); else spans.set(col, [v, left - 1]);
          } else {
            cells.push(cm[1] === 'covered-table-cell' ? '' : txt);
            if (rs > 1 && cm[1] === 'table-cell') spans.set(col, [txt, rs - 1]);
          }
        }
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      rows.push(cells);
    }
    sheets.push(rows);
  }
  return sheets;
}

// ---------- 名稱比對用的正規化 ----------
const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
export function normName(s) {
  return String(s || '')
    .replace(/^(\d+|累進|一般)-/, '')      // 「30-交通局大樓…」「累進-臺灣大道…」
    .replace(/-(汽車|機車)$/, '')
    .replace(/[（(]([A-Za-z])區?[）)]/g, '$1') // 「惠中(A區)」→「惠中A」
    .replace(/[（(][^）)]*[）)]/g, '')      // 其他括號內容
    .replace(/臺/g, '台')
    .replace(/^台中市/, '')
    .replace(/^[\u4e00-\u9fff]{1,2}區(?=.{2,})/, '') // 「豐原區社會住宅…」
    .replace(/停車場|停車區|汽車|附屬|附設|\s/g, '')
    .replace(/P(?=[A-Z0-9]*$)/, '')        // 「麗園PA」→「麗園A」、「葫蘆墩圳平面P8」→「葫蘆墩圳平面8」
    .replace(/停([一二三四五六七八九十])$/, (_, c) => '停' + CN_NUM[c]) // 「細停二」→「細停2」
    .replace(/-.*$/, '');
}
// 去掉結尾的分區代號（A、B、8…）與「平面」，用來判斷多個場是不是同一處的分區
export const baseName = n => n.replace(/[A-Z0-9]+$/, '').replace(/平面$/, '');
export const normDist = s => String(s || '').replace(/區$/, '').trim();

// ---------- 解析兩份收費表 ----------
function parseOutsourced(sheets) {
  const out = [];
  for (const rows of sheets) {
    // 找表頭列：含「停車場名稱」與「收費標準」，下一列是細項（汽車臨停…）
    const h = rows.findIndex(r => r.includes('停車場名稱') && r.some(c => c.includes('收費標準')));
    if (h < 0) continue;
    const sub = rows[h + 1] || [];
    const cName = rows[h].indexOf('停車場名稱'), cDist = rows[h].indexOf('行政區');
    const cCar = sub.indexOf('汽車臨停');
    if (cName < 0 || cCar < 0) continue;
    for (const r of rows.slice(h + 2)) {
      if (!r[cName]) continue;
      out.push({ name: r[cName], dist: normDist(r[cDist]), fee: (r[cCar] || '').replace(/\n/g, ' ').trim(), from: '委外一覽表' });
    }
  }
  return out;
}
function parseSelfOperated(sheets) {
  const byLot = new Map();
  for (const rows of sheets) {
    const h = rows.findIndex(r => r.includes('費率') && r.includes('行政區'));
    if (h < 0) continue;
    const hd = rows[h];
    const ci = k => hd.indexOf(k);
    const cDist = ci('行政區'), cDay = ci('收費日'), cTime = ci('收費時間'), cType = ci('收費車種'), cRate = ci('費率');
    let lastName = '', lastDist = '';
    for (const r of rows.slice(h + 1)) {
      // 場名欄位可能分兩格（形式、名稱），取「行政區」之後第一個像停車場名稱的格子
      const name = r.slice(cDist + 1, cDay).find(c => /停車|地下|立體|平面|場/.test(c) && c.length > 3) || lastName;
      const dist = normDist(r[cDist]) || lastDist;
      lastName = name; lastDist = dist;
      const type = r[cType] || '';
      if (!r[cRate] || /機車/.test(type) || /機車/.test(name)) continue;
      const seg = `${(r[cDay] || '').replace(/\n/g, '')} ${r[cTime] || ''} ${r[cRate].replace(/\n/g, '，')}`.trim();
      const key = normName(name) + '|' + dist;
      if (!byLot.has(key)) byLot.set(key, { name, dist, fee: seg, from: '公有自營收費表' });
      else byLot.get(key).fee += '；' + seg;
    }
  }
  return [...byLot.values()];
}

// 回傳 [{ name, dist, fee, from }]
export async function fetchOfficialFees(fetcher = (u) => fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(40000) })) {
  const page = (await getBuf(PAGE, fetcher)).toString('utf8');
  const links = [...page.matchAll(/<a [^>]*href="([^"]*FileHandler\.ashx\?[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map(m => ({ url: unesc(m[1]).startsWith('http') ? unesc(m[1]) : BASE + unesc(m[1]), label: m[2].replace(/<[^>]+>/g, '').replace(/\s/g, '') }));
  const find = re => links.find(l => re.test(l.label) && /ods/i.test(l.label))?.url;
  const uOut = find(/委外經營廠商/), uSelf = find(/公有自營路外/);
  if (!uOut && !uSelf) throw new Error('停車管理處頁面找不到收費表連結');
  const fees = [];
  if (uOut) fees.push(...parseOutsourced(odsRows(await getBuf(uOut, fetcher))));
  if (uSelf) fees.push(...parseSelfOperated(odsRows(await getBuf(uSelf, fetcher))));
  return fees.filter(f => f.fee);
}
