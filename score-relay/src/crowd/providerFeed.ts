import { normalizeAudiences, type JwtPayload } from './jwtVerify.js';
import { UserLimits } from './userLimits.js';
import type { CrowdScoringSession } from './types.js';

export interface FeedScope {
  principal: string;
  tournamentId: string;
  matchUpIds: Set<string>;
  expires: number;
}

// Only CFS can attest the roster. A normal provider-attested person remains an individual.
export function feedScope(payload: JwtPayload): FeedScope | undefined {
  const { providerId, tournamentId, matchUpIds, exp, sub } = payload;
  if (
    payload.providerFeed !== true ||
    payload.aud !== 'provider' ||
    payload.personId != null ||
    payload.matchUpId != null ||
    payload.email_verified === true ||
    typeof providerId !== 'string' ||
    !providerId.trim() ||
    sub !== 'provider:' + providerId ||
    typeof tournamentId !== 'string' ||
    !tournamentId ||
    !exp ||
    !Number.isSafeInteger(exp) ||
    exp * 1000 <= Date.now() ||
    !Array.isArray(matchUpIds) ||
    !matchUpIds.length ||
    matchUpIds.length > 96 ||
    matchUpIds.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
    new Set(matchUpIds).size !== matchUpIds.length ||
    JSON.stringify(matchUpIds).length > 4096
  )
    return;
  return { principal: sub, tournamentId, matchUpIds: new Set(matchUpIds), expires: exp * 1000 };
}

export function ownsFeed(scope: FeedScope, row: CrowdScoringSession): boolean {
  return (
    row.crowdScoredBy?.audience === 'provider-feed' &&
    row.userId === scope.principal &&
    row.tournamentId === scope.tournamentId &&
    scope.matchUpIds.has(row.matchUpId)
  );
}

// A feed can withdraw its own sessions. Only a separate operator can promote one.
export function managesFeed(payload: JwtPayload, row: Pick<CrowdScoringSession, 'userId' | 'tournamentId'>): boolean {
  if (payload.providerSelectionRequired || (payload.tournamentId != null && payload.tournamentId !== row.tournamentId))
    return false;
  const audiences = normalizeAudiences(payload.aud);
  if (!audiences.includes('admin') || audiences.includes('provider') || !Array.isArray(payload.roles)) return false;
  if (payload.roles.includes('superadmin')) return true;
  const provider = payload.providerId;
  if (typeof provider !== 'string' || 'provider:' + provider !== row.userId) return false;
  // A bare DIRECTOR association does not prove assignment to this specific tournament.
  return (
    Array.isArray(payload.providerAssociations) &&
    payload.providerAssociations.some(
      (entry) => entry?.providerId === provider && entry.providerRole === 'PROVIDER_ADMIN',
    )
  );
}

// One active feed per tournament match is enforced in PostgreSQL. Shared rate
// budgets also apply across sockets and across independently minted roster batches.
export class FeedLimits {
  private readonly provider: UserLimits;
  private readonly tournament: UserLimits;

  constructor(now: () => number = Date.now) {
    this.provider = new UserLimits({ eventsPerSecond: 100, now });
    this.tournament = new UserLimits({ eventsPerSecond: 50, now });
  }

  consume(scope: FeedScope) {
    const local = this.tournament.tryConsumeEvent(JSON.stringify([scope.principal, scope.tournamentId]));
    return local.allowed ? this.provider.tryConsumeEvent(scope.principal) : local;
  }
}
