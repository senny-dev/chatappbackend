-- 端末ごとの公開鍵（X25519、32バイトを base64）。秘密鍵はサーバーに送らない
ALTER TABLE users ADD COLUMN public_key TEXT;
