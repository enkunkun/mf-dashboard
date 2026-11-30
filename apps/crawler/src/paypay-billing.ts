/**
 * PayPay アプリのウォレット表示 (getWalletDisplayInfo) に含まれる
 * PayPayカードの請求ウィジェット (BILLING) の解析。
 *
 * アプリ側に請求専用 API は無く、表示用の文字列として返るため、
 * ここで {対象月, 金額, 確定か, 支払い日} に変換する。
 * 文言が変わると壊れるので、変換できない場合は undefined を返し、
 * 呼び出し側で検知できるようにする。
 */

export interface PayPayBilling {
  /** 請求対象月 (yyyy-mm) */
  targetMonth: string;
  amount: number;
  confirmed: boolean;
  /** 支払い日 (yyyy-mm-dd) */
  paymentDate: string;
}

export interface ScheduledWithdrawal {
  amount: number;
  date: string | null;
  confirmed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** "支払い日: 2026年11月27日" → "2026-11-27" (ラベルが無い日付は拾わない) */
export function parsePaymentDate(headerName: string): string | undefined {
  const match = headerName.match(/支払い日[:：]?\s*(\d{4})年(\d{1,2})月(\d{1,2})日/u);
  if (!match) return undefined;
  const [, year, month, day] = match;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** "11月の請求金額" と支払い日から請求対象月 (yyyy-mm) を決める。 */
export function resolveTargetMonth(billingMonth: number, paymentDate: string): string {
  const [paymentYear, paymentMonth] = paymentDate.split("-").map(Number);
  // 12月分が1月に支払われるような年またぎだけ前年に寄せる。
  const year = billingMonth > paymentMonth ? paymentYear - 1 : paymentYear;
  return `${year}-${String(billingMonth).padStart(2, "0")}`;
}

export function parseWalletBilling(payload: unknown): PayPayBilling | undefined {
  if (!isRecord(payload)) return undefined;
  const widget = payload.ppcdWidgetV2;
  if (!isRecord(widget)) return undefined;
  const cards = widget.widgetCards;
  if (!Array.isArray(cards)) return undefined;

  for (const card of cards) {
    if (!isRecord(card) || !Array.isArray(card.items)) continue;
    for (const item of card.items) {
      if (!isRecord(item) || item.type !== "BILLING") continue;

      const name = textOf(item.name) ?? "";
      const monthMatch = name.match(/(\d{1,2})月の請求金額/u);
      const headerName = textOf(item.headerName) ?? "";
      const paymentDate = parsePaymentDate(headerName);
      const content = isRecord(item.content) ? item.content : undefined;
      const amountText = (textOf(content?.text) ?? "").replace(/[^\d]/gu, "");
      const statusLabel = isRecord(item.statusLabel) ? textOf(item.statusLabel.text) : undefined;

      if (!monthMatch || !paymentDate || amountText === "") return undefined;
      return {
        targetMonth: resolveTargetMonth(Number(monthMatch[1]), paymentDate),
        amount: Number(amountText),
        confirmed: statusLabel === "確定",
        paymentDate,
      };
    }
  }
  return undefined;
}

/**
 * 請求ウィジェットの値を「次回の引き落とし予定」に変換する。
 * 支払い日を過ぎた請求は次回ではないので、予定なしとして返す
 * (次月分がウィジェットに現れるまでは未確定の空欄が正しい)。
 */
export function toScheduledWithdrawal(
  billing: PayPayBilling | undefined,
  today: string,
): ScheduledWithdrawal {
  if (!billing || billing.paymentDate < today) {
    return { amount: 0, date: null, confirmed: false };
  }
  return { amount: billing.amount, date: billing.paymentDate, confirmed: billing.confirmed };
}
