import { describe, expect, it } from 'vitest';
import { FeedLimits, feedScope } from './providerFeed.js';

describe('organizational feed budgets', () => {
  it('keeps tournament and provider budgets across sockets and roster batches, refilling with time', () => {
    let now = 0;
    const limits = new FeedLimits(() => now);
    const take = (tournamentId: string, principal = 'provider:a') =>
      limits.consume({
        tournamentId,
        principal,
        matchUpIds: new Set(['m']),
        expires: 9000,
      });
    for (let i = 0; i < 50; i++) expect(take('first').allowed).toBe(true);
    expect(take('first')).toEqual({ allowed: false, retryAfter: 20 });
    for (let i = 0; i < 50; i++) expect(take('second').allowed).toBe(true);
    expect(take('third')).toEqual({ allowed: false, retryAfter: 10 });
    expect(take('third', 'provider:b').allowed).toBe(true);
    now = 20;
    expect(take('first').allowed).toBe(true);
  });

  it('requires an unexpired feed with a single audience, valid provider and exact roster', () => {
    const claims = {
      aud: 'provider',
      sub: 'provider:p',
      providerId: 'p',
      tournamentId: 't',
      matchUpIds: ['m'],
      providerFeed: true,
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    expect(feedScope(claims)?.matchUpIds.has('m')).toBe(true);
    for (const changes of [
      { exp: 1 },
      { aud: ['provider', 'admin'] },
      { email_verified: true },
      { matchUpId: 'm' },
      { matchUpIds: ['m', 'm'] },
      { matchUpIds: ['?'] },
      { matchUpIds: Array.from({ length: 97 }, (_, i) => 'm' + i) },
    ]) {
      expect(feedScope({ ...claims, ...changes })).toBeUndefined();
    }
  });
});
