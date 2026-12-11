import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fillEntryFromDetail,
  loadSyncedIds,
  normalizeTimelineItem,
  normalizeTimelinePage,
  parseAccounts,
  parseBalanceAmount,
  resolveSyncedIdsPath,
  saveSyncedIds,
  shouldSkipMfAccess,
  toOnebankDate,
} from "./onebank.js";

describe("toOnebankDate", () => {
  it("ISO 日時を YYYY/MM/DD にする", () => {
    expect(toOnebankDate("2026-12-10T19:15:04+09:00")).toBe("2026/12/10");
    expect(toOnebankDate("2026-12-10")).toBe("2026/12/10");
    expect(toOnebankDate("2026/12/10 19:15:04")).toBe("2026/12/10");
  });

  it("日付として読めなければ null", () => {
    expect(toOnebankDate(null)).toBeNull();
    expect(toOnebankDate("")).toBeNull();
    expect(toOnebankDate("昨日")).toBeNull();
  });
});

describe("normalizeTimelineItem", () => {
  it("入金行 (balance_transaction_id 形式)", () => {
    const r = normalizeTimelineItem({
      id: "tl_test_1",
      object: "timeline_item",
      balance_transaction_id: "bt_test_in",
      amount: 10000,
      title: "クレジットカードで入金",
      created_at: "2026-12-10T19:15:04+09:00",
    });
    expect(r.kind).toBe("entry");
    if (r.kind !== "entry") return;
    expect(r.entry).toEqual({
      txId: "bt_test_in",
      date: "2026/12/10",
      amount: 10000,
      isIncome: true,
      content: "クレジットカードで入金",
    });
    expect(r.needsDetail).toBe(false);
  });

  it("支払い行 (ネストした balance_transaction 形式、符号は負)", () => {
    const r = normalizeTimelineItem({
      id: "tl_test_2",
      balance_transaction: {
        id: "bt_test_out",
        amount: -1500,
        description: "コンビニ",
        created_at: "2026-12-11T08:30:00+09:00",
      },
    });
    expect(r.kind).toBe("entry");
    if (r.kind !== "entry") return;
    expect(r.entry.txId).toBe("bt_test_out");
    expect(r.entry.amount).toBe(-1500);
    expect(r.entry.isIncome).toBe(false);
    expect(r.entry.date).toBe("2026/12/11");
    expect(r.entry.content).toBe("コンビニ");
  });

  it("方向フィールドがあれば金額の符号を合わせる", () => {
    const r = normalizeTimelineItem({
      balance_transaction_id: "bt_test_dir",
      amount: 2000,
      direction: "out",
      title: "出金",
      created_at: "2026-12-11T09:00:00+09:00",
    });
    expect(r.kind).toBe("entry");
    if (r.kind !== "entry") return;
    expect(r.entry.amount).toBe(-2000);
    expect(r.entry.isIncome).toBe(false);
  });

  it("authorization の失敗行は警告なしでスキップ", () => {
    const r = normalizeTimelineItem({
      id: "tl_test_3",
      object: "authorization_request_history",
      title: "支払い失敗",
      created_at: "2026-12-10T19:21:57+09:00",
      links: { authorization_request_history: "authry_test_1" },
    });
    expect(r).toEqual({
      kind: "skip",
      reason: "authorization 系 (残高を動かさない)",
      warning: false,
    });
  });

  it("お知らせ行は警告なしでスキップ", () => {
    const r = normalizeTimelineItem({
      id: "tl_test_4",
      object: "notice",
      title: "固定費の支払いにも使えます",
      created_at: "2026-12-10T19:10:00+09:00",
    });
    expect(r.kind).toBe("skip");
    if (r.kind !== "skip") return;
    expect(r.warning).toBe(false);
  });

  it("金額があるのにリンクが引けない行は警告付きでスキップ", () => {
    const r = normalizeTimelineItem({
      id: "tl_test_5",
      amount: 500,
      title: "不明な取引",
      created_at: "2026-12-11T10:00:00+09:00",
    });
    expect(r.kind).toBe("skip");
    if (r.kind !== "skip") return;
    expect(r.warning).toBe(true);
  });

  it("リンクはあるが金額・日付が無い行は needsDetail になる", () => {
    const r = normalizeTimelineItem({ balance_transaction_id: "bt_test_partial" });
    expect(r.kind).toBe("entry");
    if (r.kind !== "entry") return;
    expect(r.needsDetail).toBe(true);
    expect(r.entry.txId).toBe("bt_test_partial");
  });
});

