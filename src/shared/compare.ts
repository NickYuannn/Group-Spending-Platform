import { MAX_CENTS } from './allocation.js';
import { knownOfferSubtotalCents, type ProductOffer } from './discovery.js';

export type BudgetFit =
  | { status: 'no_budget' }
  | { status: 'within'; diffCents: number }
  | { status: 'exact'; diffCents: 0 }
  | { status: 'over'; diffCents: number }
  | { status: 'over_at_least'; diffCents: number }
  | { status: 'unknown_fees'; knownCents: number }
  | { status: 'unsupported_amount' };

export type RequirementMatch = {
  matched: string[];
  unmatched: string[];
};

export type FreshnessSummary = {
  ageDays: number;
  stale: boolean;
  label: string;
};

export type OfferComparison = {
  offerId: string;
  budgetFit: BudgetFit;
  requirements: RequirementMatch;
  freshness: FreshnessSummary;
  knownCents: number;
  allInCents: number | null;
  hasUnknownFees: boolean;
};

const STALE_AFTER_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function extractKeywords(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of text.toLocaleLowerCase().split(/[^a-z0-9.]+/u)) {
    const word = raw.replace(/^\.+|\.+$/g, '');
    if (word.length < 2 || seen.has(word)) continue;
    seen.add(word);
    words.push(word);
    if (words.length >= 20) break;
  }
  return words;
}

export function compareOfferToCriteria(
  offer: ProductOffer,
  budgetCents: number | null,
  requirementsText: string,
  nowMs = Date.parse(offer.retrievedAt),
): OfferComparison {
  const { knownCents, hasUnknownFees, allInCents } = knownOfferSubtotalCents(offer);

  let budgetFit: BudgetFit;
  if (budgetCents === null) {
    budgetFit = { status: 'no_budget' };
  } else if (!Number.isSafeInteger(knownCents) || knownCents > MAX_CENTS) {
    budgetFit = { status: 'unsupported_amount' };
  } else if (hasUnknownFees) {
    budgetFit = knownCents > budgetCents
      ? { status: 'over_at_least', diffCents: knownCents - budgetCents }
      : { status: 'unknown_fees', knownCents };
  } else if (allInCents! < budgetCents) {
    budgetFit = { status: 'within', diffCents: budgetCents - allInCents! };
  } else if (allInCents! === budgetCents) {
    budgetFit = { status: 'exact', diffCents: 0 };
  } else {
    budgetFit = { status: 'over', diffCents: allInCents! - budgetCents };
  }

  const haystack = `${offer.title} ${offer.merchant}`.toLocaleLowerCase();
  const keywords = extractKeywords(requirementsText);
  const matched: string[] = [];
  const unmatched: string[] = [];
  for (const word of keywords) {
    if (haystack.includes(word)) matched.push(word);
    else unmatched.push(word);
  }

  const observedMs = Date.parse(offer.observedAt);
  const ageMs = Number.isFinite(observedMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - observedMs) : 0;
  const ageDays = Math.floor(ageMs / MS_PER_DAY);
  const stale = ageDays >= STALE_AFTER_DAYS;
  const label = ageDays === 0
    ? 'Observed today'
    : ageDays === 1
      ? 'Observed 1 day ago'
      : stale
        ? `Observed ${ageDays} days ago — recheck price`
        : `Observed ${ageDays} days ago`;

  return {
    offerId: offer.id,
    budgetFit,
    requirements: { matched, unmatched },
    freshness: { ageDays, stale, label },
    knownCents,
    allInCents,
    hasUnknownFees,
  };
}

export function formatBudgetFit(fit: BudgetFit): string {
  const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  switch (fit.status) {
    case 'no_budget': return 'Enter a budget to compare';
    case 'within': return `Under budget by ${fmt(fit.diffCents)}`;
    case 'exact': return 'Matches budget exactly';
    case 'over': return `Over budget by ${fmt(fit.diffCents)}`;
    case 'over_at_least': return `Over budget by at least ${fmt(fit.diffCents)} (plus unknown fees)`;
    case 'unknown_fees': return `Known subtotal ${fmt(fit.knownCents)} — final budget fit depends on unknown fees`;
    case 'unsupported_amount': return 'Amount exceeds supported USD limit';
  }
}
