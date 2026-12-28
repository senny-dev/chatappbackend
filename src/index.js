import { verifySenninToken } from "./sennin.js";
import { sendFcm, checkFcm, FcmConfigError } from "./fcm.js";
import { buildAgoraToken } from "./agora.js";
import { tursoExec, tursoFirst, ensureTursoSchema, TursoError } from "./turso.js";

export { UserHub } from "./hub.js";

// apiVersion 8：保存先の診断、通知を出さない本文（編集など）（仕様は API.md）
const API_VERSION = 13;
// リクエストの本体の上限（画像・音声の base64 を含めても余裕のある大きさ）
const MAX_BODY_BYTES = 2_500_000;
// 通話のチャンネル名：c_<チャットID>_<16桁の16進数>（Agora の上限 64 文字以内）。所属の確認に使う
const CALL_CHANNEL_RE = /^c_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[0-9a-f]{16}$/;
// オンライン表示：この時間以内に「在席の合図」が届いていれば、オンラインとみなす（端末は30秒ごとに送る）
const ONLINE_WINDOW_MS = 75_000;
// プロフィールの入力の形式（誕生日は MM-DD、URL は http(s) のみ）
const BIRTHDAY_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const URL_RE = /^https?:\/\/\S{1,300}$/;
const EVENT_TYPES = new Set(["text", "image", "call", "reaction", "delete"]);
const PUSH_TYPES = new Set(["invite", "text", "image", "call"]);
const IMAGE_MIME = new Set(["image/webp", "image/jpeg"]);
const AUDIO_MIME = new Set(["audio/mp4", "audio/ogg", "audio/webm"]);
const ATTACHMENT_MIME = new Set([...IMAGE_MIME, ...AUDIO_MIME]);

const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_TTL_MS = 60 * 24 * 60 * 60 * 1000;

// base64 の文字数上限（本体は Turso に入るので、v5 より大きく取る）
const MAX_CHAT_IMAGE_B64 = 1_400_000; // 約1MB
const MAX_AVATAR_B64 = 400_000;       // 約300KB
const MAX_VOICE_B64 = 1_500_000;      // 約1.1MB（AAC 96kbps で約90秒）
const MAX_GROUP_MEMBERS = 30;       // 作成者を含む
const MAX_GROUP_NAME = 30;

const SECURITY_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: SECURITY_HEADERS });
const fail = (status, error, message) => json({ error, error_description: message }, status);

export default {
  async fetch(req, env, ctx) {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      console.error("unhandled", e, e?.detail ?? "");
      // 原因が設定にあるときは、何を直せばよいかを返す（秘密の値は含めない）
      if (e instanceof TursoError) return fail(503, `turso_${e.code}`, e.message);
      if (/no such (table|column)|has no column/i.test(String(e?.message))) {
        return fail(503, "migration_required", "データベースの更新が必要です。サーバーで npm run db:migrate を実行してください");
      }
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
    const check = url.searchParams.get("check");
    if (check === "media" || check === "all") return checkSettings(env, check === "all", diagAllowed(req, env));
    return json({ ok: true, service: "chatapp-api", apiVersion: API_VERSION });
  }
  if (p === "/v1/auth/login" && m === "POST") return login(req, env);

  const me = await authenticate(req, env);
  if (!me) return fail(401, "invalid_token", "ログインが必要です");
  if (p === "/v1/auth/logout" && m === "POST") return logout(req, env);

  if (p === "/v1/me" && m === "GET") return json(profileDto(await profileRow(env, me.uid)));
  if (p === "/v1/me" && m === "PATCH") return patchMe(req, env, me);
  if (p === "/v1/me/key" && m === "PUT") return putPublicKey(req, env, me);
  if (p === "/v1/me/presence" && m === "POST") return presence(env, me);
  if (p === "/v1/me/avatar" && m === "PUT") return putAvatar(req, env, me);
  if (p === "/v1/chats" && m === "GET") return listChats(env, me);
  if (p === "/v1/friends" && m === "GET") return listFriends(env, me);
  if (p === "/v1/friends/requests" && m === "POST") return sendFriendRequest(req, env, ctx, me);
  if (p === "/v1/groups" && m === "POST") return createGroup(req, env, ctx, me);
  if (p === "/v1/sync" && m === "GET") return sync(url, env, me);
  if (p === "/v1/devices" && m === "PUT") return registerDevice(req, env, me);
  if (p === "/v1/me/test-push" && m === "POST") return testPush(env, me);
  if (p === "/v1/ws" && m === "GET") return websocket(req, env, me);
  if (p === "/v1/agora/token" && m === "GET") return agoraToken(url, env, me);

  let x;
  if ((x = p.match(/^\/v1\/users\/([\w-]+)$/)) && m === "GET") return getUser(x[1], env, me);
  if ((x = p.match(/^\/v1\/users\/([\w-]+)\/block$/)) && m === "POST") return setBlock(x[1], true, env, me);
  if ((x = p.match(/^\/v1\/users\/([\w-]+)\/block$/)) && m === "DELETE") return setBlock(x[1], false, env, me);
  if ((x = p.match(/^\/v1\/friends\/([\w-]+)$/)) && m === "DELETE") return removeFriend(x[1], env, me);
  if ((x = p.match(/^\/v1\/users\/([\w-]+)\/avatar$/)) && m === "GET") return getAvatar(x[1], env);
  if ((x = p.match(/^\/v1\/events\/([\w-]+)\/ack$/)) && m === "POST") return ack(x[1], env, me);
  if ((x = p.match(/^\/v1\/friends\/requests\/([\w-]+)\/accept$/)) && m === "POST") return acceptFriendRequest(x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/friends\/requests\/([\w-]+)\/decline$/)) && m === "POST") return declineFriendRequest(x[1], env, me);
  if ((x = p.match(/^\/v1\/friends\/requests\/([\w-]+)$/)) && m === "DELETE") return cancelFriendRequest(x[1], env, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/members$/)) && m === "POST") return addMembers(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/members\/([\w-]+)$/)) && m === "DELETE") return removeMember(x[1], x[2], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)$/)) && m === "PATCH") return renameGroup(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/avatar$/)) && m === "PUT") return putGroupAvatar(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/avatar$/)) && m === "GET") return getGroupAvatar(x[1], env, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/read$/)) && m === "POST") return markRead(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/events$/)) && m === "POST") return postEvent(req, x[1], env, ctx, me);
  if ((x = p.match(/^\/v1\/chats\/([\w-]+)\/events\/([\w-]+)\/image$/)) && m === "GET") {
    return getChatImage(x[1], x[2], env, me);
  }
  return fail(404, "not_found", "見つかりません");
}

