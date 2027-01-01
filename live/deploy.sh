#!/bin/bash
# 在 Google Cloud Shell 執行：把即時車位查詢服務部署到台灣機房
#   第一次：git clone https://github.com/cchiouyu/parking && NEW=1 bash parking/live/deploy.sh
#   更新：  bash ~/parking/live/deploy.sh（會自動找到原本的專案）
set -e
# 先找出已經有 parking-live 的專案，避免裝到別的專案（帳號裡可能有好幾個）
has_service() {
  [ -n "$1" ] && gcloud run services describe parking-live --project "$1" --region asia-east1 \
    --format='value(metadata.name)' --quiet >/dev/null 2>&1
}
CURRENT=$(gcloud config get-value project 2>/dev/null || true)
if [ "$NEW" = "1" ]; then
  PROJECT=$CURRENT   # 第一次部署：裝在目前選定的專案
  if [ -z "$PROJECT" ]; then echo "請先選專案：gcloud config set project 專案ID"; exit 1; fi
else
  echo "== 尋找原本的服務在哪個專案"
  PROJECT=""
  LIST=$(gcloud projects list --format='value(projectId)') || { echo "讀不到專案清單，可能還沒登入。請先執行 gcloud auth login"; exit 1; }
  for P in $CURRENT $LIST; do
    if has_service "$P"; then PROJECT=$P; break; fi
  done
  if [ -z "$PROJECT" ]; then
    echo "找不到已經部署的 parking-live，先停下來，沒有變更任何東西。請截圖給 Claude。"
    echo "找過的專案："; echo "$LIST"
    exit 1
  fi
fi
gcloud config set project "$PROJECT" 2>/dev/null
echo "== 專案：$PROJECT"

echo "== 啟用需要的服務（第一次約 1 分鐘）"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

echo "== 給建置用的服務帳號權限（新專案預設可能沒有）"
NUM=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
SA="$NUM-compute@developer.gserviceaccount.com"
for ROLE in roles/run.builder roles/logging.logWriter roles/artifactregistry.writer roles/storage.objectViewer; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$ROLE" --condition=None --quiet >/dev/null \
    && echo "  OK $ROLE" || echo "  （$ROLE 設定失敗，繼續）"
done

# 已經部署過就沿用原本的 TDX 金鑰
read_env() {
  gcloud run services describe parking-live --region asia-east1 --format=json 2>/dev/null | python3 -c "
import json,sys
try:
  for e in json.load(sys.stdin)['spec']['template']['spec']['containers'][0].get('env',[]):
    if e['name']=='$1': print(e['value'])
except Exception: pass"
}
# 可以在指令前直接帶金鑰（手機上不用中途切換 App 複製）：
#   TDX_ID=金鑰ID TDX_SECRET=金鑰密碼 bash parking/live/deploy.sh
if [ -n "$TDX_ID" ] && [ -n "$TDX_SECRET" ]; then
  echo "== 使用指令帶入的 TDX 金鑰"
  GIVEN=1
else
  TDX_ID=$(read_env TDX_CLIENT_ID); TDX_SECRET=$(read_env TDX_CLIENT_SECRET)
fi
if [ -z "$GIVEN" ] && [ -n "$TDX_ID" ] && [ -n "$TDX_SECRET" ]; then
  echo
  echo "已經有 TDX 金鑰（Client Id 開頭：${TDX_ID:0:6}…）"
  read -r -p "要重新輸入 TDX 金鑰嗎？輸入 y 後按 Enter 重新輸入，直接按 Enter 沿用：" ANS
  if [ "$ANS" = "y" ] || [ "$ANS" = "Y" ]; then TDX_ID=""; TDX_SECRET=""; fi
fi
if [ -z "$TDX_ID" ] || [ -z "$TDX_SECRET" ]; then
  echo
  echo "請貼上 TDX 金鑰（和存在 GitHub 的 TDX_CLIENT_ID／TDX_CLIENT_SECRET 相同；輸入時不會顯示）"
  read -r -p "TDX Client Id: " TDX_ID
  read -r -s -p "TDX Client Secret: " TDX_SECRET; echo
fi
# 去掉貼上時多出的空白、換行、引號
TDX_ID=$(printf '%s' "$TDX_ID" | tr -d '[:space:]"'"'")
TDX_SECRET=$(printf '%s' "$TDX_SECRET" | tr -d '[:space:]"'"'")

echo "== 先確認 TDX 金鑰正確"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data-urlencode grant_type=client_credentials --data-urlencode "client_id=$TDX_ID" --data-urlencode "client_secret=$TDX_SECRET")
if [ "$CODE" != "200" ]; then
  echo "TDX 金鑰不正確（HTTP $CODE）。請到 TDX 會員中心 → API 金鑰 確認 Client Id、Client Secret，再執行一次並選擇重新輸入。"
  exit 1
fi
echo "  TDX 金鑰正確"


echo "== 部署到台灣機房 asia-east1（約 2～3 分鐘）"
cd "$(dirname "$0")"
gcloud run deploy parking-live --source . --region asia-east1 \
  --allow-unauthenticated --max-instances 1 --memory 256Mi --cpu 1 \
  --set-env-vars "TDX_CLIENT_ID=$TDX_ID,TDX_CLIENT_SECRET=$TDX_SECRET,ALLOW_ORIGINS=https://cchiouyu.github.io" --quiet || {
  echo; echo "== 部署失敗，以下是建置紀錄最後幾行（請截圖給 Claude）"
  BID=$(gcloud builds list --region asia-east1 --limit 1 --format='value(id)')
  gcloud builds log "$BID" --region asia-east1 2>&1 | tail -25
  exit 1
}
URL=$(gcloud run services describe parking-live --region asia-east1 --format='value(status.url)')

echo "== 測試"
curl -s "$URL/health"; echo
curl -s -H 'Origin: https://cchiouyu.github.io' "$URL/avail?id=01P0C0001E"; echo
echo
echo "=============================================="
echo "完成！如果 GitHub 已經存過 LIVE_URL 就不用再改。第一次部署請把下面的網址存到 GitHub："
echo "github.com/cchiouyu/parking → Settings → Secrets and variables → Actions → New repository secret"
echo
echo "名稱 LIVE_URL"
echo "值   $URL"
echo "=============================================="
