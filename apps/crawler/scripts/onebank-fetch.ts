/**
 * ワンバンク API の疎通確認・取得内容の確認用 (手動実行)。
 *
 * トークンを解決し、アカウント・残高・timeline を取得して、取込対象として
 * 正規化された取引 (日付・金額・タイトル・txId) を表示するだけ。
 * MoneyForward には一切触らない。取込は onebank-import.ts / onebank-sync.ts。
 *
 * 使い方:
 *   tsx --env-file=../../.env scripts/onebank-fetch.ts           # 表示のみ
 *   tsx --env-file=../../.env scripts/onebank-fetch.ts --json    # 生応答も ONEBANK_DIR に保存
 */
import fs from "node:fs";
import path from "node:path";
import { ACCOUNT_ID, createClient } from "./lib/onebank-api.js";
import { ONEBANK_DIR } from "./lib/onebank-tokens.js";

const args = process.argv.slice(2);
const SAVE_JSON = args.includes("--json");

async function main(): Promise<void> {
  const client = await createClient();

  const accounts = await client.getAccounts();
  console.log(`アカウント: ${accounts.length} 件`);
  for (const a of accounts) {
    console.log(`  ${a.id} type=${a.type ?? "?"} name=${a.name ?? "?"}`);
  }

  const balance = await client.getBalance(ACCOUNT_ID);
  console.log(`残高 (${ACCOUNT_ID}): ¥${balance.toLocaleString()}`);

  const { entries, warnings } = await client.fetchAllEntries(ACCOUNT_ID);
  console.log(`取込対象: ${entries.length} 件`);
  for (const e of entries) {
    console.log(
      `  ${e.date} ${e.isIncome ? "収入" : "支出"} ¥${Math.abs(e.amount).toLocaleString()} ${e.content} [${e.txId}]`,
    );
  }
  for (const w of warnings) console.warn(`⚠️ ${w}`);

  if (SAVE_JSON) {
    fs.mkdirSync(ONEBANK_DIR, { recursive: true });
    const file = path.resolve(
      ONEBANK_DIR,
      `entries-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    );
    fs.writeFileSync(file, JSON.stringify({ accountId: ACCOUNT_ID, balance, entries }, null, 2));
    fs.chmodSync(file, 0o600);
    console.log(`保存: ${file}`);
  }
}

main().catch((err) => {
  console.error("error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
