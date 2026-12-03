import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from './prisma';

// ========================================================
// PASSWORD HASHING (scrypt, built into Node — no native deps)
// Stored format: scrypt$<saltBase64>$<hashBase64>
// Legacy plain-text passwords are still accepted at login and
// are upgraded to a hash on the first successful login.
// ========================================================

const SCRYPT_PREFIX = 'scrypt$';
const KEY_LEN = 64;

export function isHashedPassword(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && stored.startsWith(SCRYPT_PREFIX);
}

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, KEY_LEN);
  return `${SCRYPT_PREFIX}${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** Hashes a password unless it is already a stored hash (e.g. restored from a backup). */
export function ensureHashedPassword(value: string): string {
  return isHashedPassword(value) ? value : hashPassword(value);
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyPassword(plain: string, stored: string | null | undefined): boolean {
  if (!stored || typeof plain !== 'string') return false;
  if (isHashedPassword(stored)) {
    const [, saltB64, hashB64] = stored.split('$');
    if (!saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(plain, Buffer.from(saltB64, 'base64'), expected.length);
    return safeEqual(actual, expected);
  }
  // Legacy plain-text record
  return safeEqual(Buffer.from(plain), Buffer.from(stored));
}

// ========================================================
// SIGNED TOKENS (HMAC-SHA256, stateless)
// Payload carries a fingerprint of the stored password so that
// changing a password invalidates every token issued before it.
// ========================================================

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days: reps may stay offline for days

function resolveSecretFile(): string {
  if (process.env.AUTH_SECRET_FILE) return process.env.AUTH_SECRET_FILE;
  const dbUrl = process.env.DATABASE_URL || '';
  // SQLite (desktop/Electron): keep the secret next to the database in the writable data folder
  if (dbUrl.startsWith('file:')) {
    const dbPath = dbUrl.slice('file:'.length);
    const dir = path.isAbsolute(dbPath) ? path.dirname(dbPath) : path.join(process.cwd(), 'prisma');
    return path.join(dir, '.auth-secret');
  }
  return path.join(process.cwd(), '.auth-secret');
}

function loadSecret(): Buffer {
  const fromEnv = process.env.AUTH_SECRET;
  if (fromEnv && fromEnv.length >= 32) return Buffer.from(fromEnv);
  if (fromEnv) console.warn('[Auth] AUTH_SECRET is shorter than 32 characters; ignoring it.');

  const file = resolveSecretFile();
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf-8').trim();
      if (existing.length >= 32) return Buffer.from(existing);
    }
    const generated = crypto.randomBytes(48).toString('base64');
    fs.writeFileSync(file, generated, { encoding: 'utf-8', mode: 0o600 });
    console.log(`[Auth] Generated new token signing secret at ${file}`);
    return Buffer.from(generated);
  } catch (err) {
    console.warn(
      '[Auth] Could not persist a signing secret; using a temporary one. ' +
      'All users must log in again after each restart. Set AUTH_SECRET to fix this.',
      err
    );
    return crypto.randomBytes(48);
  }
}

const SECRET = loadSecret();

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str: string): Buffer {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function passwordFingerprint(storedPassword: string): string {
  return crypto.createHash('sha256').update(storedPassword).digest('hex').slice(0, 16);
}

function sign(data: string): string {
  return b64url(crypto.createHmac('sha256', SECRET).update(data).digest());
}

interface TokenPayload {
  sub: string; // user id
  pv: string;  // password fingerprint
  exp: number; // epoch ms
}

export function issueToken(user: { id: string; password: string }): string {
  const payload: TokenPayload = {
    sub: user.id,
    pv: passwordFingerprint(user.password),
    exp: Date.now() + TOKEN_TTL_MS
  };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${sign(body)}`;
}

function readToken(token: string): TokenPayload | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  if (!safeEqual(Buffer.from(sig), Buffer.from(sign(body)))) return null;
  try {
    const payload = JSON.parse(fromB64url(body).toString('utf-8')) as TokenPayload;
    if (!payload.sub || !payload.pv || typeof payload.exp !== 'number') return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

// ========================================================
// LOGIN RATE LIMITING (in-memory, per username + IP)
// ========================================================

const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; firstAt: number }>();

function failureKey(req: Request, username: string): string {
  return `${username.toLowerCase()}|${req.ip}`;
}

