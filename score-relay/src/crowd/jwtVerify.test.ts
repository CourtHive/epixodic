import { describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import {
  JwtVerificationError,
  normalizeAudiences,
  signHs256,
  verifyHs256,
  signAsymmetric,
  verifyAsymmetric,
  verifyJwt,
  loadVerificationKeys,
  resolvePrincipal,
  ruleForKey,
} from './jwtVerify.js';

const SECRET = 'test-shared-secret';

describe('jwtVerify', () => {
  it('roundtrips sign → verify with payload claims intact', () => {
    const token = signHs256({ sub: 'user-alice', email: 'alice@example.com', iat: 1234567890 }, SECRET);
    const payload = verifyHs256(token, SECRET);
    expect(payload.sub).toBe('user-alice');
    expect(payload.email).toBe('alice@example.com');
    expect(payload.iat).toBe(1234567890);
  });

  it('rejects a tampered payload', () => {
    const original = signHs256({ sub: 'user-alice' }, SECRET);
    const [header, , signature] = original.split('.');
    const tampered = `${header}.${Buffer.from(JSON.stringify({ sub: 'evil' }), 'utf-8').toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_')}.${signature}`;
    expect(() => verifyHs256(tampered, SECRET)).toThrowError(JwtVerificationError);
  });

  it('rejects when signed with a different secret', () => {
    const token = signHs256({ sub: 'user-alice' }, SECRET);
    expect(() => verifyHs256(token, 'different-secret')).toThrowError(/bad-signature/);
  });

  it('rejects an expired token', () => {
    const token = signHs256({ sub: 'user-alice', exp: 1_000 }, SECRET);
    expect(() => verifyHs256(token, SECRET, { now: 2_000 })).toThrowError(/expired/);
  });

  it('respects clockSkewSeconds tolerance', () => {
    const token = signHs256({ sub: 'user-alice', exp: 1_000 }, SECRET);
    expect(() => verifyHs256(token, SECRET, { now: 1_005, clockSkewSeconds: 30 })).not.toThrow();
  });

  it('rejects not-yet-valid tokens', () => {
    const token = signHs256({ sub: 'user-alice', nbf: 5_000 }, SECRET);
    expect(() => verifyHs256(token, SECRET, { now: 4_999 })).toThrowError(/not-yet-valid/);
  });

  it('rejects unsupported algorithms', () => {
    // Manually construct an RS256 header to exercise the alg-check
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf-8')
      .toString('base64')
      .replace(/=+$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const payload = Buffer.from(JSON.stringify({ sub: 'x' }), 'utf-8')
      .toString('base64')
      .replace(/=+$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    expect(() => verifyHs256(`${header}.${payload}.sig`, SECRET)).toThrowError(/unsupported-algorithm/);
  });

  it('rejects malformed tokens', () => {
    expect(() => verifyHs256('not.a.jwt.too-many-parts', SECRET)).toThrowError(/malformed-token/);
    expect(() => verifyHs256('only.two', SECRET)).toThrowError(/malformed-token/);
    expect(() => verifyHs256('', SECRET)).toThrowError(/token-required/);
  });

  it('throws when secret is empty', () => {
    expect(() => verifyHs256(signHs256({ sub: 'x' }, SECRET), '')).toThrowError(/secret-required/);
  });

  describe('expectedAudiences', () => {
    it('passes when token aud matches a single allowed audience', () => {
      const token = signHs256({ sub: 'u', aud: 'hiveid' }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: ['hiveid'] })).not.toThrow();
    });

    it('passes when token aud array intersects allowed list', () => {
      const token = signHs256({ sub: 'u', aud: ['admin', 'hiveid'] }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: ['hiveid'] })).not.toThrow();
    });

    it('treats a missing aud as admin for back-compat', () => {
      const token = signHs256({ sub: 'u' }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: ['admin'] })).not.toThrow();
    });

    it('rejects when no audience matches', () => {
      const token = signHs256({ sub: 'u', aud: 'projector' }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: ['admin', 'hiveid'] })).toThrowError(
        /audience-mismatch/,
      );
    });

    it('accepts a CFS scorer token (aud: score) at the /crowd audience set', () => {
      const token = signHs256({ sub: 'u', aud: 'score', personId: 'p-1' }, SECRET);
      expect(() =>
        verifyHs256(token, SECRET, { expectedAudiences: ['admin', 'hiveid', 'provider', 'score'] }),
      ).not.toThrow();
    });

    it('rejects a score token where score is NOT in the expected set (grants nothing elsewhere)', () => {
      const token = signHs256({ sub: 'u', aud: 'score', personId: 'p-1' }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: ['admin', 'hiveid'] })).toThrowError(
        /audience-mismatch/,
      );
    });

    it('skips the check entirely when expectedAudiences is omitted', () => {
      const token = signHs256({ sub: 'u', aud: 'anything-goes' }, SECRET);
      expect(() => verifyHs256(token, SECRET)).not.toThrow();
    });

    it('skips the check when expectedAudiences is an empty array', () => {
      const token = signHs256({ sub: 'u', aud: 'projector' }, SECRET);
      expect(() => verifyHs256(token, SECRET, { expectedAudiences: [] })).not.toThrow();
    });
  });

  describe('normalizeAudiences', () => {
    it('returns [admin] for undefined / null / empty string / empty array', () => {
      expect(normalizeAudiences(undefined)).toEqual(['admin']);
      expect(normalizeAudiences(null)).toEqual(['admin']);
      expect(normalizeAudiences('')).toEqual(['admin']);
      expect(normalizeAudiences([])).toEqual(['admin']);
    });

    it('wraps a single string', () => {
      expect(normalizeAudiences('hiveid')).toEqual(['hiveid']);
    });

    it('returns string[] as-is, filtered to non-empty strings', () => {
      expect(normalizeAudiences(['admin', 'hiveid'])).toEqual(['admin', 'hiveid']);
      expect(normalizeAudiences(['admin', '', 42, 'hiveid'])).toEqual(['admin', 'hiveid']);
    });

    it('returns [] for non-string non-array shapes', () => {
      expect(normalizeAudiences(42)).toEqual([]);
      expect(normalizeAudiences({})).toEqual([]);
    });
  });
});

