import { verifySenninToken } from "./sennin.js";
import { sendFcm } from "./fcm.js";
import { buildAgoraToken } from "./agora.js";

export { UserHub } from "./hub.js";

const EVENT_TYPES = new Set(["text", "image", "call", "reaction", "delete"]);
const PUSH_TYPES = new Set(["invite", "text", "image", "call"]);
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const ORPHAN_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
const fail = (status, error, message) => json({ error, error_description: message }, status);

export default {
  async fetch(req, env, ctx) {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      console.error("unhandled", e);
      return fail(500, "server_error", "サーバーエラーが発生しました");
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;

  if (p === "/health" && m === "GET") {
    return json({ ok: true, service: "chatapp-api", apiVersion: 1 });
  }
  if (p === "/v1/auth/login" && m === "POST") return login(req, env);

  const me = await authenticate(req, env);
  if (!me) return fail(401, "invalid_token", "ログインが必要です");

  if (p === "/v1/me" && m === "GET") return json(me);
  if (p === "/v1/chats" && m === "POST") return createChat(req, env, ctx, me);
  if (p === "/v1/sync" && m === "GET") return sync(url, env, me);
  if (p === "/v1/devices" && m === "PUT") return registerDevice(req, env, me);
  if (p === "/v1/ws" && m === "GET") return websocket(req, env, me);
  if (p === "/v1/agora/token" && m === "GET") return agoraToken(url, env);

  let x;
  if ((x = p.match(/^\/v1\/events\/([\w-]+)\/ack$/)) && m === "POST") return ack(x[1], env, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/events$/)) && m === "POST") return postEvent(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/events\/([\w-]+)\/image$/))) {
    if (m === "PUT") return uploadImage(req, x[1], x[2], env, me);
    if (m === "GET") return downloadImage(x[1], x[2], env, me);
  }
  return fail(404, "not_found", "見つかりません");
}

// ---------- 認証 ----------

async function login(req, env) {
  const body = await readJson(req);
  if (!body?.senninAccessToken) return fail(400, "invalid_request", "senninAccessToken が必要です");

  const info = await verifySenninToken(env, body.senninAccessToken);
  if (!info) return fail(401, "invalid_token", "仙人アカウントの認証に失敗しました");

  const inviteCode = await upsertUser(env, info.sub, info.name);

  const token = "ses_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, uid, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).bind(await sha256Hex(token), info.sub, now, now + SESSION_TTL_MS).run();

  return json({ sessionToken: token, uid: info.sub, name: info.name, inviteCode });
}

async function upsertUser(env, uid, name) {
  const existing = await env.DB.prepare("SELECT invite_code FROM users WHERE uid = ?").bind(uid).first();
  if (existing) {
    await env.DB.prepare("UPDATE users SET name = ? WHERE uid = ?").bind(name, uid).run();
    return existing.invite_code;
  }
  for (let i = 0; i < 5; i++) {
    try {
      const code = newInviteCode();
      await env.DB.prepare("INSERT INTO users (uid, name, invite_code, created_at) VALUES (?, ?, ?, ?)")
        .bind(uid, name, code, Date.now()).run();
      return code;
    } catch (e) {
      if (!String(e).includes("UNIQUE")) throw e;
    }
  }
  throw new Error("invite code generation failed");
}

async function authenticate(req, env) {
  const h = req.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer ")) return null;
  const row = await env.DB.prepare(
    `SELECT s.expires_at, u.uid, u.name
       FROM sessions s JOIN users u ON u.uid = s.uid
      WHERE s.token_hash = ?`
  ).bind(await sha256Hex(h.slice(7))).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { uid: row.uid, name: row.name };
}

// ---------- チャット ----------

