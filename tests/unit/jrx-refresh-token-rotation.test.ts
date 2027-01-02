/**
 * Console refresh-token rotation: hashed storage, fail-closed reuse, and
 * user-id normalisation. A stolen or replayed refresh token must not mint
 * a new access token after the original has been rotated or revoked.
 */
import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, resolveAppIdMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  resolveAppIdMock: vi.fn(),
}));

vi.mock('../../src/db/index.js', () => ({
  db: {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
  },
  pool: { query: (...args: unknown[]) => queryMock(...args) },
}));

vi.mock('../../src/services/jrx-resolve-application-for-org.js', () => ({
  resolveApplicationIdForOrg: (...args: unknown[]) => resolveAppIdMock(...args),
}));

const {
  generateRefreshToken,
  storeRefreshToken,
  rotateRefreshToken,
  revokeAllRefreshTokens,
} = await import('../../src/middleware/jrx-auth.js');

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

describe('refresh token rotation', () => {
  beforeEach(() => {
    queryMock.mockReset();
    resolveAppIdMock.mockReset();
    resolveAppIdMock.mockResolvedValue(null);
  });

  it('stores only the SHA-256 hash of the refresh token', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 });
    const token = generateRefreshToken();

    await storeRefreshToken('user-1', token, 'vitest', '127.0.0.1');

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [, params] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe('user-1');
    expect(params[1]).toBe(sha256(token));
    expect(params[1]).not.toBe(token);
    expect(params[3]).toBe('vitest');
    expect(params[4]).toBe('127.0.0.1');
  });

  it('returns null for an unknown refresh token', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });

    await expect(rotateRefreshToken('missing-token', 'user-1')).resolves.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('returns null for a revoked refresh token without rotating', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 1,
        user_id: 'user-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        is_revoked: true,
      }],
    });

    await expect(rotateRefreshToken('revoked-token', 'user-1')).resolves.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('revokes an expired refresh token and returns null', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          id: 1,
          user_id: 'user-1',
          expires_at: new Date(Date.now() - 60_000).toISOString(),
          is_revoked: false,
        }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    await expect(rotateRefreshToken('expired-token', 'user-1')).resolves.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(String(queryMock.mock.calls[1][0])).toMatch(/is_revoked = true/);
  });

  it('returns null when the presented userId does not own the token', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 1,
        user_id: 42,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        is_revoked: false,
      }],
    });

    await expect(rotateRefreshToken('owned-token', '99')).resolves.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('accepts a numeric stored user_id against a string userId and rotates', async () => {
    const oldToken = 'old-refresh-token';
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          id: 7,
          user_id: 42,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          is_revoked: false,
        }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ id: 42, email: 'user@example.com', role: 'user', organization_id: 9 }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const result = await rotateRefreshToken(oldToken, '42', 'vitest', '10.0.0.1');

    expect(result).not.toBeNull();
    expect(result?.accessToken).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(result?.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(result?.refreshToken).not.toBe(oldToken);

    const revokeSql = String(queryMock.mock.calls[1][0]);
    expect(revokeSql).toMatch(/is_revoked = true/);
    expect(queryMock.mock.calls[1][1]).toEqual([sha256(oldToken)]);

    const insertParams = queryMock.mock.calls[3][1] as unknown[];
    expect(insertParams[0]).toBe('42');
    expect(insertParams[1]).toBe(sha256(result!.refreshToken));
  });

  it('rejects reuse of a refresh token after a successful rotation', async () => {
    const oldToken = 'rotated-once';
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          id: 7,
          user_id: 'user-1',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          is_revoked: false,
        }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ id: 'user-1', email: 'user@example.com', role: 'user', organization_id: 9 }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{
          id: 7,
          user_id: 'user-1',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          is_revoked: true,
        }],
      });

    const first = await rotateRefreshToken(oldToken, 'user-1');
    expect(first).not.toBeNull();

    await expect(rotateRefreshToken(oldToken, 'user-1')).resolves.toBeNull();
  });

  it('returns null when the owning user row is gone after revocation', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          id: 7,
          user_id: 'user-1',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          is_revoked: false,
        }],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [] });

    await expect(rotateRefreshToken('orphan-token', 'user-1')).resolves.toBeNull();
  });

  it('revokes every active refresh token for a user on logout', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 2 });

    await revokeAllRefreshTokens('user-1');

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(String(queryMock.mock.calls[0][0])).toMatch(/user_id = \$1 AND is_revoked = false/);
    expect(queryMock.mock.calls[0][1]).toEqual(['user-1']);
  });
});