// ---------- 診断 ----------

// 保存先（D1・Turso）が使えるかを、原因の種類だけで返す（ブラウザで開いて確かめられる）。
// all のときは、通知（FCM）と通話（Agora）の設定も確かめる
// 診断の詳細は、運用者だけが知る DIAG_TOKEN（x-diag-token ヘッダ）があるときに限る（定数時間で比較）
function diagAllowed(req, env) {
  const expected = env.DIAG_TOKEN || "";
  const given = req.headers.get("x-diag-token") || "";
  if (expected.length < 24 || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function checkSettings(env, all, detailed) {
  // 未認証の呼び出しには、状態も外部への通信も返さない
  if (!detailed) return json({ ok: true, apiVersion: API_VERSION });
  let d1 = "ok";
  try {
    await env.DB.prepare("SELECT media_mime FROM events LIMIT 1").first();
    await env.DB.prepare("SELECT avatar_updated_at FROM chats LIMIT 1").first();
    await env.DB.prepare("SELECT bio, birthday, url, url_text, last_seen FROM users LIMIT 1").first();
    await env.DB.prepare("SELECT blocker_uid FROM user_blocks LIMIT 1").first();
    await env.DB.prepare("SELECT chat_id FROM chat_removed LIMIT 1").first();
  } catch (e) {
    console.error("d1 check failed", e);
    d1 = "migration_required";
  }
  let turso = "ok";
  let message = "";
  try {
    await ensureTursoSchema(env);
    await tursoFirst(env, "SELECT 1 AS ok");
  } catch (e) {
    console.error("turso check failed", e, e?.detail ?? "");
    turso = e instanceof TursoError ? e.code : "error";
    message = e instanceof TursoError ? e.message : "";
  }
  const extra = {};
  if (all) {
    extra.fcm = "ok";
    try {
      await checkFcm(env);
    } catch (e) {
      console.error("fcm check failed", e);
      extra.fcm = e instanceof FcmConfigError ? e.code : "error";
      if (e instanceof FcmConfigError) extra.fcmMessage = e.message;
    }
    const cert = String(env.AGORA_APP_CERT ?? "");
    extra.agora = !cert ? "not_configured" : /^[0-9a-f]{32}$/i.test(cert) ? "ok" : "wrong_format";
  }
  const ok = d1 === "ok" && turso === "ok" && (!all || (extra.fcm === "ok" && extra.agora === "ok"));
  return json({ ok, apiVersion: API_VERSION, d1, turso, ...(message ? { message } : {}), ...extra }, ok ? 200 : 503);
}

// ---------- 認証・ユーザー ----------

// ログアウト：この端末のセッションを、サーバーでも無効にする（盗まれたトークンを残さない）
async function logout(req, env) {
  const token = (req.headers.get("Authorization") || "").slice(7);
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  return json({ ok: true });
}

async function login(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  if (!(await rateLimit(env, "login:" + ip, 20, 60_000))) return fail(429, "rate_limited", "試行が多すぎます。少し待ってください");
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
    `SELECT s.expires_at, u.uid, u.name, u.avatar_updated_at
       FROM sessions s JOIN users u ON u.uid = s.uid
      WHERE s.token_hash = ?`
  ).bind(await sha256Hex(h.slice(7))).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { uid: row.uid, name: row.name, avatarUpdatedAt: row.avatar_updated_at };
}

// アイコン：本人が設定。最新の更新時刻を users に持たせ、画像本体は Turso の avatars に置く
async function putAvatar(req, env, me) {
  const parsed = parseImage(await readJson(req), MAX_AVATAR_B64, IMAGE_MIME);
  if (parsed.error) return fail(400, "invalid_image", parsed.error);

  const now = Date.now();
  await ensureTursoSchema(env);
  await tursoExec(env, [{
    sql: `INSERT INTO avatars (uid, mime, data, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (uid) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`,
    args: [me.uid, parsed.value.mime, parsed.value.data, now],
  }]);
  await env.DB.prepare("UPDATE users SET avatar_updated_at = ? WHERE uid = ?").bind(now, me.uid).run();
  return json({ ok: true, updatedAt: now });
}

async function getAvatar(uid, env) {
  await ensureTursoSchema(env);
  const row = await tursoFirst(env, "SELECT mime, data, updated_at FROM avatars WHERE uid = ?", [uid]);
  if (row) return json({ mime: row.mime, data: row.data, updatedAt: row.updated_at });

  // v5 以前に D1 へ保存したアイコンの読み出し（移行の間だけ）
  const legacy = await env.DB.prepare("SELECT mime, data, updated_at FROM avatars WHERE uid = ?").bind(uid).first();
  if (!legacy) return fail(404, "not_found", "アイコンがありません");
  return json({ mime: legacy.mime, data: legacy.data, updatedAt: legacy.updated_at });
}

// プロフィールの変更。送った項目だけを変える（空文字・null は「未設定」に戻す）
const optText = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

async function patchMe(req, env, me) {
  const b = await readJson(req);
  const set = {};
  if (b && "name" in b) {
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name || name.length > 20) return fail(400, "invalid_request", "名前は1〜20文字で入力してください");
    set.name = name;
  }
  if (b && "bio" in b) {
    const bio = optText(b.bio);
    if (bio && bio.length > 200) return fail(400, "invalid_request", "自己紹介は200文字までです");
    set.bio = bio;
  }
  if (b && "birthday" in b) {
    const birthday = optText(b.birthday);
    if (birthday && !BIRTHDAY_RE.test(birthday)) return fail(400, "invalid_request", "誕生日は MM-DD の形式で送ってください");
    set.birthday = birthday;
  }
  if (b && "url" in b) {
    const url = optText(b.url);
    if (url && !URL_RE.test(url)) return fail(400, "invalid_request", "URLは http:// か https:// で始めてください");
    set.url = url;
  }
  if (b && "urlText" in b) {
    const urlText = optText(b.urlText);
    if (urlText && urlText.length > 30) return fail(400, "invalid_request", "URLの表示文字は30文字までです");
    set.urlText = urlText;
  }
  const cols = { name: "name", bio: "bio", birthday: "birthday", url: "url", urlText: "url_text" };
  const keys = Object.keys(set);
  if (keys.length === 0) return fail(400, "invalid_request", "変更する項目がありません");
  await env.DB.prepare(`UPDATE users SET ${keys.map((k) => `${cols[k]} = ?`).join(", ")} WHERE uid = ?`)
    .bind(...keys.map((k) => set[k]), me.uid).run();
  return json({ ok: true, ...profileDto(await profileRow(env, me.uid)) });
}

