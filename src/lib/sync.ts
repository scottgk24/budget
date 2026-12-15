import type { Ledger } from "@/lib/types";
import { Prisma } from "@prisma/client";
import {
  loadCategoryRules,
  resolveCategory,
  reclassifyUnlockedTransactions,
  type CategoryRuleRow,
} from "@/lib/categorize";
import { loadPersonalFundLookup } from "@/lib/funds";
import { prisma } from "@/lib/db";
import { decryptToken } from "@/lib/crypto";
import { getPlaidClient } from "@/lib/plaid";
import { captureNetWorthSnapshots } from "@/lib/net-worth";
import {
  Transaction,
  RemovedTransaction,
  InvestmentTransaction,
  Holding,
  Security,
} from "plaid";

const INVESTMENT_SYNC_MIN_MS = 6 * 60 * 60 * 1000;
const RECLASSIFY_MIN_MS = 24 * 60 * 60 * 1000;
const SYNC_LOCK_STALE_MS = 3 * 60 * 1000;

/** Null until a sync proves whether the bookkeeping columns exist. */
let syncBookkeeping: boolean | null = null;
let bookkeepingRetryAt = 0;

function bookkeepingPaused(): boolean {
  return syncBookkeeping === false && Date.now() < bookkeepingRetryAt;
}

function noteBookkeepingReady() {
  syncBookkeeping = true;
}

function noteBookkeepingMissing() {
  syncBookkeeping = false;
  // Retry so a migrate applied after boot starts using the new columns.
  bookkeepingRetryAt = Date.now() + 5 * 60 * 1000;
}

const itemSelect = {
  id: true,
  workspaceId: true,
  accessTokenEnc: true,
  products: true,
  defaultLedger: true,
  cursor: true,
  accounts: {
    select: {
      id: true,
      plaidAccountId: true,
      ledger: true,
      currentBalance: true,
      availableBalance: true,
      isoCurrencyCode: true,
    },
  },
} as const;

type SyncItem = Prisma.PlaidItemGetPayload<{ select: typeof itemSelect }>;

type LocalAccount = {
  id: string;
  ledger: Ledger;
  currentBalance: number | null;
  availableBalance: number | null;
  isoCurrencyCode: string | null;
};

type FundLookup = Awaited<ReturnType<typeof loadPersonalFundLookup>>;

const bankSelect = {
  id: true,
  plaidTransactionId: true,
  amount: true,
  date: true,
  name: true,
  merchantName: true,
  pending: true,
  plaidCategory: true,
  plaidDetailed: true,
  categoryId: true,
  categorySource: true,
  fundId: true,
  fundSource: true,
} as const;

type BankRow = Prisma.TransactionGetPayload<{ select: typeof bankSelect }>;

const investmentSelect = {
  id: true,
  plaidTransactionId: true,
  amount: true,
  date: true,
  name: true,
  merchantName: true,
  categoryId: true,
  categorySource: true,
  investmentType: true,
} as const;

type InvestmentRow = Prisma.TransactionGetPayload<{ select: typeof investmentSelect }>;

function missingColumn(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2022";
}

function sameFloat(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return Math.abs(a - b) < 1e-6;
}

function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function categoryFund(
  lookup: FundLookup | null,
  ledger: Ledger,
  categoryId: string | null | undefined,
): { fundId: string | null; fundSource: string | null } {
  if (ledger !== "personal" || !lookup) {
    return { fundId: null, fundSource: null };
  }
  // Same rule as reclassifyUnlockedTransactions, which is what rows already store:
  // uncategorized and categories without a default fund use Flexible.
  const fundId = categoryId
    ? (lookup.byCategoryId.get(categoryId) ?? lookup.flexibleId)
    : lookup.flexibleId;
  return { fundId: fundId ?? null, fundSource: fundId ? "category" : null };
}

