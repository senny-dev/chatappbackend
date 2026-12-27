# chatapp-server

ChatApp のバックエンド（Cloudflare Workers）です。Android アプリとは別のプロジェクトとして管理します。

- API の仕様: [API.md](API.md)（アプリとの契約。変更時はここを先に更新）
- データベース: D1（`migrations/`）
- 画像: R2
- リアルタイム通知: Durable Objects（WebSocket）
- 通知: FCM（HTTP v1 をサービスアカウントで直接呼び出し）

## 環境

| 環境 | Worker 名 | 用途 |
|---|---|---|
| 開発 | `wrangler dev`（ローカル） | 手元での確認 |
| 本番 | `chatapp-api` | アプリが接続する先 |

環境を増やす場合は、`wrangler.jsonc` に `env.staging` を追加し、D1・R2 も別に作ってください。

## 初回セットアップ

```bash
npm install

npx wrangler d1 create chatapp-db          # 出力された database_id を wrangler.jsonc に貼る
npx wrangler r2 bucket create chatapp-images
npm run db:migrate                         # 本番DBにテーブルを作成

npx wrangler secret put FCM_SERVICE_ACCOUNT   # Firebase のサービスアカウント JSON
npx wrangler secret put AGORA_APP_CERT

npx wrangler deploy
```

`wrangler.jsonc` の `FCM_PROJECT_ID` と `AGORA_APP_ID` も自分の値に変えてください。

## 日々の作業

```bash
npm run dev                  # ローカル起動（.dev.vars が必要）
npm run db:migrate:local     # ローカルDBにマイグレーション
npm run deploy               # 本番デプロイ
API_BASE=https://... npm run test:smoke   # デプロイ後の簡易確認
```

## マイグレーションの追加

`migrations/0002_xxx.sql` のように番号を増やして追加し、`npm run db:migrate` を実行します。既に適用済みのファイルは書き換えないでください。

## ローカル開発用の秘密情報

`.dev.vars.example` をコピーして `.dev.vars` を作り、値を入れます。`.dev.vars` は Git に入れないでください（`.gitignore` に入っています）。
