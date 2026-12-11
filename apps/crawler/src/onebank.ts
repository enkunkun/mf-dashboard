import fs from "node:fs";
import path from "node:path";

/**
 * ワンバンク (SmartBank / 旧 B/43) API の応答を正規化する純粋ロジック。
 *
 * timeline の応答形式はアプリの非公開 API 由来で、フィールド名が将来変わる
 * 可能性があるため、各項目は候補キーを複数持つ防御的なマッピングにする。
 * 取込対象は「残高を動かす取引」だけであり、timeline には決済の承認履歴
 * (authorization 系) やお知らせも混ざるので、balance_transaction への
 * リンクを持つ行だけを対象にし、それ以外は理由付きでスキップする。
 */

export type OnebankEntry = {
  /** balance_transaction の id。重複排除のキー。 */
  txId: string;
  /** YYYY/MM/DD */
  date: string;
  /** 符号付き金額 (円)。収入は正、支出は負。 */
  amount: number;
  isIncome: boolean;
  content: string;
};

export type OnebankAccount = {
  id: string;
  type: string | null;
  name: string | null;
};

export type NormalizeResult =
  | { kind: "entry"; entry: OnebankEntry; needsDetail: boolean }
  | { kind: "skip"; reason: string; warning: boolean };

export type NormalizedTimelinePage = {
  entries: OnebankEntry[];
  /** needsDetail な entry の txId。詳細取得で補完する候補。 */
  detailIds: string[];
  skips: { reason: string; warning: boolean }[];
  hasNext: boolean;
  nextPageId: string | null;
};

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const n = Number(v.replace(/,/g, ""));
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/** item の種別文字列 (object / type / kind のいずれか)。判定用に小文字化する。 */
function itemType(item: Record<string, unknown>): string {
  return (pickString(item, ["object", "type", "item_type", "kind"]) ?? "").toLowerCase();
}

const TX_ID_KEYS = ["balance_transaction_id", "balanceTransactionId"];
const DATE_KEYS = ["created_at", "transaction_at", "occurred_at", "posted_at", "date"];
const TITLE_KEYS = [
  "title",
  "description",
  "content",
  "merchant_name",
  "counterparty_name",
  "name",
];
const AMOUNT_KEYS = ["amount", "value", "amount_jpy"];

/** balance_transaction 本体がネストされている場合のレコード。 */
function nestedTransaction(item: Record<string, unknown>): Record<string, unknown> | null {
  return asRecord(item.balance_transaction) ?? asRecord(item.balanceTransaction);
}

/** timeline 行から balance_transaction の id を引く。引けなければ null。 */
function extractBalanceTransactionId(item: Record<string, unknown>): string | null {
  const direct = pickString(item, TX_ID_KEYS);
  if (direct) return direct;

  const nested = nestedTransaction(item);
  if (nested) {
    const id = pickString(nested, ["id"]);
    if (id) return id;
  }

  const links = asRecord(item.links);
  if (links) {
    const id = pickString(links, TX_ID_KEYS) ?? pickString(links, ["balance_transaction"]);
    if (id) return id;
  }

  // 行自身が balance_transaction の場合
  if (itemType(item).includes("balance_transaction")) {
    const id = pickString(item, ["id"]);
    if (id) return id;
  }

  // resource_type / resource_id のペアで参照している場合
  const resourceType = (
    pickString(item, ["resource_type", "target_type", "linked_type"]) ?? ""
  ).toLowerCase();
  if (resourceType.includes("balance_transaction")) {
    const id = pickString(item, ["resource_id", "target_id", "linked_id"]);
    if (id) return id;
  }

  return null;
}

const INCOME_TOKENS = ["deposit", "charge", "income", "credit", "refund", "bonus", "interest"];
const EXPENSE_TOKENS = ["payment", "withdrawal", "debit", "purchase", "fee", "payout"];

/** 符号付き金額を引く。方向が分かるフィールドがあれば符号をそちらに合わせる。 */
function extractSignedAmount(item: Record<string, unknown>): number | null {
  const nested = nestedTransaction(item);
  const raw = pickNumber(item, AMOUNT_KEYS) ?? (nested ? pickNumber(nested, AMOUNT_KEYS) : null);
  if (raw === null || raw === 0) return null;

  const direction = (
    pickString(item, ["direction", "flow", "side"]) ??
    (nested ? pickString(nested, ["direction", "flow", "side"]) : null) ??
    ""
  ).toLowerCase();
  if (["out", "expense", "debit", "withdrawal", "payment"].includes(direction))
    return -Math.abs(raw);
  if (["in", "income", "credit", "deposit"].includes(direction)) return Math.abs(raw);

  const type = itemType(item);
  if (EXPENSE_TOKENS.some((t) => type.includes(t))) return -Math.abs(raw);
  if (INCOME_TOKENS.some((t) => type.includes(t))) return Math.abs(raw);

  // 方向が分からなければ API が返す符号をそのまま信じる (正は収入扱い)
  return raw;
}