export function isLoginLocked(req: Request, username: string): boolean {
  const entry = failures.get(failureKey(req, username));
  if (!entry) return false;
  if (Date.now() - entry.firstAt > FAILURE_WINDOW_MS) {
    failures.delete(failureKey(req, username));
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

export function recordLoginFailure(req: Request, username: string): void {
  const key = failureKey(req, username);
  const entry = failures.get(key);
  if (!entry || Date.now() - entry.firstAt > FAILURE_WINDOW_MS) {
    failures.set(key, { count: 1, firstAt: Date.now() });
  } else {
    entry.count++;
  }
}

export function clearLoginFailures(req: Request, username: string): void {
  failures.delete(failureKey(req, username));
}

// ========================================================
// REQUEST AUTHENTICATION & AUTHORIZATION
// ========================================================

export type Role = 'ADMIN' | 'REP' | 'SUPPLIER' | 'DISTRIBUTOR';

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  role: Role;
  distributorId: string | null;
  supplierId: string | null;
  lorryId: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

const PUBLIC_API_PATHS = new Set(['/api/health', '/api/auth/login']);

/**
 * Rules checked in order; the first rule whose method and path prefix match decides
 * which roles may call the endpoint. Endpoints matching no rule are open to any
 * signed-in user.
 */
const ROLE_RULES: Array<{ prefix: string; methods?: string[]; roles: Role[] }> = [
  { prefix: '/api/database', roles: ['ADMIN'] },
  { prefix: '/api/backup', roles: ['ADMIN'] },
  { prefix: '/api/settings', methods: ['PUT', 'POST', 'PATCH', 'DELETE'], roles: ['ADMIN'] },
  { prefix: '/api/users', roles: ['ADMIN', 'DISTRIBUTOR'] },
  { prefix: '/api/distributors/comparison', roles: ['ADMIN', 'SUPPLIER', 'DISTRIBUTOR'] },
  { prefix: '/api/distributors', roles: ['ADMIN', 'SUPPLIER'] },
  { prefix: '/api/supplier-portal', roles: ['ADMIN', 'SUPPLIER'] },
  { prefix: '/api/supplier/', roles: ['ADMIN', 'SUPPLIER'] }
];

function matchesPrefix(reqPath: string, prefix: string): boolean {
  if (prefix.endsWith('/')) return reqPath.startsWith(prefix);
  return reqPath === prefix || reqPath.startsWith(prefix + '/');
}

function allowedRoles(method: string, reqPath: string): Role[] | null {
  for (const rule of ROLE_RULES) {
    if (!matchesPrefix(reqPath, rule.prefix)) continue;
    if (rule.methods && !rule.methods.includes(method)) continue;
    return rule.roles;
  }
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const reqPath = req.path;
  if (!reqPath.startsWith('/api/') || PUBLIC_API_PATHS.has(reqPath) || req.method === 'OPTIONS') {
    return next();
  }

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const payload = token ? readToken(token) : null;
  if (!payload) {
    return res.status(401).json({ error: 'Please log in to continue.', code: 'AUTH_REQUIRED' });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.status !== 'ACTIVE' || passwordFingerprint(user.password) !== payload.pv) {
      return res.status(401).json({ error: 'Your session has expired. Please log in again.', code: 'AUTH_REQUIRED' });
    }

    const authUser: AuthUser = {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      role: user.role as Role,
      distributorId: user.distributorId || null,
      supplierId: user.supplierId || null,
      lorryId: user.lorryId || null
    };

    const roles = allowedRoles(req.method, reqPath);
    if (roles && !roles.includes(authUser.role)) {
      return res.status(403).json({ error: 'You do not have permission to do this.', code: 'FORBIDDEN' });
    }

    req.authUser = authUser;

    // Identity headers are derived from the verified token only; never trust client-sent values.
    delete req.headers['x-distributor-id'];
    delete req.headers['x-user-id'];
    delete req.headers['x-user-role'];
    req.headers['x-user-id'] = authUser.id;
    req.headers['x-user-role'] = authUser.role;

    // Branch-bound users (distributor admins and their reps) are pinned to their own branch,
    // whatever distributorId they put in the query string or body.
    if (authUser.distributorId) {
      req.headers['x-distributor-id'] = authUser.distributorId;
      (req.query as Record<string, unknown>).distributorId = authUser.distributorId;
      if (req.body && typeof req.body === 'object' && !Array.isArray(req.body) && 'distributorId' in req.body) {
        req.body.distributorId = authUser.distributorId;
      }
    }

    return next();
  } catch (err) {
    console.error('[Auth] Failed to authenticate request:', err);
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}
