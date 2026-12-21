/**
 * CrowdScoringStorage — Postgres persistence for crowd-sourced scoring sessions.
 *
 * Wraps a pg.Pool. Methods return domain types (CrowdScoringSession),
 * not raw rows. All writes use optimistic concurrency via the `version`
 * column; reads return the latest committed snapshot.
 *
 * Lifecycle:
 *   createSession        -> active
 *   appendPoint / appendSnapshot -> active (version increments)
 *   cancelSession        -> cancelled-by-user
 *   cancelByMatchUpId    -> cancelled-by-td-finalize (TD-driven force-cancel)
 *   cancelStaleSince     -> cancelled-by-inactivity (background scheduler)
 *   promote              -> active, trusted = TRUE
 */

import type { Pool, PoolClient } from 'pg';
import type {
  AppendPointInput,
  CreateSessionInput,
  CrowdScorerAttribution,
  CrowdScoringSession,
  CrowdSessionStatus,
} from './types.js';
import { SessionNotFoundError, VersionConflictError } from './types.js';

const SELECT_COLS = `
  session_id, matchup_id, tournament_id, user_id, client_id, format_hint,
  current_score, point_history, auto_promoted, trusted, trusted_by, trusted_at, status,
  version, created_at, updated_at, score_received_at,
  scorer_person_id, scorer_display_name, scorer_audience, scorer_verified
`;

interface SessionRow {
  session_id: string;
  matchup_id: string;
  tournament_id: string;
  user_id: string;
  client_id: string;
  format_hint: string | null;
  current_score: unknown;
  point_history: unknown;
  auto_promoted: boolean | null;
  trusted: boolean;
  trusted_by: string | null;
  trusted_at: Date | null;
  status: string;
  version: number;
  created_at: Date;
  updated_at: Date;
  score_received_at: Date | null;
  scorer_person_id: string | null;
  scorer_display_name: string | null;
  scorer_audience: string | null;
  scorer_verified: boolean | null;
}

function rowToSession(row: SessionRow): CrowdScoringSession {
  return {
    sessionId: row.session_id,
    matchUpId: row.matchup_id,
    tournamentId: row.tournament_id,
    userId: row.user_id,
    clientId: row.client_id,
    formatHint: row.format_hint ?? undefined,
    currentScore: (row.current_score as CrowdScoringSession['currentScore']) ?? {},
    pointHistory: (row.point_history as CrowdScoringSession['pointHistory']) ?? [],
    trusted: row.trusted,
    ...(row.auto_promoted === true && { autoPromoted: true }),
    trustedBy: row.trusted_by ?? undefined,
    trustedAt: row.trusted_at ?? undefined,
    status: row.status as CrowdSessionStatus,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    scoreReceivedAt: row.score_received_at ?? undefined,
    crowdScoredBy: rowToCrowdScoredBy(row),
  };
}

function rowToCrowdScoredBy(row: SessionRow): CrowdScorerAttribution | undefined {
  // `scorer_audience` is the gate — admin / hiveid is what makes a row
  // "attributed". A bare displayName without audience is treated as legacy /
  // anonymous and omitted.
  if (row.scorer_audience !== 'admin' && row.scorer_audience !== 'hiveid' &&
      row.scorer_audience !== 'provider' && row.scorer_audience !== 'provider-feed') {
    return undefined;
  }
  return {
    personId: row.scorer_person_id ?? null,
    displayName: row.scorer_display_name ?? '',
    audience: row.scorer_audience,
    verified: row.scorer_verified === true,
  };
}

export class CrowdScoringStorage {
  constructor(
    private readonly pool: Pool,
    private readonly retract?: (session: Pick<CrowdScoringSession, 'sessionId' | 'matchUpId'>) => void,
  ) {}

  async createSession(input: CreateSessionInput): Promise<CrowdScoringSession> {
    return this.insertSession(input, 0);
  }

  async createSnapshotSession(input: CreateSessionInput): Promise<CrowdScoringSession> {
    if (input.crowdScoredBy?.audience !== 'provider-feed') return this.insertSession(input, 1);
    return this.withPolicyLock(input.tournamentId, input.userId, async (client) => {
      const policy = await this.policy(input.tournamentId, input.userId, client);
      return this.insertSession(input, 1, client, policy?.enabled ? policy.changed_by : undefined);
    });
  }

  private async policy(tournamentId: string, userId: string, db: Pool | PoolClient) {
    const result = await db.query<{ enabled: boolean; changed_by: string }>(
      'SELECT enabled, changed_by FROM crowd.provider_feed_policy WHERE tournament_id = $1 AND user_id = $2',
      [tournamentId, userId],
    );
    return result.rows[0];
  }

  async autoPromotes(tournamentId: string, userId: string): Promise<boolean> {
    return !!(await this.policy(tournamentId, userId, this.pool))?.enabled;
  }

