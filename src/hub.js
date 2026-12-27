// ユーザーごとのWebSocket接続を保持する Durable Object（hibernation API）
export class UserHub {
  constructor(state, env) {
    this.state = state;
  }

  async fetch(req) {
    const url = new URL(req.url);

    // 新着があったことを接続中の端末へ知らせる（端末側が同期APIを呼ぶ）
    if (url.pathname === "/notify") {
      for (const ws of this.state.getWebSockets()) {
        try { ws.send("sync"); } catch {}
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
