/**
 * ワンバンク (SmartBank) の非公開 API クライアント。
 *
 * 認証は `Authorization: Bearer <access_token>` のみで、リクエスト署名は無い。
 * API の前段 WAF がクライアントの TLS 指紋で弾くものがあり、undici の fetch は
 * 403 になる一方、標準の node:https は通過する (lab-ub01 の crawler コンテナで
 * 実測)。そのためこのクライアントだけは fetch を使わず https.request で書く。
 * 保険として TLS の条件 (maxVersion / ciphers) も実測で通った値に固定する。
 *
 * 呼ぶのは閲覧系 GET のみ。トークンの値はログに出さない。
 */
import https from "node:https";
import {
  fillEntryFromDetail,
  normalizeTimelinePage,
  parseAccounts,
  parseBalanceAmount,
  type OnebankAccount,
  type OnebankEntry,
} from "../../src/onebank.js";
import { resolveTokens, type OnebankTokens } from "./onebank-tokens.js";

export { resolveTokens, type OnebankTokens };

export const API_ORIGIN = "https://api.b43.jp";

/** アプリの版数。サーバ側の最低版数が上がったら ONEBANK_APP_VERSION で差し替える。 */
export const APP_VERSION = process.env.ONEBANK_APP_VERSION ?? "37.0.2";

export const USER_AGENT =
  process.env.ONEBANK_USER_AGENT ?? `B43/${APP_VERSION} Android/14 (Pixel 11)`;

/** 取込対象のアカウント。既定は AI カード。 */
export const ACCOUNT_ID = process.env.ONEBANK_ACCOUNT_ID ?? "acct_5R4U5nrcbbOiGWUfiY4Gcd2L";

/** WAF に遮断された (403)。相手側の判定変更やクライアント更新で起こりうる。 */
export class WafBlockedError extends Error {
  constructor(path: string) {
    super(
      `ワンバンク API が 403 を返しました (WAF 遮断の可能性): GET ${path}。` +
        `クライアント指紋の判定が変わった可能性があります`,
    );
    this.name = "WafBlockedError";
  }
}

/** トークン失効 (401)。再サインインして 1Password の項目を差し替える必要がある。 */
export class TokenExpiredError extends Error {
  constructor(path: string) {
    super(
      `ワンバンク API が 401 を返しました (トークン失効): GET ${path}。` +
        `Mac で再サインインし、onebank-token-sync でトークンを差し替えてください`,
    );
    this.name = "TokenExpiredError";
  }
}

export class OnebankApiError extends Error {
  constructor(
    path: string,
    public status: number,
    bodySnippet: string,
  ) {
    super(`ワンバンク API エラー: GET ${path} -> HTTP ${status}: ${bodySnippet}`);
    this.name = "OnebankApiError";
  }
}

function requestJson(path: string, tokens: OnebankTokens, accountId?: string): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${tokens.accessToken}`,
    "X-B43-App-Version": APP_VERSION,
    "X-B43-Device-Platform": "android",
    "X-B43-Device-Platform-Version": "14",
    "X-B43-Device-Language": "ja",
    "X-B43-Device-Timezone": "Asia/Tokyo",
    "X-B43-Installation-Id": tokens.installationId,
    "User-Agent": USER_AGENT,
    Accept: "application/json",
  };
  if (accountId) headers["X-B43-Account-Id"] = accountId;

  return new Promise((resolve, reject) => {
    const req = https.request(
      `${API_ORIGIN}${path}`,
      {
        method: "GET",
        headers,
        // WAF 通過が実測できた条件に固定する (node:https 既定でも通るが、
        // node / OpenSSL の版上げで指紋が変わるのに備える)
        maxVersion: "TLSv1.2",
        ciphers: "DEFAULT",
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status === 403) return reject(new WafBlockedError(path));
          if (status === 401) return reject(new TokenExpiredError(path));
          if (status < 200 || status >= 300) {
            return reject(new OnebankApiError(path, status, text.slice(0, 200)));
          }
          try {
            resolve(JSON.parse(text) as unknown);
          } catch {
            reject(
              new OnebankApiError(path, status, `JSON として読めません: ${text.slice(0, 200)}`),
            );
          }
        });
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`ワンバンク API がタイムアウトしました: GET ${path}`)),
    );
    req.on("error", reject);
    req.end();
  });
}

export type OnebankClient = {
  getAccounts: () => Promise<OnebankAccount[]>;
  getBalance: (accountId: string) => Promise<number>;
  getTimelinePage: (
    accountId: string,
    nextPageId?: string,
  ) => Promise<ReturnType<typeof normalizeTimelinePage>>;
  getBalanceTransaction: (id: string, accountId: string) => Promise<unknown>;
  /** timeline を全ページ辿り、取込対象の entry を古い順で返す。 */
  fetchAllEntries: (accountId: string) => Promise<{ entries: OnebankEntry[]; warnings: string[] }>;
};

export async function createClient(): Promise<OnebankClient> {
  const tokens = await resolveTokens();

  const client: OnebankClient = {
    async getAccounts() {
      return parseAccounts(await requestJson("/v1/accounts", tokens));
    },

    async getBalance(accountId) {
      const body = await requestJson("/v1/balance", tokens, accountId);
      const balance = parseBalanceAmount(body);
      if (balance === null) {
        throw new Error(`残高の形式が読めません: ${JSON.stringify(body).slice(0, 200)}`);
      }
      return balance;
    },

    async getTimelinePage(accountId, nextPageId) {
      const params = new URLSearchParams({ limit: "50" });
      if (nextPageId) params.set("next_page_id", nextPageId);
      const body = await requestJson(`/v1/timeline?${params}`, tokens, accountId);
      return normalizeTimelinePage(body);
    },

    async getBalanceTransaction(id, accountId) {
      return requestJson(`/v1/balance_transactions/${encodeURIComponent(id)}`, tokens, accountId);
    },

    async fetchAllEntries(accountId) {
      const warnings: string[] = [];
      const byId = new Map<string, OnebankEntry>();
      let pageId: string | undefined;
      // 無限ループ防止の上限。通常は数ページで終わる。
      for (let page = 0; page < 200; page++) {
        const result = await client.getTimelinePage(accountId, pageId);
        for (const skip of result.skips) {
          if (skip.warning) warnings.push(`timeline の行をスキップ: ${skip.reason}`);
        }
        for (const entry of result.entries) {
          if (!byId.has(entry.txId)) byId.set(entry.txId, entry);
        }
        // 金額・日付が timeline 側で読めなかった行は詳細で補完する
        for (const txId of result.detailIds) {
          const entry = byId.get(txId);
          if (!entry) continue;
          const detail = await client.getBalanceTransaction(txId, accountId);
          const filled = fillEntryFromDetail(entry, detail);
          if (!filled.date || filled.amount === 0) {
            warnings.push(`明細 ${txId} の金額・日付が詳細でも読めませんでした`);
          }
          byId.set(txId, filled);
        }
        if (!result.hasNext || !result.nextPageId) break;
        pageId = result.nextPageId;
      }
      // API は新しい順。MF への登録は古い順にする。
      const entries = [...byId.values()].reverse();
      return { entries, warnings };
    },
  };
  return client;
}
