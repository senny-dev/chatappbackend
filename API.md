# ChatApp API 仕様（apiVersion 2）

アプリとサーバーの間の契約です。サーバーを変えるときは、先にこの仕様を更新してください。

- ベースURL: `https://chatapp-api.<subdomain>.workers.dev`（環境ごとに変わる）
- 認証: `Authorization: Bearer <sessionToken>`（`/health` と `/v1/auth/login` 以外）
- 形式: JSON（UTF-8）。エラーは `{ "error": "<コード>", "error_description": "<説明>" }`
- 時刻: ミリ秒の Unix time
- 画像: **base64 文字列で送受信し、D1 に保存**（R2 は使わない）

## 画像の仕様

| 種類 | 形式 | 上限（base64の文字数） | 端末側の目安 |
|---|---|---|---|
| チャット画像 | `image/webp` または `image/jpeg` | 200,000（約150KB） | 長辺1024px、約110KB以下に圧縮 |
| アイコン | `image/webp` または `image/jpeg` | 40,000（約30KB） | 長辺256px、約28KB以下に圧縮 |

- 形式: `{ "mime": "image/webp", "data": "<base64>" }`（`data` に `data:` 接頭辞は付けない）
- 上限を超えると `400 invalid_image`。
- 画像は送信イベントと同じトランザクションで保存するため、イベントだけ残って画像がないことはありません。

## 共通

| メソッド | パス | 認証 | 説明 |
|---|---|---|---|
| GET | `/health` | 不要 | `{ ok, service, apiVersion }` |

## 認証・ユーザー

### POST `/v1/auth/login`
```json
// request
{ "senninAccessToken": "sat_..." }
// response 200
{ "sessionToken": "ses_...", "uid": "<sub>", "name": "...", "inviteCode": "ABCD2345" }
```

### GET `/v1/me`
```json
{ "uid": "<sub>", "name": "...", "avatarUpdatedAt": 1767000000000 }
```

### PUT `/v1/me/avatar`
```json
// request
{ "mime": "image/webp", "data": "<base64>" }
// response 200
{ "ok": true, "updatedAt": 1767000000000 }
```

### GET `/v1/users/{uid}/avatar`
```json
{ "mime": "image/webp", "data": "<base64>", "updatedAt": 1767000000000 }
```
アイコン未設定なら `404`。

### PUT `/v1/devices`
```json
{ "fcmToken": "..." }
```

## チャット

### POST `/v1/chats`
相手の招待IDでチャットを作成します。既にあれば既存のものを返します（`created: false`）。
```json
// request
{ "inviteCode": "ABCD2345" }
// response 201（新規）/ 200（既存）
{ "chatId": "<uuid>", "partnerUid": "...", "partnerName": "...", "partnerAvatarAt": 1767000000000, "created": true }
```
`partnerAvatarAt` が端末に保存済みの値と違えば、`/v1/users/{partnerUid}/avatar` で取り直してください。

### POST `/v1/chats/{chatId}/events`
メッセージ・画像・リアクション・削除・通話を送信します。`id` は端末で生成したUUIDで、再送しても二重登録されません。
```json
// text
{ "id": "<uuid>", "type": "text", "text": "こんにちは", "replyToId": null, "replyPreview": null }
// image
{ "id": "<uuid>", "type": "image", "image": { "mime": "image/webp", "data": "<base64>" } }
// reaction
{ "id": "<uuid>", "type": "reaction", "targetId": "<messageId>", "emoji": "👍", "action": "add" }
// delete（自分のメッセージのみ）
{ "id": "<uuid>", "type": "delete", "targetId": "<messageId>" }
// call
{ "id": "<uuid>", "type": "call", "text": "c_<uuid>" }
// response
{ "ok": true, "seq": 123 }
```
- `type` は `text` `image` `call` `reaction` `delete` のいずれか。
- 同じ `id` を再送すると `{ "ok": true, "seq": ..., "replayed": true }` が返ります。

### GET `/v1/chats/{chatId}/events/{eventId}/image`
チャット画像を返します。メンバーのみ。
```json
{ "mime": "image/webp", "data": "<base64>" }
```

## 同期

### GET `/v1/sync?after={seq}&limit={1..500}`
自分宛てのイベントを、`seq` より後のものだけ返します。
```json
{
  "events": [
    { "seq": 124, "id": "...", "chatId": "...", "senderId": "...", "senderName": "...",
      "senderAvatarAt": 1767000000000,
      "type": "image", "text": null, "replyToId": null, "replyPreview": null,
      "targetId": null, "emoji": null, "action": null, "hasImage": true, "createdAt": 1767000000000 }
  ],
  "cursor": 124,
  "hasMore": false
}
```
- クライアントは `cursor` を保存し、次回の `after` に使います。
- 自分が送ったイベントは `events` には含まれません（`cursor` は進みます）。
- `senderAvatarAt` は送信者のアイコンの更新時刻です。端末の値と違えば、アイコンを取り直してください。

### POST `/v1/events/{eventId}/ack`
受け取ったことを通知します。受信者全員が ack すると、イベントと画像をサーバーから削除します。

### GET `/v1/ws`（WebSocket）
接続中に新着があると、テキスト `sync` を送ります。受け取ったら `/v1/sync` を呼んでください。

## 通話

### GET `/v1/agora/token?channel={name}`
```json
{ "token": "..." }
```

## 保持期間

| データ | 期間 |
|---|---|
| 未受信のイベントと画像 | 7日 |
| 受信済みのイベントと画像 | 全員が ack した時点で即削除 |
| セッション | 30日 |
| 使われていないFCMトークン | 60日 |
| アイコン | 本人が変更・削除するまで |

## プロフィール（追加分）

### PATCH `/v1/me`
名前を変更します（1〜20文字）。
```json
// request
{ "name": "新しい名前" }
// response 200
{ "ok": true, "name": "新しい名前" }
```

### GET `/v1/users/{uid}`
友達の名前とアイコンの更新時刻を取得します。
```json
{ "uid": "...", "name": "...", "avatarUpdatedAt": 1767000000000 }
```
DB の変更はありません（migration の追加は不要）。

## v4：暗号化とセキュリティ

### PUT `/v1/me/key`
端末の公開鍵（X25519、32バイトを base64）を登録します。秘密鍵は送りません。
```json
{ "publicKey": "<44文字の base64>" }
```

### 本文の扱い
- `text` フィールドは、端末で暗号化した文字列（`e1:` で始まる）です。サーバーは中身を読めません。
- 本文が8000文字を超えると `400 too_large` で拒否します（切り詰めはしません）。
- 通知の本文は汎用文（「新しいメッセージ」）です。平文は含みません。

### 画像
- `image.data` は、端末で暗号化したバイト列を base64 にしたものです。`mime` は元の画像の形式です。

### 消えるメッセージ
- サーバーは消えるメッセージの設定も期限も持ちません。
- 時間の設定は、暗号化した制御メッセージ（`{"k":"ctrl","disappear":秒}`）で相手に送り、受け取った端末がローカルに保存します。
- メッセージの削除は、各端末のローカルで行います。

### レスポンスのヘッダー
すべての応答に `cache-control: no-store`、`x-content-type-options: nosniff`、`x-frame-options: DENY`、`strict-transport-security`、`referrer-policy: no-referrer` を付けます。

### 注意
- v4 では、暗号化していない古いクライアントの本文は復号できません。アプリとサーバーを同時に更新してください。
- DB の変更：`migrations/0003_e2ee.sql`（`users.public_key` の追加）。デプロイ前に `npm run db:migrate` を実行します。
