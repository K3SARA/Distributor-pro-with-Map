import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from './prisma';
import { readStoredValue, writeStoredValue } from './appSettings';
import { runInScope, runUnscoped, runAsActor, type Actor } from './tenancy';
import { failureLimiter, clientIp } from './security';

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

const SECRET_KEY = 'authSecret';

/** File used by an earlier version to hold the secret; imported once so existing logins stay valid. */
function legacySecretFile(): string {
  if (process.env.AUTH_SECRET_FILE) return process.env.AUTH_SECRET_FILE;
  const dbUrl = process.env.DATABASE_URL || '';
  if (dbUrl.startsWith('file:')) {
    const dbPath = dbUrl.slice('file:'.length);
    const dir = path.isAbsolute(dbPath) ? path.dirname(dbPath) : path.join(process.cwd(), 'prisma');
    return path.join(dir, '.auth-secret');
  }
  return path.join(process.cwd(), '.auth-secret');
}

let SECRET: Buffer | null = null;

/**
 * Loads the token signing secret. Call once at startup, before serving requests.
 * Order: AUTH_SECRET env var, then the database (so it survives redeploys without any
 * configuration), then a legacy secret file (moved into the database), else a new one.
 */
export async function initAuthSecret(): Promise<void> {
  const fromEnv = process.env.AUTH_SECRET;
  if (fromEnv && fromEnv.length >= 32) {
    SECRET = Buffer.from(fromEnv);
    return;
  }
  if (fromEnv) console.warn('[Auth] AUTH_SECRET is shorter than 32 characters; ignoring it.');

  const stored = await readStoredValue<string>(SECRET_KEY);
  if (typeof stored === 'string' && stored.length >= 32) {
    SECRET = Buffer.from(stored);
    return;
  }

  let secret: string | null = null;
  try {
    const file = legacySecretFile();
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf-8').trim();
      if (existing.length >= 32) {
        secret = existing;
        console.log('[Auth] Moved the token signing secret from file into the database.');
      }
    }
  } catch {
    // unreadable legacy file: generate a new secret below
  }
  if (!secret) {
    secret = crypto.randomBytes(48).toString('base64');
    console.log('[Auth] Generated a new token signing secret and saved it in the database.');
  }
  await writeStoredValue(SECRET_KEY, secret);
  SECRET = Buffer.from(secret);
}

function getSecret(): Buffer {
  if (!SECRET) throw new Error('Auth secret not initialised; call initAuthSecret() at startup');
  return SECRET;
}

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
  return b64url(crypto.createHmac('sha256', getSecret()).update(data).digest());
}

// Bumped when the token format changes; tokens of other versions are rejected (users log in again).
const TOKEN_VERSION = 2;

interface TokenPayload {
  v: number;    // token format version
  sub: string;  // user id
  pv: string;   // password fingerprint
  exp: number;  // epoch ms
  sr: boolean;  // setup required: user signed in with a default password and must change it
}