async function claimSync(
  id: string,
  force: boolean,
): Promise<"claimed" | "busy" | "unmigrated"> {
  if (bookkeepingPaused()) return "unmigrated";
  const staleBefore = new Date(Date.now() - SYNC_LOCK_STALE_MS);
  try {
    const claimed = await prisma.plaidItem.updateMany({
      where: {
        id,
        OR: [{ syncingAt: null }, { syncingAt: { lt: staleBefore } }],
      },
      data: { syncingAt: new Date(), syncRequested: false, syncForce: false },
    });
    noteBookkeepingReady();
    if (claimed.count > 0) return "claimed";
    await prisma.plaidItem.update({
      where: { id },
      data: {
        syncRequested: true,
        ...(force ? { syncForce: true } : {}),
      },
      select: { id: true },
    });
    return "busy";
  } catch (err) {
    if (!missingColumn(err)) throw err;
    noteBookkeepingMissing();
    return "unmigrated";
  }
}

async function releaseSync(id: string) {
  await prisma.plaidItem.update({
    where: { id },
    data: { syncingAt: null },
    select: { id: true },
  });
}

export async function syncPlaidItem(
  plaidItemId: string,
  opts?: { force?: boolean },
) {
  const force = opts?.force === true;
  let gate = await claimSync(plaidItemId, force);
  if (gate === "busy" && force) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    gate = await claimSync(plaidItemId, force);
  }
  if (gate === "busy") {
    return { skipped: true as const, reason: "in_progress" as const };
  }

  const locked = gate === "claimed";
  try {
    return await runPasses(plaidItemId, force);
  } finally {
    if (locked) await releaseSync(plaidItemId);
  }
}

async function runPasses(plaidItemId: string, force: boolean) {
  let results: Record<string, unknown> = {};
  let passForce = force;
  for (let pass = 0; pass < 2; pass++) {
    results = await runSync(plaidItemId, passForce);
    if (bookkeepingPaused()) break;
    let flags: { syncRequested: boolean; syncForce: boolean } | null = null;
    try {
      flags = await prisma.plaidItem.findUnique({
        where: { id: plaidItemId },
        select: { syncRequested: true, syncForce: true },
      });
    } catch (err) {
      if (!missingColumn(err)) throw err;
      noteBookkeepingMissing();
      break;
    }
    if (!flags?.syncRequested || pass === 1) break;
    passForce = passForce || flags.syncForce;
    await prisma.plaidItem.update({
      where: { id: plaidItemId },
      data: { syncRequested: false, syncForce: false },
      select: { id: true },
    });
  }
  return results;
}

async function runSync(plaidItemId: string, force: boolean) {
  const item = await prisma.plaidItem.findUniqueOrThrow({
    where: { id: plaidItemId },
    select: itemSelect,
  });
  const products = item.products.split(",").map((p) => p.trim());
  const results: Record<string, unknown> = {};

  if (products.includes("transactions") || products.includes("assets")) {
    try {
      results.transactions = await syncItemTransactions(item);
    } catch (err) {
      results.transactionsError = err instanceof Error ? err.message : String(err);
    }
  }

  if (products.includes("investments")) {
    try {
      results.investments = await syncItemInvestments(item, force);
    } catch (err) {
      results.investmentsError = err instanceof Error ? err.message : String(err);
    }
  }

  await captureNetWorthSnapshots(item.workspaceId);
  return results;
}

async function loadSyncContext(workspaceId: string) {
  const [rulesPersonal, rulesBusiness, categories, fundLookup] = await Promise.all([
    loadCategoryRules(workspaceId, "personal"),
    loadCategoryRules(workspaceId, "business"),
    prisma.category.findMany({
      where: { workspaceId },
      select: { id: true, ledger: true, name: true },
    }),
    loadPersonalFundLookup(workspaceId),
  ]);
  const rulesCache = new Map<string, CategoryRuleRow[]>([
    ["personal", rulesPersonal],
    ["business", rulesBusiness],
  ]);
  const categoryIdByName = new Map(
    categories.map((c) => [`${c.ledger}:${c.name}`, c.id]),
  );
  return { rulesCache, categoryIdByName, fundLookup };
}

