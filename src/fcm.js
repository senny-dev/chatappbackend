// FCM HTTP v1 API をサービスアカウントで直接呼ぶ（Firebase Functions は使わない）
let cached = null; // { token, exp }

// 戻り値：{ status: "ok" | "unregistered" | "error", httpStatus, detail }
export async function sendFcm(env, fcmToken, data) {
  let accessToken;
  try {
    accessToken = await getAccessToken(env);
  } catch (e) {
    return { status: "error", httpStatus: 0, detail: `access token: ${e.message}` };
  }
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: { token: fcmToken, data, android: { priority: "high" } },
    }),
  });
  if (res.ok) return { status: "ok", httpStatus: res.status, detail: "" };
  const text = await res.text();
  if (res.status === 404 || text.includes("UNREGISTERED")) {
    return { status: "unregistered", httpStatus: res.status, detail: text.slice(0, 300) };
  }
  console.error("fcm error", res.status, text);
  return { status: "error", httpStatus: res.status, detail: text.slice(0, 300) };
}

// 設定の間違いを、直し方の分かる言葉にする（secret の値は、一部でも文に含めない）
export class FcmConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FcmConfigError";
    this.code = code; // not_configured | not_json | wrong_file | wrong_project | bad_key | auth
  }
}

export function parseServiceAccount(env) {
  const raw = String(env.FCM_SERVICE_ACCOUNT ?? "").replace(/^\uFEFF/, "").trim();
  if (!raw) throw new FcmConfigError("not_configured", "FCM_SERVICE_ACCOUNT が未設定です");
  let sa;
  try {
    sa = JSON.parse(raw);
  } catch {
    throw new FcmConfigError(
      "not_json",
      "FCM_SERVICE_ACCOUNT が JSON ではありません。Firebase の「サービスアカウント」で作った .json ファイルの中身を、{ から } まで全部入れてください"
    );
  }
  if (sa?.type !== "service_account" || !sa.client_email || !sa.private_key) {
    throw new FcmConfigError(
      "wrong_file",
      "FCM_SERVICE_ACCOUNT がサービスアカウントの鍵ではありません（google-services.json ではなく、秘密鍵の .json です）"
    );
  }
  if (env.FCM_PROJECT_ID && sa.project_id !== env.FCM_PROJECT_ID) {
    throw new FcmConfigError(
      "wrong_project",
      `サービスアカウントのプロジェクトが違います。${env.FCM_PROJECT_ID} の鍵を入れてください`
    );
  }
  return sa;
}

// 設定が正しいかを、Google からアクセストークンを取って確かめる
export async function checkFcm(env) {
  await getAccessToken(env);
}

async function getAccessToken(env) {
  const sa = parseServiceAccount(env);
  if (cached && cached.exp > Date.now() + 60_000 && cached.email === sa.client_email) return cached.token;

  const now = Math.floor(Date.now() / 1000);
  const header = b64urlBytes(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64urlBytes(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })));
  const input = `${header}.${claims}`;

  let key;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pemToDer(sa.private_key),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new FcmConfigError("bad_key", "サービスアカウントの private_key が壊れています。鍵の .json を作り直してください");
  }
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  const assertion = `${input}.${b64urlBytes(new Uint8Array(sig))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    throw new FcmConfigError("auth", `Google が鍵を受け付けませんでした（HTTP ${res.status}）。鍵の .json を作り直してください`);
  }
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000, email: sa.client_email };
  return cached.token;
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function b64urlBytes(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
