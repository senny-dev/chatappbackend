// Turso（libSQL）に画像・アイコン・音声の本体（base64）を保存する小さなクライアント。
// Workers から HTTP（/v2/pipeline）で呼ぶ。追加パッケージは使わない。
//
// 必要な設定（wrangler secret または vars）:
//   TURSO_URL         例: libsql://chatapp-media-yourorg.turso.io
//   TURSO_AUTH_TOKEN  Turso のデータベース用トークン

// Turso 側の失敗。code で原因を分けて、アプリに分かる言葉で返せるようにする
export class TursoError extends Error {
  constructor(code, message, detail = "") {
    super(message);
    this.name = "TursoError";
    this.code = code; // not_configured | bad_url | unreachable | auth | http | sql
    this.detail = detail; // ログ用（応答には含めない）
  }
}

// 1リクエストで流す SQL の集まり。結果が1つでもエラーなら例外にする
export async function tursoExec(env, statements) {
  const { endpoint, token } = tursoConfig(env);
  const requests = statements.map((s) => ({
    type: "execute",
    stmt: { sql: s.sql, args: (s.args ?? []).map(toArg) },
  }));
  requests.push({ type: "close" });

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requests }),
    });
  } catch (e) {
    throw new TursoError("unreachable", "メディア保存先（Turso）に接続できません。TURSO_URL を確認してください", String(e));
  }
  if (!res.ok) {
    const detail = `turso http ${res.status}: ${(await res.text()).slice(0, 300)}`;
    if (res.status === 401 || res.status === 403) {
      throw new TursoError("auth", "メディア保存先（Turso）の認証に失敗しました。TURSO_AUTH_TOKEN を確認してください", detail);
    }
    throw new TursoError("http", `メディア保存先（Turso）がエラーを返しました（HTTP ${res.status}）。TURSO_URL を確認してください`, detail);
  }

  const body = await res.json().catch(() => null);
  if (!body || !Array.isArray(body.results)) {
    throw new TursoError("http", "メディア保存先（Turso）の応答が想定と違います。TURSO_URL を確認してください");
  }
  const results = [];
  for (const r of body.results) {
    if (r.type === "error") {
      throw new TursoError("sql", "メディア保存先（Turso）で保存・読み出しに失敗しました", r.error?.message ?? "unknown");
    }
    if (r.type === "ok" && r.response?.type === "execute") {
      results.push(decodeResult(r.response.result));
    }
  }
  // 最後の close の結果は含めない（execute の数だけ返す）
  return results.slice(0, statements.length);
}

// 1件だけ読む。無ければ null
export async function tursoFirst(env, sql, args = []) {
  const [r] = await tursoExec(env, [{ sql, args }]);
  return r.rows[0] ?? null;
}

// スキーマを作る（成功したら、同じ Worker の中では再実行しない）。
// Workers では別のリクエストの通信（Promise）を待てないため、覚えるのは「済んだかどうか」だけ
let schemaReady = false;
export async function ensureTursoSchema(env) {
  if (schemaReady) return;
  await tursoExec(env, SCHEMA_SQL.map((sql) => ({ sql })));
  schemaReady = true;
}

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS avatars (
     uid         TEXT PRIMARY KEY,
     mime        TEXT NOT NULL,
     data        TEXT NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS chat_media (
     event_id    TEXT PRIMARY KEY,
     chat_id     TEXT NOT NULL,
     mime        TEXT NOT NULL,
     data        TEXT NOT NULL,
     size_bytes  INTEGER NOT NULL,
     created_at  INTEGER NOT NULL,
     expires_at  INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_media_expires ON chat_media (expires_at)`,
  // v7：グループのアイコン（chat_id ごとに1枚）
  `CREATE TABLE IF NOT EXISTS group_avatars (
     chat_id     TEXT PRIMARY KEY,
     mime        TEXT NOT NULL,
     data        TEXT NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
];

// 設定値を整える（貼り付けたときに混ざりやすい、前後の空白・改行・引用符を取り除く）
function clean(v) {
  return String(v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
}

function tursoConfig(env) {
  const url = clean(env.TURSO_URL);
  const token = clean(env.TURSO_AUTH_TOKEN);
  if (!url || !token) {
    throw new TursoError("not_configured", "メディア保存先（Turso）が未設定です。TURSO_URL と TURSO_AUTH_TOKEN を設定してください");
  }
  if (!/^(libsql|https?):\/\//.test(url)) {
    throw new TursoError("bad_url", "TURSO_URL の形式が違います（libsql:// か https:// で始まる値にしてください）");
  }
  const base = url.replace(/^libsql:\/\//, "https://").replace(/\/+$/, "");
  return { endpoint: `${base}/v2/pipeline`, token };
}

// JS の値 → Turso の引数。整数は文字列で渡す仕様
function toArg(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number") return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  return { type: "text", value: String(v) };
}

// Turso の結果（{type,value} の配列）→ 普通の値の配列
function decodeResult(result) {
  const cols = (result.cols ?? []).map((c) => c.name);
  const rows = (result.rows ?? []).map((row) => {
    const obj = {};
    row.forEach((cell, i) => {
      obj[cols[i]] = decodeCell(cell);
    });
    return obj;
  });
  return { rows, affected: result.affected_row_count ?? 0 };
}

function decodeCell(cell) {
  switch (cell?.type) {
    case "null": return null;
    case "integer": return Number(cell.value);
    case "float": return Number(cell.value);
    default: return cell?.value ?? null;
  }
}
