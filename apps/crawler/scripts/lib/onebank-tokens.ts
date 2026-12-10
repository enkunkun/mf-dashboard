import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getOpClient } from "../../src/auth/op-client.js";

/**
 * ワンバンクのトークン置き場 (paypay-tokens.ts の型)。
 * 既定は `~/.local/share/onebank-hook`（環境変数 `ONEBANK_DIR` で変更可）。
 * **このディレクトリはリポジトリに含めない**（トークンと明細が入るため）。
 *
 * ワンバンクの access_token は実質無期限でリフレッシュ機構が無いため、
 * 保存 (persist) は持たない。失効したら Mac 側で再サインインして
 * 1Password の項目を差し替える (onebank-token-sync)。
 */
export const ONEBANK_DIR =
  process.env.ONEBANK_DIR ?? path.join(os.homedir(), ".local", "share", "onebank-hook");
export const TOKEN_PATH = path.resolve(ONEBANK_DIR, "token.json");

/** 正規化後のトークン。 */
export type OnebankTokens = {
  accessToken: string;
  installationId: string;
};

/** 1Password / token.json に入っている生の形 (API 側の命名)。 */
type RawTokens = {
  access_token?: string;
  installation_id?: string;
  accessToken?: string;
  installationId?: string;
};

function toTokens(raw: RawTokens, source: string): OnebankTokens {
  const accessToken = raw.access_token ?? raw.accessToken;
  const installationId = raw.installation_id ?? raw.installationId;
  if (!accessToken || !installationId) {
    throw new Error(`${source} のトークンに access_token / installation_id が揃っていません`);
  }
  return { accessToken, installationId };
}

/**
 * 1Password をトークンの保管先として使うか。
 * `OP_ONEBANK_ITEM` が設定されていれば 1Password、無ければローカルのファイルを使う。
 */
export function isOpTokenStoreEnabled(): boolean {
  return Boolean(process.env.OP_ONEBANK_ITEM);
}

function opTokenRef(): string {
  const vault = process.env.OP_VAULT || "";
  const item = process.env.OP_ONEBANK_ITEM || "";
  const field = process.env.OP_ONEBANK_FIELD || "tokens";
  return `op://${vault}/${item}/${field}`;
}

/**
 * トークンを読み込む。1Password が設定されていればそこから、無ければファイルから。
 * トークンの値はログに出さない。
 */
export async function resolveTokens(): Promise<OnebankTokens> {
  if (isOpTokenStoreEnabled()) {
    const client = await getOpClient();
    const raw = await client.secrets.resolve(opTokenRef());
    if (!raw) throw new Error(`1Password のワンバンクのトークンが空です: ${opTokenRef()}`);
    return toTokens(JSON.parse(raw) as RawTokens, "1Password");
  }

  if (!fs.existsSync(TOKEN_PATH)) {
    throw new Error(
      `${TOKEN_PATH} がありません。OP_ONEBANK_ITEM を設定するか、` +
        `Mac で onebank-token-sync を実行して 1Password へ投入してください`,
    );
  }
  return toTokens(JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8")) as RawTokens, TOKEN_PATH);
}
