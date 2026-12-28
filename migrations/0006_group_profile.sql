-- v7：グループのアイコン（画像本体は Turso の group_avatars）と、アイコンが変わった時刻
-- 端末は、この時刻が変わったらアイコンを取り直す（アイコン未設定は 0）
ALTER TABLE chats ADD COLUMN avatar_updated_at INTEGER NOT NULL DEFAULT 0;
