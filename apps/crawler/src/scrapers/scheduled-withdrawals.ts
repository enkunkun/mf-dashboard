import type { RegisteredAccounts } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { parseJapaneseNumber } from "../parsers.js";

const WITHDRAWAL_SUMMARY_PREFIXES = ["引き落とし予定額：", "引き落とし予定額合計："];

export interface ScheduledWithdrawalStatus {
  amount: number;
  confirmed: boolean;
  /** ISO 8601 (yyyy-mm-dd) date of the next scheduled withdrawal, when shown. */
  date?: string | null;
}

export function parseScheduledWithdrawalSummary(
  text: string,
): ScheduledWithdrawalStatus | undefined {
  const normalized = text.trim();
  const prefix = WITHDRAWAL_SUMMARY_PREFIXES.find((label) => normalized.startsWith(label));
  if (!prefix) return undefined;

  const value = normalized.slice(prefix.length).trim().normalize("NFKC");
  if (!/\d/u.test(value)) return { amount: 0, confirmed: false };
  return { amount: Math.max(0, parseJapaneseNumber(value)), confirmed: true };
}

export interface ScheduledWithdrawalCell {
  amount: number;
  date: string | null;
}

/**
 * Parses one cell of the per-card withdrawal table on the account detail
 * page. Cells look like "-294,666円\n(2026/12/10)"; a cell without a
 * scheduled withdrawal is "-".
 */
export function parseScheduledWithdrawalCell(text: string): ScheduledWithdrawalCell | undefined {
  const normalized = text.trim().normalize("NFKC");
  if (!/\d/u.test(normalized)) return undefined;

  const amount = Math.abs(parseJapaneseNumber(normalized));
  const dateMatch = normalized.match(/\((\d{4})\/(\d{2})\/(\d{2})\)/u);
  const date = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null;
  return { amount, date };
}

/**
 * Picks the account-level withdrawal date from the per-card cells: the
 * earliest dated withdrawal among rows that actually have an amount.
 */
export function pickScheduledWithdrawalDate(cellTexts: readonly string[]): string | null {
  const dates = cellTexts
    .flatMap((text) => {
      const cell = parseScheduledWithdrawalCell(text);
      return cell && cell.amount > 0 && cell.date !== null ? [cell.date] : [];
    })
    .sort();
  return dates[0] ?? null;
}

export async function getScheduledWithdrawalStatus(
  page: Page,
): Promise<ScheduledWithdrawalStatus | undefined> {
  const summaries = await page.locator("h1.heading-small").allTextContents();
  const summary = summaries
    .map(parseScheduledWithdrawalSummary)
    .find((status) => status !== undefined);
  if (!summary) return undefined;

  // The per-card table (table#TABLE_1) directly follows the summary
  // heading; its 4th column holds "<amount>円 (<date>)" per card.
  const cellTexts = await page
    .locator("table#TABLE_1 tbody tr td:nth-child(4)")
    .allTextContents()
    .catch(() => [] as string[]);
  return { ...summary, date: pickScheduledWithdrawalDate(cellTexts) };
}

export function applyScheduledWithdrawals(
  registeredAccounts: RegisteredAccounts,
  statuses: ReadonlyMap<string, ScheduledWithdrawalStatus>,
): RegisteredAccounts {
  return {
    accounts: registeredAccounts.accounts.map((account) => {
      const status = statuses.get(account.mfId);
      return status
        ? {
            ...account,
            scheduledWithdrawalAmount: status.amount,
            scheduledWithdrawalDate: status.date ?? null,
            scheduledWithdrawalConfirmed: status.confirmed,
          }
        : {
            ...account,
            scheduledWithdrawalAmount: 0,
            scheduledWithdrawalDate: null,
            scheduledWithdrawalConfirmed: false,
          };
    }),
  };
}
