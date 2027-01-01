# 公有停車場

一鍵找到附近的公有停車場（台中、臺北、臺南、宜蘭）：剩餘車位、收費、身障優惠，一鍵導航。

個人使用的網頁 App（PWA），手機優先，可加入 iPhone 主畫面。

- 用手機定位，或輸入目的地，列出附近的**公有停車場（含公有委外經營）**，依開車或步行的路線距離排序
- 顯示名稱、距離、剩餘車位、收費，一鍵開導航王／Google 地圖／Apple 地圖導航
- 每個停車場標示身障優惠（以下是台中；其他縣市見頁面上方說明）：
  - 貼身心障礙者專用停車位識別證：公有路邊、路外停車場**每日前 4 小時免費**
  - 掛身障專用車牌：多數**全天免費**；累進費率路段／停車場為**每日 4 小時**
  - 公有委外經營的也適用；純民營停車場不列入
- 頁面底部顯示版本號（`app.js` 的 `APP_VERSION`，與 `version.json` 同步；有新版會提示更新）

## 資料

瀏覽器不直接讀政府網站（CORS、且市府主機擋國外連線），由 GitHub Actions（`.github/workflows/update.yml`，白天約每小時）執行 `scripts/fetch.mjs`，整理成 `data/parking.json` 後連同網頁一起發布到 GitHub Pages。資料來源是交通部 TDX 停車場 API（secrets `TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`，到 https://tdx.transportdata.tw 免費申請）。

收費：TDX 的收費說明常沒跟著調漲更新，所以另外讀臺中市停車管理處「停車相關資訊」頁的兩份收費表（委外經營廠商一覽表、公有自營路外場，`scripts/fees.mjs`），依行政區＋場名對到停車場。抓不到時用 repo 裡的快照 `data/official-fees.json`（每月 1、15 日由 `.github/workflows/monthly.yml` 更新）。優先順序：`data/overrides.json` 的手動更正 ＞ 停車管理處收費表 ＞ TDX。全部失敗時沿用線上上一版資料。金鑰只放在 GitHub secrets，不寫在程式碼裡。

公有／委外／民營的判斷：TDX 經營型態欄位與名稱關鍵字；判斷錯的可以在 `data/overrides.json` 手動修正；TDX 收費說明過時的，也可以在同一個檔案的 `fees` 填現場實際收費。民營停車場也會輸出，網頁每次打開都預設隱藏，按「列出民營停車場」才顯示（不套用公有停車場的身障優惠）。

「導航王」按鈕：叫出 iPhone 分享選單（帶 Apple 地圖格式的位置連結），選導航王即可。

另一個資料集 83600「臺中市身障車位」是路邊身障停車格位置（CSV），第一版尚未使用。

目的地搜尋：用 Google 地點搜尋（Places API (New) Text Search，偏重台中範圍）；沒有金鑰或失敗時改用 OpenStreetMap Nominatim；另外比對停車場名稱。
距離：用 Google Routes API（Compute Route Matrix）算直線最近一批停車場的路線距離與時間並依此排序；同一起點算過就記住。沒有金鑰或失敗時用直線距離。
- 用「目前位置」：算從你這裡**開車**到停車場（不考慮即時路況）。
- 搜尋目的地：算從停車場**走路**到目的地並依此排序；有你的位置時，另外小字顯示從你這裡**開車**到停車場多遠。

一次列 10 個停車場，按「再顯示 10 個」展開，展開時只多算新出現的那幾個。

Google 金鑰放在 GitHub secret `GOOGLE_MAPS_KEY`，發布時由 Actions 寫進網站的 `config.js`（repo 裡的 `config.js` 是空的）。金鑰在網頁上看得到，所以要在 Google Cloud 限制：
- 應用程式限制：網站，只允許 `https://cchiouyu.github.io/*`
- API 限制：只允許 Places API (New)、Routes API

## 即時更新車位

列表上的剩餘車位約 1～2 小時更新一次，不一定是最新的。每張卡片的「更新車位」按鈕會即時查詢：

