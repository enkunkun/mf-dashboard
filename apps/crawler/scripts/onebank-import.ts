/**
 * ワンバンク (AI カード) の取引を MoneyForward の手動口座へ取り込む。
 *
 * paypay-import.ts の型: 取得は API (lib/onebank-api.ts) から直接行い、
 * 口座操作と明細登録は lib/mf-manual.ts の共通処理を使う。
 * 重複排除は balance_transaction の id を台帳 (data/onebank-synced-ids.json) に持つ。
 * 台帳は登録が成功した明細ごとに保存するので、途中でプロセスが落ちても
 * 登録済みの明細が次回に二重登録されることはない。
 * 未取込が 0 件で台帳に取込済みがある日は、ブラウザを起動せず残高照合だけで
 * 終える (shouldSkipMfAccess)。初回や --reset では従来どおり口座確認・作成を行う。
 *
 * この処理は `onebank-sync.ts`（本番の定期取込）からも `runOnebankImport()` として呼ばれる。
 *
 * 使い方:
 *   tsx --env-file=../../.env scripts/onebank-import.ts                 # dry-run
 *   tsx --env-file=../../.env scripts/onebank-import.ts --apply         # MFへ登録
 *   tsx --env-file=../../.env scripts/onebank-import.ts --reset --apply # 口座を作り直して全再取込
 */
import path from "node:path";
import { chromium } from "playwright";
import { loginWithAuthState } from "../src/auth/login.js";
import { createBrowserContext } from "../src/browser/context.js";
import { getCsrfToken } from "../src/hooks/helpers.js";
import {
  loadSyncedIds,
  resolveSyncedIdsPath,
  saveSyncedIds,
  shouldSkipMfAccess,
} from "../src/onebank.js";
import type { OnebankEntry } from "../src/onebank.js";
import {
  createCashFlow,
  deleteManualAccount,
  ensureManualAccount,
  resolveSubAccountHash,
} from "./lib/mf-manual.js";
import { ACCOUNT_ID, createClient } from "./lib/onebank-api.js";

const ACCOUNT = { name: "ワンバンク AIカード", categoryLabel: "電子マネー・プリペイド" } as const;
const projectRoot = path.resolve(import.meta.dirname, "../../..");
const syncedPath = resolveSyncedIdsPath(projectRoot);

export type OnebankImportOptions = {
  /** 実際に MoneyForward へ登録する。false なら dry-run。 */
  apply?: boolean;
  /** 口座を作り直す（既存の口座を削除し、台帳もクリア）。 */
  reset?: boolean;
  /** 登録件数の上限（テスト用）。 */
  limit?: number;
};

export type OnebankImportResult = {
  /** API から取得した取込対象の全件 (古い順)。 */
  entries: OnebankEntry[];
  /** 未取込だった件数。 */
  targetCount: number;
  imported: number;
  failed: number;
  /** 全件を取り込んだ場合に MF 口座が到達するはずの残高 (期首 0 前提の累積)。 */
  expectedBalance: number;
};

export async function runOnebankImport(
  options: OnebankImportOptions = {},
): Promise<OnebankImportResult> {
  const { apply = false, reset = false, limit } = options;

  const client = await createClient();
  const { entries, warnings } = await client.fetchAllEntries(ACCOUNT_ID);
  for (const w of warnings) console.warn(`⚠️ ${w}`);
  const expectedBalance = entries.reduce((sum, e) => sum + e.amount, 0);
  console.log(
    `取込対象 ${entries.length} 件（累積残高の見込み ¥${expectedBalance.toLocaleString()}）`,
  );

  let synced = reset ? new Set<string>() : loadSyncedIds(syncedPath);
  const targets = entries.filter((e) => !synced.has(e.txId));
  console.log(`未取込 ${targets.length} 件（取込済 ${synced.size}）`);
  for (const e of targets.slice(0, 5)) {
    console.log(
      `  ${e.date} ${e.isIncome ? "収入" : "支出"} ¥${Math.abs(e.amount).toLocaleString()} ${e.content} [${e.txId}]`,
    );
  }

  const result: OnebankImportResult = {
    entries,
    targetCount: targets.length,
    imported: 0,
    failed: 0,
    expectedBalance,
  };

  if (!apply && !reset) {
    console.log("\n--dry-run 完了（--apply を付けると書き込みます）");
    return result;
  }

  // 未取込 0 件で口座作成済み (台帳あり) の日はブラウザを起動しない。
  // 残高照合は呼び出し側 (onebank-sync) が API の値だけで行う。
  if (
    shouldSkipMfAccess({
      apply,
      reset,
      targetCount: targets.length,
      syncedCount: synced.size,
    })
  ) {
    console.log("未取込 0 件のため、MF へのアクセスをスキップします（残高照合のみ）");
    return result;
  }

  const browser = await chromium.launch({ headless: !process.env.HEADED });
  const context = await createBrowserContext(browser, { useAuthState: true });
  const page = await context.newPage();
  await loginWithAuthState(page, context);

  try {
    if (reset) {
      await deleteManualAccount(page, ACCOUNT.name);
      synced = new Set();
      saveSyncedIds(syncedPath, synced);
      console.log("台帳をクリアしました");
    }
    await ensureManualAccount(page, ACCOUNT);

    if (!apply) {
      console.log("--apply なしのため登録は行いません");
      return result;
    }

    const sub = await resolveSubAccountHash(page, ACCOUNT.name);
    const csrf = await getCsrfToken(page);
    if (!csrf) throw new Error("CSRF token not found");

    const toImport = limit ? targets.slice(0, limit) : targets;
    for (const [i, e] of toImport.entries()) {
      process.stdout.write(
        `[${i + 1}/${toImport.length}] ${e.date} ${e.isIncome ? "収入" : "支出"} ¥${Math.abs(e.amount).toLocaleString()} ${e.content} ... `,
      );
      const res = await createCashFlow(page, csrf, {
        sub,
        date: e.date,
        isIncome: e.isIncome,
        amount: Math.abs(e.amount),
        content: e.content,
      });
      if (res.ok) {
        result.imported++;
        synced.add(e.txId);
        // 1 件ごとに台帳を保存する: ここで落ちても、この明細は次回「取込済み」
        // として読み戻されるので二重登録にならない。
        saveSyncedIds(syncedPath, synced);
        process.stdout.write("OK\n");
      } else {
        result.failed++;
        process.stdout.write(`NG(${res.status})\n`);
      }
      await page.waitForTimeout(120);
    }
    console.log(`\n完了: OK=${result.imported} NG=${result.failed}`);
    return result;
  } finally {
    await browser.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const has = (f: string) => args.includes(f);
  const valueOf = (f: string) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const limitArg = valueOf("--limit");

  runOnebankImport({
    apply: has("--apply"),
    reset: has("--reset"),
    limit: limitArg ? Number(limitArg) : undefined,
  }).catch((err) => {
    console.error("error:", err);
    process.exit(1);
  });
}
