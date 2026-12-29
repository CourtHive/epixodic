/**
 * The score view of a crowd session: what a listener needs to show a confirmed score, and nothing about people.
 *
 * A session row also holds who scored it (`userId`, `crowdScoredBy`), the device it came from (`clientId`), who
 * promoted it (`trustedBy`) and every point with its time (`pointHistory`). A trust or nomination flow needs
 * those. A scoreboard overlay does not, and the same token that reads a score may belong to someone with no say
 * over the tournament. The trusted-only listing is the overlay's read, so it answers with this view.
 *
 * The fields are copied one by one, never spread: a field added to the session later is left out of this view
 * until someone adds it here. They are the facts `/live` already broadcasts for a promoted session
 * (`crowdSessionToScoreUpdate`), plus the state a reader needs to admit the session (`status`, `trusted`).
 */
import type { CrowdScoreSnapshot, CrowdScoringSession, CrowdSessionStatus } from './types.js';

export interface CrowdSessionScoreView {
  sessionId: string;
  matchUpId: string;
  tournamentId: string;
  status: CrowdSessionStatus;
  trusted: boolean;
  version: number;
  /** Set scores, and the winning side once known. Other keys a scorer's client stored are left out. */
  currentScore: Pick<CrowdScoreSnapshot, 'sets' | 'winningSide'>;
  /** The relay's last accepted score time. Absent before the first score and on legacy sessions. */
  scoreReceivedAt?: Date;
}

export function toScoreView(session: CrowdScoringSession): CrowdSessionScoreView {
  const stored = session.currentScore;
  const currentScore: CrowdSessionScoreView['currentScore'] = {};
  if (Array.isArray(stored?.sets)) currentScore.sets = stored.sets;
  if (stored?.winningSide === 1 || stored?.winningSide === 2) currentScore.winningSide = stored.winningSide;

  const view: CrowdSessionScoreView = {
    sessionId: session.sessionId,
    matchUpId: session.matchUpId,
    tournamentId: session.tournamentId,
    status: session.status,
    trusted: session.trusted,
    version: session.version,
    currentScore,
  };
  if (session.scoreReceivedAt) view.scoreReceivedAt = session.scoreReceivedAt;
  return view;
}
