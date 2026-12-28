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

async function getAccessToken(env) {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;

  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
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

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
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
  if (!res.ok) throw new Error(`fcm token error ${res.status}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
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