async function rulesFor(
  ctx: Awaited<ReturnType<typeof loadSyncContext>>,
  workspaceId: string,
  ledger: Ledger,
) {
  const cached = ctx.rulesCache.get(ledger);
  if (cached) return cached;
  const rules = await loadCategoryRules(workspaceId, ledger);
  ctx.rulesCache.set(ledger, rules);
  return rules;
}

function accountMap(item: SyncItem) {
  const map = new Map<string, LocalAccount>();
  for (const account of item.accounts) {
    if (!account.plaidAccountId) continue;
    map.set(account.plaidAccountId, {
      id: account.id,
      ledger: account.ledger as Ledger,
      currentBalance: account.currentBalance,
      availableBalance: account.availableBalance,
      isoCurrencyCode: account.isoCurrencyCode,
    });
  }
  return map;
}

async function applyBalances(
  accounts: Array<{
    account_id: string;
    balances: {
      current: number | null;
      available: number | null;
      iso_currency_code: string | null;
    };
  }>,
  accountByPlaidId: Map<string, LocalAccount>,
) {
  for (const acct of accounts) {
    const local = accountByPlaidId.get(acct.account_id);
    if (!local) continue;
    const currentBalance = acct.balances.current ?? null;
    const availableBalance = acct.balances.available ?? null;
    const isoCurrencyCode = acct.balances.iso_currency_code ?? "USD";
    if (
      sameFloat(local.currentBalance, currentBalance) &&
      sameFloat(local.availableBalance, availableBalance) &&
      (local.isoCurrencyCode ?? "USD") === isoCurrencyCode
    ) {
      continue;
    }
    await prisma.account.update({
      where: { id: local.id },
      data: { currentBalance, availableBalance, isoCurrencyCode },
      select: { id: true },
    });
    local.currentBalance = currentBalance;
    local.availableBalance = availableBalance;
    local.isoCurrencyCode = isoCurrencyCode;
  }
}

export async function syncItemTransactions(item: SyncItem) {
  const accessToken = decryptToken(item.accessTokenEnc);
  const client = getPlaidClient();
  const accountByPlaidId = accountMap(item);
  const defaultLedger = item.defaultLedger as Ledger;
  const ctx = await loadSyncContext(item.workspaceId);

  let cursor = item.cursor ?? undefined;
  let hasMore = true;
  let added = 0;
  let modified = 0;
  let removed = 0;

  while (hasMore) {
    const response = await client.transactionsSync({
      access_token: accessToken,
      cursor,
      count: 500,
    });
    const data = response.data;
    const page = await applyBankPage(
      item.workspaceId,
      accountByPlaidId,
      defaultLedger,
      ctx,
      data.added,
      data.modified,
      data.removed,
    );
    added += page.added;
    modified += page.modified;
    removed += page.removed;

    hasMore = data.has_more;
    cursor = data.next_cursor;
    if (hasMore) {
      await prisma.plaidItem.update({
        where: { id: item.id },
        data: { cursor: cursor ?? null },
        select: { id: true },
      });
    }
  }

  const balances = await client.accountsGet({ access_token: accessToken });
  await applyBalances(balances.data.accounts, accountByPlaidId);

  await prisma.plaidItem.update({
    where: { id: item.id },
    data: {
      cursor: cursor ?? null,
      lastSyncedAt: new Date(),
      status: "active",
      errorCode: null,
    },
    select: { id: true },
  });

  const reclassified = await maybeReclassify(item.workspaceId);
  return { added, modified, removed, reclassified };
}

