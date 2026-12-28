-- v10：ブロック。ブロックした人（blocker）が、相手（blocked）との友達関係を外し、相手とのやり取りを止める
CREATE TABLE user_blocks (
  blocker_uid  TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  blocked_uid  TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (blocker_uid, blocked_uid)
);
CREATE INDEX idx_user_blocks_blocked ON user_blocks(blocked_uid, blocker_uid);