export function issueToken(user: { id: string; password: string }, opts: { setupRequired?: boolean } = {}): string {
  const payload: TokenPayload = {
    v: TOKEN_VERSION,
    sub: user.id,
    pv: passwordFingerprint(user.password),
    exp: Date.now() + TOKEN_TTL_MS,
    sr: Boolean(opts.setupRequired)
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
    if (payload.v !== TOKEN_VERSION || !payload.sub || !payload.pv || typeof payload.exp !== 'number') return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

// ========================================================
// FIRST-RUN SETUP: DEFAULT PASSWORDS & PIN RULES
// ========================================================

/** Passwords that shipped with the app (seed data, demo accounts) or are trivially guessable. */
const DEFAULT_PASSWORDS = new Set([
  'admin123', 'supplier123', 'dist123', 'navin123', 'rep123',
  'password', 'password123', '12345678', '123456', 'admin', '1234'
]);

/** True when a plain-text password is a shipped default, or equals the username. */
export function isDefaultPassword(plain: string, username: string): boolean {
  const p = String(plain).trim().toLowerCase();
  return DEFAULT_PASSWORDS.has(p) || p === String(username).trim().toLowerCase();
}

/** Returns an error message, or null when the new password is acceptable. */
export function validateNewPassword(plain: string, username: string): string | null {
  const p = String(plain || '');
  if (p.trim().length < 8) return 'Password must be at least 8 characters.';
  if (isDefaultPassword(p, username)) return 'Choose a password that is not a default password or your username.';
  return null;
}

const WEAK_PINS = new Set(['8888', '1234', '12345', '123456', '1234567', '12345678', '4321', '0123', '1212', '2580']);

/** Returns an error message, or null when the new credit-override PIN is acceptable. */
export function validateNewPin(pin: string): string | null {
  const p = String(pin || '').trim();
  if (!/^\d{4,8}$/.test(p)) return 'PIN must be 4 to 8 digits.';
  if (/^(\d)\1+$/.test(p) || WEAK_PINS.has(p)) return 'That PIN is too easy to guess. Choose another.';
  return null;
}

/**
 * Set by the server: whether the admin credit-override PIN still needs to be chosen.
 * While true, admins are held at the first-run setup step.
 */
let pinSetupPending: () => boolean = () => false;
export function setPinSetupCheck(fn: () => boolean): void {
  pinSetupPending = fn;
}

export interface SetupState {
  changePassword: boolean; // must replace a default password (not named "password": responses strip that key)
  setPin: boolean;         // must set the credit-override PIN (admins only)
}

export function setupStateFor(role: string, passwordChangeRequired: boolean): SetupState {
  return { changePassword: passwordChangeRequired, setPin: role === 'ADMIN' && pinSetupPending() };
}

// ========================================================
// LOGIN RATE LIMITING (in-memory, per username + IP)
// ========================================================

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
// 10 wrong passwords for one username from one address, or 30 for any usernames from one
// address (someone trying one common password on every login), locks for 15 minutes.
const perUser = failureLimiter(10, FAILURE_WINDOW_MS);
const perAddress = failureLimiter(30, FAILURE_WINDOW_MS);

const userKey = (req: Request, username: string) => `${username.toLowerCase()}|${clientIp(req)}`;

export function isLoginLocked(req: Request, username: string): boolean {
  return perUser.isLocked(userKey(req, username)) || perAddress.isLocked(clientIp(req));
}

export function recordLoginFailure(req: Request, username: string): void {
  perUser.fail(userKey(req, username));
  perAddress.fail(clientIp(req));
}

export function clearLoginFailures(req: Request, username: string): void {
  perUser.clear(userKey(req, username));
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
  setup?: SetupState;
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
/** Reachable by signed-in users who still have first-run setup to finish. */
const SETUP_ALLOWED_PATHS = new Set(['/api/auth/first-run']);

/**
 * Rules checked in order; the first rule whose method and path prefix match decides
 * which roles may call the endpoint. Endpoints matching no rule are open to any
 * signed-in user.
 */
const ROLE_RULES: Array<{ prefix: string; methods?: string[]; except?: RegExp; roles: Role[] }> = [
  // Head office (the SUPPLIER login): whole-database jobs, buying, manufacturing and the catalog.
  { prefix: '/api/database', roles: ['SUPPLIER'] },
  { prefix: '/api/backup', roles: ['SUPPLIER'] },
  // A branch office wiping its own branch's data (the branch comes from the login).
  { prefix: '/api/branch-data', roles: ['ADMIN', 'DISTRIBUTOR'] },
  { prefix: '/api/suppliers', roles: ['SUPPLIER'] },
  { prefix: '/api/purchase-orders', roles: ['SUPPLIER'] },
  { prefix: '/api/manufacturing', roles: ['SUPPLIER'] },
  { prefix: '/api/products/bulk-import', roles: ['SUPPLIER'] },
  // Offices may still correct their own branch stock counts.
  { prefix: '/api/products', methods: ['POST', 'PUT', 'DELETE'], except: /\/stock-adjust$/, roles: ['SUPPLIER'] },
  { prefix: '/api/settings', methods: ['PUT', 'POST', 'PATCH', 'DELETE'], roles: ['ADMIN'] },
  { prefix: '/api/users', roles: ['ADMIN', 'DISTRIBUTOR'] },
  // Activity history: branch admins (their branch) and head office (every branch).
  { prefix: '/api/audit', roles: ['ADMIN', 'SUPPLIER'] },
  { prefix: '/api/distributors', roles: ['SUPPLIER'] },
  { prefix: '/api/supplier-portal', roles: ['SUPPLIER'] },
  { prefix: '/api/supplier/', roles: ['SUPPLIER'] }
];

/**
 * What a rep's login may call: exactly what the rep app uses (selling, collections, returns,
 * pre-orders, stock exchange between lorries, attendance). Everything else (payroll, expenses,
 * bank, reports, settlement, deleting payments, cheque status, ...) is office only, so a rep's
 * phone or token cannot reach it.
 */
const ID = '[^/]+';
const REP_ALLOWED: Array<[string, RegExp]> = [
  ['GET', /^\/api\/(settings|sales-method|products|products\/availability|customers|lorries|lorries\/transfers|routes|orders|pre-orders|reps\/my-targets|incentives\/my-progress|rep\/attendance\/today|rep\/salary-slip\/current)$/],
  ['GET', new RegExp(`^/api/products/scan/${ID}$`)],
  ['GET', new RegExp(`^/api/customers/${ID}(/(unpaid-bills|returnable-products|orders))?$`)],
  ['GET', new RegExp(`^/api/lorries/${ID}(/(route-status|current-loading))?$`)],
  ['GET', new RegExp(`^/api/routes/${ID}/optimized$`)],
  ['GET', new RegExp(`^/api/orders/${ID}$`)],
  ['POST', /^\/api\/(customers|orders|pre-orders|lorries\/transfer-stock|routes\/geofence-checkin|rep\/attendance\/check-in|rep\/attendance\/check-out)$/],
  ['POST', new RegExp(`^/api/customers/${ID}/(payments|verify-credit-override|order-link)$`)],
  ['POST', new RegExp(`^/api/lorries/${ID}/(bills|location)$`)],
  ['PUT', new RegExp(`^/api/customers/${ID}$`)],
  ['PATCH', new RegExp(`^/api/pre-orders/${ID}/cancel$`)]
];

function repMayCall(method: string, reqPath: string): boolean {
  if (reqPath.startsWith('/api/auth/')) return true;
  return REP_ALLOWED.some(([m, re]) => m === method && re.test(reqPath));
}

function matchesPrefix(reqPath: string, prefix: string): boolean {
  if (prefix.endsWith('/')) return reqPath.startsWith(prefix);
  return reqPath === prefix || reqPath.startsWith(prefix + '/');
}

function allowedRoles(method: string, reqPath: string): Role[] | null {
  for (const rule of ROLE_RULES) {
    if (!matchesPrefix(reqPath, rule.prefix)) continue;
    if (rule.methods && !rule.methods.includes(method)) continue;
    if (rule.except && rule.except.test(reqPath)) continue;
    return rule.roles;
  }
  return null;
}

export const NOT_LINKED_MESSAGE = 'Your account is not linked to a distributor. Ask head office to link it.';

/** Office users and reps must belong to a distributor; head office (SUPPLIER) does not. */
export function needsDistributor(role: string): boolean {
  return role !== 'SUPPLIER';
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const reqPath = req.path;
  // Belt and braces with case-sensitive routing: an API address in any other case, or with a
  // doubled slash, is never served (it would otherwise skip the checks below).
  const loose = reqPath.toLowerCase().replace(/\/{2,}/g, '/');
  if (loose.startsWith('/api/') && !reqPath.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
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

    // First-run setup: until the user replaces a default password (and an admin sets the
    // credit-override PIN), only the setup endpoint is reachable.
    const setup = setupStateFor(authUser.role, payload.sr);
    authUser.setup = setup;
    if ((setup.changePassword || setup.setPin) && !SETUP_ALLOWED_PATHS.has(reqPath)) {
      return res.status(403).json({
        error: 'Finish setting up your account before continuing.',
        code: 'SETUP_REQUIRED',
        setup
      });
    }

    const roles = allowedRoles(req.method, reqPath);
    if (roles && !roles.includes(authUser.role)) {
      return res.status(403).json({ error: 'You do not have permission to do this.', code: 'FORBIDDEN' });
    }
    if (authUser.role === 'REP' && !repMayCall(req.method, reqPath)) {
      return res.status(403).json({ error: 'This is for the office only.', code: 'FORBIDDEN' });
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

    // Everything this request changes is recorded in the audit trail as done by this user.
    const actor: Actor = {
      userId: authUser.id,
      username: authUser.username,
      role: authUser.role,
      distributorId: authUser.distributorId,
      requestId: crypto.randomUUID(),
      route: `${req.method} ${reqPath}`,
      ip: clientIp(req)
    };

    // Head office sees every distributor; everyone else is limited to their own.
    if (authUser.role === 'SUPPLIER') return runAsActor(actor, () => runUnscoped(() => next()));
    if (!authUser.distributorId) {
      return res.status(403).json({ error: NOT_LINKED_MESSAGE, code: 'NO_DISTRIBUTOR' });
    }
    return runAsActor(actor, () =>
      runInScope({ distributorId: authUser.distributorId!, userId: authUser.id, role: authUser.role }, () => next())
    );
  } catch (err) {
    console.error('[Auth] Failed to authenticate request:', err);
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}
