# lynk API 仕様（apiVersion 8）

アプリとサーバーの間の契約です。サーバーを変えるときは、先にこの仕様を更新してください。

- ベースURL: `https://chatappbackend.<subdomain>.workers.dev`（本番。Android の `CHAT_API_BASE` と一致させる）
- 認証: `Authorization: Bearer <sessionToken>`（`/health` と `/v1/auth/login` 以外）
- 形式: JSON（UTF-8）。エラーは `{ "error": "<コード>", "error_description": "<説明>" }`
- 時刻: ミリ秒の Unix time
- 画像・音声: base64 文字列で送受信し、本体は **Turso** に保存（D1 にはメタ情報だけ。R2 は使わない）
- 暗号化: 本文・画像は端末で暗号化して送る。サーバーは中身を読めない（後述）

## 画像・音声の仕様

| 種類 | 形式 | 上限（base64の文字数） | 端末側の目安 |
|---|---|---|---|
| チャット画像 | `image/webp` `image/jpeg` | 1,400,000（約1MB） | 長辺1280px、約600KB以下に圧縮 |
| アイコン | `image/webp` `image/jpeg` | 400,000（約300KB） | 長辺512px、約200KB以下に圧縮 |
| 音声 | `audio/mp4`（AAC）`audio/ogg`（Opus）`audio/webm` | 1,500,000（約1.1MB） | AAC 96kbps・最長90秒程度 |

- 形式: `{ "mime": "image/webp", "data": "<base64>" }`（`data` に `data:` 接頭辞は付けない）
- 上限を超えると `400 invalid_image`。対応していない形式も `400 invalid_image`。
- 画像・音声の本体は Turso（`chat_media` / `avatars` テーブル）に保存する。サーバーは初回アクセス時にテーブルを作る。
- 本体の保存は、イベントを作る前に行う。Turso への保存が失敗したらイベントは作られないので、端末は同じ `id` で再送すればよい。
- 音声メッセージは `type: "image"` のまま送り、`image.mime` が `audio/` で始まるものを音声として扱う（端末は `mime` で判別する）。

## 共通

| メソッド | パス | 認証 | 説明 |
|---|---|---|---|
| GET | `/health` | 不要 | `{ ok, service, apiVersion }` |
| GET | `/health?check=all` | 不要 | 上に加えて `fcm`（通知の鍵）と `agora`（通話の証明書の形式）も確かめる |
| GET | `/health?check=media` | 不要 | `{ ok, apiVersion, d1, turso, message? }`（保存先の診断。問題があれば 503） |

### 保存先の診断と、設定の不備（v8）

- `turso` は `ok` / `not_configured` / `bad_url` / `unreachable` / `auth` / `http` / `sql`。`d1` は `ok` / `migration_required`。
- Turso が使えないとき、画像・音声・アイコンの API は `503`（`error` は `turso_<種類>`）を返し、`error_description` に直し方を書く。
- D1 の表や列が足りないときは `503 migration_required`。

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

### PATCH `/v1/me`
名前を変更（1〜20文字）。
```json
// request
{ "name": "新しい名前" }
// response 200
{ "ok": true, "name": "新しい名前" }
```

### PUT `/v1/me/avatar`
アイコンを設定する。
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

### GET `/v1/users/{uid}`
相手の名前・アイコン更新時刻・公開鍵。
```json
{ "uid": "...", "name": "...", "avatarUpdatedAt": 1767000000000, "publicKey": "<44文字の base64>" }
```

### PUT `/v1/me/key`
端末の公開鍵（X25519、32バイトを base64）を登録する。秘密鍵は送らない。
```json
{ "publicKey": "<44文字の base64>" }
```

### PUT `/v1/devices`
```json
{ "fcmToken": "..." }
```

## フレンド申請（v5）

招待IDで「申請」し、相手が承認すると友達になります。承認の時点で1対1チャットが作られます。
申請・承認は、相手の端末に WebSocket の `friends` で即座に知らされます。

