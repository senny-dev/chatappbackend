-- v13：グループから外された人の記録。外された人は、そのグループに二度と戻れない
CREATE TABLE chat_removed (
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  uid         TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  removed_at  INTEGER NOT NULL,
  PRIMARY KEY (chat_id, uid)
);