describe("fillEntryFromDetail", () => {
  it("詳細応答で金額・日付・タイトルを補完する", () => {
    const filled = fillEntryFromDetail(
      { txId: "bt_test_partial", date: "", amount: 0, isIncome: false, content: "ワンバンク取引" },
      {
        id: "bt_test_partial",
        amount: 300,
        title: "紹介コード特典",
        created_at: "2026-12-10T19:15:05+09:00",
      },
    );
    expect(filled).toEqual({
      txId: "bt_test_partial",
      date: "2026/12/10",
      amount: 300,
      isIncome: true,
      content: "紹介コード特典",
    });
  });
});

describe("normalizeTimelinePage", () => {
  it("混在したページから取込対象だけを抜き出す", () => {
    const page = normalizeTimelinePage({
      data: [
        {
          balance_transaction_id: "bt_test_a",
          amount: 10000,
          title: "クレジットカードで入金",
          created_at: "2026-12-10T19:15:04+09:00",
        },
        {
          balance_transaction_id: "bt_test_b",
          amount: -980,
          title: "買い物",
          created_at: "2026-12-10T20:00:00+09:00",
        },
        {
          object: "authorization_request_history",
          title: "支払い失敗",
          created_at: "2026-12-10T19:21:57+09:00",
        },
        { object: "notice", title: "ワンバンクの使い方をご紹介します" },
      ],
      has_next: true,
      next_page_id: "page_test_2",
    });
    expect(page.entries).toHaveLength(2);
    expect(page.entries.map((e) => e.txId)).toEqual(["bt_test_a", "bt_test_b"]);
    expect(page.skips).toHaveLength(2);
    expect(page.skips.every((s) => !s.warning)).toBe(true);
    expect(page.hasNext).toBe(true);
    expect(page.nextPageId).toBe("page_test_2");
  });

  it("最終ページは hasNext が false", () => {
    const page = normalizeTimelinePage({ data: [], has_next: false, next_page_id: null });
    expect(page.entries).toHaveLength(0);
    expect(page.hasNext).toBe(false);
    expect(page.nextPageId).toBeNull();
  });
});

describe("parseBalanceAmount", () => {
  it("トップレベルの balance を読む", () => {
    expect(parseBalanceAmount({ balance: 10300, currency: "jpy" })).toBe(10300);
    expect(parseBalanceAmount({ balance: 0 })).toBe(0);
  });

  it("data 配下の balance を読む", () => {
    expect(parseBalanceAmount({ data: { balance: 500 } })).toBe(500);
  });

  it("読めなければ null", () => {
    expect(parseBalanceAmount({})).toBeNull();
    expect(parseBalanceAmount(null)).toBeNull();
    expect(parseBalanceAmount("x")).toBeNull();
  });
});

describe("parseAccounts", () => {
  it("data 配下の口座一覧を読む", () => {
    const accounts = parseAccounts({
      data: [
        { id: "acct_test_personal", type: "personal", name: "マイカード" },
        { id: "acct_test_ai", type: "ai", name: "AI カード" },
      ],
    });
    expect(accounts).toEqual([
      { id: "acct_test_personal", type: "personal", name: "マイカード" },
      { id: "acct_test_ai", type: "ai", name: "AI カード" },
    ]);
  });

  it("id の無い行は落とす", () => {
    expect(parseAccounts({ data: [{ type: "ai" }] })).toEqual([]);
    expect(parseAccounts({})).toEqual([]);
  });
});