### GET `/v1/friends`
```json
{
  "friends":  [ { "uid": "...", "name": "...", "avatarAt": 1767000000000, "chatId": "<uuid>" } ],
  "incoming": [ { "id": "<requestId>", "uid": "...", "name": "...", "avatarAt": 0, "createdAt": 1767000000000 } ],
  "outgoing": [ { "id": "<requestId>", "uid": "...", "name": "...", "avatarAt": 0, "createdAt": 1767000000000 } ]
}
```
- `friends`: 承認済みの友達。`chatId` は1対1チャットのID（無ければ `null`）。
- `incoming`: 相手から届いている、未承認の申請。
- `outgoing`: 自分が送った、未承認の申請。

### POST `/v1/friends/requests`
```json
// request
{ "inviteCode": "ABCD2345" }
// response
// 201 … 申請を送った（新規）     { "status": "pending", "id": "<requestId>" }
// 200 … 既に申請中               { "status": "pending", "id": "<requestId>" }
// 200 … 友達になった（既に友達、または相手の申請をその場で承認）
//                                { "status": "friends", "chatId": "<uuid>" }
```
- 相手が自分に申請済みなら、そのまま友達になる。
- 以前「拒否」された相手にも、もう一度申請できる。
- 相手には `friends` の通知と、FCM（`type: friend_request`）が届く。

### POST `/v1/friends/requests/{requestId}/accept`
届いた申請を承認する。承認者の端末と申請者の端末に、1対1チャットの招待（`invite`）が届く。
```json
{ "ok": true, "chatId": "<uuid>" }
```

### POST `/v1/friends/requests/{requestId}/decline`
届いた申請を拒否する。相手には知らせない。
```json
{ "ok": true }
```

### DELETE `/v1/friends/requests/{requestId}`
自分が送った申請を取り消す。
```json
{ "ok": true }
```

## チャット

### GET `/v1/chats`
自分が参加しているチャットの一覧。端末はこれを正として、チャットとメンバーの情報を同期する。
```json
{
  "chats": [
    {
      "chatId": "<uuid>",
      "kind": "dm",
      "name": null,
      "members": [
        { "uid": "...", "name": "...", "avatarUpdatedAt": 1767000000000, "readSeq": 124 }
      ]
    }
  ]
}
```
- `kind` は `dm`（1対1）または `group`（グループ）。グループは `name` にグループ名が入る。
- `readSeq` は、そのメンバーが既読にした最後のイベントの `seq`。

### POST `/v1/groups`（グループを作る）
メンバーは友達だけ。作成者を含めて最大30人。アイコン（任意）は作成と同時に設定できる（v7）。
```json
// request
{ "name": "週末の集まり", "memberUids": ["<uid>", "<uid>"], "avatar": { "mime": "image/jpeg", "data": "<base64>" } }
// response 201（avatar は省略可）
{ "chatId": "<uuid>", "name": "週末の集まり", "avatarUpdatedAt": 1767000000000, "members": [ { "uid": "...", "name": "...", "avatarUpdatedAt": 0, "readSeq": 0 } ] }
```

### PATCH `/v1/chats/{chatId}`（グループの名前を変える・v7）
メンバーなら誰でも変えられる。1対1のチャットは `400`。名前は1〜30文字。変わると、メンバー全員に `sync` が届く。
```json
// request
{ "name": "日曜の集まり" }
// response 200
{ "ok": true, "name": "日曜の集まり" }
```

### PUT `/v1/chats/{chatId}/avatar`（グループのアイコンを変える・v7）
メンバーなら誰でも変えられる。形式とサイズは、アイコンと同じ（最大300KB・webp か jpeg）。
```json
// request
{ "mime": "image/webp", "data": "<base64>" }
// response 200
{ "ok": true, "updatedAt": 1767000000000 }
```

### GET `/v1/chats/{chatId}/avatar`（グループのアイコン・v7）
メンバーのみ。未設定なら `404`。
```json
{ "mime": "image/webp", "data": "<base64>", "updatedAt": 1767000000000 }
```

