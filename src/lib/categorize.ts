import type { Ledger } from "@/lib/types";
import {
  type CategorySource,
  mapPlaidCategory,
  merchantRuleKey,
  normalizeMatchValue,
} from "@/lib/categories";
import { loadPersonalFundLookup } from "@/lib/funds";
import { prisma } from "@/lib/db";

export type CategoryRuleRow = {
  matchField: string;
  matchValue: string;
  categoryId: string;
};

export type ResolvedCategory = {
  categoryId: string | undefined;
  source: CategorySource;
};

/** Load rules for a workspace ledger (merchant exact, then name contains). */
export async function loadCategoryRules(
  workspaceId: string,
  ledger: Ledger,
): Promise<CategoryRuleRow[]> {
  const rules = await prisma.categoryRule.findMany({
    where: { workspaceId, ledger },
    select: { matchField: true, matchValue: true, categoryId: true },
  });
  // Prefer longer name-substring matches by sorting name rules longest-first.
  return rules.sort((a, b) => {
    if (a.matchField !== b.matchField) {
      return a.matchField === "merchant" ? -1 : 1;
    }
    return b.matchValue.length - a.matchValue.length;
  });
}

export function matchRuleCategoryId(
  rules: CategoryRuleRow[],
  merchantName: string | null | undefined,
  name: string,
): string | undefined {
  const merchant = merchantName ? normalizeMatchValue(merchantName) : "";
  const nameKey = normalizeMatchValue(name);

  for (const r of rules) {
    if (r.matchField !== "merchant") continue;
    if (!r.matchValue) continue;

    if (merchant && merchant === r.matchValue) return r.categoryId;
    if (nameKey && nameKey === r.matchValue) return r.categoryId;

    // Soft match: cleaned text contains the rule key (min length avoids "bp" noise)
    if (r.matchValue.length >= 4) {
      if (merchant.includes(r.matchValue) || nameKey.includes(r.matchValue)) {
        return r.categoryId;
      }
    }
  }

  for (const r of rules) {
    if (r.matchField !== "name") continue;
    if (nameKey.includes(r.matchValue)) return r.categoryId;
  }
  return undefined;
}

async function categoryIdByName(
  workspaceId: string,
  ledger: Ledger,
  name: string,
): Promise<string | undefined> {
  const category = await prisma.category.findFirst({
    where: { workspaceId, ledger, name },
    select: { id: true },
  });
  return category?.id;
}

/** Resolve category: merchant/name rules first, then Plaid detailed/primary. */
export async function resolveCategory(opts: {
  workspaceId: string;
  ledger: Ledger;
  name: string;
  merchantName?: string | null;
  plaidPrimary?: string | null;
  plaidDetailed?: string | null;
  rules?: CategoryRuleRow[];
  /** `${ledger}:${categoryName}` → id. Skips a per-transaction category lookup. */
  categoryIdByName?: Map<string, string>;
}): Promise<ResolvedCategory> {
  const rules =
    opts.rules ?? (await loadCategoryRules(opts.workspaceId, opts.ledger));

  const ruleId = matchRuleCategoryId(rules, opts.merchantName, opts.name);
  if (ruleId) return { categoryId: ruleId, source: "rule" };

  const mapped = mapPlaidCategory(
    opts.plaidPrimary,
    opts.ledger,
    opts.plaidDetailed,
  );
  const categoryId = opts.categoryIdByName
    ? opts.categoryIdByName.get(`${opts.ledger}:${mapped}`)
    : await categoryIdByName(opts.workspaceId, opts.ledger, mapped);
  return { categoryId, source: "plaid" };
}

/**
 * Re-apply rules + improved Plaid map to unlocked transactions
 * (categorySource is null or "plaid"). User-locked rows stay put.
 */
