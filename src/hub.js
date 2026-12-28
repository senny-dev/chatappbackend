// ユーザーごとのWebSocket接続を保持する Durable Object（hibernation API）
// 送るメッセージは2種類だけ：
//   "sync"    … 新着イベント・既読の変化（端末は同期APIを呼ぶ）
//   "friends" … フレンド申請・承認の変化（端末は友達一覧を取り直す）
const ALLOWED = new Set(["sync", "friends"]);

export class UserHub {
  constructor(state, env) {
    this.state = state;
  }

  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/notify") {
      const m = ALLOWED.has(url.searchParams.get("m")) ? url.searchParams.get("m") : "sync";
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(m); } catch {}
      }
      return new Response("ok");
    }

    if (req.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("not found", { status: 404 });
  }

  webSocketMessage(ws, message) {
    if (message === "ping") ws.send("pong");
  }

  webSocketClose(ws) {
    try { ws.close(); } catch {}
  }

  webSocketError(ws) {
    try { ws.close(); } catch {}
  }
}