  // Serialize a first snapshot with a concurrent toggle, even before a policy exists.
  // Later versions retain their session's decision and do not need a policy read.
  private async withPolicyLock<T>(tournamentId: string, userId: string, fn: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [tournamentId, userId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async setAutoPromote(tournamentId: string, userId: string, enabled: boolean, operator: string) {
    return this.withPolicyLock(tournamentId, userId, async (client) => {
      await client.query(
        `INSERT INTO crowd.provider_feed_policy (tournament_id, user_id, enabled, changed_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tournament_id, user_id) DO UPDATE
           SET enabled = EXCLUDED.enabled, changed_by = EXCLUDED.changed_by, changed_at = NOW()`,
        [tournamentId, userId, enabled, operator],
      );
      // Do not reset the inactivity clock or version. Leave manual decisions alone.
      const changed = await client.query<SessionRow>(
        `UPDATE crowd.crowd_scoring_sessions AS target
            SET auto_promoted = CASE WHEN $3 THEN TRUE END, trusted = $3,
                trusted_by = CASE WHEN $3 THEN $4::text END, trusted_at = CASE WHEN $3 THEN NOW() END
          WHERE tournament_id = $1 AND user_id = $2 AND status = 'active' AND scorer_audience = 'provider-feed'
            AND (($3 AND NOT trusted AND auto_promoted IS NULL AND NOT EXISTS (
              SELECT 1 FROM crowd.crowd_scoring_sessions other WHERE other.tournament_id = $1
                AND other.matchup_id = target.matchup_id AND other.trusted AND other.status = 'active'
            )) OR (NOT $3 AND auto_promoted IS TRUE))
          RETURNING ${SELECT_COLS}`,
        [tournamentId, userId, enabled, operator],
      );
      return changed.rows.map(rowToSession);
    });
  }

  private async insertSession(
    input: CreateSessionInput, initialVersion: 0 | 1, db: Pool | PoolClient = this.pool, operator?: string,
  ): Promise<CrowdScoringSession> {
    const result = await db.query<SessionRow>(
      `
      INSERT INTO crowd.crowd_scoring_sessions
        (session_id, matchup_id, tournament_id, user_id, client_id, format_hint, current_score,
         scorer_person_id, scorer_display_name, scorer_audience, scorer_verified, version,
         trusted, trusted_by, trusted_at, auto_promoted, score_received_at)
      SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::integer,
             promote, CASE WHEN promote THEN $13::text END, CASE WHEN promote THEN NOW() END,
             CASE WHEN promote THEN TRUE END, CASE WHEN $12::integer > 0 THEN NOW() END
        FROM (SELECT $13::text IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM crowd.crowd_scoring_sessions
             WHERE tournament_id = $3 AND matchup_id = $2 AND status = 'active' AND trusted
        ) AS promote) decision
       WHERE TRUE
      ON CONFLICT (session_id) DO NOTHING
      RETURNING ${SELECT_COLS}
      `,
      [
        input.sessionId,
        input.matchUpId,
        input.tournamentId,
        input.userId,
        input.clientId,
        input.formatHint ?? null,
        JSON.stringify(input.currentScore),
        input.crowdScoredBy?.personId ?? null,
        input.crowdScoredBy?.displayName ?? null,
        input.crowdScoredBy?.audience ?? null,
        input.crowdScoredBy?.verified ?? false,
        initialVersion,
        operator ?? null,
      ],
    );
    if (!result.rowCount) await this.throwAppropriateConflict(input.sessionId, 0, db);
    return rowToSession(result.rows[0]);
  }

  async appendPoint(input: AppendPointInput): Promise<CrowdScoringSession> {
    const result = await this.pool.query<SessionRow>(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET point_history = point_history || $3::jsonb,
             current_score = $4::jsonb,
             version       = version + 1,
             score_received_at = NOW(),
             updated_at    = NOW()
       WHERE session_id = $1
         AND version    = $2
         AND (version = 0 OR point_history <> '[]'::jsonb)
         AND status     = 'active'
      RETURNING ${SELECT_COLS}
      `,
      [
        input.sessionId,
        input.expectedVersion,
        JSON.stringify([input.point]),
        JSON.stringify(input.currentScore),
      ],
    );

    if (result.rowCount === 0) {
      await this.throwAppropriateConflict(input.sessionId, input.expectedVersion);
    }
    return rowToSession(result.rows[0]);
  }

  async appendSnapshot(input: Omit<AppendPointInput, 'point'>): Promise<CrowdScoringSession> {
    const result = await this.pool.query<SessionRow>(
      `UPDATE crowd.crowd_scoring_sessions
          SET current_score = $3::jsonb, version = version + 1, score_received_at = NOW(), updated_at = NOW()
        WHERE session_id = $1 AND version = $2 AND status = 'active'
          AND version > 0 AND point_history = '[]'::jsonb
        RETURNING ${SELECT_COLS}`,
      [input.sessionId, input.expectedVersion, JSON.stringify(input.currentScore)],
    );
    if (!result.rowCount) await this.throwAppropriateConflict(input.sessionId, input.expectedVersion);
    return rowToSession(result.rows[0]);
  }

  private async throwAppropriateConflict(
    sessionId: string,
    expectedVersion: number,
    db: Pool | PoolClient = this.pool,
  ): Promise<never> {
    const result = await db.query<{ version: number }>(
      'SELECT version FROM crowd.crowd_scoring_sessions WHERE session_id = $1',
      [sessionId],
    );
    const session = result.rows[0];
    if (!session) throw new SessionNotFoundError(sessionId);
    throw new VersionConflictError(sessionId, expectedVersion, session.version);
  }

  async getById(sessionId: string): Promise<CrowdScoringSession | undefined> {
    const result = await this.pool.query<SessionRow>(
      `SELECT ${SELECT_COLS} FROM crowd.crowd_scoring_sessions WHERE session_id = $1`,
      [sessionId],
    );
    return result.rows[0] ? rowToSession(result.rows[0]) : undefined;
  }

  async getByMatchUpId(matchUpId: string, options: { activeOnly?: boolean } = {}): Promise<CrowdScoringSession[]> {
    const where = options.activeOnly ? `WHERE matchup_id = $1 AND status = 'active'` : `WHERE matchup_id = $1`;
    const result = await this.pool.query<SessionRow>(
      `SELECT ${SELECT_COLS} FROM crowd.crowd_scoring_sessions ${where} ORDER BY updated_at DESC`,
      [matchUpId],
    );
    return result.rows.map(rowToSession);
  }

  async getByTournamentId(
    tournamentId: string,
    options: { trustedOnly?: boolean; activeOnly?: boolean } = {},
  ): Promise<CrowdScoringSession[]> {
    const clauses: string[] = ['tournament_id = $1'];
    if (options.trustedOnly) clauses.push('trusted = TRUE');
    if (options.activeOnly) clauses.push(`status = 'active'`);
    const where = `WHERE ${clauses.join(' AND ')}`;
    const result = await this.pool.query<SessionRow>(
      `SELECT ${SELECT_COLS} FROM crowd.crowd_scoring_sessions ${where} ORDER BY updated_at DESC`,
      [tournamentId],
    );
    return result.rows.map(rowToSession);
  }

  async promote(sessionId: string, trustedBy: string): Promise<CrowdScoringSession> {
    const result = await this.pool.query<SessionRow>(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET trusted    = TRUE,
             auto_promoted = FALSE,
             trusted_by = $2,
             trusted_at = NOW(),
             updated_at = NOW()
       WHERE session_id = $1
      RETURNING ${SELECT_COLS}
      `,
      [sessionId, trustedBy],
    );
    if (result.rowCount === 0) throw new SessionNotFoundError(sessionId);
    return rowToSession(result.rows[0]);
  }

  async demote(sessionId: string): Promise<CrowdScoringSession> {
    const result = await this.pool.query<SessionRow>(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET trusted    = FALSE,
             auto_promoted = FALSE,
             trusted_by = NULL,
             trusted_at = NULL,
             updated_at = NOW()
       WHERE session_id = $1
      RETURNING ${SELECT_COLS}
      `,
      [sessionId],
    );
    if (result.rowCount === 0) throw new SessionNotFoundError(sessionId);
    return rowToSession(result.rows[0]);
  }

  async cancelSession(sessionId: string): Promise<CrowdScoringSession | undefined> {
    return this.transitionStatus(sessionId, 'cancelled-by-user');
  }

  /**
   * Force-cancels every active session for a matchUp. Called by the
   * `POST /api/internal/matchup-finalized` webhook receiver when
   * competition-factory-server finalizes a matchUp.
   */
  async cancelByMatchUpId(matchUpId: string): Promise<number> {
    const result = await this.pool.query(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET status     = 'cancelled-by-td-finalize',
             updated_at = NOW()
       WHERE matchup_id = $1
         AND status     = 'active'
      RETURNING session_id, matchup_id
      `,
      [matchUpId],
    );
    for (const row of result.rows) this.retract?.({ sessionId: row.session_id, matchUpId: row.matchup_id });
    return result.rowCount ?? 0;
  }

  /**
   * Cancels every active session whose updated_at is older than the cutoff.
   * Called by the 2h inactivity background scheduler.
   */
  async cancelStaleSince(cutoff: Date): Promise<number> {
    const result = await this.pool.query(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET status     = 'cancelled-by-inactivity',
             updated_at = NOW()
       WHERE status     = 'active'
         AND updated_at < $1
      RETURNING session_id, matchup_id
      `,
      [cutoff],
    );
    for (const row of result.rows) this.retract?.({ sessionId: row.session_id, matchUpId: row.matchup_id });
    return result.rowCount ?? 0;
  }

  private async transitionStatus(
    sessionId: string,
    status: CrowdSessionStatus,
  ): Promise<CrowdScoringSession | undefined> {
    const result = await this.pool.query<SessionRow>(
      `
      UPDATE crowd.crowd_scoring_sessions
         SET status     = $2,
             updated_at = NOW()
       WHERE session_id = $1
         AND status     = 'active'
      RETURNING ${SELECT_COLS}
      `,
      [sessionId, status],
    );
    return result.rows[0] ? rowToSession(result.rows[0]) : undefined;
  }
}