export async function reclassifyUnlockedTransactions(
  workspaceId: string,
  ledger?: Ledger,
): Promise<number> {
  const txs = await prisma.transaction.findMany({
    where: {
      workspaceId,
      ...(ledger ? { ledger } : {}),
      OR: [{ categorySource: null }, { categorySource: "plaid" }],
      isInvestment: false,
    },
    select: {
      id: true,
      ledger: true,
      name: true,
      merchantName: true,
      plaidCategory: true,
      plaidDetailed: true,
      categoryId: true,
      categorySource: true,
      fundId: true,
      fundSource: true,
    },
  });

  const rulesByLedger = new Map<string, CategoryRuleRow[]>();
  const categoryIdCache = new Map<string, string | undefined>();
  let personalFunds: Awaited<ReturnType<typeof loadPersonalFundLookup>> | null = null;
  let updated = 0;

  async function idForName(led: Ledger, name: string) {
    const key = `${led}:${name}`;
    if (!categoryIdCache.has(key)) {
      categoryIdCache.set(key, await categoryIdByName(workspaceId, led, name));
    }
    return categoryIdCache.get(key);
  }

  for (const tx of txs) {
    const led = tx.ledger as Ledger;
    if (!rulesByLedger.has(led)) {
      rulesByLedger.set(led, await loadCategoryRules(workspaceId, led));
    }
    const rules = rulesByLedger.get(led)!;
    const ruleId = matchRuleCategoryId(rules, tx.merchantName, tx.name);

    let categoryId: string | undefined;
    let source: CategorySource;
    if (ruleId) {
      categoryId = ruleId;
      source = "rule";
    } else {
      const mapped = mapPlaidCategory(tx.plaidCategory, led, tx.plaidDetailed);
      categoryId = await idForName(led, mapped);
      source = "plaid";
    }

    // Only write when the resolved category or fund actually differs.
    // A previous condition treated every non-user fund as dirty, so each sync
    // rewrote the same personal rows and shipped them back via RETURNING.
    let nextFund: { fundId: string | null; fundSource: string | null } | null = null;
    if (led === "personal" && tx.fundSource !== "user") {
      if (!personalFunds) {
        personalFunds = await loadPersonalFundLookup(workspaceId);
      }
      const fundId = categoryId
        ? (personalFunds.byCategoryId.get(categoryId) ?? personalFunds.flexibleId)
        : personalFunds.flexibleId;
      nextFund = { fundId: fundId ?? null, fundSource: fundId ? "category" : null };
    }

    const categoryChanged = (categoryId ?? null) !== (tx.categoryId ?? null);
    const sourceChanged = source !== (tx.categorySource ?? null);
    const fundChanged =
      nextFund != null &&
      (nextFund.fundId !== (tx.fundId ?? null) ||
        nextFund.fundSource !== (tx.fundSource ?? null));
    if (!categoryChanged && !sourceChanged && !fundChanged) continue;

    await prisma.transaction.update({
      where: { id: tx.id },
      data: {
        categoryId: categoryId ?? null,
        categorySource: source,
        ...(nextFund ?? {}),
      },
      select: { id: true },
    });
    updated += 1;
  }

  return updated;
}

/** Create/upsert a merchant rule and optionally apply to matching past txs. */
export async function upsertMerchantRule(opts: {
  workspaceId: string;
  ledger: Ledger;
  merchantName: string;
  categoryId: string;
  applyToPast?: boolean;
}): Promise<{ ruleId: string; applied: number; matchValue: string }> {
  const matchValue = merchantRuleKey(opts.merchantName);
  if (!matchValue || matchValue.length < 2) {
    throw new Error("Merchant name too generic after cleanup");
  }

  const rule = await prisma.categoryRule.upsert({
    where: {
      workspaceId_ledger_matchField_matchValue: {
        workspaceId: opts.workspaceId,
        ledger: opts.ledger,
        matchField: "merchant",
        matchValue,
      },
    },
    create: {
      workspaceId: opts.workspaceId,
      ledger: opts.ledger,
      matchField: "merchant",
      matchValue,
      categoryId: opts.categoryId,
    },
    update: { categoryId: opts.categoryId },
  });

  let applied = 0;
  if (opts.applyToPast !== false) {
    const candidates = await prisma.transaction.findMany({
      where: {
        workspaceId: opts.workspaceId,
        ledger: opts.ledger,
        OR: [{ categorySource: null }, { categorySource: "plaid" }, { categorySource: "rule" }],
      },
      select: { id: true, merchantName: true, name: true },
    });

    const ids = candidates
      .filter((t) => {
        const hit = matchRuleCategoryId(
          [{ matchField: "merchant", matchValue, categoryId: opts.categoryId }],
          t.merchantName,
          t.name,
        );
        return Boolean(hit);
      })
      .map((t) => t.id);

    if (ids.length > 0) {
      const result = await prisma.transaction.updateMany({
        where: { id: { in: ids } },
        data: { categoryId: opts.categoryId, categorySource: "rule" },
      });
      applied = result.count;
      if (opts.ledger === "personal") {
        const lookup = await loadPersonalFundLookup(opts.workspaceId);
        const fundId = lookup.byCategoryId.get(opts.categoryId) ?? lookup.flexibleId;
        if (fundId) {
          await prisma.transaction.updateMany({
            where: {
              id: { in: ids },
              OR: [{ fundSource: null }, { fundSource: "category" }],
            },
            data: { fundId, fundSource: "category" },
          });
        }
      }
    }
  }

  return { ruleId: rule.id, applied, matchValue };
}