async function applyBankPage(
  workspaceId: string,
  accountByPlaidId: Map<string, LocalAccount>,
  defaultLedger: Ledger,
  ctx: Awaited<ReturnType<typeof loadSyncContext>>,
  addedTxs: Transaction[],
  modifiedTxs: Transaction[],
  removedTxs: RemovedTransaction[],
) {
  const txs = [...addedTxs, ...modifiedTxs];
  const ids = txs.map((tx) => tx.transaction_id);
  const existing = ids.length
    ? await prisma.transaction.findMany({
        where: { plaidTransactionId: { in: ids } },
        select: bankSelect,
      })
    : [];
  const byPlaidId = new Map(
    existing.flatMap((row) =>
      row.plaidTransactionId ? [[row.plaidTransactionId, row] as const] : [],
    ),
  );

  const creates: Prisma.TransactionCreateManyInput[] = [];
  let modified = 0;

  for (const tx of txs) {
    const account = accountByPlaidId.get(tx.account_id);
    if (!account) continue;
    const ledger = account.ledger ?? defaultLedger;
    const primary = tx.personal_finance_category?.primary ?? tx.category?.[0] ?? null;
    const detailed = tx.personal_finance_category?.detailed ?? null;
    const merchantName = tx.merchant_name ?? null;
    const rules = await rulesFor(ctx, workspaceId, ledger);
    const resolved = await resolveCategory({
      workspaceId,
      ledger,
      name: tx.name,
      merchantName,
      plaidPrimary: primary,
      plaidDetailed: detailed,
      rules,
      categoryIdByName: ctx.categoryIdByName,
    });
    const current = byPlaidId.get(tx.transaction_id);
    const funds = categoryFund(ctx.fundLookup, ledger, resolved.categoryId);

    if (!current) {
      creates.push({
        workspaceId,
        accountId: account.id,
        categoryId: resolved.categoryId ?? null,
        categorySource: resolved.source,
        plaidTransactionId: tx.transaction_id,
        amount: tx.amount,
        date: new Date(tx.date),
        name: tx.name,
        merchantName,
        pending: tx.pending,
        ledger,
        plaidCategory: primary,
        plaidDetailed: detailed,
        isoCurrencyCode: tx.iso_currency_code ?? "USD",
        isInvestment: false,
        fundId: funds.fundId,
        fundSource: funds.fundSource,
      });
      continue;
    }

    const locked = current.categorySource === "user";
    const fundLocked = current.fundSource === "user";
    const next = {
      amount: tx.amount,
      date: new Date(tx.date),
      name: tx.name,
      merchantName,
      pending: tx.pending,
      plaidCategory: primary,
      plaidDetailed: detailed,
      ...(locked
        ? {}
        : {
            categoryId: resolved.categoryId ?? null,
            categorySource: resolved.source,
            ...(fundLocked ? {} : funds),
          }),
    };
    if (!bankRowChanged(current, next)) continue;
    await prisma.transaction.update({
      where: { id: current.id },
      data: next,
      select: { id: true },
    });
    modified += 1;
  }

  if (creates.length > 0) {
    await prisma.transaction.createMany({ data: creates, skipDuplicates: true });
  }

  const removeIds = removedTxs
    .map((tx) => tx.transaction_id)
    .filter((id): id is string => Boolean(id));
  let removed = 0;
  if (removeIds.length > 0) {
    const result = await prisma.transaction.deleteMany({
      where: { plaidTransactionId: { in: removeIds } },
    });
    removed = result.count;
  }

  return { added: creates.length, modified, removed };
}

