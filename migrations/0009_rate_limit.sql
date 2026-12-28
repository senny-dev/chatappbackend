-- v11：簡易のレート制限（ログイン・友達申請・メッセージ送信の連打を止める）
CREATE TABLE rate_counters (
  id          TEXT PRIMARY KEY,
  count       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_rate_counters_expires ON rate_counters(expires_at);
