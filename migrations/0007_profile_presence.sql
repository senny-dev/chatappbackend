-- v9：プロフィール（自己紹介・誕生日・URL と、URLの表示文字）と、オンライン表示の最終確認時刻
ALTER TABLE users ADD COLUMN bio TEXT;
ALTER TABLE users ADD COLUMN birthday TEXT;
ALTER TABLE users ADD COLUMN url TEXT;
ALTER TABLE users ADD COLUMN url_text TEXT;
ALTER TABLE users ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