const PROFILE_COLUMNS = "uid, name, avatar_updated_at, bio, birthday, url, url_text, last_seen";

async function profileRow(env, uid) {
  return env.DB.prepare(`SELECT ${PROFILE_COLUMNS} FROM users WHERE uid = ?`).bind(uid).first();
}

// 公開するプロフィール（オンライン状態と最終確認時刻を含む）
function profileDto(r) {
  const lastSeen = Number(r.last_seen ?? 0);
  return {
    uid: r.uid,
    name: r.name,
    avatarUpdatedAt: r.avatar_updated_at ?? 0,
    bio: r.bio ?? null,
    birthday: r.birthday ?? null,
    url: r.url ?? null,
    urlText: r.url_text ?? null,
    online: lastSeen > Date.now() - ONLINE_WINDOW_MS,
    lastSeenAt: lastSeen,
  };
}

// 在席の合図（アプリが動いている間、30秒ごとに送る）
async function presence(env, me) {
  await env.DB.prepare("UPDATE users SET last_seen = ? WHERE uid = ?").bind(Date.now(), me.uid).run();
  return json({ ok: true });
}

// 相手のプロフィール・オンライン状態・公開鍵
async function getUser(uid, env, me) {
  const row = await env.DB.prepare(`SELECT ${PROFILE_COLUMNS}, public_key FROM users WHERE uid = ?`).bind(uid).first();
  if (!row) return fail(404, "not_found", "ユーザーが見つかりません");
  const blocked = await env.DB.prepare("SELECT 1 AS ok FROM user_blocks WHERE blocker_uid = ? AND blocked_uid = ?")
    .bind(me.uid, uid).first();
  return json({ ...profileDto(row), publicKey: row.public_key, blockedByMe: !!blocked });
}

// ---------- フレンド削除・ブロック（v10） ----------

// 友達を外す（申請の履歴も消す）。会話は残るが、友達でなくなると送信できなくなる。相手には「友達が変わった」と知らせる
async function removeFriend(uid, env, me) {
  if (uid === me.uid) return fail(400, "invalid_request", "自分は指定できません");
  await env.DB.prepare(
    `DELETE FROM friend_requests
      WHERE (from_uid = ? AND to_uid = ?) OR (from_uid = ? AND to_uid = ?)`
  ).bind(me.uid, uid, uid, me.uid).run();
  await notifyUser(env, uid, "friends");
  return json({ ok: true });
}

// ブロック：友達も外れ、以後どちらからも友達申請・メッセージができなくなる。相手には知らせない（ブロックの有無は見えない）
async function setBlock(uid, on, env, me) {
  if (uid === me.uid) return fail(400, "invalid_request", "自分は指定できません");
  if (on) {
    const target = await env.DB.prepare("SELECT uid FROM users WHERE uid = ?").bind(uid).first();
    if (!target) return fail(404, "not_found", "ユーザーが見つかりません");
    await env.DB.prepare(
      "INSERT INTO user_blocks (blocker_uid, blocked_uid, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
    ).bind(me.uid, uid, Date.now()).run();
    await env.DB.prepare(
      `DELETE FROM friend_requests
        WHERE (from_uid = ? AND to_uid = ?) OR (from_uid = ? AND to_uid = ?)`
    ).bind(me.uid, uid, uid, me.uid).run();
  } else {
    await env.DB.prepare("DELETE FROM user_blocks WHERE blocker_uid = ? AND blocked_uid = ?").bind(me.uid, uid).run();
  }
  return json({ ok: true, blockedByMe: on });
}

// どちらかがブロックしているか
async function isBlockedEither(env, a, b) {
  const row = await env.DB.prepare(
    "SELECT 1 AS ok FROM user_blocks WHERE (blocker_uid = ? AND blocked_uid = ?) OR (blocker_uid = ? AND blocked_uid = ?)"
  ).bind(a, b, b, a).first();
  return !!row;
}

// 公開鍵の登録（X25519 の公開鍵は 32 バイト → base64 は 44 文字）
async function putPublicKey(req, env, me) {
  const b = await readJson(req);
  const key = typeof b?.publicKey === "string" ? b.publicKey : "";
  if (key.length !== 44 || !/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    return fail(400, "invalid_key", "公開鍵の形式が不正です");
  }
  await env.DB.prepare("UPDATE users SET public_key = ? WHERE uid = ?").bind(key, me.uid).run();
  return json({ ok: true });
}

// ---------- フレンド申請（リアルタイム） ----------

