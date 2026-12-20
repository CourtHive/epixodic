import { describe, expect, it } from 'vitest';
import { isSnapshotPayload, withGameDisplay } from './snapshotPayload.js';
import { isValidSubmitPayload } from './submitPayload.js';

const set = { setNumber: 1, side1Score: 3, side2Score: 2 };
const payload = {
  sessionId: 'session-1',
  matchUpId: 'mu-1',
  tournamentId: 'tournament-1',
  clientId: 'client-1',
  expectedVersion: 0,
  currentScore: { sets: [set] },
};

describe('provider snapshot contract', () => {
  it('accepts a set or tiebreak without weakening point submissions', () => {
    expect(isSnapshotPayload(payload)).toBe(true);
    expect(
      isSnapshotPayload({
        ...payload,
        currentScore: {
          sets: [{ ...set, side1TiebreakScore: 3, side2TiebreakScore: 2 }],
          pointDisplay: ['3', '2'],
        },
      }),
    ).toBe(true);
    expect(isValidSubmitPayload(payload)).toBe(false);
  });

  it.each([
    null,
    {},
    { expectedVersion: undefined },
    { expectedVersion: -1 },
    { expectedVersion: 1.1 },
    { clientId: '' },
    { sessionId: 'with spaces' },
    { point: { winner: 1 } },
    { scorer: {} },
    { currentScore: { sets: [] } },
    { currentScore: { sets: [set], winningSide: 0 } },
    { currentScore: { sets: [{ ...set, player: 'raw' }] } },
    { currentScore: { sets: [{ ...set, side1Score: -1 }] } },
    { currentScore: { sets: [{ ...set, side2Score: 1.5 }] } },
    { currentScore: { sets: [{ ...set, side1TiebreakScore: -3 }] } },
    { currentScore: { sets: [set, set] } },
    { currentScore: { sets: [set], pointDisplay: ['15'] } },
    { currentScore: { sets: [set], pointDisplay: ['15', '<b>'] } },
  ])('rejects incomplete or extraneous fields %#', (changes) => {
    expect(isSnapshotPayload(changes && Object.keys(changes).length ? { ...payload, ...changes } : changes)).toBe(
      false,
    );
  });

  it('projects active game points into the set used by display clients without mutating input', () => {
    const result = withGameDisplay({ sets: [set], pointDisplay: ['30', 'AD'] });
    expect(result.sets).toEqual([{ ...set, side1PointScore: '30', side2PointScore: 'AD' }]);
    expect(set).not.toHaveProperty('side1PointScore');
    expect(withGameDisplay({ sets: [set], pointDisplay: ['0', '0'] }).sets).toEqual([set]);
    expect(withGameDisplay({ sets: [set], winningSide: 1, pointDisplay: ['40', '30'] }).sets).toEqual([set]);
  });
});