describe('ES256 dual-accept (signing migration)', () => {
  const KID = 'es256-relay-test';
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const keys = loadVerificationKeys({ JWT_PUBLIC_KEY: pubPem, JWT_KID: KID } as NodeJS.ProcessEnv);

  it('verifyAsymmetric round-trips a token signed with the matching private key + kid', () => {
    const token = signAsymmetric({ sub: 'u-es', aud: 'score', personId: 'p-1' }, privateKey, KID);
    const payload = verifyAsymmetric(token, keys);
    expect(payload.sub).toBe('u-es');
    expect(payload.personId).toBe('p-1');
  });

  it('verifyAsymmetric rejects an unknown kid (fail-closed)', () => {
    const token = signAsymmetric({ sub: 'u' }, privateKey, 'some-other-kid');
    expect(() => verifyAsymmetric(token, keys)).toThrowError(/unknown-key/);
  });

  it('verifyAsymmetric rejects a tampered payload', () => {
    const token = signAsymmetric({ sub: 'u', roles: ['client'] }, privateKey, KID);
    const [h, , s] = token.split('.');
    const evilBody = Buffer.from(JSON.stringify({ sub: 'u', roles: ['admin'] }), 'utf-8')
      .toString('base64')
      .replace(/=+$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    expect(() => verifyAsymmetric(`${h}.${evilBody}.${s}`, keys)).toThrowError(/bad-signature/);
  });

  it('verifyAsymmetric verified with the WRONG keypair fails', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const otherKeys = loadVerificationKeys({
      JWT_PUBLIC_KEY: other.publicKey.export({ type: 'spki', format: 'pem' }) as string,
      JWT_KID: KID,
    } as NodeJS.ProcessEnv);
    const token = signAsymmetric({ sub: 'u' }, privateKey, KID);
    expect(() => verifyAsymmetric(token, otherKeys)).toThrowError(/bad-signature/);
  });

  it('verifyJwt dispatches ES256 and HS256 by header alg', () => {
    const es = signAsymmetric({ sub: 'u-es' }, privateKey, KID);
    const hs = signHs256({ sub: 'u-hs' }, SECRET);
    expect(verifyJwt(es, { hsSecret: SECRET, publicKeys: keys }).sub).toBe('u-es');
    expect(verifyJwt(hs, { hsSecret: SECRET, publicKeys: keys }).sub).toBe('u-hs');
  });

  it('verifyJwt rejects alg:none (downgrade guard)', () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'attacker' })}.`;
    expect(() => verifyJwt(none, { hsSecret: SECRET, publicKeys: keys })).toThrowError(/unsupported-algorithm/);
  });

  it('verifyJwt rejects an ES256 token when no ES256 keys are configured', () => {
    const token = signAsymmetric({ sub: 'u' }, privateKey, KID);
    expect(() => verifyJwt(token, { hsSecret: SECRET })).toThrowError(/public-key-unavailable/);
  });

  it('verifyJwt still verifies HS256 when only the secret is configured', () => {
    const hs = signHs256({ sub: 'u-hs' }, SECRET);
    expect(verifyJwt(hs, { hsSecret: SECRET }).sub).toBe('u-hs');
  });

  it('verifyJwt rejects HS256 (but keeps ES256) once JWT_ACCEPT_HS256=false (step 4 toggle)', () => {
    process.env.JWT_ACCEPT_HS256 = 'false';
    try {
      const hs = signHs256({ sub: 'u-hs' }, SECRET);
      expect(() => verifyJwt(hs, { hsSecret: SECRET, publicKeys: keys })).toThrowError(/hs256-disabled/);
      const es = signAsymmetric({ sub: 'u-es' }, privateKey, KID);
      expect(verifyJwt(es, { hsSecret: SECRET, publicKeys: keys }).sub).toBe('u-es');
    } finally {
      delete process.env.JWT_ACCEPT_HS256;
    }
  });

  describe('loadVerificationKeys', () => {
    it('returns an empty map when unconfigured', () => {
      expect(loadVerificationKeys({} as NodeJS.ProcessEnv).size).toBe(0);
    });

    it('loads current + previous keys and tolerates literal \\n in the PEM', () => {
      const escaped = pubPem.trim().replace(/\n/g, '\\n');
      const prev = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const loaded = loadVerificationKeys({
        JWT_PUBLIC_KEY: escaped,
        JWT_KID: 'k-new',
        JWT_PUBLIC_KEY_PREVIOUS: prev.publicKey.export({ type: 'spki', format: 'pem' }) as string,
        JWT_KID_PREVIOUS: 'k-old',
      } as NodeJS.ProcessEnv);
      expect([...loaded.keys()].sort()).toEqual(['k-new', 'k-old']);
    });

    it('skips an unparseable key rather than throwing', () => {
      const loaded = loadVerificationKeys({ JWT_PUBLIC_KEY: 'not-a-pem', JWT_KID: 'bad' } as NodeJS.ProcessEnv);
      expect(loaded.size).toBe(0);
    });
  });
});

describe("the method is the key's, never the token's", () => {
  const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const p521 = generateKeyPairSync('ec', { namedCurve: 'P-521' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = (key: KeyObject): string => key.export({ type: 'spki', format: 'pem' }) as string;

  // The state during a rotation: a P-384 key is current, a P-256 key is the previous one.
  const keys = loadVerificationKeys({
    JWT_PUBLIC_KEY: pem(p384.publicKey),
    JWT_KID: 'kid-384',
    JWT_PUBLIC_KEY_PREVIOUS: pem(p256.publicKey),
    JWT_KID_PREVIOUS: 'kid-256',
  } as NodeJS.ProcessEnv);

  const headerOf = (token: string): Record<string, unknown> =>
    JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());

  /** The same token with header fields changed. The signature is left as it was. */
  const withHeader = (token: string, change: Record<string, unknown>): string => {
    const [, body, signature] = token.split('.');
    const header = Buffer.from(JSON.stringify({ ...headerOf(token), ...change })).toString('base64url');
    return `${header}.${body}.${signature}`;
  };

  it('reads the method and digest off a key, private or public, and off nothing else', () => {
    expect([ruleForKey(p256.privateKey), ruleForKey(p256.publicKey)]).toEqual([
      { alg: 'ES256', digest: 'sha256' },
      { alg: 'ES256', digest: 'sha256' },
    ]);
    expect([ruleForKey(p384.privateKey), ruleForKey(p384.publicKey)]).toEqual([
      { alg: 'ES384', digest: 'sha384' },
      { alg: 'ES384', digest: 'sha384' },
    ]);
    expect(ruleForKey(p521.publicKey)).toBeUndefined();
    expect(ruleForKey(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey)).toBeUndefined();
    expect(ruleForKey(generateKeyPairSync('ed25519').publicKey)).toBeUndefined();
    expect(ruleForKey(rsa.publicKey)).toBeUndefined();
  });

  it('a P-384 key signs and verifies ES384, with a 96-byte raw signature', () => {
    const token = signAsymmetric({ sub: 'u-384', aud: 'score' }, p384.privateKey, 'kid-384');
    expect(headerOf(token)).toEqual({ alg: 'ES384', typ: 'JWT', kid: 'kid-384' });
    expect(Buffer.from(token.split('.')[2], 'base64url')).toHaveLength(96);
    expect(verifyAsymmetric(token, keys).sub).toBe('u-384');
    expect(verifyJwt(token, { hsSecret: SECRET, publicKeys: keys }).sub).toBe('u-384');
  });

  it('accepts a token of each key while both are configured', () => {
    const older = signAsymmetric({ sub: 'u-256' }, p256.privateKey, 'kid-256');
    expect(headerOf(older).alg).toBe('ES256');
    expect(verifyJwt(older, { publicKeys: keys }).sub).toBe('u-256');
    expect(verifyJwt(signAsymmetric({ sub: 'u-384' }, p384.privateKey, 'kid-384'), { publicKeys: keys }).sub).toBe(
      'u-384',
    );
  });

  it('refuses a token whose header names another method than its key calls for', () => {
    const es384 = signAsymmetric({ sub: 'u' }, p384.privateKey, 'kid-384');
    const es256 = signAsymmetric({ sub: 'u' }, p256.privateKey, 'kid-256');
    for (const verify of [verifyAsymmetric, (t: string) => verifyJwt(t, { hsSecret: SECRET, publicKeys: keys })]) {
      expect(() => verify(withHeader(es384, { alg: 'ES256' }), keys)).toThrowError(/algorithm-key-mismatch:ES256$/);
      expect(() => verify(withHeader(es256, { alg: 'ES384' }), keys)).toThrowError(/algorithm-key-mismatch:ES384$/);
    }
  });

  it('refuses a token signed by one key that names the other key', () => {
    const es384 = signAsymmetric({ sub: 'u' }, p384.privateKey, 'kid-384');
    const es256 = signAsymmetric({ sub: 'u' }, p256.privateKey, 'kid-256');
    expect(() => verifyAsymmetric(withHeader(es384, { kid: 'kid-256' }), keys)).toThrowError(
      /algorithm-key-mismatch:ES384$/,
    );
    expect(() => verifyAsymmetric(withHeader(es256, { kid: 'kid-384' }), keys)).toThrowError(
      /algorithm-key-mismatch:ES256$/,
    );
  });

  it('refuses a signature made by another key of the same shape', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const forged = signAsymmetric({ sub: 'u' }, other.privateKey, 'kid-384');
    expect(() => verifyAsymmetric(forged, keys)).toThrowError(/bad-signature/);
  });

  it('refuses a method no accepted key uses, whatever key it names', () => {
    const es384 = signAsymmetric({ sub: 'u' }, p384.privateKey, 'kid-384');
    for (const alg of ['ES512', 'RS256', 'PS256', 'HS384', 'EdDSA', 'none', 384, null]) {
      const relabelled = withHeader(es384, { alg });
      expect(() => verifyAsymmetric(relabelled, keys)).toThrowError(`unsupported-algorithm:${String(alg)}`);
      expect(() => verifyJwt(relabelled, { hsSecret: SECRET, publicKeys: keys })).toThrowError(
        `unsupported-algorithm:${String(alg)}`,
      );
    }
  });

  it('an HS256 label on a token of an asymmetric key is checked against the secret and fails', () => {
    const es256 = signAsymmetric({ sub: 'u' }, p256.privateKey, 'kid-256');
    expect(() => verifyJwt(withHeader(es256, { alg: 'HS256' }), { hsSecret: SECRET, publicKeys: keys })).toThrowError(
      /bad-signature/,
    );
  });

  it('still applies expiry and audience to an ES384 token', () => {
    const expired = signAsymmetric({ sub: 'u', exp: 100 }, p384.privateKey, 'kid-384');
    expect(() => verifyAsymmetric(expired, keys, { now: 200 })).toThrowError(/expired$/);
    const scoped = signAsymmetric({ sub: 'u', aud: 'chat' }, p384.privateKey, 'kid-384');
    expect(() => verifyAsymmetric(scoped, keys, { expectedAudiences: ['score'] })).toThrowError(/audience-mismatch$/);
    expect(verifyAsymmetric(scoped, keys, { expectedAudiences: ['chat'] }).sub).toBe('u');
  });

  it('refuses an ES384 token when no public keys are configured', () => {
    const token = signAsymmetric({ sub: 'u' }, p384.privateKey, 'kid-384');
    expect(() => verifyJwt(token, { hsSecret: SECRET })).toThrowError(/public-key-unavailable/);
  });

  it('a key of a shape that is not accepted is left out when the keys load, with one log line each', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const loaded = loadVerificationKeys({
        JWT_PUBLIC_KEY: pem(p521.publicKey),
        JWT_KID: 'kid-521',
        JWT_PUBLIC_KEY_PREVIOUS: pem(rsa.publicKey),
        JWT_KID_PREVIOUS: 'kid-rsa',
      } as NodeJS.ProcessEnv);
      expect(loaded.size).toBe(0);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        '[relay] public key "kid-521" is ec secp521r1; accepted: EC P-256 (ES256) and EC P-384 (ES384). Tokens naming it are refused.',
        '[relay] public key "kid-rsa" is rsa; accepted: EC P-256 (ES256) and EC P-384 (ES384). Tokens naming it are refused.',
      ]);

      warn.mockClear();
      const mixed = loadVerificationKeys({
        JWT_PUBLIC_KEY: pem(p384.publicKey),
        JWT_KID: 'kid-384',
        JWT_PUBLIC_KEY_PREVIOUS: pem(p521.publicKey),
        JWT_KID_PREVIOUS: 'kid-521',
      } as NodeJS.ProcessEnv);
      expect([...mixed.keys()]).toEqual(['kid-384']);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('a key of a shape that is not accepted verifies nothing even when handed in directly', () => {
    const handBuilt = new Map<string, KeyObject>([['kid-521', p521.publicKey]]);
    const es384 = signAsymmetric({ sub: 'u' }, p384.privateKey, 'kid-521');
    expect(() => verifyAsymmetric(es384, handBuilt)).toThrowError(/unsupported-key/);
    expect(() => signAsymmetric({ sub: 'u' }, p521.privateKey, 'kid-521')).toThrowError(
      'cannot sign with a ec secp521r1 key; accepted: EC P-256 (ES256) and EC P-384 (ES384)',
    );
  });
});

describe('resolvePrincipal — one rule for /tracker, /crowd and the crowd REST API', () => {
  it('prefers sub', () => {
    expect(resolvePrincipal({ sub: 'provider:p1', userId: 'u1' })).toBe('provider:p1');
  });

  it("falls back to userId: CFS's admin login tokens carry no sub", () => {
    expect(resolvePrincipal({ userId: 'u1', email: 'td@example.com', aud: 'admin' })).toBe('u1');
  });

  it('names no principal for a token with neither, or with empty or non-string values', () => {
    expect(resolvePrincipal({ email: 'x@example.com' })).toBeUndefined();
    expect(resolvePrincipal({ sub: '', userId: '' })).toBeUndefined();
    expect(resolvePrincipal({ sub: 7 as any, userId: 8 as any })).toBeUndefined();
  });
});
