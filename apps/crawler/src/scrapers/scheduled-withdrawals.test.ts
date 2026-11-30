import { describe, expect, it } from "vitest";
import {
  applyScheduledWithdrawals,
  parseScheduledWithdrawalCell,
  parseScheduledWithdrawalSummary,
  pickScheduledWithdrawalDate,
} from "./scheduled-withdrawals.js";

describe("parseScheduledWithdrawalSummary", () => {
  it.each([
    ["引き落とし予定額：42,000円", { amount: 42_000, confirmed: true }],
    [" 引き落とし予定額： １２，０００円 ", { amount: 12_000, confirmed: true }],
    ["引き落とし予定額：未定", { amount: 0, confirmed: false }],
    ["引き落とし予定額合計：42,000円", { amount: 42_000, confirmed: true }],
    ["利用残高：42,000円", undefined],
  ])("合計見出し %s を解析する", (text, expected) => {
    expect(parseScheduledWithdrawalSummary(text)).toEqual(expected);
  });
});

it("取得した予定額を対応する口座だけに反映する", () => {
  const account = {
    mfId: "account-a",
    name: "Institution A",
    type: "自動連携",
    status: "ok" as const,
    lastUpdated: "",
    url: "/accounts/show/account-a",
    totalAssets: 0,
  };

  expect(
    applyScheduledWithdrawals(
      { accounts: [account, { ...account, mfId: "account-b" }] },
      new Map([["account-a", { amount: 20_000, confirmed: true }]]),
    ),
  ).toEqual({
    accounts: [
      {
        ...account,
        scheduledWithdrawalAmount: 20_000,
        scheduledWithdrawalDate: null,
        scheduledWithdrawalConfirmed: true,
      },
      {
        ...account,
        mfId: "account-b",
        scheduledWithdrawalAmount: 0,
        scheduledWithdrawalDate: null,
        scheduledWithdrawalConfirmed: false,
      },
    ],
  });
});

describe("parseScheduledWithdrawalCell", () => {
  it.each([
    ["-294,666円\n(2026/12/10)", { amount: 294_666, date: "2026-12-10" }],
    ["42,000円", { amount: 42_000, date: null }],
    ["-", undefined],
    ["", undefined],
  ])("カード別セルの %s を解析する", (text, expected) => {
    expect(parseScheduledWithdrawalCell(text)).toEqual(expected);
  });
});

describe("pickScheduledWithdrawalDate", () => {
  it("金額がある行の中で最も早い日付を選ぶ", () => {
    expect(
      pickScheduledWithdrawalDate(["-", "-10,000円\n(2027/01/05)", "-5,000円\n(2026/12/10)"]),
    ).toBe("2026-12-10");
  });

  it("日付のある行が無ければ null", () => {
    expect(pickScheduledWithdrawalDate(["-", "42,000円"])).toBeNull();
    expect(pickScheduledWithdrawalDate([])).toBeNull();
  });
});

it("取得した引落日を口座へ反映する", () => {
  const account = {
    mfId: "account-a",
    name: "Institution A",
    type: "自動連携",
    status: "ok" as const,
    lastUpdated: "",
    url: "/accounts/show/account-a",
    totalAssets: 0,
  };

  const result = applyScheduledWithdrawals(
    { accounts: [account] },
    new Map([["account-a", { amount: 20_000, confirmed: true, date: "2026-12-10" }]]),
  );
  expect(result.accounts[0]).toMatchObject({ scheduledWithdrawalDate: "2026-12-10" });
});

it("今回確認できなかった古い予定額を未確定へ戻す", () => {
  const account = {
    mfId: "account-a",
    name: "Institution A",
    type: "自動連携",
    status: "ok" as const,
    lastUpdated: "",
    url: "/accounts/show/account-a",
    totalAssets: 0,
    scheduledWithdrawalAmount: 42_000,
    scheduledWithdrawalConfirmed: true,
  };

  expect(applyScheduledWithdrawals({ accounts: [account] }, new Map()).accounts[0]).toMatchObject({
    scheduledWithdrawalAmount: 0,
    scheduledWithdrawalDate: null,
    scheduledWithdrawalConfirmed: false,
  });
});