### POST `/v1/me/test-push`（通知のテスト・v7）
自分の登録済みの端末に、テスト通知を送る。FCM の応答をそのまま返す（原因を確かめるため）。
```json
// response 200
{ "ok": true, "devices": [ { "tokenTail": "abcd1234", "status": "ok", "httpStatus": 200, "detail": "" } ] }
// 端末が無いとき
{ "ok": false, "devices": [], "hint": "この端末のFCMトークンが登録されていません。アプリを開き直してください" }
```
`status` は `ok`・`unregistered`（トークンが無効。サーバーから削除する）・`error`（`detail` に FCM の応答）。

### POST `/v1/chats/{chatId}/members`（グループにメンバーを追加）
```json
// request
{ "uids": ["<uid>"] }
// response 200
{ "added": ["<uid>"], "members": [ ... ] }
```

### POST `/v1/chats/{chatId}/events`
メッセージ・画像・リアクション・削除・通話を送信します。`id` は端末で生成したUUIDで、再送しても二重登録されません。
```json
// text（1対1は e1:、グループは g1: で始まる暗号文）
{ "id": "<uuid>", "type": "text", "text": "e1:...", "replyToId": null, "replyPreview": null }
// image
{ "id": "<uuid>", "type": "image", "image": { "mime": "image/webp", "data": "<base64>" } }
// voice（音声。mime が audio/mp4 など）
{ "id": "<uuid>", "type": "image", "image": { "mime": "audio/mp4", "data": "<base64>" } }
// 通知を出さない本文（v8）。編集など。silent は type が text のときだけ有効
{ "id": "<uuid>", "type": "text", "text": "e1:...", "silent": true }
// reaction
{ "id": "<uuid>", "type": "reaction", "targetId": "<messageId>", "emoji": "👍", "action": "add" }
// delete（自分のメッセージのみ）
{ "id": "<uuid>", "type": "delete", "targetId": "<messageId>" }
// call（1対1のみ）
{ "id": "<uuid>", "type": "call", "text": "e1:..." }
// response
{ "ok": true, "seq": 123 }
```
- `type` は `text` `image` `call` `reaction` `delete` のいずれか。
- 同じ `id` を再送すると `{ "ok": true, "seq": ..., "replayed": true }` が返ります。

### POST `/v1/chats/{chatId}/read`（既読）
```json
// request：ここまで読んだ（その seq 以下のイベントを読んだ）
{ "seq": 130 }
// response
{ "ok": true }
```
相手の端末には `sync` が届き、相手は `/v1/chats` を取り直して「既読」を表示します。
- v6 で修正：v5 までは、ルーティングの引数のずれで必ず 500 になり、既読が保存されていませんでした。
- 既読は「読んだ中で一番大きい `seq`」を送ります。`read_seq` は後退しません（古い値で上書きされない）。