// 一覧：友達（承認済み）・届いている申請・送った申請
async function listFriends(env, me) {
  const friendRows = (await env.DB.prepare(
    `SELECT u.uid, u.name, u.avatar_updated_at AS avatarAt, u.last_seen AS lastSeenAt,
            (SELECT a.chat_id FROM chat_members a
               JOIN chat_members b ON b.chat_id = a.chat_id
               JOIN chats c ON c.id = a.chat_id
              WHERE c.kind = 'dm' AND a.uid = ? AND b.uid = u.uid LIMIT 1) AS chatId
       FROM friend_requests f
       JOIN users u ON u.uid = CASE WHEN f.from_uid = ? THEN f.to_uid ELSE f.from_uid END
      WHERE f.status = 'accepted' AND (f.from_uid = ? OR f.to_uid = ?)
      ORDER BY u.name`
  ).bind(me.uid, me.uid, me.uid, me.uid).all()).results;
  const now = Date.now();
  const friends = friendRows.map((f) => ({
    uid: f.uid,
    name: f.name,
    avatarAt: f.avatarAt,
    chatId: f.chatId,
    online: Number(f.lastSeenAt ?? 0) > now - ONLINE_WINDOW_MS,
    lastSeenAt: Number(f.lastSeenAt ?? 0),
  }));

  const incoming = (await env.DB.prepare(
    `SELECT f.id, u.uid, u.name, u.avatar_updated_at AS avatarAt, f.created_at AS createdAt
       FROM friend_requests f JOIN users u ON u.uid = f.from_uid
      WHERE f.to_uid = ? AND f.status = 'pending'
      ORDER BY f.created_at DESC`
  ).bind(me.uid).all()).results;

  const outgoing = (await env.DB.prepare(
    `SELECT f.id, u.uid, u.name, u.avatar_updated_at AS avatarAt, f.created_at AS createdAt
       FROM friend_requests f JOIN users u ON u.uid = f.to_uid
      WHERE f.from_uid = ? AND f.status = 'pending'
      ORDER BY f.created_at DESC`
  ).bind(me.uid).all()).results;

  return json({ friends, incoming, outgoing });
}

// 招待IDで申請する。相手からも申請が来ていれば、その場で友達になる
async function sendFriendRequest(req, env, ctx, me) {
  if (!(await rateLimit(env, "friend:" + me.uid, 30, 60_000))) return fail(429, "rate_limited", "申請が多すぎます。少し待ってください");
  const b = await readJson(req);
  const code = String(b?.inviteCode ?? "").trim().toUpperCase();
  if (!code) return fail(400, "invalid_request", "IDを入力してください");

  const target = await env.DB.prepare("SELECT uid, name FROM users WHERE invite_code = ?").bind(code).first();
  if (!target) return fail(404, "not_found", "IDが見つかりません");
  if (target.uid === me.uid) return fail(400, "invalid_request", "自分には申請できません");
  if (await isBlockedEither(env, me.uid, target.uid)) return fail(403, "blocked", "この相手には申請できません");

  const rows = (await env.DB.prepare(
    `SELECT id, from_uid, to_uid, status FROM friend_requests
      WHERE (from_uid = ? AND to_uid = ?) OR (from_uid = ? AND to_uid = ?)`
  ).bind(me.uid, target.uid, target.uid, me.uid).all()).results;

  if (rows.some((r) => r.status === "accepted")) {
    return json({ status: "friends", chatId: await dmChatId(env, me.uid, target.uid) });
  }
  const theirs = rows.find((r) => r.from_uid === target.uid && r.status === "pending");
  if (theirs) {
    const chatId = await acceptRow(env, ctx, theirs, me.name);
    return json({ status: "friends", chatId });
  }
  const mine = rows.find((r) => r.from_uid === me.uid && r.status === "pending");
  if (mine) return json({ status: "pending", id: mine.id });

  // 新規、または以前「拒否」された申請を出し直す
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO friend_requests (id, from_uid, to_uid, status, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?)
     ON CONFLICT (from_uid, to_uid) DO UPDATE SET
       id = excluded.id, status = 'pending', created_at = excluded.created_at, updated_at = excluded.updated_at`
  ).bind(id, me.uid, target.uid, now, now).run();

  ctx.waitUntil(
    Promise.allSettled([
      notifyUser(env, target.uid, "friends"),
      pushToUser(env, target.uid, { title: me.name, body: "フレンド申請が届きました", type: "friend_request", chatId: "" }),
    ])
  );
  return json({ status: "pending", id }, 201);
}

async function acceptFriendRequest(id, env, ctx, me) {
  const row = await env.DB.prepare(
    "SELECT id, from_uid, to_uid, status FROM friend_requests WHERE id = ? AND to_uid = ? AND status = 'pending'"
  ).bind(id, me.uid).first();
  if (!row) return fail(404, "not_found", "申請が見つかりません");
  const chatId = await acceptRow(env, ctx, row, me.name);
  return json({ ok: true, chatId });
}

async function declineFriendRequest(id, env, me) {
  const r = await env.DB.prepare(
    "UPDATE friend_requests SET status = 'declined', updated_at = ? WHERE id = ? AND to_uid = ? AND status = 'pending'"
  ).bind(Date.now(), id, me.uid).run();
  if (!r.meta?.changes) return fail(404, "not_found", "申請が見つかりません");
  return json({ ok: true });
}

// 送った申請の取り消し
async function cancelFriendRequest(id, env, me) {
  const r = await env.DB.prepare(
    "DELETE FROM friend_requests WHERE id = ? AND from_uid = ? AND status = 'pending'"
  ).bind(id, me.uid).run();
  if (!r.meta?.changes) return fail(404, "not_found", "申請が見つかりません");
  return json({ ok: true });
}

// 申請を承認：友達にして、1対1チャットを用意する（両者に招待イベントが届く）
async function acceptRow(env, ctx, row, acceptorName) {
  await env.DB.prepare("UPDATE friend_requests SET status = 'accepted', updated_at = ? WHERE id = ?")
    .bind(Date.now(), row.id).run();
  const { chatId, created } = await ensureDmChat(env, row.from_uid, row.to_uid);
  if (created) {
    const ev = inviteEvent(chatId, row.to_uid);
    const members = await insertEvent(env, ev);
    publish(env, ctx, members, row.to_uid, ev, acceptorName);
  }
  ctx.waitUntil(notifyUser(env, row.from_uid, "friends").catch(() => {}));
  return chatId;
}

async function areFriends(env, a, b) {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM friend_requests WHERE status = 'accepted'
        AND ((from_uid = ? AND to_uid = ?) OR (from_uid = ? AND to_uid = ?))`
  ).bind(a, b, b, a).first();
  return !!row;
}

// ---------- チャット一覧・既読 ----------

