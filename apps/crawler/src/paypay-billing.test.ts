import { describe, expect, it } from "vitest";
import {
  parsePaymentDate,
  parseWalletBilling,
  resolveTargetMonth,
  toScheduledWithdrawal,
} from "./paypay-billing.js";

function billingPayload(overrides: Record<string, unknown> = {}) {
  return {
    ppcdWidgetV2: {
      widgetCards: [
        {
          items: [
            { type: "BALANCE", name: "残高" },
            {
              type: "BILLING",
              name: "11月の請求金額",
              statusLabel: { text: "確定" },
              headerName: "支払い日: 2026年11月27日",
              content: { text: "84,636", unit: "円" },
              ...overrides,
            },
          ],
        },
      ],
    },
  };
}

describe("parseWalletBilling", () => {
  it("BILLING 欄から請求情報を取り出す", () => {
    expect(parseWalletBilling(billingPayload())).toEqual({
      targetMonth: "2026-11",
      amount: 84_636,
      confirmed: true,
      paymentDate: "2026-11-27",
    });
  });

  it("確定以外のステータスは未確定として返す", () => {
    expect(parseWalletBilling(billingPayload({ statusLabel: { text: "未確定" } }))).toMatchObject({
      confirmed: false,
    });
  });

  it("12月分が1月支払いなら対象月は前年の12月になる", () => {
    const parsed = parseWalletBilling(
      billingPayload({ name: "12月の請求金額", headerName: "支払い日: 2027年1月27日" }),
    );
    expect(parsed?.targetMonth).toBe("2026-12");
    expect(parsed?.paymentDate).toBe("2027-01-27");
  });

  it("BILLING 欄が無ければ undefined", () => {
    expect(parseWalletBilling({ ppcdWidgetV2: { widgetCards: [] } })).toBeUndefined();
    expect(parseWalletBilling({})).toBeUndefined();
    expect(parseWalletBilling(null)).toBeUndefined();
  });

  it("文言が想定と違えば undefined (黙って誤読しない)", () => {
    expect(parseWalletBilling(billingPayload({ name: "請求金額" }))).toBeUndefined();
    expect(parseWalletBilling(billingPayload({ headerName: "2026年11月27日" }))).toBeUndefined();
  });
});

describe("parsePaymentDate / resolveTargetMonth", () => {
  it("支払い日表記を ISO 日付にする", () => {
    expect(parsePaymentDate("支払い日: 2026年1月5日")).toBe("2026-01-05");
    expect(parsePaymentDate("支払い日未定")).toBeUndefined();
  });

  it("年またぎだけ前年に寄せる", () => {
    expect(resolveTargetMonth(12, "2027-01-27")).toBe("2026-12");
    expect(resolveTargetMonth(11, "2026-11-27")).toBe("2026-11");
  });
});

describe("toScheduledWithdrawal", () => {
  const billing = {
    targetMonth: "2026-12",
    amount: 100_000,
    confirmed: true,
    paymentDate: "2026-12-27",
  };

  it("支払い日前なら予定として返す", () => {
    expect(toScheduledWithdrawal(billing, "2026-12-01")).toEqual({
      amount: 100_000,
      date: "2026-12-27",
      confirmed: true,
    });
  });

  it("支払い日を過ぎたら予定なしに戻す", () => {
    expect(toScheduledWithdrawal(billing, "2026-12-28")).toEqual({
      amount: 0,
      date: null,
      confirmed: false,
    });
  });

  it("請求欄が無ければ予定なし", () => {
    expect(toScheduledWithdrawal(undefined, "2026-12-01")).toEqual({
      amount: 0,
      date: null,
      confirmed: false,
    });
  });
});
