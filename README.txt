FTA v5 Full Razor — Cloudflare Pages Ready

Mục tiêu:
- Upload lên GitHub.
- Cloudflare Pages tự deploy thành website.
- index.html chạy frontend.
- functions/[[path]].js chạy toàn bộ API /api/* cùng domain.
- Truy cập đa thiết bị bằng 1 URL duy nhất.

Cấu trúc:
index.html
functions/[[path]].js
package.json
wrangler.toml

Deploy Cloudflare Pages qua GitHub:
1. Tạo repo GitHub mới, ví dụ: fta-v5-full-razor.
2. Upload toàn bộ file/folder trong thư mục này lên repo.
3. Vào Cloudflare Dashboard → Workers & Pages → Create application → Pages.
4. Chọn Connect to Git.
5. Chọn repo fta-v5-full-razor.
6. Build settings:
   Framework preset: None
   Build command: để trống
   Build output directory: /
7. Deploy.
8. Mở link Pages được cấp, ví dụ:
   https://fta-v5-full-razor.pages.dev
9. Trong app, ô Worker Base URL / API Base URL có thể để trống.
10. Bấm Check API.
11. Bấm Load Universe.
12. Bấm Engine v5 Signal.
13. Bấm Recheck 1m Real.

Test API sau deploy:
https://<your-pages-domain>/api/health
https://<your-pages-domain>/api/market/safe-universe?limit=20
https://<your-pages-domain>/api/engine/analyze?symbol=BTCUSDT

Local test:
npm install
npm run dev
Mở link Wrangler Pages dev, thường là http://localhost:8788

Cloud Sync KV optional:
1. npx wrangler kv namespace create FTA_V5_SYNC
2. Copy id vào wrangler.toml
3. Deploy lại bằng Cloudflare Pages hoặc npx wrangler pages deploy .
