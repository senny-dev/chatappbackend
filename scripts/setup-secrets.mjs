// Turso と通知（FCM）の secret を登録する。先に実際につないで確かめ、通ったものだけを登録する。
//   npm run setup
// 値は wrangler に標準入力で渡すので、コマンドの履歴には残らない。
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { tursoExec } from "../src/turso.js";
import { checkFcm } from "../src/fcm.js";

const rl = createInterface({ input: process.stdin, output: process.stdout });
// 前後の空白と、貼り付けやドラッグで付く引用符を取り除く
const ask = async (q) => (await rl.question(q)).trim().replace(/^& /, "").replace(/^["']+|["']+$/g, "");

const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const projectId = config.match(/"FCM_PROJECT_ID"\s*:\s*"([^"]+)"/)?.[1];

function putSecret(name, value) {
  return new Promise((resolve, reject) => {
    // Windows では npx が .cmd なので shell 経由で呼ぶ（引数は固定の名前だけ）
    const child = spawn(`npx wrangler secret put ${name}`, { shell: true, stdio: ["pipe", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${name} を登録できませんでした`))));
    child.stdin.end(value);
  });
}

async function setupTurso() {
  console.log("\n[1/2] Turso（画像・音声の保存先）");
  const env = {
    TURSO_URL: await ask("データベースの URL（libsql://... / Enter で飛ばす）: "),
  };
  if (!env.TURSO_URL) return false;
  env.TURSO_AUTH_TOKEN = await ask("データベースのトークン: ");
  // 読み書きの両方を確かめる（読み取り専用トークンはここで分かる）
  await tursoExec(env, [
    { sql: "CREATE TABLE IF NOT EXISTS _setup_check (n INTEGER)" },
    { sql: "INSERT INTO _setup_check (n) VALUES (1)" },
    { sql: "DROP TABLE _setup_check" },
  ]);
  console.log("→ 接続と書き込みに成功しました。登録します");
  await putSecret("TURSO_URL", env.TURSO_URL);
  await putSecret("TURSO_AUTH_TOKEN", env.TURSO_AUTH_TOKEN);
  return true;
}

async function setupFcm() {
  console.log("\n[2/2] 通知（Firebase のサービスアカウント）");
  const path = await ask("秘密鍵の .json ファイルの場所（ここへドラッグでも可 / Enter で飛ばす）: ");
  if (!path) return false;
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const env = { FCM_SERVICE_ACCOUNT: text, FCM_PROJECT_ID: projectId };
  await checkFcm(env);
  console.log("→ Google の認証に成功しました。登録します");
  await putSecret("FCM_SERVICE_ACCOUNT", JSON.stringify(JSON.parse(text)));
  return true;
}

let failed = false;
for (const step of [setupTurso, setupFcm]) {
  try {
    if (!(await step())) console.log("→ 飛ばしました");
  } catch (e) {
    failed = true;
    console.error(`× ${e.message}${e.detail ? `\n  詳細: ${e.detail}` : ""}`);
  }
}
rl.close();
console.log(
  failed
    ? "\n失敗した項目があります。直してから、もう一度 npm run setup を実行してください。"
    : "\n続けて npm run db:migrate と npm run deploy を実行し、DIAG_TOKEN を設定し、x-diag-token ヘッダ付きで /health?check=all を呼んで確かめてください。"
);
process.exitCode = failed ? 1 : 0;