/** ISO 日時や YYYY-MM-DD を MF 登録用の YYYY/MM/DD にする。 */
export function toOnebankDate(value: string | null): string | null {
  if (!value) return null;
  const m = value.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (!m) return null;
  return `${m[1]}/${m[2]}/${m[3]}`;
}

function extractDate(item: Record<string, unknown>): string | null {
  const nested = nestedTransaction(item);
  return (
    toOnebankDate(pickString(item, DATE_KEYS)) ??
    (nested ? toOnebankDate(pickString(nested, DATE_KEYS)) : null)
  );
}

function extractTitle(item: Record<string, unknown>): string | null {
  const nested = nestedTransaction(item);
  return pickString(item, TITLE_KEYS) ?? (nested ? pickString(nested, TITLE_KEYS) : null);
}

const FALLBACK_CONTENT = "ワンバンク取引";

/**
 * timeline の 1 行を取込対象に正規化する。
 * balance_transaction へのリンクが無い行は対象外 (skip)。
 * リンクはあるが金額・日付が読めない行は needsDetail として返し、
 * 呼び出し側が balance_transactions/{id} で補完できるようにする。
 */
export function normalizeTimelineItem(raw: unknown): NormalizeResult {
  const item = asRecord(raw);
  if (!item) return { kind: "skip", reason: "行がオブジェクトではない", warning: true };

  const type = itemType(item);
  if (type.includes("authorization")) {
    return { kind: "skip", reason: "authorization 系 (残高を動かさない)", warning: false };
  }
  if (["notice", "announcement", "news", "information", "campaign"].some((t) => type.includes(t))) {
    return { kind: "skip", reason: "お知らせ系", warning: false };
  }

  const txId = extractBalanceTransactionId(item);
  if (!txId) {
    // 金額らしきものがあるのにリンクが引けない行は、形式が変わった可能性があるので警告する
    const hasAmount = extractSignedAmount(item) !== null;
    return {
      kind: "skip",
      reason: "balance_transaction へのリンクが無い",
      warning: hasAmount,
    };
  }

  const amount = extractSignedAmount(item);
  const date = extractDate(item);
  const title = extractTitle(item);
  const needsDetail = amount === null || date === null;
  return {
    kind: "entry",
    needsDetail,
    entry: {
      txId,
      date: date ?? "",
      amount: amount ?? 0,
      isIncome: (amount ?? 0) > 0,
      content: title ?? FALLBACK_CONTENT,
    },
  };
}

/** balance_transactions/{id} の詳細応答で entry の不足分を補完する。 */
export function fillEntryFromDetail(entry: OnebankEntry, detailRaw: unknown): OnebankEntry {
  const detail = asRecord(detailRaw);
  if (!detail) return entry;
  const inner = asRecord(detail.data) ?? detail;
  const amount = entry.amount !== 0 ? entry.amount : extractSignedAmount(inner);
  const date = entry.date || extractDate(inner);
  return {
    ...entry,
    amount: amount ?? entry.amount,
    isIncome: (amount ?? entry.amount) > 0,
    date: date ?? entry.date,
    content:
      entry.content !== FALLBACK_CONTENT ? entry.content : (extractTitle(inner) ?? entry.content),
  };
}

function extractArray(body: Record<string, unknown>, keys: string[]): unknown[] {
  for (const k of keys) {
    const v = body[k];
    if (Array.isArray(v)) return v;
    const nested = asRecord(v);
    if (nested) {
      const inner = extractArray(nested, keys);
      if (inner.length) return inner;
    }
  }
  return [];
}

