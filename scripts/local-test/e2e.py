import json, os, base64, urllib.request, urllib.error, time
B = "http://127.0.0.1:8787"
results = []

def call(method, path, body=None, tok=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(B + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    if tok: req.add_header("authorization", "Bearer " + tok)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (" " + str(extra) if extra else ""))

def b64(n): return base64.b64encode(os.urandom(n)).decode()

# 1) ログイン
s, a = call("POST", "/v1/auth/login", {"senninAccessToken": "sat_alice"}); check("login alice", s == 200, s)
ta, ia = a["sessionToken"], a["inviteCode"]
s, b = call("POST", "/v1/auth/login", {"senninAccessToken": "sat_bob"}); check("login bob", s == 200, s)
tb, ib = b["sessionToken"], b["inviteCode"]

# 2) フレンド申請 → 承認
s, r = call("POST", "/v1/friends/requests", {"inviteCode": ib}, ta); check("friend request", s == 201 and r["status"] == "pending", r)
rid = r["id"]
s, r = call("POST", f"/v1/friends/requests/{rid}/accept", None, tb); check("accept", s == 200 and r.get("chatId"), r)
chat = r["chatId"]

# 3) アイコン（旧上限40,000 を超える約300KB。今は通る）
s, r = call("PUT", "/v1/me/avatar", {"mime": "image/jpeg", "data": b64(200_000)}, ta); check("avatar 300KB accepted", s == 200, s)
s, r = call("GET", f"/v1/users/{a['uid']}/avatar", None, tb); check("avatar readable via Turso", s == 200 and r.get("mime") == "image/jpeg", s)

# 4) チャット画像（約1MB）
img_id = "img-" + os.urandom(6).hex()
s, r = call("POST", f"/v1/chats/{chat}/events", {"id": img_id, "type": "image", "image": {"mime": "image/webp", "data": b64(700_000)}}, ta)
check("image ~1MB accepted", s == 201, (s, r))

# 5) 音声（audio/mp4）
voice_id = "voi-" + os.urandom(6).hex()
s, r = call("POST", f"/v1/chats/{chat}/events", {"id": voice_id, "type": "image", "image": {"mime": "audio/mp4", "data": b64(60_000)}}, ta)
check("voice audio/mp4 accepted", s == 201, (s, r))
voice_seq = r.get("seq")

# 6) 対応外の形式は拒否
s, r = call("POST", f"/v1/chats/{chat}/events", {"id": "bad-" + os.urandom(4).hex(), "type": "image", "image": {"mime": "video/mp4", "data": b64(30)}}, ta)
check("video/mp4 rejected", s == 400, (s, r))

# 7) 相手の同期で mime が分かる
s, r = call("GET", "/v1/sync?after=0", None, tb)
evs = {e["id"]: e for e in r.get("events", [])}
check("sync has image event with mime", evs.get(img_id, {}).get("mime") == "image/webp", evs.get(img_id))
check("sync has voice event with mime", evs.get(voice_id, {}).get("mime") == "audio/mp4", evs.get(voice_id))

# 8) 画像・音声の取り出し（Turso から）
s, r = call("GET", f"/v1/chats/{chat}/events/{img_id}/image", None, tb)
check("download image", s == 200 and r.get("mime") == "image/webp", s)
s, r = call("GET", f"/v1/chats/{chat}/events/{voice_id}/image", None, tb)
check("download voice", s == 200 and r.get("mime") == "audio/mp4", s)

# 9) 既読（以前は 500 になっていた）
s, r = call("POST", f"/v1/chats/{chat}/read", {"seq": voice_seq}, tb)
check("POST /read returns 200 (was 500 before fix)", s == 200, (s, r))
s, r = call("GET", "/v1/chats", None, ta)
mem = [c for c in r["chats"] if c["chatId"] == chat][0]["members"]
bob_read = [m for m in mem if m["uid"] == b["uid"]][0]["readSeq"]
check("alice sees bob readSeq", bob_read >= voice_seq, bob_read)

# 10) 受信の確認 → 本体の削除（Turso からも消える）
for eid in (img_id, voice_id):
    call("POST", f"/v1/events/{eid}/ack", None, tb)
s, r = call("GET", f"/v1/chats/{chat}/events/{img_id}/image", None, tb)
check("image deleted after all acked", s == 404, s)

print("\nRESULT:", sum(results), "/", len(results), "passed")
