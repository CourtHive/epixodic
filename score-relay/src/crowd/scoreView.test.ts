import type { CrowdScoringSession } from './types.js';
import { describe, expect, it } from 'vitest';
import { toScoreView } from './scoreView.js';

const received = new Date('2026-12-28T15:04:05.000Z');

/** A row with every identity the store can hold, each value easy to find in a serialized answer. */
function fullSession(overrides: Partial<CrowdScoringSession> = {}): CrowdScoringSession {
  return {
    sessionId: 'session-1',
    matchUpId: 'matchUp-1',
    tournamentId: 'tournament-1',
    userId: 'SCORER-USER-ID',
    clientId: 'SCORER-DEVICE-ID',
    formatHint: 'SET3-S:6/TB7',
    currentScore: {
      sets: [{ setNumber: 1, side1Score: 4, side2Score: 3, side1PointScore: '30', side2PointScore: '15' }],
      pointDisplay: ['30', '15'],
      scoreboard: '4-3',
    },
    pointHistory: [{ winner: 1, recordedAt: '2026-12-28T15:04:00.000Z' }],
    trusted: true,
    autoPromoted: false,
    trustedBy: 'PROMOTER-USER-ID',
    trustedAt: new Date('2026-12-28T15:00:00.000Z'),
    status: 'active',
    version: 7,
    createdAt: new Date('2026-12-28T14:00:00.000Z'),
    updatedAt: new Date('2026-12-28T15:04:05.000Z'),
    scoreReceivedAt: received,
    crowdScoredBy: { personId: 'SCORER-PERSON-ID', displayName: 'SCORER NAME', audience: 'hiveid', verified: true },
    ...overrides,
  };
}

describe('toScoreView', () => {
  it('keeps the match, the trust state, the version and the set scores', () => {
    expect(toScoreView(fullSession())).toEqual({
      sessionId: 'session-1',
      matchUpId: 'matchUp-1',
      tournamentId: 'tournament-1',
      status: 'active',
      trusted: true,
      version: 7,
      currentScore: {
        sets: [{ setNumber: 1, side1Score: 4, side2Score: 3, side1PointScore: '30', side2PointScore: '15' }],
      },
      scoreReceivedAt: received,
    });
  });

  it('carries no scorer, promoter or device identity and no point history', () => {
    const view = toScoreView(fullSession());
    for (const key of ['userId', 'clientId', 'trustedBy', 'trustedAt', 'crowdScoredBy', 'pointHistory']) {
      expect(view).not.toHaveProperty(key);
    }
    const sent = JSON.stringify(view);
    for (const value of ['SCORER-USER-ID', 'SCORER-DEVICE-ID', 'PROMOTER-USER-ID', 'SCORER-PERSON-ID', 'SCORER NAME']) {
      expect(sent).not.toContain(value);
    }
  });

  it('does not pass on a field the session gains later', () => {
    const later = { ...fullSession(), scorerEmail: 'LATER-FIELD' } as CrowdScoringSession;
    expect(JSON.stringify(toScoreView(later))).not.toContain('LATER-FIELD');
  });

  it('leaves out keys a scorer client stored beside the set scores', () => {
    const stored = { sets: [], winningSide: 2, scorer: { name: 'IN-SCORE-NAME' } } as CrowdScoringSession['currentScore'];
    const view = toScoreView(fullSession({ currentScore: stored }));
    expect(view.currentScore).toEqual({ sets: [], winningSide: 2 });
    expect(JSON.stringify(view)).not.toContain('IN-SCORE-NAME');
  });

  it('answers a session that has no score yet', () => {
    const view = toScoreView(fullSession({ currentScore: {}, scoreReceivedAt: undefined }));
    expect(view.currentScore).toEqual({});
    expect(view).not.toHaveProperty('scoreReceivedAt');
  });
});