### GET `/v1/chats/{chatId}/events/{eventId}/image`
チャット画像・音声を返します。メンバーのみ。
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
      "targetId": null, "emoji": null, "action": null, "hasImage": true, "mime": "image/webp", "createdAt": 1767000000000 }
  ],
  "cursor": 124,
  "hasMore": false
}
```
- クライアントは `cursor` を保存し、次回の `after` に使います。
- 自分が送ったイベントは `events` には含まれません（`cursor` は進みます）。
- `invite` は、チャットが新しく作られたことを表します（端末は `/v1/chats` を取り直す）。
- `mime` は画像・音声の形式（添付が無いイベントは `null`）。`audio/` で始まれば音声メッセージです（v6 で追加）。

### POST `/v1/events/{eventId}/ack`
受け取ったことを通知します。受信者全員が ack すると、イベントと画像をサーバーから削除します。

### GET `/v1/ws`（WebSocket）
接続中に、次のテキストを送ります。
- `sync` … 新着イベント・既読の変化。`/v1/sync` と `/v1/chats` を呼んでください。
- `friends` … フレンド申請・承認の変化。`/v1/friends` を呼んでください。

## 通話

### GET `/v1/agora/token?channel={name}`
```json
{ "token": "..." }
```

## 本文・画像の暗号化

- 本文（`text`）：`e1:` で始まる暗号文（1対1）、または `g1:` で始まる暗号文（グループ）。サーバーは中身を読めません。
- 1対1の鍵：X25519 で作った共有秘密から HKDF-SHA256（情報にチャットIDを含む）で導き、AES-256-GCM で暗号化。
- グループの鍵：作成者がランダムな 32 バイトを作り、各メンバーとの1対1チャットの中で、暗号化して配ります（本文の種類 `k: "gkey"`）。以後、グループの本文はこの鍵で `g1:` として暗号化します。
- 本文が8000文字を超えると `400 too_large` で拒否します（切り詰めはしません）。
- 通知の本文は汎用文（「新しいメッセージ」）です。平文は含みません。
- 画像の `data` は、端末で暗号化したバイト列を base64 にしたものです。`mime` は元の画像の形式です。

## メッセージの編集・転送・削除（アプリ側の約束）

- 編集：`type: "text"` の暗号文の中身を `{ "k": "edit", "id": "<元のメッセージID>", "t": "<新しい本文>" }` にして、`silent: true` で送る。受信側は、元のメッセージの送信者と一致するときだけ書き換える。
- 転送：専用の API はない。端末が内容を読み出し、転送先の鍵で暗号化し直して、新しいメッセージとして送る。
- 自分の画面から削除：サーバーには何も送らない。全員から削除：`type: "delete"`。

## 消えるメッセージ

- サーバーは消えるメッセージの設定も期限も持ちません。
- 時間の設定は、暗号化した制御メッセージ（`{"k":"ctrl","disappear":秒}`）で相手に送り、受け取った端末がローカルに保存します。
- メッセージの削除は、各端末のローカルで行います。

## 保持期間

| データ | 期間 |
|---|---|
| 未受信のイベントと画像 | 7日 |
| 受信済みのイベントと画像 | 全員が ack した時点で即削除 |
| セッション | 30日 |
| 使われていないFCMトークン | 60日 |
| アイコン（Turso） | 本人が変更するまで |
| 画像・音声の本体（Turso） | イベントと同じ（全員が受け取った時点、または7日後に削除） |
| フレンド申請・友達関係 | 削除まで（自分で取り消すまで） |

## レスポンスのヘッダー

すべての応答に `cache-control: no-store`、`x-content-type-options: nosniff`、`x-frame-options: DENY`、`strict-transport-security`、`referrer-policy: no-referrer` を付けます。

## マイグレーション（DB）

| 番号 | 内容 |
|---|---|
| 0001 | 初期（ユーザー・セッション・チャット・イベント） |
| 0002 | 画像・アイコン（D1 に base64 で保存） |
| 0003 | 暗号化（`users.public_key`） |
| 0004 | フレンド申請・グループ・既読（`friend_requests`、`chats.kind`/`name`、`chat_members.read_seq`）。既存の1対1チャットの相手は、承認済みの友達として取り込む |
| 0006 | グループのアイコン時刻（`chats.avatar_updated_at`）。グループのアイコン本体は Turso の `group_avatars` |
| 0005 | 画像・音声の本体を Turso へ（`events.media_mime` を追加し、既存の画像から埋める）。D1 の `avatars` / `chat_images` は移行期間の読み出し専用 |

デプロイ前に `npm run db:migrate` を実行します。

## 互換性の注意

- v5 では `POST /v1/chats`（IDだけで直接チャットを作る経路）を廃止しました。友達は必ず申請・承認で作ります。
- v7 は v6 と互換の追加（グループの名前・アイコン、テスト送信、一覧の `avatarUpdatedAt`）。
- v6 は v5 と互換の追加が中心です（`sync` の `mime` 追加、上限の拡大、音声の追加、既読の修正）。
- 既読の修正が入るので、既読の表示を使うアプリは v6 を前提にしてください。
- アプリとサーバーは同時に更新してください。
