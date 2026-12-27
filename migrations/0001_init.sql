-- ユーザー（uid は仙人アカウントの sub）
CREATE TABLE users (
  uid          TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  invite_code  TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL
);

-- セッション（トークンそのものではなく SHA-256 ハッシュを保存）
CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  uid          TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX idx_sessions_uid ON sessions(uid);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- 通知用の端末トークン（FCM）
CREATE TABLE devices (
  fcm_token    TEXT PRIMARY KEY,
  uid          TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_devices_uid ON devices(uid);

-- チャット（1対1）
CREATE TABLE chats (
  id           TEXT PRIMARY KEY,
  created_at   INTEGER NOT NULL
);

CREATE TABLE chat_members (
  chat_id      TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  uid          TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, uid)
);
CREATE INDEX idx_chat_members_uid ON chat_members(uid);

-- イベント（メッセージ・リアクション・削除・招待など）
-- seq は全体の通し番号。クライアントはこの値を「同期カーソル」として使う
CREATE TABLE events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  id             TEXT NOT NULL UNIQUE,
  chat_id        TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  sender_id      TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  type           TEXT NOT NULL CHECK (type IN ('invite','text','image','call','reaction','delete')),
  text           TEXT,
  reply_to_id    TEXT,
  reply_preview  TEXT,
  target_id      TEXT,
  emoji          TEXT,
  action         TEXT CHECK (action IS NULL OR action IN ('add','remove')),
  has_image      INTEGER NOT NULL DEFAULT 0 CHECK (has_image IN (0,1)),
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX idx_events_chat ON events(chat_id);
CREATE INDEX idx_events_expires ON events(expires_at);

-- 受信者ごとの配送状態（受信者全員が ack したらイベントを削除）
CREATE TABLE event_recipients (
  uid           TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  delivered_at  INTEGER,
  PRIMARY KEY (uid, seq),
  UNIQUE (event_id, uid)
);
CREATE INDEX idx_recipients_event ON event_recipients(event_id);
