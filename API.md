# ChatApp API 仕様（apiVersion 1）

アプリ（クライアント）とサーバーの間の契約です。サーバーを変更するときは、この仕様を先に更新してください。

- ベースURL: `https://chatapp-api.<subdomain>.workers.dev`（環境ごとに変わる）
- 認証: `Authorization: Bearer <sessionToken>`（`/health` と `/v1/auth/login` 以外）
- 形式: JSON（UTF-8）。エラーは `{ "error": "<コード>", "error_description": "<説明>" }`
- 時刻: ミリ秒の Unix time

## 共通

| メソッド | パス | 認証 | 説明 |
|---|---|---|---|
| GET | `/health` | 不要 | 稼働確認。`{ ok, service, apiVersion }` |

## 認証・ユーザー

### POST `/v1/auth/login`
仙人アカウントのアクセストークンで、チャット用のセッションを発行します。
```json
// request
{ "senninAccessToken": "sat_..." }
// response 200
{ "sessionToken": "ses_...", "uid": "<sub>", "name": "...", "inviteCode": "ABCD2345" }
```

### GET `/v1/me`
```json
{ "uid": "<sub>", "name": "..." }
```

### PUT `/v1/devices`
FCMトークンを登録します。
```json
{ "fcmToken": "..." }
```

## チャット

### POST `/v1/chats`
相手の招待IDでチャットを作成します。既にあれば既存のものを返します。
```json
// request
{ "inviteCode": "ABCD2345" }
// response 201（新規）/ 200（既存）
{ "chatId": "<uuid>", "partnerUid": "...", "partnerName": "...", "created": true }
```

### POST `/v1/chats/{chatId}/events`
メッセージ・リアクション・削除・通話を送信します。`id` は端末で生成したUUIDで、再送しても二重登録されません。
```json
// text
{ "id": "<uuid>", "type": "text", "text": "こんにちは", "replyToId": null, "replyPreview": null }
// image（先に PUT で画像をアップロードしておく）
{ "id": "<uuid>", "type": "image" }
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

### PUT `/v1/chats/{chatId}/events/{eventId}/image`
JPEG のバイナリを送ります（`Content-Type: image/jpeg`、最大5MB）。送信者本人のみ。

### GET `/v1/chats/{chatId}/events/{eventId}/image`
JPEG のバイナリを返します。チャットのメンバーのみ。

## 同期

### GET `/v1/sync?after={seq}&limit={1..500}`
自分宛てのイベントを、`seq` より後のものだけ返します。
```json
{
  "events": [
    { "seq": 124, "id": "...", "chatId": "...", "senderId": "...", "senderName": "...",
      "type": "text", "text": "...", "replyToId": null, "replyPreview": null,
      "targetId": null, "emoji": null, "action": null, "hasImage": false, "createdAt": 1767000000000 }
  ],
  "cursor": 124,
  "hasMore": false
}
```
- クライアントは `cursor` を保存し、次回の `after` に使います。
- 自分が送ったイベントは `events` には含まれません（`cursor` は進みます）。

### POST `/v1/events/{eventId}/ack`
受け取ったことを通知します。受信者全員が ack すると、サーバーからイベントと画像を削除します。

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
| 未受信のイベント | 7日 |
| 受信済みのイベント | 全員が ack した時点で即削除 |
| セッション | 30日 |
| 投稿されなかった画像 | 24時間 |
| 使われていないFCMトークン | 60日 |
