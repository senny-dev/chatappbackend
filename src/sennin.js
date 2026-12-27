// 仙人アカウントのアクセストークンを検証し、ユーザー情報（sub, name）を返す
export async function verifySenninToken(env, accessToken) {
  const res = await fetch(`${env.SENNIN_BASE}/oauth/userinfo`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const info = await res.json();
  return info.sub ? { sub: info.sub, name: info.name || "ユーザー" } : null;
}