function bankRowChanged(
  current: BankRow,
  next: {
    amount: number;
    date: Date;
    name: string;
    merchantName: string | null;
    pending: boolean;
    plaidCategory: string | null;
    plaidDetailed: string | null;
    categoryId?: string | null;
    categorySource?: string | null;
    fundId?: string | null;
    fundSource?: string | null;
  },
): boolean {
  if (!sameFloat(current.amount, next.amount)) return true;
  if (ymd(current.date) !== ymd(next.date)) return true;
  if (current.name !== next.name) return true;
  if ((current.merchantName ?? null) !== (next.merchantName ?? null)) return true;
  if (current.pending !== next.pending) return true;
  if ((current.plaidCategory ?? null) !== (next.plaidCategory ?? null)) return true;
  if ((current.plaidDetailed ?? null) !== (next.plaidDetailed ?? null)) return true;
  if ("categoryId" in next && (current.categoryId ?? null) !== (next.categoryId ?? null)) {
    return true;
  }
  if (
    "categorySource" in next &&
    (current.categorySource ?? null) !== (next.categorySource ?? null)
  ) {
    return true;
  }
  if ("fundId" in next && (current.fundId ?? null) !== (next.fundId ?? null)) return true;
  if ("fundSource" in next && (current.fundSource ?? null) !== (next.fundSource ?? null)) {
    return true;
  }
  return false;
}

/**
 * Full remap is for rule/map drift on rows Plaid does not touch.
 * Added and modified rows are categorized in the sync page itself.
 * At most once per workspace per day, and only when a value changes.
 */
async function maybeReclassify(workspaceId: string): Promise<number> {
  if (bookkeepingPaused()) return 0;
  const cutoff = new Date(Date.now() - RECLASSIFY_MIN_MS);
  try {
    const claimed = await prisma.workspace.updateMany({
      where: {
        id: workspaceId,
        OR: [{ lastReclassifyAt: null }, { lastReclassifyAt: { lt: cutoff } }],
      },
      data: { lastReclassifyAt: new Date() },
    });
    noteBookkeepingReady();
    if (claimed.count !== 1) return 0;
  } catch (err) {
    if (!missingColumn(err)) throw err;
    noteBookkeepingMissing();
    return 0;
  }

  try {
    return await reclassifyUnlockedTransactions(workspaceId);
  } catch (err) {
    await prisma.workspace
      .update({
        where: { id: workspaceId },
        data: { lastReclassifyAt: null },
        select: { id: true },
      })
      .catch(() => undefined);
    throw err;
  }
}

export async function syncItemInvestments(item: SyncItem, force: boolean) {
  if (!force && (await investmentsAreFresh(item.id))) {
    return { skipped: true as const, reason: "fresh" as const };
  }

  const accessToken = decryptToken(item.accessTokenEnc);
  const client = getPlaidClient();
  const accountByPlaidId = accountMap(item);
  const defaultLedger = item.defaultLedger as Ledger;
  const ctx = await loadSyncContext(item.workspaceId);

  const holdingsRes = await client.investmentsHoldingsGet({ access_token: accessToken });
  const securities = new Map(
    holdingsRes.data.securities.map((s) => [s.security_id, s]),
  );
  await replaceChangedHoldings(item, accountByPlaidId, holdingsRes.data.holdings, securities);

  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 90);
  const startStr = start.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);

  let offset = 0;
  let total = Infinity;
  let investmentWrites = 0;

  while (offset < total) {
    const res = await client.investmentsTransactionsGet({
      access_token: accessToken,
      start_date: startStr,
      end_date: endStr,
      options: { offset, count: 500 },
    });
    total = res.data.total_investment_transactions;
    const secMap = new Map(res.data.securities.map((s) => [s.security_id, s]));
    investmentWrites += await applyInvestmentPage(
      item.workspaceId,
      accountByPlaidId,
      defaultLedger,
      ctx,
      res.data.investment_transactions,
      secMap,
    );
    offset += res.data.investment_transactions.length;
    if (res.data.investment_transactions.length === 0) break;
  }

  await applyBalances(holdingsRes.data.accounts, accountByPlaidId);

  await prisma.plaidItem.update({
    where: { id: item.id },
    data: {
      lastSyncedAt: new Date(),
      status: "active",
      errorCode: null,
    },
    select: { id: true },
  });
  await markInvestmentsSynced(item.id);
  return { writes: investmentWrites };
}

