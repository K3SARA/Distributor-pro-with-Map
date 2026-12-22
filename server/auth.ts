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

const DAY_MS = 24 * 60 * 60 * 1000;
// Reps may stay offline on the road for days, so their app stays signed in for 30 days.
// Office and head-office logins (which can change money, stock and other users) expire after 7.
const tokenTtlMs = (role?: string) => (role === 'REP' ? 30 : 7) * DAY_MS;
/** The step between the password and the authenticator code is short-lived. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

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
  sv?: number;  // session version: raising User.sessionVersion signs the user out everywhere (missing = 0)
  exp: number;  // epoch ms
  sr: boolean;  // setup required: user signed in with a default password and must change it
  p?: '2fa';    // purpose: set only on the short-lived token between the password and the code step
}

type TokenUser = { id: string; password: string; role?: string; sessionVersion?: number | null };

function encode(payload: TokenPayload): string {
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${sign(body)}`;
}

export function issueToken(user: TokenUser, opts: { setupRequired?: boolean } = {}): string {
  return encode({
    v: TOKEN_VERSION,
    sub: user.id,
    pv: passwordFingerprint(user.password),
    sv: user.sessionVersion ?? 0,
    exp: Date.now() + tokenTtlMs(user.role),
    sr: Boolean(opts.setupRequired)
  });
}

/** After a correct password, when the account has two-step sign-in: proves step one for 5 minutes. */
export function issueTwoFactorChallenge(user: TokenUser, opts: { setupRequired?: boolean } = {}): string {
  return encode({
    v: TOKEN_VERSION,
    sub: user.id,
    pv: passwordFingerprint(user.password),
    sv: user.sessionVersion ?? 0,
    exp: Date.now() + CHALLENGE_TTL_MS,
    sr: Boolean(opts.setupRequired),
    p: '2fa'
  });
}

function decode(token: string): TokenPayload | null {
  const [body, sig] = String(token || '').split('.');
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

/** A sign-in token. A two-step challenge is never accepted as one. */
function readToken(token: string): TokenPayload | null {
  const payload = decode(token);
  return payload && !payload.p ? payload : null;
}

/** True while the token still matches the user's password and session version. */
function tokenMatchesUser(payload: TokenPayload, user: { password: string; sessionVersion?: number | null }): boolean {
  return passwordFingerprint(user.password) === payload.pv && (payload.sv ?? 0) === (user.sessionVersion ?? 0);
}

/** Reads a two-step challenge; returns the user id and whether setup is required, or null. */
export function readTwoFactorChallenge(
  token: string,
  user?: { password: string; sessionVersion?: number | null }
): { userId: string; setupRequired: boolean } | null {
  const payload = decode(token);
  if (!payload || payload.p !== '2fa') return null;
  if (user && !tokenMatchesUser(payload, user)) return null;
  return { userId: payload.sub, setupRequired: Boolean(payload.sr) };
}

/** The user id inside a challenge, before the user is loaded (the id is checked again after). */
export function challengeUserId(token: string): string | null {
  const payload = decode(token);
  return payload && payload.p === '2fa' ? payload.sub : null;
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
  changePassword: boolean; // must replace a default or temporary password (not named "password": responses strip that key)
  setPin: boolean;         // must set the credit-override PIN (admins only)
  twoFactor: boolean;      // must turn on two-step sign-in (an authenticator app)
}

// ========================================================
// SECURITY POLICY (head office sets it; kept in AppSetting "securityPolicy")
// ========================================================

export interface SecurityPolicy {
  /** Branch office logins (ADMIN, DISTRIBUTOR) must use an authenticator app. Head office always must; reps never. */
  requireTwoFactorForOffices: boolean;
}

const POLICY_KEY = 'securityPolicy';
const DEFAULT_POLICY: SecurityPolicy = { requireTwoFactorForOffices: true };
let policy: SecurityPolicy = { ...DEFAULT_POLICY };

/**
 * Test and training servers only: TWO_FACTOR_ENFORCEMENT=off stops anyone being made to turn on
 * two-step sign-in (accounts that have it still use it). Never set this on the live site.
 */
const enforcementOff = () => String(process.env.TWO_FACTOR_ENFORCEMENT || '').toLowerCase() === 'off';

export async function loadSecurityPolicy(): Promise<void> {
  const stored = await readStoredValue<Partial<SecurityPolicy>>(POLICY_KEY);
  policy = { ...DEFAULT_POLICY, ...(stored && typeof stored === 'object' ? stored : {}) };
  if (enforcementOff()) console.warn('[Auth] TWO_FACTOR_ENFORCEMENT=off: two-step sign-in is not required of anyone. Test servers only.');
}

export function getSecurityPolicy(): SecurityPolicy {
  return { ...policy };
}

export async function saveSecurityPolicy(next: SecurityPolicy): Promise<void> {
  const clean: SecurityPolicy = { requireTwoFactorForOffices: Boolean(next.requireTwoFactorForOffices) };
  await writeStoredValue(POLICY_KEY, clean);
  policy = clean;
}

/** Whether this role must use two-step sign-in. */
export function twoFactorRequiredFor(role: string): boolean {
  if (enforcementOff() || role === 'REP') return false;
  if (role === 'SUPPLIER') return true;
  return policy.requireTwoFactorForOffices;
}

export type SecurityUser = {
  role: string;
  mustChangePassword?: boolean | null;
  totpSecret?: string | null;
  totpEnabledAt?: Date | null;
};

export const hasTwoFactor = (user: { totpSecret?: string | null; totpEnabledAt?: Date | null }) =>
  Boolean(user.totpSecret && user.totpEnabledAt);

export function setupStateFor(user: SecurityUser, passwordChangeRequired: boolean): SetupState {
  return {
    changePassword: passwordChangeRequired || Boolean(user.mustChangePassword),
    setPin: user.role === 'ADMIN' && pinSetupPending(),
    twoFactor: twoFactorRequiredFor(user.role) && !hasTwoFactor(user)
  };
}

export const setupPending = (s: SetupState) => s.changePassword || s.setPin || s.twoFactor;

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

const PUBLIC_API_PATHS = new Set(['/api/health', '/api/auth/login', '/api/auth/login/2fa']);
/** Reachable by signed-in users who still have first-run setup to finish. */
const SETUP_ALLOWED_PATHS = new Set(['/api/auth/first-run', '/api/account/2fa/start', '/api/account/2fa/confirm']);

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
  // Closing a month: branch admins (their branch) and head office (reopening is head office only).
  { prefix: '/api/books', roles: ['ADMIN', 'SUPPLIER'] },
  // Your own sign-in security (reps' phones have no authenticator step).
  { prefix: '/api/account', roles: ['SUPPLIER', 'ADMIN', 'DISTRIBUTOR'] },
  // Other people's logins: branch admins for their branch, head office for everyone.
  // The policy (who must use two-step sign-in) is head office's decision.
  { prefix: '/api/security/policy', methods: ['PUT'], roles: ['SUPPLIER'] },
  { prefix: '/api/security', roles: ['ADMIN', 'SUPPLIER'] },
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
    if (!user || user.status !== 'ACTIVE' || !tokenMatchesUser(payload, user)) {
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

    // First-run setup: until the user replaces a default or temporary password, an admin sets
    // the credit-override PIN and (where required) two-step sign-in is on, only the setup
    // endpoints are reachable.
    const setup = setupStateFor(user, payload.sr);
    authUser.setup = setup;
    if (setupPending(setup) && !SETUP_ALLOWED_PATHS.has(reqPath)) {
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