// 自分のチャット一覧（メンバーの名前・アイコン・既読位置つき）。端末はこれを正として同期する
async function listChats(env, me) {
  const chats = (await env.DB.prepare(
    `SELECT c.id, c.kind, c.name, c.avatar_updated_at AS avatarUpdatedAt FROM chats c
       JOIN chat_members m ON m.chat_id = c.id
      WHERE m.uid = ?
      ORDER BY c.created_at DESC`
  ).bind(me.uid).all()).results;

  const rows = (await env.DB.prepare(
    `SELECT m.chat_id AS chatId, u.uid, u.name, u.avatar_updated_at AS avatarAt, m.read_seq AS readSeq
       FROM chat_members m JOIN users u ON u.uid = m.uid
      WHERE m.chat_id IN (SELECT chat_id FROM chat_members WHERE uid = ?)`
  ).bind(me.uid).all()).results;

  const byChat = new Map();
  for (const r of rows) {
    if (!byChat.has(r.chatId)) byChat.set(r.chatId, []);
    byChat.get(r.chatId).push({ uid: r.uid, name: r.name, avatarUpdatedAt: r.avatarAt, readSeq: r.readSeq });
  }
  return json({
    chats: chats.map((c) => ({
      chatId: c.id,
      kind: c.kind,
      name: c.name,
      avatarUpdatedAt: c.avatarUpdatedAt ?? 0,
      members: byChat.get(c.id) ?? [],
    })),
  });
}

// 既読：自分がここまで読んだ（seq 以下）。相手の画面に「既読」として出る
async function markRead(req, chatId, env, ctx, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");
  const b = await readJson(req);
  const seq = Number(b?.seq);
  if (!Number.isInteger(seq) || seq < 0) return fail(400, "invalid_request", "seq が不正です");

  await env.DB.prepare("UPDATE chat_members SET read_seq = MAX(read_seq, ?) WHERE chat_id = ? AND uid = ?")
    .bind(seq, chatId, me.uid).run();

  // 相手の端末に「既読が変わった」と知らせる（相手は同期APIで既読を取り直す）
  const others = (await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ? AND uid <> ?")
    .bind(chatId, me.uid).all()).results.map((r) => r.uid);
  ctx.waitUntil(Promise.allSettled(others.map((uid) => notifyUser(env, uid, "sync"))));
  return json({ ok: true });
}

// ---------- グループ ----------

// グループを作る（メンバーは友達だけ）
async function createGroup(req, env, ctx, me) {
  const b = await readJson(req);
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || name.length > MAX_GROUP_NAME) return fail(400, "invalid_request", "グループ名は1〜30文字で入力してください");

  const uids = uniqueUids(b?.memberUids, me.uid);
  if (uids.length < 1) return fail(400, "invalid_request", "メンバーを1人以上選んでください");
  if (uids.length + 1 > MAX_GROUP_MEMBERS) return fail(400, "invalid_request", `メンバーは最大${MAX_GROUP_MEMBERS}人です`);
  for (const uid of uids) {
    if (!(await areFriends(env, me.uid, uid))) return fail(403, "forbidden", "友達だけをグループに追加できます");
  }

  // アイコン（任意）。作成と同時に保存する
  let avatar = null;
  if (b?.avatar !== undefined && b?.avatar !== null) {
    const parsed = parseImage(b.avatar, MAX_AVATAR_B64, IMAGE_MIME);
    if (parsed.error) return fail(400, "invalid_image", parsed.error);
    avatar = parsed.value;
  }

  const chatId = crypto.randomUUID();
  const now = Date.now();
  if (avatar) await putGroupAvatarRow(env, chatId, avatar, now);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO chats (id, created_at, kind, name, avatar_updated_at) VALUES (?, ?, 'group', ?, ?)")
      .bind(chatId, now, name, avatar ? now : 0),
    ...[me.uid, ...uids].map((uid) =>
      env.DB.prepare("INSERT INTO chat_members (chat_id, uid) VALUES (?, ?)").bind(chatId, uid)
    ),
  ]);

  const ev = inviteEvent(chatId, me.uid);
  const members = await insertEvent(env, ev);
  publish(env, ctx, members, me.uid, ev, name, "グループに招待されました");

  return json({ chatId, name, avatarUpdatedAt: avatar ? now : 0, members: await membersOf(env, chatId) }, 201);
}

// ---------- グループの名前・アイコン（v7） ----------

// 名前の変更（メンバーなら誰でも）。全員に「変わった」と知らせる（端末は一覧を取り直す）
async function renameGroup(req, chatId, env, ctx, me) {
  const group = await groupOf(env, chatId, me);
  if (group.error) return group.error;
  const b = await readJson(req);
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || name.length > MAX_GROUP_NAME) return fail(400, "invalid_request", "グループ名は1〜30文字で入力してください");
  await env.DB.prepare("UPDATE chats SET name = ? WHERE id = ?").bind(name, chatId).run();
  notifyMembers(env, ctx, chatId);
  return json({ ok: true, name });
}

// アイコンの変更（メンバーなら誰でも）
async function putGroupAvatar(req, chatId, env, ctx, me) {
  const group = await groupOf(env, chatId, me);
  if (group.error) return group.error;
  const parsed = parseImage(await readJson(req), MAX_AVATAR_B64, IMAGE_MIME);
  if (parsed.error) return fail(400, "invalid_image", parsed.error);
  const now = Date.now();
  await putGroupAvatarRow(env, chatId, parsed.value, now);
  await env.DB.prepare("UPDATE chats SET avatar_updated_at = ? WHERE id = ?").bind(now, chatId).run();
  notifyMembers(env, ctx, chatId);
  return json({ ok: true, updatedAt: now });
}

// アイコンの取得（メンバーのみ）。未設定なら 404
async function getGroupAvatar(chatId, env, me) {
  const group = await groupOf(env, chatId, me);
  if (group.error) return group.error;
  await ensureTursoSchema(env);
  const row = await tursoFirst(env, "SELECT mime, data, updated_at FROM group_avatars WHERE chat_id = ?", [chatId]);
  if (!row) return fail(404, "not_found", "アイコンがありません");
  return json({ mime: row.mime, data: row.data, updatedAt: row.updated_at });
}

