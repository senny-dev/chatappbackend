import json, os, base64, urllib.request, urllib.error
B = "http://127.0.0.1:8787"
res = []
def call(method, path, body=None, tok=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(B + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    if tok: req.add_header("authorization", "Bearer " + tok)
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"{}")
def check(name, cond, extra=""):
    res.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name, extra if not cond else "")
def b64(n): return base64.b64encode(os.urandom(n)).decode()

# ログイン（別名で）
s,a = call("POST","/v1/auth/login",{"senninAccessToken":"sat_gA"}); ta=a["sessionToken"]; ia=a["inviteCode"]
s,b = call("POST","/v1/auth/login",{"senninAccessToken":"sat_gB"}); tb=b["sessionToken"]; ib=b["inviteCode"]
s,c = call("POST","/v1/auth/login",{"senninAccessToken":"sat_gC"}); tc=c["sessionToken"]; ic=c["inviteCode"]
s,d = call("POST","/v1/auth/login",{"senninAccessToken":"sat_gD"}); td=d["sessionToken"]
# 友達：A-B, A-C（承認）
for t_from, code, t_to in [(ta, ib, tb), (ta, ic, tc)]:
    s,r = call("POST","/v1/friends/requests",{"inviteCode":code},t_from)
    if r.get("status")=="pending":
        call("POST",f"/v1/friends/requests/{r['id']}/accept",None,t_to)

# 1) 作成時にアイコン・名前を設定
s,g = call("POST","/v1/groups",{"name":"週末の集まり","memberUids":[b["uid"],c["uid"]],"avatar":{"mime":"image/webp","data":b64(90000)}},ta)
check("create group with avatar -> 201", s==201, (s,g))
gid = g.get("chatId"); check("create returns avatarUpdatedAt>0", g.get("avatarUpdatedAt",0)>0, g)

# 2) 作成時にアイコンなしも可
s,g2 = call("POST","/v1/groups",{"name":"無地","memberUids":[b["uid"]]},ta)
check("create group without avatar -> 201 with 0", s==201 and g2.get("avatarUpdatedAt")==0, (s,g2))

# 3) 一覧にアイコン時刻が出る
s,l = call("GET","/v1/chats",None,tb)
mine = {x["chatId"]:x for x in l["chats"]}
check("list shows avatarUpdatedAt for group", mine.get(gid,{}).get("avatarUpdatedAt",0)>0, mine.get(gid))

# 4) 名前の変更（メンバーなら誰でも）
s,r = call("PATCH",f"/v1/chats/{gid}",{"name":"日曜の集まり"},tb)
check("rename by member -> 200", s==200 and r.get("name")=="日曜の集まり", (s,r))
s,r = call("PATCH",f"/v1/chats/{gid}",{"name":""},tb)
check("empty name rejected 400", s==400, (s,r))
s,r = call("PATCH",f"/v1/chats/{gid}",{"name":"x"*31},tb)
check("31-char name rejected 400", s==400, (s,r))

# 5) 部外者（D）は変更できない
s,r = call("PATCH",f"/v1/chats/{gid}",{"name":"乗っ取り"},td)
check("non-member rename -> 403", s==403, (s,r))
s,r = call("PUT",f"/v1/chats/{gid}/avatar",{"mime":"image/jpeg","data":b64(3000)},td)
check("non-member avatar -> 403", s==403, (s,r))
s,r = call("GET",f"/v1/chats/{gid}/avatar",None,td)
check("non-member get avatar -> 403", s==403, (s,r))

# 6) 1対1チャットの名前は変えられない
s,dm = call("GET","/v1/chats",None,ta)
dm_id = [x for x in dm["chats"] if x["kind"]=="dm"][0]["chatId"]
s,r = call("PATCH",f"/v1/chats/{dm_id}",{"name":"変更"},ta)
check("rename dm rejected 400", s==400, (s,r))

# 7) アイコンの変更と取得
s,r = call("PUT",f"/v1/chats/{gid}/avatar",{"mime":"image/jpeg","data":b64(60000)},tb)
check("put group avatar by member -> 200", s==200 and r.get("updatedAt"), (s,r))
s,r = call("GET",f"/v1/chats/{gid}/avatar",None,tc)
check("get group avatar by member -> 200", s==200 and r.get("mime")=="image/jpeg", (s,r))
s,r = call("GET",f"/v1/chats/{g2['chatId']}/avatar",None,ta)
check("no avatar -> 404", s==404, (s,r))
s,r = call("PUT",f"/v1/chats/{gid}/avatar",{"mime":"video/mp4","data":b64(30)},tb)
check("bad mime rejected 400", s==400, (s,r))

# 8) 変更後、一覧の時刻が進む
s,l2 = call("GET","/v1/chats",None,tc)
new = {x["chatId"]:x for x in l2["chats"]}[gid]
check("list reflects rename", new["name"]=="日曜の集まり", new)
check("avatarUpdatedAt advanced after avatar change", new["avatarUpdatedAt"] >= mine[gid]["avatarUpdatedAt"], new)

# 9) テスト送信（端末が無いときは理由を返す）
s,r = call("POST","/v1/me/test-push",None,td)
check("test-push without device -> hint", s==200 and r.get("ok") is False and "hint" in r, (s,r))

print("\nRESULT:", sum(res), "/", len(res), "passed")