async function investmentsAreFresh(itemId: string): Promise<boolean> {
  if (bookkeepingPaused()) return false;
  try {
    const row = await prisma.plaidItem.findUnique({
      where: { id: itemId },
      select: { investmentsSyncedAt: true },
    });
    noteBookkeepingReady();
    if (!row?.investmentsSyncedAt) return false;
    return Date.now() - row.investmentsSyncedAt.getTime() < INVESTMENT_SYNC_MIN_MS;
  } catch (err) {
    if (!missingColumn(err)) throw err;
    noteBookkeepingMissing();
    return false;
  }
}

async function markInvestmentsSynced(itemId: string) {
  if (bookkeepingPaused()) return;
  try {
    await prisma.plaidItem.update({
      where: { id: itemId },
      data: { investmentsSyncedAt: new Date() },
      select: { id: true },
    });
    noteBookkeepingReady();
  } catch (err) {
    if (!missingColumn(err)) throw err;
    noteBookkeepingMissing();
  }
}

function holdingKey(
  accountId: string,
  securityId: string | null,
  symbol: string | null,
  name: string,
): string {
  if (securityId) return `${accountId}\u0000${securityId}`;
  return `${accountId}\u0000\u0000${(symbol ?? "").toUpperCase()}\u0000${name}`;
}

async function replaceChangedHoldings(
  item: SyncItem,
  accountByPlaidId: Map<string, LocalAccount>,
  holdings: Holding[],
  securities: Map<string, Security>,
) {
  const accountIds = item.accounts.map((account) => account.id);
  const existing = await prisma.holding.findMany({
    where: { accountId: { in: accountIds } },
    select: {
      id: true,
      accountId: true,
      plaidSecurityId: true,
      symbol: true,
      name: true,
      quantity: true,
      price: true,
      value: true,
      costBasis: true,
      isoCurrencyCode: true,
    },
  });
  const byKey = new Map<string, typeof existing>();
  for (const row of existing) {
    const key = holdingKey(row.accountId, row.plaidSecurityId, row.symbol, row.name);
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }

  const keep = new Set<string>();
  const creates: Prisma.HoldingCreateManyInput[] = [];
  const used = new Map<string, number>();

  for (const holding of holdings) {
    const account = accountByPlaidId.get(holding.account_id);
    if (!account) continue;
    const security = holding.security_id ? securities.get(holding.security_id) : undefined;
    const symbol = security?.ticker_symbol ?? null;
    const name = security?.name ?? "Unknown security";
    const key = holdingKey(account.id, holding.security_id, symbol, name);
    const bucket = byKey.get(key) ?? [];
    const index = used.get(key) ?? 0;
    used.set(key, index + 1);

    const next = {
      symbol,
      name,
      quantity: holding.quantity,
      price: holding.institution_price ?? null,
      value: holding.institution_value ?? null,
      costBasis: holding.cost_basis ?? null,
      isoCurrencyCode: holding.iso_currency_code ?? "USD",
    };
    const match = bucket[index];
    if (!match) {
      creates.push({
        workspaceId: item.workspaceId,
        accountId: account.id,
        plaidSecurityId: holding.security_id,
        ...next,
        asOf: holding.institution_price_as_of
          ? new Date(holding.institution_price_as_of)
          : new Date(),
      });
      continue;
    }
    keep.add(match.id);
    const changed =
      (match.symbol ?? null) !== next.symbol ||
      match.name !== next.name ||
      !sameFloat(match.quantity, next.quantity) ||
      !sameFloat(match.price, next.price) ||
      !sameFloat(match.value, next.value) ||
      !sameFloat(match.costBasis, next.costBasis) ||
      (match.isoCurrencyCode ?? "USD") !== next.isoCurrencyCode;
    if (!changed) continue;
    await prisma.holding.update({
      where: { id: match.id },
      data: {
        ...next,
        asOf: holding.institution_price_as_of
          ? new Date(holding.institution_price_as_of)
          : new Date(),
      },
      select: { id: true },
    });
  }

  const deleteIds = existing.filter((row) => !keep.has(row.id)).map((row) => row.id);
  if (deleteIds.length > 0) {
    await prisma.holding.deleteMany({ where: { id: { in: deleteIds } } });
  }
  if (creates.length > 0) {
    await prisma.holding.createMany({ data: creates });
  }
}

