# テスト用のモック：仙人認証（/oauth/userinfo）と Turso（/v2/pipeline、中身は SQLite）
import json, sqlite3, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

db = sqlite3.connect(":memory:", check_same_thread=False)
lock = threading.Lock()

def run_sql(sql, args):
    cur = db.execute(sql, args)
    cols = [{"name": d[0]} for d in (cur.description or [])]
    rows = []
    for r in cur.fetchall():
        cells = []
        for v in r:
            if v is None: cells.append({"type": "null"})
            elif isinstance(v, int): cells.append({"type": "integer", "value": str(v)})
            elif isinstance(v, float): cells.append({"type": "float", "value": v})
            else: cells.append({"type": "text", "value": str(v)})
        rows.append(cells)
    return {"cols": cols, "rows": rows, "affected_row_count": cur.rowcount if cur.rowcount >= 0 else 0}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/oauth/userinfo":
            tok = self.headers.get("Authorization", "").replace("Bearer ", "")
            if tok.startswith("sat_"):
                name = tok[4:]
                return self._send(200, {"sub": "uid-" + name, "name": name})
            return self._send(401, {"error": "bad"})
        self._send(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        if self.path == "/v2/pipeline":
            if self.headers.get("Authorization") != "Bearer test-token":
                return self._send(401, {"error": "unauthorized"})
            results = []
            with lock:
                for req in body["requests"]:
                    if req["type"] == "close":
                        results.append({"type": "ok", "response": {"type": "close"}})
                        continue
                    st = req["stmt"]
                    args = []
                    for a in st.get("args", []):
                        if a["type"] == "null": args.append(None)
                        elif a["type"] == "integer": args.append(int(a["value"]))
                        elif a["type"] == "float": args.append(float(a["value"]))
                        else: args.append(a["value"])
                    try:
                        res = run_sql(st["sql"], args)
                        results.append({"type": "ok", "response": {"type": "execute", "result": res}})
                    except Exception as e:
                        results.append({"type": "error", "error": {"message": str(e), "code": "SQLITE_ERROR"}})
            return self._send(200, {"results": results})
        self._send(404, {})

if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", 9001), H)
    print("fake services on 9001", flush=True)
    srv.serve_forever()