async function createChat(req, env, ctx, me) {
  const body = await readJson(req);
  const code = String(body?.inviteCode ?? "").trim().toUpperCase();
  if (!code) return fail(400, "invalid_request", "IDを入力してください");

  const partner = await env.DB.prepare("SELECT uid, name FROM users WHERE invite_code = ?").bind(code).first();
  if (!partner) return fail(404, "not_found", "IDが見つかりません");
  if (partner.uid === me.uid) return fail(400, "invalid_request", "自分とはチャットできません");

  // 既存のチャットがあれば再利用（同じ2人で複数作らない）
  const existing = await env.DB.prepare(
    `SELECT a.chat_id FROM chat_members a
       JOIN chat_members b ON a.chat_id = b.chat_id
      WHERE a.uid = ? AND b.uid = ? LIMIT 1`
  ).bind(me.uid, partner.uid).first();
  if (existing) {
    return json({ chatId: existing.chat_id, partnerUid: partner.uid, partnerName: partner.name, created: false });
  }

  const chatId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO chats (id, created_at) VALUES (?, ?)").bind(chatId, Date.now()),
    env.DB.prepare("INSERT INTO chat_members (chat_id, uid) VALUES (?, ?), (?, ?)")
      .bind(chatId, me.uid, chatId, partner.uid),
  ]);

  const ev = { id: crypto.randomUUID(), chatId, senderId: me.uid, type: "invite" };
  const members = await insertEvent(env, ev);
  publish(env, ctx, members, me.uid, ev, me.name);

  return json({ chatId, partnerUid: partner.uid, partnerName: partner.name, created: true }, 201);
}

async function postEvent(req, chatId, env, ctx, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");

  const b = await readJson(req);
  if (!b || typeof b.id !== "string" || !b.id || b.id.length > 64 || !EVENT_TYPES.has(b.type)) {
    return fail(400, "invalid_request", "入力が不正です");
  }

  // 再送（同じIDのイベント）は二重登録しない
  const dup = await env.DB.prepare("SELECT seq FROM events WHERE id = ?").bind(b.id).first();
  if (dup) return json({ ok: true, seq: dup.seq, replayed: true });

  const ev = {
    id: b.id,
    chatId,
    senderId: me.uid,
    type: b.type,
    text: str(b.text, 4000),
    replyToId: str(b.replyToId, 64),
    replyPreview: str(b.replyPreview, 100),
    targetId: str(b.targetId, 64),
    emoji: str(b.emoji, 32),
    action: null,
    hasImage: b.type === "image",
  };

  if (b.type === "text" && !ev.text) return fail(400, "invalid_request", "本文がありません");
  if (b.type === "call" && !ev.text) return fail(400, "invalid_request", "通話チャンネルがありません");

  if (b.type === "image") {
    const obj = await env.IMAGES.head(imageKey(chatId, b.id));
    if (!obj) return fail(400, "image_missing", "画像がアップロードされていません");
  }

  if (b.type === "reaction") {
    ev.action = b.action ?? null;
    if (!ev.targetId || !ev.emoji || !["add", "remove"].includes(ev.action)) {
      return fail(400, "invalid_request", "リアクションの指定が不正です");
    }
  }

  if (b.type === "delete") {
    if (!ev.targetId) return fail(400, "invalid_request", "削除対象がありません");
    const target = await env.DB.prepare("SELECT sender_id FROM events WHERE id = ? AND chat_id = ?")
      .bind(ev.targetId, chatId).first();
    if (target && target.sender_id !== me.uid) return fail(403, "forbidden", "他人のメッセージは削除できません");
  }

  const members = await insertEvent(env, ev);
  publish(env, ctx, members, me.uid, ev, me.name);

  const row = await env.DB.prepare("SELECT seq FROM events WHERE id = ?").bind(b.id).first();
  return json({ ok: true, seq: row.seq }, 201);
}

// イベント本体と受信者ごとの配送行を、1つのトランザクション（batch）で書き込む
async function insertEvent(env, ev) {
  const now = Date.now();
  const members = (await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ?").bind(ev.chatId).all())
    .results.map((r) => r.uid);

  const stmts = [
    env.DB.prepare(
      `INSERT INTO events (id, chat_id, sender_id, type, text, reply_to_id, reply_preview,
                           target_id, emoji, action, has_image, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      ev.id, ev.chatId, ev.senderId, ev.type,
      ev.text ?? null, ev.replyToId ?? null, ev.replyPreview ?? null,
      ev.targetId ?? null, ev.emoji ?? null, ev.action ?? null,
      ev.hasImage ? 1 : 0, now, now + EVENT_TTL_MS
    ),
  ];
  for (const uid of members) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO event_recipients (uid, seq, event_id, delivered_at)
         VALUES (?, (SELECT seq FROM events WHERE id = ?), ?, ?)`
      ).bind(uid, ev.id, ev.id, uid === ev.senderId ? now : null)
    );
  }
  await env.DB.batch(stmts);
  return members;
}

