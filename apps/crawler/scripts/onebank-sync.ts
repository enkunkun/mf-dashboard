/**
 * ワンバンク (AI カード) の取引を取得し、MoneyForward へ差分取込する本番ジョブ。
 *
 * crawler コンテナの supercronic から毎日 1 回実行される想定。
 * トークンは 1Password（`OP_ONEBANK_ITEM`）から読むだけ (paypay-sync と同じ型)。
 * ワンバンクのトークンは実質無期限で、失効 (401) したら再サインインが必要。
 * WAF 遮断 (403) と失効 (401) は原因が違うので、メッセージを分けて失敗させる。
 *
 * 取込後は残高照合を行う: API の現在残高と、取込済み明細の累積 (期首 0 前提) が
 * ずれていたら exit 1 にして、既存の資産チェックに「取得失敗」として拾わせる。
 * 残高を黙って補正することはしない。
 *
 * 使い方:
 *   tsx --env-file=../../.env scripts/onebank-sync.ts            # 取得 + 取込 + 照合
 *   tsx --env-file=../../.env scripts/onebank-sync.ts --dry-run  # 取得と照合だけ (取込しない)
 */
import { ACCOUNT_ID, TokenExpiredError, WafBlockedError, createClient } from "./lib/onebank-api.js";
import { runOnebankImport } from "./onebank-import.js";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");

async function main(): Promise<void> {
  const client = await createClient();

  const accounts = await client.getAccounts();
  const target = accounts.find((a) => a.id === ACCOUNT_ID);
  if (!target) {
    throw new Error(
      `対象アカウント ${ACCOUNT_ID} が /v1/accounts にありません (取得 ${accounts.length} 件)`,
    );
  }
  const balance = await client.getBalance(ACCOUNT_ID);
  console.log(`ワンバンク残高: ¥${balance.toLocaleString()} (type=${target.type ?? "?"})`);

  const result = await runOnebankImport({ apply: !DRY_RUN });
  if (result.failed > 0) {
    throw new Error(`MF への登録に失敗した明細があります: ${result.failed} 件`);
  }

  // 残高照合: dry-run では未取込分が残るので、累積は「全件取込後の見込み」と比べる
  if (result.expectedBalance !== balance) {
    throw new Error(
      `残高が一致しません: API ¥${balance.toLocaleString()} / 明細の累積 ¥${result.expectedBalance.toLocaleString()}。` +
        `timeline に取込対象として読めていない取引がある可能性があります`,
    );
  }
  console.log(`残高照合: 一致 ¥${balance.toLocaleString()}`);
  if (DRY_RUN) console.log("--dry-run のため取込は行いませんでした");
}

main().catch((err) => {
  if (err instanceof WafBlockedError || err instanceof TokenExpiredError) {
    console.error(`error: ${err.message}`);
  } else {
    console.error("error:", err);
  }
  process.exit(1);
});
