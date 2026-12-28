# chatapp-server

ChatApp のバックエンド（Cloudflare Workers）です。Android アプリとは別のプロジェクトとして管理します。

- API の仕様: [API.md](API.md)（アプリとの契約。変更時はここを先に更新）
- データベース: D1（`migrations/`）
- 画像・アイコン: D1（base64 で保存。R2 は使わない）
- リアルタイム通知: Durable Objects（WebSocket）
- 通知: FCM（HTTP v1 をサービスアカウントで直接呼び出し）
- 仕様（API.md）は apiVersion 5

## 環境

| 環境 | Worker 名 | 用途 |
|---|---|---|
| 開発 | `wrangler dev`（ローカル） | 手元での確認 |
| 本番 | `chatappbackend` | アプリが接続する先（Android の `CHAT_API_BASE` と一致） |

環境を増やす場合は、`wrangler.jsonc` に `env.staging` を追加し、D1 も別に作ってください。

## 初回セットアップ

```bash
npm install

npx wrangler d1 create chatapp-db          # 出力された database_id を wrangler.jsonc に貼る
npm run db:migrate                         # 本番DBにテーブルを作成（0001〜0004 を適用）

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

`migrations/0005_xxx.sql` のように番号を増やして追加し、`npm run db:migrate` を実行します。既に適用済みのファイルは書き換えないでください。

### v5（0004）で追加したもの

- フレンド申請（`friend_requests`）。既存の1対1チャットの相手は、移行で承認済みの友達として取り込む
- グループ（`chats.kind` / `chats.name`）と既読（`chat_members.read_seq`）
- 既存のクライアント（v4 以前）は `POST /v1/chats` を使うため、v5 では動かない。アプリとサーバーは同時に更新してください

## ローカル開発用の秘密情報

`.dev.vars.example` をコピーして `.dev.vars` を作り、値を入れます。`.dev.vars` は Git に入れないでください（`.gitignore` に入っています）。

by sennin