/** /v1/timeline の 1 ページ分を正規化する。 */
export function normalizeTimelinePage(bodyRaw: unknown): NormalizedTimelinePage {
  const body = asRecord(bodyRaw);
  const items: unknown[] = Array.isArray(bodyRaw)
    ? bodyRaw
    : body
      ? extractArray(body, ["data", "items", "timeline", "transactions", "results"])
      : [];

  const entries: OnebankEntry[] = [];
  const detailIds: string[] = [];
  const skips: { reason: string; warning: boolean }[] = [];
  for (const item of items) {
    const r = normalizeTimelineItem(item);
    if (r.kind === "entry") {
      entries.push(r.entry);
      if (r.needsDetail) detailIds.push(r.entry.txId);
    } else {
      skips.push({ reason: r.reason, warning: r.warning });
    }
  }

  const pagination = body ? (asRecord(body.pagination) ?? body) : null;
  const nextPageId = pagination
    ? pickString(pagination, ["next_page_id", "nextPageId", "next_cursor", "nextCursor"])
    : null;
  const hasNextFlag = pagination
    ? (pagination.has_next ?? pagination.hasNext ?? pagination.has_more)
    : undefined;
  return {
    entries,
    detailIds,
    skips,
    hasNext: typeof hasNextFlag === "boolean" ? hasNextFlag : nextPageId !== null,
    nextPageId,
  };
}

/** /v1/balance の応答から残高 (円) を引く。引けなければ null。 */
export function parseBalanceAmount(bodyRaw: unknown): number | null {
  const body = asRecord(bodyRaw);
  if (!body) return null;
  const direct = pickNumber(body, ["balance", "total_balance", "current_balance"]);
  if (direct !== null) return direct;
  const data = asRecord(body.data);
  if (data) {
    const nested = pickNumber(data, ["balance", "total_balance", "current_balance"]);
    if (nested !== null) return nested;
  }
  const balanceObj = asRecord(body.balance);
  if (balanceObj) return pickNumber(balanceObj, ["amount", "value", "total"]);
  return null;
}

/**
 * 取込済み台帳の置き場所。他の補助取得 (paypay 等) と同じく projectRoot/data
 * 配下に固定する。コンテナでは ./data ボリュームの中なので、コンテナを
 * 作り直しても台帳が残る。HOME や ONEBANK_DIR には依存しない。
 */
export function resolveSyncedIdsPath(projectRoot: string): string {
  return path.resolve(projectRoot, "data", "onebank-synced-ids.json");
}

/** 取込済み台帳を読み込む。ファイルが無い・壊れている場合は空として扱う。 */
export function loadSyncedIds(filePath: string): Set<string> {
  if (!fs.existsSync(filePath)) return new Set();
  try {
    return new Set(JSON.parse(fs.readFileSync(filePath, "utf8")) as string[]);
  } catch {
    return new Set();
  }
}

/**
 * 取込済み台帳を保存する。
 * 登録が成功した明細ごとに呼び出す前提: ループの途中でプロセスが落ちても、
 * 保存済みの明細は次回「取込済み」として読み戻され、二重登録にならない。
 */
export function saveSyncedIds(filePath: string, ids: Set<string>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify([...ids], null, 2));
}

export type MfAccessDecision = {
  /** --apply の実取込かどうか。 */
  apply: boolean;
  /** --reset (口座の作り直し) かどうか。 */
  reset: boolean;
  /** 未取込の件数。 */
  targetCount: number;
  /** 台帳にある取込済みの件数。 */
  syncedCount: number;
};

/**
 * MF (ブラウザ) へアクセスせず、API 側の残高照合だけで終えてよいか。
 * 安全側に倒し、次のすべてを満たす時だけ true にする:
 * - --apply の実取込である (dry-run はもともと MF へ書き込まないので対象外)
 * - --reset ではない (口座の作り直しには必ずブラウザが要る)
 * - 未取込が 0 件
 * - 台帳に取込済みが 1 件以上ある (= 口座は過去の実行で作成済み)
 * 初回 (台帳が無い・0 件) は MF 口座がまだ無い可能性があるので false にし、
 * 従来どおり口座の確認・作成を走らせる。
 */
export function shouldSkipMfAccess(decision: MfAccessDecision): boolean {
  return (
    decision.apply && !decision.reset && decision.targetCount === 0 && decision.syncedCount >= 1
  );
}

/** /v1/accounts の応答を口座一覧にする。 */
export function parseAccounts(bodyRaw: unknown): OnebankAccount[] {
  const body = asRecord(bodyRaw);
  const items: unknown[] = Array.isArray(bodyRaw)
    ? bodyRaw
    : body
      ? extractArray(body, ["data", "accounts", "items"])
      : [];
  const out: OnebankAccount[] = [];
  for (const raw of items) {
    const item = asRecord(raw);
    if (!item) continue;
    const id = pickString(item, ["id", "account_id"]);
    if (!id) continue;
    out.push({
      id,
      type: pickString(item, ["type", "account_type", "kind"]),
      name: pickString(item, ["name", "title", "label"]),
    });
  }
  return out;
}