async function putGroupAvatarRow(env, chatId, img, now) {
  await ensureTursoSchema(env);
  await tursoExec(env, [{
    sql: `INSERT INTO group_avatars (chat_id, mime, data, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (chat_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`,
    args: [chatId, img.mime, img.data, now],
  }]);
}

// グループであり、自分がメンバーであることを確かめる（違えば、返す応答を error に入れる）
async function groupOf(env, chatId, me) {
  if (!(await isMember(env, chatId, me.uid))) return { error: fail(403, "forbidden", "このチャットに参加していません") };
  const chat = await env.DB.prepare("SELECT kind FROM chats WHERE id = ?").bind(chatId).first();
  if (!chat || chat.kind !== "group") return { error: fail(400, "invalid_request", "グループではありません") };
  return { chat };
}

// メンバー全員へ「変わった」を知らせる（WebSocket の sync）
function notifyMembers(env, ctx, chatId) {
  ctx.waitUntil((async () => {
    const rows = (await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ?").bind(chatId).all()).results;
    await Promise.allSettled(rows.map((r) => notifyUser(env, r.uid, "sync")));
  })());
}

// ---------- テスト送信（v7）：自分の端末にプッシュ通知を送り、FCM の応答をそのまま返す ----------
async function testPush(env, me) {
  const rows = (await env.DB.prepare("SELECT fcm_token, updated_at FROM devices WHERE uid = ?").bind(me.uid).all()).results;
  if (rows.length === 0) {
    return json({ ok: false, devices: [], hint: "この端末のFCMトークンが登録されていません。アプリを開き直してください" });
  }
  const devices = [];
  for (const r of rows) {
    const res = await sendFcm(env, r.fcm_token, {
      title: "lynk", body: "テスト通知です", chatId: "", eventId: "test-" + Date.now(), type: "test",
    });
    if (res.status === "unregistered") await env.DB.prepare("DELETE FROM devices WHERE fcm_token = ?").bind(r.fcm_token).run();
    devices.push({ tokenTail: r.fcm_token.slice(-8), status: res.status, httpStatus: res.httpStatus, detail: res.detail });
  }
  return json({ ok: devices.some((d) => d.status === "ok"), devices });
}

// グループにメンバーを追加（友達だけ）
// グループからメンバーを外す（外された人が、自分で抜ける場合も同じ）。メンバーなら誰でも外せる
// 鍵は端末が作り直して配る（外された人は、以後の本文を読めない）
async function removeMember(chatId, uid, env, ctx, me) {
  const group = await groupOf(env, chatId, me);
  if (group.error) return group.error;
  if (!(await isMember(env, chatId, uid))) return fail(404, "not_found", "そのメンバーはいません");
  await env.DB.prepare("DELETE FROM chat_members WHERE chat_id = ? AND uid = ?").bind(chatId, uid).run();
  await env.DB.prepare("INSERT INTO chat_removed (chat_id, uid, removed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(chatId, uid, Date.now()).run();
  await env.DB.prepare("DELETE FROM event_recipients WHERE uid = ? AND event_id IN (SELECT id FROM events WHERE chat_id = ?)")
    .bind(uid, chatId).run();
  // 残ったメンバーと、外された人に「変わった」を知らせる（一覧を取り直す）
  notifyMembers(env, ctx, chatId);
  ctx.waitUntil(notifyUser(env, uid, "sync"));
  return json({ ok: true });
}

async function addMembers(req, chatId, env, ctx, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");
  const chat = await env.DB.prepare("SELECT kind, name FROM chats WHERE id = ?").bind(chatId).first();
  if (!chat || chat.kind !== "group") return fail(400, "invalid_request", "グループではありません");

  const b = await readJson(req);
  const uids = uniqueUids(b?.uids, me.uid);
  if (uids.length < 1) return fail(400, "invalid_request", "追加するメンバーを選んでください");

  const current = (await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ?").bind(chatId).all())
    .results.map((r) => r.uid);
  const fresh = uids.filter((u) => !current.includes(u));
  const removed = (await env.DB.prepare("SELECT uid FROM chat_removed WHERE chat_id = ?").bind(chatId).all()).results.map((r) => r.uid);
  if (fresh.some((u) => removed.includes(u))) return fail(403, "forbidden", "一度外された人は、このグループに戻れません");
  if (current.length + fresh.length > MAX_GROUP_MEMBERS) return fail(400, "invalid_request", `メンバーは最大${MAX_GROUP_MEMBERS}人です`);
  for (const uid of fresh) {
    if (!(await areFriends(env, me.uid, uid))) return fail(403, "forbidden", "友達だけをグループに追加できます");
  }

  if (fresh.length > 0) {
    await env.DB.batch(
      fresh.map((uid) => env.DB.prepare("INSERT INTO chat_members (chat_id, uid) VALUES (?, ?)").bind(chatId, uid))
    );
    const ev = inviteEvent(chatId, me.uid);
    const members = await insertEvent(env, ev);
    publish(env, ctx, members, me.uid, ev, chat.name, "メンバーが追加されました");
  }
  return json({ added: fresh, members: await membersOf(env, chatId) });
}

async function membersOf(env, chatId) {
  const rows = (await env.DB.prepare(
    `SELECT u.uid, u.name, u.avatar_updated_at AS avatarAt, m.read_seq AS readSeq
       FROM chat_members m JOIN users u ON u.uid = m.uid
      WHERE m.chat_id = ? ORDER BY u.name`
  ).bind(chatId).all()).results;
  return rows.map((r) => ({ uid: r.uid, name: r.name, avatarUpdatedAt: r.avatarAt, readSeq: r.readSeq }));
}

// ---------- メッセージ ----------

async function postEvent(req, chatId, env, ctx, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");
  if (!(await rateLimit(env, "event:" + me.uid, 240, 60_000))) return fail(429, "rate_limited", "送信が多すぎます。少し待ってください");
  // 1対1は、友達のあいだだけ送れる（友達を外した・ブロックされたあとは送れない）
  const kindRow = await env.DB.prepare("SELECT kind FROM chats WHERE id = ?").bind(chatId).first();
  if (kindRow?.kind === "dm") {
    const partner = await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ? AND uid <> ?")
      .bind(chatId, me.uid).first();
    if (!partner || !(await areFriends(env, me.uid, partner.uid))) {
      return fail(403, "not_friends", "友達ではないため、送信できません");
    }
  }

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
    text: typeof b.text === "string" && b.text.length > 0 ? b.text : null,
    replyToId: str(b.replyToId, 64),
    replyPreview: str(b.replyPreview, 100),
    targetId: str(b.targetId, 64),
    emoji: str(b.emoji, 32),
    action: null,
    image: null,
    // true の本文は、プッシュ通知を出さない（メッセージの編集など）。同期の合図は送る
    silent: (b.type === "text" || b.type === "call") && b.silent === true,
  };

  if (b.type === "text" && !ev.text) return fail(400, "invalid_request", "本文がありません");
  if (ev.text && ev.text.length > 8000) return fail(400, "too_large", "本文が長すぎます");
  if (b.type === "call" && !ev.text) return fail(400, "invalid_request", "通話チャンネルがありません");

  if (b.type === "image") {
    // 画像（image/*）と音声（audio/*）。音声は mime で判別する
    const isAudio = typeof b.image?.mime === "string" && b.image.mime.startsWith("audio/");
    const parsed = parseImage(b.image, isAudio ? MAX_VOICE_B64 : MAX_CHAT_IMAGE_B64, ATTACHMENT_MIME);
    if (parsed.error) return fail(400, "invalid_image", parsed.error);
    ev.image = parsed.value;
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

  // 本体（画像・音声）は先に Turso へ。失敗したらイベントは作らず、端末は同じIDで再送できる
  if (ev.image) await putChatMedia(env, ev, chatId);
  const members = await insertEvent(env, ev);

  // 通知の見出し：グループならグループ名、1対1なら送信者名
  const chat = await env.DB.prepare("SELECT kind, name FROM chats WHERE id = ?").bind(chatId).first();
  if (chat?.kind === "group") {
    publish(env, ctx, members, me.uid, ev, chat.name, `${me.name}: 新しいメッセージ`);
  } else {
    publish(env, ctx, members, me.uid, ev, me.name);
  }

  const row = await env.DB.prepare("SELECT seq FROM events WHERE id = ?").bind(b.id).first();
  return json({ ok: true, seq: row.seq }, 201);
}

// イベント・配送行・画像を1つのトランザクション（batch）で書く
async function insertEvent(env, ev) {
  const now = Date.now();
  const members = (await env.DB.prepare("SELECT uid FROM chat_members WHERE chat_id = ?").bind(ev.chatId).all())
    .results.map((r) => r.uid);

  const stmts = [
    env.DB.prepare(
      `INSERT INTO events (id, chat_id, sender_id, type, text, reply_to_id, reply_preview,
                           target_id, emoji, action, has_image, media_mime, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      ev.id, ev.chatId, ev.senderId, ev.type,
      ev.text ?? null, ev.replyToId ?? null, ev.replyPreview ?? null,
      ev.targetId ?? null, ev.emoji ?? null, ev.action ?? null,
      ev.image ? 1 : 0, ev.image?.mime ?? null, now, now + EVENT_TTL_MS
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

// 画像・音声の本体を Turso に保存（イベントと同じ期限で消す）
async function putChatMedia(env, ev, chatId) {
  await ensureTursoSchema(env);
  const now = Date.now();
  await tursoExec(env, [{
    sql: `INSERT INTO chat_media (event_id, chat_id, mime, data, size_bytes, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [ev.id, chatId, ev.image.mime, ev.image.data, base64Size(ev.image.data), now, now + EVENT_TTL_MS],
  }]);
}

function inviteEvent(chatId, senderId) {
  return {
    id: crypto.randomUUID(), chatId, senderId, type: "invite",
    text: null, replyToId: null, replyPreview: null, targetId: null, emoji: null, action: null, image: null,
  };
}

// 送信者以外のメンバーへ：WebSocket の通知と、FCM の通知
function publish(env, ctx, members, senderId, ev, title, bodyOverride) {
  const data = {
    title,
    body: bodyOverride ?? pushBody(ev),
    chatId: ev.chatId,
    eventId: ev.id,
    type: ev.type,
  };
  ctx.waitUntil(
    Promise.allSettled(
      members
        .filter((uid) => uid !== senderId)
        .map(async (uid) => {
          await notifyUser(env, uid, "sync");
          if (PUSH_TYPES.has(ev.type) && !ev.silent) await pushToUser(env, uid, data);
        })
    )
  );
}

function pushBody(ev) {
  switch (ev.type) {
    case "image": return ev.image?.mime?.startsWith("audio/") ? "ボイスメッセージが届きました" : "画像が届きました";
    case "call": return "通話の招待があります";
    case "invite": return "チャットが始まりました";
    default: return "新しいメッセージ";
  }
}

async function getChatImage(chatId, eventId, env, me) {
  if (!(await isMember(env, chatId, me.uid))) return fail(403, "forbidden", "このチャットに参加していません");
  await ensureTursoSchema(env);
  const row = await tursoFirst(env, "SELECT mime, data FROM chat_media WHERE event_id = ? AND chat_id = ?", [eventId, chatId]);
  if (row) return json({ mime: row.mime, data: row.data });

  // v5 以前に D1 へ保存した画像（移行の間だけ）
  const legacy = await env.DB.prepare(
    "SELECT mime, data FROM chat_images WHERE event_id = ? AND chat_id = ?"
  ).bind(eventId, chatId).first();
  if (!legacy) return fail(404, "not_found", "画像が見つかりません");
  return json({ mime: legacy.mime, data: legacy.data });
}

// ---------- 同期・配送 ----------

async function sync(url, env, me) {
  const after = Number(url.searchParams.get("after") || 0);
  const limit = Math.min(Number(url.searchParams.get("limit") || 200), 500);

  const rows = (await env.DB.prepare(
    `SELECT r.seq, e.id, e.chat_id, e.sender_id, u.name AS sender_name, u.avatar_updated_at AS sender_avatar_at,
            e.type, e.text, e.reply_to_id, e.reply_preview, e.target_id, e.emoji, e.action,
            e.has_image, e.media_mime, e.created_at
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
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chat_images WHERE event_id = ?").bind(eventId),
    env.DB.prepare("DELETE FROM event_recipients WHERE event_id = ?").bind(eventId),
    env.DB.prepare("DELETE FROM events WHERE id = ?").bind(eventId),
  ]);
  try {
    await tursoExec(env, [{ sql: "DELETE FROM chat_media WHERE event_id = ?", args: [eventId] }]);
  } catch (e) {
    console.error("turso purge failed (will be swept later)", e);
  }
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

async function agoraToken(url, env, me) {
  const channel = url.searchParams.get("channel") || "";
  const m = CALL_CHANNEL_RE.exec(channel);
  if (!m) return fail(400, "invalid_request", "channel が不正です");
  // 通話は、そのチャットのメンバーだけが参加できる（チャンネル名を知っていても、他人の通話には入れない）
  if (!(await isMember(env, m[1], me.uid))) return fail(403, "forbidden", "この通話には参加できません");
  return json({ token: buildAgoraToken(env, channel) });
}

// ---------- 定期掃除 ----------

async function cleanup(env) {
  const now = Date.now();

  // 期限切れイベント（受信されなかったもの）と、その画像を削除
  for (let round = 0; round < 10; round++) {
    const rows = (await env.DB.prepare("SELECT id FROM events WHERE expires_at < ? LIMIT 200").bind(now).all()).results;
    if (rows.length === 0) break;
    for (const r of rows) await purge(env, r.id);
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM rate_counters WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM devices WHERE updated_at < ?").bind(now - DEVICE_TTL_MS),
  ]);

  try {
    await ensureTursoSchema(env);
    await tursoExec(env, [{ sql: "DELETE FROM chat_media WHERE expires_at < ?", args: [now] }]);
  } catch (e) {
    console.error("turso sweep failed", e);
  }
}

// ---------- 共通処理 ----------

// base64 の検証と上限チェック。成功なら { value: { mime, data } }
function parseImage(img, maxB64, allowed) {
  if (!img || typeof img !== "object") return { error: "データがありません" };
  if (!allowed.has(img.mime)) return { error: "対応していない形式です" };
  const data = img.data;
  if (typeof data !== "string" || data.length === 0 || data.length > maxB64) {
    return { error: "サイズが上限を超えています" };
  }
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    return { error: "base64 の形式が不正です" };
  }
  return { value: { mime: img.mime, data } };
}

const base64Size = (b64) => Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

// 相手（ユーザー）の接続へ知らせる。msg は "sync" または "friends"
async function notifyUser(env, uid, msg = "sync") {
  const stub = env.USER_HUB.get(env.USER_HUB.idFromName(uid));
  await stub.fetch(`https://hub/notify?m=${msg}`, { method: "POST" });
}

async function pushToUser(env, uid, data) {
  const rows = (await env.DB.prepare("SELECT fcm_token FROM devices WHERE uid = ?").bind(uid).all()).results;
  for (const r of rows) {
    const result = await sendFcm(env, r.fcm_token, data);
    if (result.status === "unregistered") {
      await env.DB.prepare("DELETE FROM devices WHERE fcm_token = ?").bind(r.fcm_token).run();
    }
  }
}

async function isMember(env, chatId, uid) {
  const row = await env.DB.prepare("SELECT 1 FROM chat_members WHERE chat_id = ? AND uid = ?").bind(chatId, uid).first();
  return !!row;
}

// 2人の1対1チャット（無ければ作る）
async function dmChatId(env, a, b) {
  const row = await env.DB.prepare(
    `SELECT a.chat_id AS chatId FROM chat_members a
       JOIN chat_members b ON b.chat_id = a.chat_id
       JOIN chats c ON c.id = a.chat_id
      WHERE c.kind = 'dm' AND a.uid = ? AND b.uid = ? LIMIT 1`
  ).bind(a, b).first();
  return row ? row.chatId : null;
}

async function ensureDmChat(env, a, b) {
  const existing = await dmChatId(env, a, b);
  if (existing) return { chatId: existing, created: false };
  const chatId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO chats (id, created_at, kind) VALUES (?, ?, 'dm')").bind(chatId, Date.now()),
    env.DB.prepare("INSERT INTO chat_members (chat_id, uid) VALUES (?, ?), (?, ?)").bind(chatId, a, chatId, b),
  ]);
  return { chatId, created: true };
}

// 配列の uid を、重複・自分・不正な値を除いて返す（最大60件）
function uniqueUids(list, me) {
  if (!Array.isArray(list)) return [];
  const set = new Set();
  for (const u of list) {
    if (typeof u === "string" && u && u !== me && u.length <= 64) set.add(u);
    if (set.size >= 60) break;
  }
  return [...set];
}

function toDto(r) {
  return {
    seq: r.seq,
    id: r.id,
    chatId: r.chat_id,
    senderId: r.sender_id,
    senderName: r.sender_name,
    senderAvatarAt: r.sender_avatar_at,
    type: r.type,
    text: r.text,
    replyToId: r.reply_to_id,
    replyPreview: r.reply_preview,
    targetId: r.target_id,
    emoji: r.emoji,
    action: r.action,
    hasImage: r.has_image === 1,
    mime: r.media_mime ?? null,
    createdAt: r.created_at,
  };
}

const str = (v, max) => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);

async function readJson(req) {
  try {
    if (Number(req.headers.get("content-length") || 0) > MAX_BODY_BYTES) return null;
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// 一定時間あたりの回数を数える。上限を超えたら false
async function rateLimit(env, key, max, windowMs) {
  const now = Date.now();
  const id = `${key}:${Math.floor(now / windowMs)}`;
  await env.DB.prepare(
    `INSERT INTO rate_counters (id, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT (id) DO UPDATE SET count = count + 1`
  ).bind(id, now + windowMs * 2).run();
  const row = await env.DB.prepare("SELECT count FROM rate_counters WHERE id = ?").bind(id).first();
  return (row?.count ?? 0) <= max;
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