// 他のメンバーへ、リアルタイム通知（WebSocket）とプッシュ通知（FCM）を送る
function publish(env, ctx, members, senderId, ev, senderName) {
  const data = {
    title: senderName,
    body: pushBody(ev),
    chatId: ev.chatId,
    eventId: ev.id,
    type: ev.type,
  };
  ctx.waitUntil(
    Promise.all(
      members
        .filter((uid) => uid !== senderId)
        .map(async (uid) => {
          await notifyHub(env, uid);
          if (PUSH_TYPES.has(ev.type)) await pushToUser(env, uid, data);
        })
    )
  );
}

function pushBody(ev) {
  switch (ev.type) {
    case "image": return "画像が届きました";
    case "call": return "通話の招待があります";
    case "invite": return "チャットが始まりました";
    default: return (ev.text || "").slice(0, 100);
  }
}

// ---------- 同期・配送 ----------

// 自分宛てのイベントを、カーソル（seq）より後のものだけ返す
async function sync(url, env, me) {
  const after = Number(url.searchParams.get("after") || 0);
  const limit = Math.min(Number(url.searchParams.get("limit") || 200), 500);

  const rows = (await env.DB.prepare(
    `SELECT r.seq, e.id, e.chat_id, e.sender_id, u.name AS sender_name, e.type, e.text,
            e.reply_to_id, e.reply_preview, e.target_id, e.emoji, e.action, e.has_image, e.created_at
       FROM event_recipients r
       JOIN events e ON e.id = r.event_id
       JOIN users u ON u.uid = e.sender_id
      WHERE r.uid = ? AND r.seq > ?
      ORDER BY r.seq
      LIMIT ?`
  ).bind(me.uid, after, limit).all()).results;

  const cursor = rows.length ? rows[rows.length - 1].seq : after;
  const events = rows.filter((r) => r.sender_id !== me.uid).map(toDto);
  return json({ events, cursor, hasMore: rows.length === limit });
}

async function ack(eventId, env, me) {
  await env.DB.prepare(
    "UPDATE event_recipients SET delivered_at = ? WHERE event_id = ? AND uid = ? AND delivered_at IS NULL"
  ).bind(Date.now(), eventId, me.uid).run();

  const left = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM event_recipients WHERE event_id = ? AND delivered_at IS NULL"
  ).bind(eventId).first();

  // 全員が受け取ったら、サーバーから即削除
  if (left && left.n === 0) await purge(env, eventId);
  return json({ ok: true });
}

async function purge(env, eventId) {
  const ev = await env.DB.prepare("SELECT chat_id, has_image FROM events WHERE id = ?").bind(eventId).first();
  if (!ev) return;
  if (ev.has_image) await env.IMAGES.delete(imageKey(ev.chat_id, eventId));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM event_recipients WHERE event_id = ?").bind(eventId),
    env.DB.prepare("DELETE FROM events WHERE id = ?").bind(eventId),
  ]);
}

// ---------- 画像 ----------

async function uploadImage(req, chatId, eventId, env, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");

  const owner = await env.DB.prepare("SELECT sender_id FROM events WHERE id = ?").bind(eventId).first();
  if (owner && owner.sender_id !== me.uid) return fail(403, "forbidden", "他人の画像は上書きできません");

  const body = await req.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_IMAGE_BYTES) {
    return fail(413, "too_large", "画像サイズが不正です（最大5MB）");
  }
  await env.IMAGES.put(imageKey(chatId, eventId), body, {
    httpMetadata: { contentType: "image/jpeg" },
  });
  return json({ ok: true, size: body.byteLength }, 201);
}

