/**
 * PayPay 取引履歴を公式アプリの非公開 API から取得する。
 *
 * 実機アプリの UI 自動化を置き換えるためのモジュール。
 * ログインだけは実 Chrome (CDP) が必要（AWS WAF Bot Control のため）なので、
 * その部分は `paypay-login.ts` が担う。
 * トークンが手に入れば以降は素の HTTP で `app4.paypay.ne.jp/bff/*` を叩ける。
 *
 * 取得した CSV は `paypay_<from>_<to>.csv` として CSV ディレクトリに置くので、
 * 既存の CSV インポート（scripts/paypay-import.ts）がそのまま読める。
 */
import fs from "node:fs";
import path from "node:path";
import { parseWalletBilling, type PayPayBilling } from "../../src/paypay-billing.js";
import {
  PAYPAY_DIR,
  TOKENS_PATH,
  persistTokens,
  resolveTokens,
  type Tokens,
} from "./paypay-tokens.js";

export type { PayPayBilling };

export { PAYPAY_DIR, persistTokens, resolveTokens, TOKENS_PATH, type Tokens };

export const LOGIN_STATE_PATH = path.resolve(PAYPAY_DIR, "login-state.json");

export const ORIGIN = "https://app4.paypay.ne.jp";
export const CLIENT_ID = "pay2-mobile-app-client";
export const REDIRECT_URI = "paypay://oauth2/callback";

/**
 * アプリの版数。サーバ側の最低版数が上がると旧版は HTTP 200 のまま
 * resultCode "S1000" (!! Need setting App Store Url !!) を返す。
 * 2026-11-11 に下限が 5.72.2 になり、5.69.0 固定だったこのクライアントは
 * 静かに壊れた。下限がまた上がったら PAYPAY_CLIENT_VERSION で差し替える。
 */
export const CLIENT_VERSION = process.env.PAYPAY_CLIENT_VERSION ?? "5.72.2";

/** アプリの PayPayHttpHeaderFactory と同じヘッダ。Is-Emulator は自己申告できる。 */
export const baseHeaders = (): Record<string, string> => ({
  "User-Agent": `PaypayApp/${CLIENT_VERSION} Android17`,
  "Client-Type": "PAYPAYAPP",
  "Client-Version": CLIENT_VERSION,
  "Client-OS-Type": "ANDROID",
  "Client-OS-Version": "17.0.0",
  "Client-Mode": "PRODUCTION",
  Timezone: "Asia/Tokyo",
  "System-Locale": "ja",
  "Network-Status": "WIFI",
  "Is-Emulator": "false",
  "Device-Name": "Pixel 8a",
  "Device-Manufacturer-Name": "Google",
  "Device-Brand-Name": "google",
  "Device-Hardware-Name": "akita",
  "Client-UUID": "11111111-1111-1111-1111-111111111111",
  "Device-UUID": "11111111-1111-1111-1111-111111111111",
});

export type Report = {
  requestedAt: string;
  expiredAt: string;
  fileKey: string;
  fileSize: string | null;
  language: string;
  status: "COMPLETED" | "PROCESSING" | "FAILED" | string;
  targetFrom: string;
  targetTo: string;
};

