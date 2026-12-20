import type { CrowdScoreSnapshot, CrowdScoringSession } from './types.js';

export interface SubmitCrowdSnapshot {
  sessionId: string;
  matchUpId: string;
  tournamentId: string;
  clientId: string;
  currentScore: CrowdScoreSnapshot;
  expectedVersion: number;
}

function hasOnly(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function isScore(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999;
}

function optionalSide(side: unknown): boolean {
  return side === undefined || side === 1 || side === 2;
}

function isSet(set: unknown, index: number): boolean {
  if (
    !hasOnly(set, ['setNumber', 'side1Score', 'side2Score', 'side1TiebreakScore', 'side2TiebreakScore', 'winningSide'])
  ) {
    return false;
  }
  return (
    set.setNumber === index + 1 &&
    isScore(set.side1Score) &&
    isScore(set.side2Score) &&
    (set.side1TiebreakScore === undefined || isScore(set.side1TiebreakScore)) &&
    (set.side2TiebreakScore === undefined || isScore(set.side2TiebreakScore)) &&
    optionalSide(set.winningSide)
  );
}

/** No raw provider objects, scorer overrides, or inferred points enter storage. */
export function isSnapshotPayload(value: unknown): value is SubmitCrowdSnapshot {
  const ids = ['sessionId', 'matchUpId', 'tournamentId', 'clientId'];
  if (!hasOnly(value, [...ids, 'currentScore', 'expectedVersion'])) return false;
  if (!ids.every((key) => typeof value[key] === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value[key]))) return false;
  const { currentScore, expectedVersion } = value;
  if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    return false;
  if (!hasOnly(currentScore, ['sets', 'pointDisplay', 'winningSide'])) return false;
  const { sets, pointDisplay, winningSide } = currentScore;
  if (!Array.isArray(sets) || sets.length < 1 || sets.length > 9 || !sets.every(isSet)) return false;
  if (!optionalSide(winningSide)) return false;
  return (
    pointDisplay === undefined ||
    (Array.isArray(pointDisplay) &&
      pointDisplay.length === 2 &&
      pointDisplay.every((p) => typeof p === 'string' && /^(?:[0-9]{1,3}|A|AD|ADV|LOVE|-)$/i.test(p)))
  );
}

// Only an accepted point or snapshot advances version. A point always adds one history entry.
// Snapshot sessions start at version 1 in the INSERT, so there is no ambiguous version-zero window.
export function isSnapshotSession(session: CrowdScoringSession): boolean {
  return session.version > 0 && session.pointHistory.length === 0;
}

/** Both the REST overlay and /live read game points from the last set. */
export function withGameDisplay(score: CrowdScoreSnapshot): CrowdScoreSnapshot {
  const { sets, pointDisplay } = score;
  const last = sets?.at(-1);
  if (!last || !sets || !pointDisplay || last.winningSide || score.winningSide) return score;
  const [side1PointScore, side2PointScore] = pointDisplay;
  if (side1PointScore === '0' && side2PointScore === '0') return score;
  return { ...score, sets: [...sets.slice(0, -1), { ...last, side1PointScore, side2PointScore }] };
}
