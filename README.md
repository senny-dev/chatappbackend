# chatapp-server

ChatApp のバックエンド（Cloudflare Workers）です。Android アプリとは別のプロジェクトとして管理します。

- API の仕様: [API.md](API.md)（アプリとの契約。変更時はここを先に更新）
- データベース: D1（`migrations/`）
- 画像・アイコン・音声: Turso（base64 で保存。D1 はメタ情報のみ。R2 は使わない）
- リアルタイム通知: Durable Objects（WebSocket）
- 通知: FCM（HTTP v1 をサービスアカウントで直接呼び出し）
- 仕様（API.md）は apiVersion 8

## Turso と通知の設定（まとめて登録する）

```bash
npm install
npx wrangler login
npm run setup      # 値を聞かれる → 接続できることを確かめてから secret に登録
npm run db:migrate
npm run deploy
```

用意するもの：

1. Turso のデータベース URL と、そのデータベースのトークン（[Turso](https://turso.tech/) の管理画面で作れます）
2. Firebase コンソール → プロジェクトの設定 → サービス アカウント → 「新しい秘密鍵の生成」でダウンロードした `.json`

最後に `https://<Worker の URL>/health?check=all` を開き、`"ok": true` を確かめます。
秘密の値は、ダッシュボードの「テキスト」変数ではなく **secret** に入れてください（テキスト変数は、次の deploy で消えます）。

## 画像・音声が送れないとき（Turso の設定）

ブラウザで `https://<Worker の URL>/health?check=media` を開くと、原因が分かります。

| `turso` / `d1` の値 | 直し方 |
|---|---|
| `not_configured` | 下の2つの secret を登録する |
| `bad_url` / `unreachable` / `http` | `TURSO_URL` を入れ直す |
| `auth` | `TURSO_AUTH_TOKEN` を作り直して入れ直す |
| `d1: migration_required` | `npm run db:migrate` |

Turso の値は、[Turso](https://turso.tech/) の CLI で作れます（ダッシュボードでも同じ値を確認できます）。

```bash
turso auth login
turso db create chatapp-media              # 作成済みなら不要
turso db show chatapp-media --url          # → TURSO_URL
turso db tokens create chatapp-media       # → TURSO_AUTH_TOKEN
npx wrangler secret put TURSO_URL          # 値を聞かれたら貼り付ける（引用符は付けない）
npx wrangler secret put TURSO_AUTH_TOKEN
npm run deploy
```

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
npm run db:migrate                         # 本番DBにテーブルを作成（0001〜0006 を適用）

npx wrangler secret put FCM_SERVICE_ACCOUNT   # Firebase のサービスアカウント JSON
npx wrangler secret put AGORA_APP_CERT
npx wrangler secret put TURSO_URL             # 例: libsql://chatapp-media-yourorg.turso.io
npx wrangler secret put TURSO_AUTH_TOKEN      # Turso のデータベース用トークン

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

### v6（0005）で変えたもの

- 画像・アイコン・音声の本体を Turso に保存（テーブルはサーバーが初回に自動作成）
- 上限を拡大（チャット画像 約1MB、アイコン 約300KB、音声 約1.1MB）
- 音声メッセージ（`type: image` で `audio/*`）
- 既読（`POST /read`）が 500 になっていた不具合を修正
- 移行：既存の D1 の画像・アイコンは読み出しを残してあるので、データの移し替えは不要。期限切れ（最大7日）で自然に消える

### v5（0004）で追加したもの

- フレンド申請（`friend_requests`）。既存の1対1チャットの相手は、移行で承認済みの友達として取り込む
- グループ（`chats.kind` / `chats.name`）と既読（`chat_members.read_seq`）
- 既存のクライアント（v4 以前）は `POST /v1/chats` を使うため、v5 では動かない。アプリとサーバーは同時に更新してください

## ローカル開発用の秘密情報

`.dev.vars.example` をコピーして `.dev.vars` を作り、値を入れます。`.dev.vars` は Git に入れないでください（`.gitignore` に入っています）。

### v7（0006）で変えたもの

- グループのアイコン（Turso の `group_avatars`）。作成時に設定でき、`PUT /v1/chats/{chatId}/avatar` で変更できる
- グループの名前の変更（`PATCH /v1/chats/{chatId}`）。変わると、メンバー全員に `sync` が届く
- 通知のテスト（`POST /v1/me/test-push`）。FCM の応答（成功・未登録・エラー）を返す。`sendFcm` は応答を `{ status, httpStatus, detail }` で返す
- 移行：`npm run db:migrate` で 0006 を適用する。既存のグループは、アイコン未設定（時刻 0）として扱われる

by sennin
