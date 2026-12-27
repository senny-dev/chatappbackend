-- 画像・アイコンを D1 に base64 で保存する（R2 は使わない）

-- 最終更新時刻（アイコンが変わったかの判定に使う。小さいので users に置く）
ALTER TABLE users ADD COLUMN avatar_updated_at INTEGER NOT NULL DEFAULT 0;

-- アイコン（ユーザーごとに1枚）。一覧で読まないよう users とは分ける
CREATE TABLE avatars (
  uid         TEXT PRIMARY KEY REFERENCES users(uid) ON DELETE CASCADE,
  mime        TEXT NOT NULL CHECK (mime IN ('image/webp','image/jpeg')),
  data        TEXT NOT NULL,           -- base64
  updated_at  INTEGER NOT NULL
);

-- チャット画像（イベントごとに1枚）。イベントと同じトランザクションで書く
CREATE TABLE chat_images (
  event_id    TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  mime        TEXT NOT NULL CHECK (mime IN ('image/webp','image/jpeg')),
  data        TEXT NOT NULL,           -- base64
  size_bytes  INTEGER NOT NULL,        -- デコード後のおおよそのバイト数
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_chat_images_chat ON chat_images(chat_id);
