/**
 * PayPayカードの確定請求 (金額・支払い日) を PayPay アプリ API から取得し、
 * mf-dashboard の DB (account_statuses) の引き落とし予定へ書き込む。
 *
 * PayPayカードは MF では手動口座で、詳細ページに引落情報が出ないため、
 * 通常の crawler 経路では予定が入らない。その穴埋めとして、
 * 既に PayPay 連携で使っているアプリ API のウォレット表示 (BILLING 欄) を読む。
 *
 * 使い方:
 *   tsx --env-file=../../.env scripts/paypay-billing-sync.ts            # 取得 + 書込
 *   tsx --env-file=../../.env scripts/paypay-billing-sync.ts --dry-run  # 取得だけ
 *
 * paypay-sync.ts からも runPayPayBillingSync() が呼ばれる (07:00 の日次ジョブ)。
 */
import { getDb, schema } from "@mf-dashboard/db";
import { eq } from "drizzle-orm";
import { toScheduledWithdrawal } from "../src/paypay-billing.js";
import { getWalletBilling } from "./lib/paypay-api.js";

const ACCOUNT_NAME = "PayPayカード";

function todayInTokyo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
}

export async function runPayPayBillingSync(options: { dryRun?: boolean } = {}): Promise<void> {
  const billing = await getWalletBilling();
  if (!billing) {
    // 欄が無いのか文言が変わったのかは区別できない。黙って成功にしない。
    throw new Error(
      "getWalletDisplayInfo に BILLING 欄が見つかりません (アプリの表示仕様が変わった可能性があります)",
    );
  }

  const scheduled = toScheduledWithdrawal(billing, todayInTokyo());
  console.log(
    `PayPayカード請求: ${billing.targetMonth}分 ${billing.amount.toLocaleString()}円 ` +
      `(確定=${billing.confirmed}, 支払い日=${billing.paymentDate}) → ` +
      `予定: ${scheduled.amount.toLocaleString()}円 / ${scheduled.date ?? "-"} / 確定=${scheduled.confirmed}`,
  );

  if (options.dryRun) {
    console.log("--dry-run のため DB へは書き込みません");
    return;
  }

  const db = getDb();
  const account = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(eq(schema.accounts.name, ACCOUNT_NAME))
    .get();
  if (!account) throw new Error(`口座が見つかりません: ${ACCOUNT_NAME}`);

  await db
    .update(schema.accountStatuses)
    .set({
      scheduledWithdrawalAmount: scheduled.amount,
      scheduledWithdrawalDate: scheduled.date,
      scheduledWithdrawalConfirmed: scheduled.confirmed,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.accountStatuses.accountId, account.id))
    .run();
  console.log(`✅ account_statuses を更新しました (accountId=${account.id})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPayPayBillingSync({ dryRun: process.argv.includes("--dry-run") }).catch((err) => {
    console.error("error:", err);
    process.exit(1);
  });
}