/** accessToken を返す。期限切れ間近なら refresh する。 */
export async function accessToken(forceRefresh = false): Promise<string> {
  const tokens = await resolveTokens();
  // expiredAt は accessToken の失効時刻（ISO）。5 分の余裕を見る。
  const expired = tokens.expiredAt ? Date.parse(tokens.expiredAt) : 0;
  if (!forceRefresh && expired > Date.now() + 5 * 60_000) return tokens.accessToken;

  const res = await fetch(`${ORIGIN}/bff/v2/oauth2/refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...baseHeaders(),
    },
    body: new URLSearchParams({
      clientId: CLIENT_ID,
      refreshToken: tokens.refreshToken,
      tokenVersion: "v2",
    }),
  });
  const body = (await res.json()) as { payload?: Partial<Tokens> };
  if (!body.payload?.accessToken)
    throw new Error(`refresh 失敗: ${JSON.stringify(body).slice(0, 300)}`);
  const next: Tokens = {
    ...tokens,
    ...body.payload,
    refreshToken: body.payload.refreshToken ?? tokens.refreshToken,
    savedAt: new Date().toISOString(),
  } as Tokens;
  await persistTokens(next);
  return next.accessToken;
}

async function authHeaders(): Promise<Record<string, string>> {
  return { ...baseHeaders(), Authorization: `Bearer ${await accessToken()}` };
}

/**
 * BFF の resultCode を確認する。HTTP 200 でも S0000 以外は失敗であり、
 * 見逃すと「空の結果」として静かに壊れる (2026-11 の版数下限変更がそれ)。
 */
export function assertBffOk(body: unknown, operation: string): void {
  const header = (body as { header?: { resultCode?: string; resultMessage?: string } })?.header;
  if (header?.resultCode !== "S0000") {
    throw new Error(
      `${operation} 失敗: resultCode=${header?.resultCode ?? "(none)"} ${header?.resultMessage ?? ""} ${JSON.stringify(body).slice(0, 200)}`,
    );
  }
}

/** 取引履歴レポートの一覧（新しい順ではないので呼び出し側で並べる）。 */
export async function listReports(): Promise<Report[]> {
  const res = await fetch(`${ORIGIN}/bff/v1/getTransactionReportList`, {
    headers: await authHeaders(),
  });
  const body = (await res.json()) as { payload?: { reports?: Report[] } };
  assertBffOk(body, "getTransactionReportList");
  return body.payload?.reports ?? [];
}

/** 指定期間のレポート生成を依頼する（非同期。完成は listReports で確認）。 */
export async function generateReport(targetFrom: string, targetTo: string): Promise<void> {
  const res = await fetch(`${ORIGIN}/bff/v1/generateTransactionReport`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ targetFrom, targetTo }),
  });
  const body = (await res.json()) as {
    header?: { resultCode?: string; resultMessage?: string };
  };
  assertBffOk(body, "generateTransactionReport");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 指定期間の COMPLETED レポートを待つ（無ければ生成を依頼する）。 */
export async function ensureReport(
  targetFrom: string,
  targetTo: string,
  timeoutMs = 180_000,
): Promise<Report> {
  const find = (reports: Report[]) =>
    reports.find(
      (r) => r.status === "COMPLETED" && r.targetFrom === targetFrom && r.targetTo === targetTo,
    );

  const existing = find(await listReports());
  if (existing) return existing;

  await generateReport(targetFrom, targetTo);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(5_000);
    const reports = await listReports();
    const done = find(reports);
    if (done) return done;
    const failed = reports.find(
      (r) =>
        r.status !== "COMPLETED" &&
        r.status !== "PROCESSING" &&
        r.targetFrom === targetFrom &&
        r.targetTo === targetTo,
    );
    if (failed) throw new Error(`レポート生成が失敗しました: ${JSON.stringify(failed)}`);
  }
  throw new Error("レポート生成がタイムアウトしました");
}

/** レポート本体を取得する。downloadTransactionReport は署名付き S3 URL を返す 2 段構え。 */
export async function downloadReport(fileKey: string): Promise<Buffer> {
  const res = await fetch(
    `${ORIGIN}/bff/v1/downloadTransactionReport?fileKey=${encodeURIComponent(fileKey)}`,
    {
      headers: await authHeaders(),
    },
  );
  const body = (await res.json()) as { payload?: { url?: string } };
  assertBffOk(body, "downloadTransactionReport");
  const url = body.payload?.url;
  if (!url)
    throw new Error(
      `downloadTransactionReport が url を返しません: ${JSON.stringify(body).slice(0, 300)}`,
    );
  const csv = await fetch(url);
  if (!csv.ok) throw new Error(`S3 からの取得に失敗: HTTP ${csv.status}`);
  return Buffer.from(await csv.arrayBuffer());
}

/**
 * 指定期間の CSV を取得して書き出す。
 * 既定のファイル名は CSV インポートが拾えるよう `paypay_<from>_<to>.csv`。
 */
export async function fetchReportCsv(options: {
  from: string;
  to: string;
  outDir?: string;
  fileName?: string;
}): Promise<{ file: string; bytes: number; report: Report }> {
  const { from, to } = options;
  const outDir = options.outDir ?? PAYPAY_DIR;
  const report = await ensureReport(from, to);
  const csv = await downloadReport(report.fileKey);
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.resolve(outDir, options.fileName ?? `paypay_${from}_${to}.csv`);
  fs.writeFileSync(file, csv);
  return { file, bytes: csv.length, report };
}

/**
 * ウォレット表示から PayPayカードの請求情報 (BILLING 欄) を取得する。
 * 請求専用 API は無く、アプリのカードウィジェットが表示用に持っている値を読む。
 * 欄が無い・文言が変わって読めない場合は undefined を返す (呼び出し側で検知する)。
 */
export async function getWalletBilling(): Promise<PayPayBilling | undefined> {
  const res = await fetch(`${ORIGIN}/bff/v2/getWalletDisplayInfo?usingPaymentInfoV2=true`, {
    headers: await authHeaders(),
  });
  const body = (await res.json()) as { payload?: unknown };
  assertBffOk(body, "getWalletDisplayInfo");
  return parseWalletBilling(body.payload);
}
