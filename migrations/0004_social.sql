-- v5：フレンド申請（リアルタイム）・グループチャット・既読

-- チャットの種類（dm = 1対1、group = グループ）とグループ名
ALTER TABLE chats ADD COLUMN kind TEXT NOT NULL DEFAULT 'dm';
ALTER TABLE chats ADD COLUMN name TEXT;

-- 各メンバーが既読にした最後のイベント seq（既読の表示に使う）
ALTER TABLE chat_members ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;

-- フレンド申請。承認されたもの（accepted）が友達
CREATE TABLE friend_requests (
  id          TEXT PRIMARY KEY,
  from_uid    TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  to_uid      TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  status      TEXT NOT NULL,              -- pending / accepted / declined
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (from_uid, to_uid)
);
CREATE INDEX idx_friend_requests_to ON friend_requests(to_uid, status);
CREATE INDEX idx_friend_requests_from ON friend_requests(from_uid, status);

-- 既存の1対1チャットの相手を、承認済みの友達として取り込む（各組は a.uid < b.uid の1行だけ）
INSERT INTO friend_requests (id, from_uid, to_uid, status, created_at, updated_at)
SELECT lower(hex(randomblob(16))), a.uid, b.uid, 'accepted', c.created_at, c.created_at
  FROM chats c
  JOIN chat_members a ON a.chat_id = c.id
  JOIN chat_members b ON b.chat_id = c.id AND b.uid <> a.uid
 WHERE c.kind = 'dm' AND a.uid < b.uid;