describe("loadSyncedIds / saveSyncedIds", () => {
  function withTempLedger(fn: (ledgerPath: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onebank-ledger-test-"));
    try {
      fn(path.join(dir, "nested", "onebank-synced-ids.json"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("保存した台帳を読み戻せる (親ディレクトリも作る)", () => {
    withTempLedger((ledgerPath) => {
      saveSyncedIds(ledgerPath, new Set(["bt_test_1", "bt_test_2"]));
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set(["bt_test_1", "bt_test_2"]));
    });
  });

  it("1 件ごとに保存すれば、途中の状態がそのまま読み戻せる (逐次保存)", () => {
    withTempLedger((ledgerPath) => {
      const synced = new Set<string>();
      // 登録ループが 1 件成功するたびに保存する使い方を再現する。
      // 2 件目に進む前にプロセスが落ちても、1 件目は取込済みとして残る。
      synced.add("bt_test_1");
      saveSyncedIds(ledgerPath, synced);
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set(["bt_test_1"]));

      synced.add("bt_test_2");
      saveSyncedIds(ledgerPath, synced);
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set(["bt_test_1", "bt_test_2"]));
    });
  });

  it("空の台帳を保存すると読み戻しも空になる (reset のクリア)", () => {
    withTempLedger((ledgerPath) => {
      saveSyncedIds(ledgerPath, new Set(["bt_test_1"]));
      saveSyncedIds(ledgerPath, new Set());
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set());
    });
  });

  it("ファイルが無い・壊れている場合は空として扱う", () => {
    withTempLedger((ledgerPath) => {
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set());
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, "{not json");
      expect(loadSyncedIds(ledgerPath)).toEqual(new Set());
    });
  });
});

describe("shouldSkipMfAccess", () => {
  it("未取込 0 件・取込済みあり・apply・reset なし の時だけスキップする", () => {
    expect(shouldSkipMfAccess({ apply: true, reset: false, targetCount: 0, syncedCount: 2 })).toBe(
      true,
    );
    expect(shouldSkipMfAccess({ apply: true, reset: false, targetCount: 0, syncedCount: 1 })).toBe(
      true,
    );
  });

  it("未取込が残っていればスキップしない", () => {
    expect(shouldSkipMfAccess({ apply: true, reset: false, targetCount: 1, syncedCount: 2 })).toBe(
      false,
    );
  });

  it("台帳が空 (初回) は口座がまだ無い可能性があるのでスキップしない", () => {
    expect(shouldSkipMfAccess({ apply: true, reset: false, targetCount: 0, syncedCount: 0 })).toBe(
      false,
    );
  });

  it("reset の時はスキップしない", () => {
    expect(shouldSkipMfAccess({ apply: true, reset: true, targetCount: 0, syncedCount: 2 })).toBe(
      false,
    );
  });

  it("apply でない時はスキップしない", () => {
    expect(shouldSkipMfAccess({ apply: false, reset: false, targetCount: 0, syncedCount: 2 })).toBe(
      false,
    );
  });
});

describe("resolveSyncedIdsPath", () => {
  it("projectRoot/data/onebank-synced-ids.json を返す (paypay 等と同じ data/ 配下)", () => {
    expect(resolveSyncedIdsPath("/srv/mf-dashboard")).toBe(
      "/srv/mf-dashboard/data/onebank-synced-ids.json",
    );
  });

  it("HOME や ONEBANK_DIR の影響を受けない", () => {
    const home = process.env.HOME;
    const dir = process.env.ONEBANK_DIR;
    process.env.HOME = "/tmp/ephemeral-home";
    process.env.ONEBANK_DIR = "/tmp/ephemeral-onebank";
    try {
      expect(resolveSyncedIdsPath("/srv/mf-dashboard")).toBe(
        "/srv/mf-dashboard/data/onebank-synced-ids.json",
      );
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (dir === undefined) delete process.env.ONEBANK_DIR;
      else process.env.ONEBANK_DIR = dir;
    }
  });
});