async function downloadImage(chatId, eventId, env, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");
  const obj = await env.IMAGES.get(imageKey(chatId, eventId));
  if (!obj) return fail(404, "not_found", "画像が見つかりません");
  return new Response(obj.body, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "private, max-age=86400",
    },
  });
}

// ---------- 端末・リアルタイム・通話 ----------

async function registerDevice(req, env, me) {
  const b = await readJson(req);
  if (!b?.fcmToken || typeof b.fcmToken !== "string") return fail(400, "invalid_request", "fcmToken が必要です");
  await env.DB.prepare(
    `INSERT INTO devices (fcm_token, uid, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (fcm_token) DO UPDATE SET uid = excluded.uid, updated_at = excluded.updated_at`
  ).bind(b.fcmToken, me.uid, Date.now()).run();
  return json({ ok: true });
}

async function websocket(req, env, me) {
  if (req.headers.get("Upgrade") !== "websocket") return fail(426, "upgrade_required", "WebSocketで接続してください");
  const stub = env.USER_HUB.get(env.USER_HUB.idFromName(me.uid));
  return stub.fetch(req);
}

function agoraToken(url, env) {
  const channel = url.searchParams.get("channel") || "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(channel)) return fail(400, "invalid_request", "channel が不正です");
  return json({ token: buildAgoraToken(env, channel) });
}

// ---------- 定期掃除 ----------

async function cleanup(env) {
  const now = Date.now();

  // 期限切れイベント（受信されなかったもの）を削除
  for (let round = 0; round < 10; round++) {
    const rows = (await env.DB.prepare("SELECT id FROM events WHERE expires_at < ? LIMIT 200").bind(now).all()).results;
    if (rows.length === 0) break;
    for (const r of rows) await purge(env, r.id);
  }

  // 投稿されなかった画像（孤立したR2オブジェクト）を削除
  const listed = await env.IMAGES.list({ prefix: "chats/", limit: 500 });
  for (const obj of listed.objects) {
    if (now - obj.uploaded.getTime() < ORPHAN_IMAGE_TTL_MS) continue;
    const eventId = obj.key.split("/").pop();
    const exists = await env.DB.prepare("SELECT 1 FROM events WHERE id = ?").bind(eventId).first();
    if (!exists) await env.IMAGES.delete(obj.key);
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM devices WHERE updated_at < ?").bind(now - DEVICE_TTL_MS),
  ]);
}

// ---------- 共通処理 ----------

async function notifyHub(env, uid) {
  const stub = env.USER_HUB.get(env.USER_HUB.idFromName(uid));
  await stub.fetch("https://hub/notify", { method: "POST" });
}

async function pushToUser(env, uid, data) {
  const rows = (await env.DB.prepare("SELECT fcm_token FROM devices WHERE uid = ?").bind(uid).all()).results;
  for (const r of rows) {
    const result = await sendFcm(env, r.fcm_token, data);
    if (result === "unregistered") {
      await env.DB.prepare("DELETE FROM devices WHERE fcm_token = ?").bind(r.fcm_token).run();
    }
  }
}

async function isMember(env, chatId, uid) {
  const row = await env.DB.prepare("SELECT 1 FROM chat_members WHERE chat_id = ? AND uid = ?").bind(chatId, uid).first();
  return !!row;
}

function toDto(r) {
  return {
    seq: r.seq,
    id: r.id,
    chatId: r.chat_id,
    senderId: r.sender_id,
    senderName: r.sender_name,
    type: r.type,
    text: r.text,
    replyToId: r.reply_to_id,
    replyPreview: r.reply_preview,
    targetId: r.target_id,
    emoji: r.emoji,
    action: r.action,
    hasImage: r.has_image === 1,
    createdAt: r.created_at,
  };
}

const imageKey = (chatId, eventId) => `chats/${chatId}/${eventId}`;
const str = (v, max) => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);

async function readJson(req) {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function newInviteCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => chars[b % chars.length]).join("");
}