- `live/`：小服務，部署在 Google Cloud Run 台灣機房（asia-east1，服務名稱 `parking-live`），持有 TDX 金鑰，向 TDX 查各縣市剩餘車位（整份快取 3 分鐘，所有人共用），只回應 `https://cchiouyu.github.io` 的網頁，每天最多查 60 次（`DAILY_MAX`）；超過或失敗時網頁改用網站上的資料
- 部署：在 Google Cloud Shell 執行 `git clone https://github.com/cchiouyu/parking && NEW=1 bash parking/live/deploy.sh`（先選好專案），依提示貼上 TDX 金鑰，最後把印出的網址存成 GitHub secret `LIVE_URL`
- 沒設定 `LIVE_URL` 時網頁不顯示這個按鈕

## 檔案

- `index.html`、`app.js`、`style.css`：網頁
- `config.js`：Google 金鑰、即時車位服務網址（發布時寫入）
- `live/`：即時車位查詢服務（Cloud Run）
- `scripts/fetch.mjs`：抓資料、整理格式
- `data/overrides.json`：手動指定停車場類別
- `.github/workflows/update.yml`：排程抓資料＋發布 Pages
- `.github/workflows/monthly.yml`：每月更新收費表快照並提交。GitHub 會停用 60 天沒有提交的公開程式庫的排程，這個流程讓它保持啟用
- `scripts/probe.mjs`、`.github/workflows/probe.yml`：手動檢查 TDX 資料用（會用到 TDX 點數）

身障優惠以現場公告與臺中市政府最新規定為準。

## 其他縣市：臺北市、臺南市（2.0.0 起）、宜蘭縣（1.9.0 起）

臺北、臺南做法和宜蘭相同（`EXTRA_CITIES`），收費用 TDX 的收費說明；身障規定寫在頁面上方說明。

### 宜蘭縣

- 資料：交通部 TDX `City/YilanCounty`（停車場＋剩餘車位），在 `scripts/fetch.mjs` 的 `EXTRA_CITIES` 設定；每筆有 `city` 欄位（`taichung`／`yilan`）。
- TDX 停車場名單缺、但有即時車位的停車場：座標用 Google 地點搜尋找到、人工確認後寫在 `data/extra-lots.json`。
- 公有／民營：看 TDX 的 OperationType；公營但名稱是業者（TIMES、嘟嘟房、○○有限公司…）的當作公有委外。可在 `data/overrides.json` 的 `YilanCounty: { private, outsourced, public, exclude }` 手動修正。
- 收費：TDX 全部是「未知」，顯示「依現場公告」。
- 身障優惠：宜蘭公有路外停車場的優惠由各場自訂，所以標「♿ 優惠依現場」；路邊規定寫在頁面上方的說明。
- 即時「更新車位」：代碼格式 `tdx:YilanCounty:<ID>`（改了 `live/` 要重新執行 `bash live/deploy.sh` 才會生效，會自動找到原本的專案）。
- 檢查其他縣市資料：Actions → probe-cities → Run workflow（填 TDX 縣市代碼，例如 `Taipei Tainan`）。

## 車位數字的可信度處理

- 每個停車場都帶著 TDX 的採集時間（`t`，秒）。超過 2 小時標出回報時間；超過 12 小時不當即時資料，顯示「無即時資料（停在 7/27）」。
- 剩餘比總車位多超過約 5%：顯示「資料異常」。
- TDX 擋連線（429）時隔 30 秒再試一次；仍抓不到就沿用上次的車位數與當時的採集時間。所有縣市都失敗才整份維持舊檔。
- 只收月租、機車專用的停車場不列出。

## TDX 點數（免費會員每月 3 點）

- 換算：1,500 次＝1 點，加上傳輸量 150MB＝1 點（壓縮後）。用到 105% 會停用到月底；每分鐘最多 5 次請求。
- 剩餘車位：台中、宜蘭約每小時，臺北、臺南約每 2 小時，半夜 0～8 點不自動更新（「更新車位」照樣可用）。停車場名單與收費每天抓一次（`scripts/fetch.mjs` 的 `EVERY_H`、`LIST_H`）。
- 估計每天約 50 次請求，每月約 1.3 點。網頁上的「更新車位」由 Cloud Run 查詢，3 分鐘內共用，每天最多 60 次。