async function applyInvestmentPage(
  workspaceId: string,
  accountByPlaidId: Map<string, LocalAccount>,
  defaultLedger: Ledger,
  ctx: Awaited<ReturnType<typeof loadSyncContext>>,
  txs: InvestmentTransaction[],
  symbols: Map<string, { ticker_symbol?: string | null }>,
) {
  const ids = txs.map((tx) => tx.investment_transaction_id);
  const existing = ids.length
    ? await prisma.transaction.findMany({
        where: { plaidTransactionId: { in: ids } },
        select: investmentSelect,
      })
    : [];
  const byPlaidId = new Map(
    existing.flatMap((row) =>
      row.plaidTransactionId ? [[row.plaidTransactionId, row] as const] : [],
    ),
  );

  const creates: Prisma.TransactionCreateManyInput[] = [];
  let writes = 0;

  for (const tx of txs) {
    const account = accountByPlaidId.get(tx.account_id);
    if (!account) continue;
    const ledger = account.ledger ?? defaultLedger;
    const symbol = tx.security_id ? (symbols.get(tx.security_id)?.ticker_symbol ?? null) : null;
    const name = [tx.name, symbol].filter(Boolean).join(" · ");
    const rules = await rulesFor(ctx, workspaceId, ledger);
    const resolved = await resolveCategory({
      workspaceId,
      ledger,
      name,
      merchantName: symbol,
      plaidPrimary: "TRANSFER_OUT",
      plaidDetailed: null,
      rules,
      categoryIdByName: ctx.categoryIdByName,
    });
    const investmentType = tx.subtype ?? tx.type;
    const current = byPlaidId.get(tx.investment_transaction_id);

    if (!current) {
      creates.push({
        workspaceId,
        accountId: account.id,
        categoryId: resolved.categoryId ?? null,
        categorySource: resolved.source,
        plaidTransactionId: tx.investment_transaction_id,
        amount: tx.amount,
        date: new Date(tx.date),
        name,
        merchantName: symbol,
        pending: false,
        ledger,
        plaidCategory: tx.type,
        isoCurrencyCode: tx.iso_currency_code ?? "USD",
        isInvestment: true,
        investmentType,
      });
      continue;
    }

    const locked = current.categorySource === "user";
    const next = {
      amount: tx.amount,
      date: new Date(tx.date),
      name,
      merchantName: symbol,
      investmentType,
      ...(locked
        ? {}
        : {
            categoryId: resolved.categoryId ?? null,
            categorySource: resolved.source,
          }),
    };
    if (!investmentRowChanged(current, next)) continue;
    await prisma.transaction.update({
      where: { id: current.id },
      data: next,
      select: { id: true },
    });
    writes += 1;
  }

  if (creates.length > 0) {
    await prisma.transaction.createMany({ data: creates, skipDuplicates: true });
  }
  return writes + creates.length;
}

function investmentRowChanged(
  current: InvestmentRow,
  next: {
    amount: number;
    date: Date;
    name: string;
    merchantName: string | null;
    investmentType: string;
    categoryId?: string | null;
    categorySource?: string | null;
  },
): boolean {
  if (!sameFloat(current.amount, next.amount)) return true;
  if (ymd(current.date) !== ymd(next.date)) return true;
  if (current.name !== next.name) return true;
  if ((current.merchantName ?? null) !== (next.merchantName ?? null)) return true;
  if ((current.investmentType ?? null) !== next.investmentType) return true;
  if ("categoryId" in next && (current.categoryId ?? null) !== (next.categoryId ?? null)) {
    return true;
  }
  if (
    "categorySource" in next &&
    (current.categorySource ?? null) !== (next.categorySource ?? null)
  ) {
    return true;
  }
  return false;
}
