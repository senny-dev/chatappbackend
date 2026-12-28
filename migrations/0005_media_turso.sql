-- v6：画像・音声の本体は Turso に保存する（D1 は「どの形式か」の情報だけ持つ）
-- 音声も type = 'image' のまま送る。mime が audio/* なら音声メッセージとして扱う。
-- events の CHECK 制約は変えない（D1 の外部キーと衝突するためテーブル作り直しはしない）

ALTER TABLE events ADD COLUMN media_mime TEXT;

-- 既存の画像イベントに、D1 に残っている mime を入れておく（同期の応答で使う）
UPDATE events
   SET media_mime = (SELECT ci.mime FROM chat_images ci WHERE ci.event_id = events.id)
 WHERE has_image = 1;
