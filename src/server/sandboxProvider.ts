import { createHash } from 'node:crypto';
import { MAX_CENTS } from '../shared/allocation.js';

export type ProviderContributionResult = {
  providerRef: string;
  eventType: 'pending' | 'succeeded' | 'failed';
  reason: string | null;
};

export type ProviderRefundResult = {
  providerRef: string;
  eventType: 'refund_pending' | 'refunded';
  reason: string | null;
};

export interface SandboxPaymentProvider {
  createContribution(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    outcome: 'pending' | 'succeeded' | 'failed';
  }): ProviderContributionResult;
  settlePending(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    outcome: 'succeeded' | 'failed';
  }): ProviderContributionResult;
  createRefund(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    delayed?: boolean;
    reason: string;
  }): ProviderRefundResult;
  completeRefund(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    reason: string;
  }): ProviderRefundResult;
}

function assertValidMoney(amountCents: number, currency: 'USD'): void {
  if (currency !== 'USD') {
    throw new Error(`Unsupported currency: ${String(currency)}`);
  }
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_CENTS) {
    throw new Error('Contribution amount must be a positive integer in USD cents');
  }
}

function assertContributionId(contributionId: string): void {
  if (!contributionId || contributionId.trim().length === 0) {
    throw new Error('Contribution ID is required');
  }
}

function makeSimulatedRef(prefix: string, parts: readonly string[]): string {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
  return `sim_${prefix}_${digest}`;
}

export class MockSandboxPaymentProvider implements SandboxPaymentProvider {
  createContribution(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    outcome: 'pending' | 'succeeded' | 'failed';
  }): ProviderContributionResult {
    assertContributionId(input.contributionId);
    assertValidMoney(input.amountCents, input.currency);

    const providerRef = makeSimulatedRef('dep', [
      'createContribution',
      input.contributionId,
      String(input.amountCents),
      input.currency,
      input.outcome,
    ]);

    if (input.outcome === 'pending') {
      return {
        providerRef,
        eventType: 'pending',
        reason: 'Simulated deposit pending clearance (no real funds moved).',
      };
    }
    if (input.outcome === 'failed') {
      return {
        providerRef,
        eventType: 'failed',
        reason: 'Simulated deposit failed (sandbox test decline; retry allowed).',
      };
    }
    return {
      providerRef,
      eventType: 'succeeded',
      reason: null,
    };
  }

  settlePending(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    outcome: 'succeeded' | 'failed';
  }): ProviderContributionResult {
    assertContributionId(input.contributionId);
    assertValidMoney(input.amountCents, input.currency);

    const providerRef = makeSimulatedRef('stl', [
      'settlePending',
      input.contributionId,
      String(input.amountCents),
      input.currency,
      input.outcome,
    ]);

    if (input.outcome === 'failed') {
      return {
        providerRef,
        eventType: 'failed',
        reason: 'Simulated pending deposit failed to settle (sandbox test failure; retry allowed).',
      };
    }
    return {
      providerRef,
      eventType: 'succeeded',
      reason: null,
    };
  }

  createRefund(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    delayed?: boolean;
    reason: string;
  }): ProviderRefundResult {
    assertContributionId(input.contributionId);
    assertValidMoney(input.amountCents, input.currency);

    const eventType: 'refund_pending' | 'refunded' = input.delayed ? 'refund_pending' : 'refunded';
    const providerRef = makeSimulatedRef('ref', [
      'createRefund',
      input.contributionId,
      String(input.amountCents),
      input.currency,
      eventType,
    ]);
    const trimmedReason = input.reason.trim();
    return {
      providerRef,
      eventType,
      reason:
        trimmedReason.length > 0
          ? trimmedReason
          : input.delayed
            ? 'Simulated refund initiated and pending completion.'
            : 'Simulated refund completed.',
    };
  }

  completeRefund(input: {
    contributionId: string;
    amountCents: number;
    currency: 'USD';
    reason: string;
  }): ProviderRefundResult {
    assertContributionId(input.contributionId);
    assertValidMoney(input.amountCents, input.currency);

    const providerRef = makeSimulatedRef('rcp', [
      'completeRefund',
      input.contributionId,
      String(input.amountCents),
      input.currency,
      'refunded',
    ]);
    const trimmedReason = input.reason.trim();
    return {
      providerRef,
      eventType: 'refunded',
      reason: trimmedReason.length > 0 ? trimmedReason : 'Simulated refund completed.',
    };
  }
}
