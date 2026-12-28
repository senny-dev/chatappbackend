// Turso（libSQL）に画像・アイコン・音声の本体（base64）を保存する小さなクライアント。
// Workers から HTTP（/v2/pipeline）で呼ぶ。追加パッケージは使わない。
//
// 必要な設定（wrangler secret または vars）:
//   TURSO_URL         例: libsql://chatapp-media-yourorg.turso.io
//   TURSO_AUTH_TOKEN  Turso のデータベース用トークン

// 1リクエストで流す SQL の集まり。結果が1つでもエラーなら例外にする
export async function tursoExec(env, statements) {
  const endpoint = tursoEndpoint(env);
  const requests = statements.map((s) => ({
    type: "execute",
    stmt: { sql: s.sql, args: (s.args ?? []).map(toArg) },
  }));
  requests.push({ type: "close" });

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) {
    throw new Error(`turso http ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  const body = await res.json();
  const results = [];
  for (const r of body.results ?? []) {
    if (r.type === "error") throw new Error(`turso sql error: ${r.error?.message ?? "unknown"}`);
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

// スキーマを一度だけ作る（同じ Worker の中では再実行しない）
let schemaReady = null;
export function ensureTursoSchema(env) {
  if (!schemaReady) {
    schemaReady = tursoExec(env, SCHEMA_SQL.map((sql) => ({ sql })))
      .catch((e) => {
        schemaReady = null; // 失敗したら次回また試す
        throw e;
      });
  }
  return schemaReady;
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

function tursoEndpoint(env) {
  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) throw new Error("TURSO_URL / TURSO_AUTH_TOKEN が未設定です");
  const base = env.TURSO_URL.replace(/^libsql:\/\//, "https://").replace(/\/+$/, "");
  return `${base}/v2/pipeline`;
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
