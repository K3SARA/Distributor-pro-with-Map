import * as crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import QRCode from 'qrcode';
import { prisma } from './prisma';
import {
  hashPassword,
  verifyPassword,
  validateNewPassword,
  challengeUserId,
  readTwoFactorChallenge,
  hasTwoFactor,
  twoFactorRequiredFor,
  getSecurityPolicy,
  saveSecurityPolicy
} from './auth';
import { newTotpSecret, verifyTotp, otpauthUrl, newRecoveryCodes, normaliseRecoveryCode } from './totp';
import { auditEvent } from './audit';
import { failureLimiter, clientIp } from './security';
import { runAsActor, type Actor } from './tenancy';

/**
 * Sign-in security: two-step sign-in with an authenticator app, backup codes, password changes,
 * signing out every device, and (for branch admins and head office) managing other logins.
 * Token checks live in auth.ts; the code maths in totp.ts.
 */

const ISSUER = 'Wasthra Ceylon';
const WINDOW_MS = 15 * 60 * 1000;
// Five wrong codes (or current passwords) for one login lock that step for 15 minutes, so a
// 6-digit code cannot be guessed: about 1 chance in 100,000 per lock period.
const codeLimiter = failureLimiter(5, WINDOW_MS);
const passwordLimiter = failureLimiter(5, WINDOW_MS);

type SessionResponse = (user: any, passwordChangeRequired: boolean) => Record<string, unknown>;

interface Deps {
  sessionResponse: SessionResponse;
  sessionUserInclude: Record<string, unknown>;
}

const SIGN_IN_EVENTS = ['LOGIN', 'LOGIN_FAILED', 'LOGIN_LOCKED', 'LOGIN_2FA_FAILED', 'RECOVERY_CODE_USED'];

function storedCodes(user: { recoveryCodes?: string | null }): string[] {
  try {
    const list = JSON.parse(user.recoveryCodes || '[]');
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const hashCodes = (codes: string[]) => JSON.stringify(codes.map(c => hashPassword(normaliseRecoveryCode(c))));

/**
 * Checks an authenticator code or, failing that, a backup code. Saves what makes it single-use
 * (the code's time step, or removes the backup code). Returns how it was proved, or null.
 */
async function useSecondFactor(user: any, code: string): Promise<'app' | 'backup' | null> {
  if (!hasTwoFactor(user)) return null;
  const step = verifyTotp(user.totpSecret, code, user.totpLastStep);
  if (step !== null) {
    await prisma.user.update({ where: { id: user.id }, data: { totpLastStep: step } });
    return 'app';
  }
  const typed = normaliseRecoveryCode(code);
  if (typed.length < 8) return null;
  const codes = storedCodes(user);
  const index = codes.findIndex(h => verifyPassword(typed, h));
  if (index === -1) return null;
  codes.splice(index, 1);
  await prisma.user.update({ where: { id: user.id }, data: { recoveryCodes: JSON.stringify(codes) } });
  return 'backup';
}

/** A readable temporary password, e.g. "kp7m-x3df-9qhw". */
function temporaryPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const chars = [...crypto.randomBytes(12)].map(b => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

const actorFor = (req: Request, user: { id: string; username: string; role: string; distributorId?: string | null }, route: string): Actor => ({
  userId: user.id,
  username: user.username,
  role: user.role,
  distributorId: user.distributorId ?? null,
  requestId: crypto.randomUUID(),
  route,
  ip: clientIp(req)
});

const fail = (res: Response, status: number, error: string, extra: Record<string, unknown> = {}) =>
  res.status(status).json({ error, ...extra });

export function registerAccountSecurityRoutes(app: Express, deps: Deps) {
  const { sessionResponse, sessionUserInclude } = deps;

  /** Loads the signed-in user with everything a new session response needs. */
  const loadMe = (req: Request) => prisma.user.findUnique({ where: { id: req.authUser!.id }, include: sessionUserInclude as any });

  /** Keeps a pending "replace your default password" in the new token. */
  const passwordStillRequired = (req: Request) => Boolean(req.authUser?.setup?.changePassword);

  // ------------------------------------------------------------------
  // Sign-in, step two: the code from the authenticator app (or a backup code)
  // ------------------------------------------------------------------
  app.post('/api/auth/login/2fa', async (req: Request, res: Response) => {
    try {
      const { challenge, code } = req.body || {};
      const userId = challengeUserId(String(challenge || ''));
      if (!userId) return fail(res, 401, 'This sign-in has timed out. Please sign in again.', { code: 'CHALLENGE_EXPIRED' });
      if (codeLimiter.isLocked(userId)) {
        return fail(res, 429, 'Too many wrong codes. Please wait 15 minutes and try again.');
      }

      const user = await prisma.user.findUnique({ where: { id: userId }, include: sessionUserInclude as any });
      const check = user && user.status === 'ACTIVE' ? readTwoFactorChallenge(String(challenge), user) : null;
      if (!user || !check || !hasTwoFactor(user)) {
        return fail(res, 401, 'This sign-in has timed out. Please sign in again.', { code: 'CHALLENGE_EXPIRED' });
      }

      const actor = actorFor(req, user, 'POST /api/auth/login/2fa');
      return await runAsActor(actor, async () => {
        const how = await useSecondFactor(user, String(code || ''));
        if (!how) {
          codeLimiter.fail(userId);
          void auditEvent('LOGIN_2FA_FAILED', { entity: 'User', entityId: user.id, label: user.username, distributorId: user.distributorId });
          return fail(res, 401, 'That code is not right. Check the app and try again.', { field: 'code' });
        }
        codeLimiter.clear(userId);
        if (how === 'backup') {
          void auditEvent('RECOVERY_CODE_USED', { entity: 'User', entityId: user.id, label: user.username, distributorId: user.distributorId, changes: { backupCodesLeft: storedCodes(user).length - 1 } });
        }
        await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
        void auditEvent('LOGIN', { entity: 'User', entityId: user.id, label: user.username, distributorId: user.distributorId, changes: { twoStep: how === 'app' ? 'authenticator app' : 'backup code' } });
        const fresh = await prisma.user.findUnique({ where: { id: user.id }, include: sessionUserInclude as any });
        return res.json(sessionResponse(fresh, check.setupRequired));
      });
    } catch (err) {
      console.error('[Auth] Two-step sign-in failed:', err);
      return fail(res, 500, 'Sign-in failed. Please try again.');
    }
  });

  // ------------------------------------------------------------------
  // Your own account
  // ------------------------------------------------------------------
  app.get('/api/account/security', async (req: Request, res: Response) => {
    const user = await prisma.user.findUnique({ where: { id: req.authUser!.id } });
    if (!user) return fail(res, 404, 'Account not found');
    const recent = await prisma.auditLog.findMany({
      where: { userId: user.id, action: { in: SIGN_IN_EVENTS } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, createdAt: true, action: true, ip: true, changes: true }
    });
    return res.json({
      username: user.username,
      role: user.role,
      twoFactorEnabled: hasTwoFactor(user),
      twoFactorEnabledAt: user.totpEnabledAt,
      twoFactorRequired: twoFactorRequiredFor(user.role),
      backupCodesLeft: hasTwoFactor(user) ? storedCodes(user).length : 0,
      lastLoginAt: user.lastLoginAt,
      sessionDays: user.role === 'REP' ? 30 : 7,
      recentSignIns: recent
    });
  });

  // Step 1 of turning on two-step sign-in: a new key, shown as a QR code to scan.
  app.post('/api/account/2fa/start', async (req: Request, res: Response) => {
    try {
      const user = await prisma.user.findUnique({ where: { id: req.authUser!.id } });
      if (!user) return fail(res, 404, 'Account not found');
      if (hasTwoFactor(user)) return fail(res, 400, 'Two-step sign-in is already on.');
      const secret = newTotpSecret();
      // Kept but not active until a code from the app proves it was scanned.
      await prisma.user.update({ where: { id: user.id }, data: { totpSecret: secret, totpEnabledAt: null, totpLastStep: null } });
      const url = otpauthUrl(ISSUER, user.username, secret);
      const qr = await QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' });
      return res.json({ secret: secret.replace(/(.{4})/g, '$1 ').trim(), otpauthUrl: url, qr });
    } catch (err) {
      console.error('[Auth] 2FA start failed:', err);
      return fail(res, 500, 'Could not start two-step sign-in.');
    }
  });

  // Step 2: the first code from the app turns it on. Backup codes are shown this once.
  app.post('/api/account/2fa/confirm', async (req: Request, res: Response) => {
    try {
      const id = req.authUser!.id;
      if (codeLimiter.isLocked(id)) return fail(res, 429, 'Too many wrong codes. Please wait 15 minutes and try again.');
      const user = await prisma.user.findUnique({ where: { id } });
      if (!user) return fail(res, 404, 'Account not found');
      if (hasTwoFactor(user)) return fail(res, 400, 'Two-step sign-in is already on.');
      if (!user.totpSecret) return fail(res, 400, 'Start again: scan the QR code first.');
      const step = verifyTotp(user.totpSecret, String(req.body?.code || ''), user.totpLastStep);
      if (step === null) {
        codeLimiter.fail(id);
        return fail(res, 400, 'That code is not right. Check the time on your phone is automatic, and try the newest code.', { field: 'code' });
      }
      codeLimiter.clear(id);
      const backupCodes = newRecoveryCodes();
      // Every other device signs in again, now with the code.
      await prisma.user.update({
        where: { id },
        data: { totpEnabledAt: new Date(), totpLastStep: step, recoveryCodes: hashCodes(backupCodes), sessionVersion: { increment: 1 } }
      });
      void auditEvent('TWO_FACTOR_ENABLED', { entity: 'User', entityId: id, label: user.username, distributorId: user.distributorId });
      const fresh = await loadMe(req);
      return res.json({ backupCodes, ...sessionResponse(fresh, passwordStillRequired(req)) });
    } catch (err) {
      console.error('[Auth] 2FA confirm failed:', err);
      return fail(res, 500, 'Could not turn on two-step sign-in.');
    }
  });

  // Turning it off needs the password and a code, and is refused where it is required.
  app.post('/api/account/2fa/disable', async (req: Request, res: Response) => {
    try {
      const id = req.authUser!.id;
      const user = await prisma.user.findUnique({ where: { id } });
      if (!user) return fail(res, 404, 'Account not found');
      if (!hasTwoFactor(user)) return fail(res, 400, 'Two-step sign-in is already off.');
      if (twoFactorRequiredFor(user.role)) return fail(res, 400, 'Two-step sign-in is required for your login and cannot be turned off.');
      if (passwordLimiter.isLocked(id) || codeLimiter.isLocked(id)) return fail(res, 429, 'Too many wrong attempts. Please wait 15 minutes and try again.');
      if (!verifyPassword(String(req.body?.currentPassword || ''), user.password)) {
        passwordLimiter.fail(id);
        return fail(res, 400, 'Your password is incorrect.', { field: 'currentPassword' });
      }
      if (!(await useSecondFactor(user, String(req.body?.code || '')))) {
        codeLimiter.fail(id);
        return fail(res, 400, 'That code is not right.', { field: 'code' });
      }
      await prisma.user.update({
        where: { id },
        data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null, recoveryCodes: null, sessionVersion: { increment: 1 } }
      });
      void auditEvent('TWO_FACTOR_DISABLED', { entity: 'User', entityId: id, label: user.username, distributorId: user.distributorId });
      return res.json(sessionResponse(await loadMe(req), passwordStillRequired(req)));
    } catch (err) {
      console.error('[Auth] 2FA disable failed:', err);
      return fail(res, 500, 'Could not turn off two-step sign-in.');
    }
  });

  // New backup codes (the old ones stop working). Needs a code from the app.
  app.post('/api/account/recovery-codes', async (req: Request, res: Response) => {
    try {
      const id = req.authUser!.id;
      if (codeLimiter.isLocked(id)) return fail(res, 429, 'Too many wrong codes. Please wait 15 minutes and try again.');
      const user = await prisma.user.findUnique({ where: { id } });
      if (!user || !hasTwoFactor(user)) return fail(res, 400, 'Turn on two-step sign-in first.');
      const step = verifyTotp(user.totpSecret!, String(req.body?.code || ''), user.totpLastStep);
      if (step === null) {
        codeLimiter.fail(id);
        return fail(res, 400, 'That code is not right.', { field: 'code' });
      }
      codeLimiter.clear(id);
      const backupCodes = newRecoveryCodes();
      await prisma.user.update({ where: { id }, data: { totpLastStep: step, recoveryCodes: hashCodes(backupCodes) } });
      void auditEvent('RECOVERY_CODES_RENEWED', { entity: 'User', entityId: id, label: user.username, distributorId: user.distributorId });
      return res.json({ backupCodes });
    } catch (err) {
      console.error('[Auth] Backup codes failed:', err);
      return fail(res, 500, 'Could not make new backup codes.');
    }
  });

  // Change your own password. Signs out every other device; this one gets a new token.
  app.post('/api/account/password', async (req: Request, res: Response) => {
    try {
      const id = req.authUser!.id;
      if (passwordLimiter.isLocked(id)) return fail(res, 429, 'Too many wrong attempts. Please wait 15 minutes and try again.');
      const user = await prisma.user.findUnique({ where: { id } });
      if (!user) return fail(res, 404, 'Account not found');
      const { currentPassword, newPassword } = req.body || {};
      if (!verifyPassword(String(currentPassword || ''), user.password)) {
        passwordLimiter.fail(id);
        return fail(res, 400, 'Your current password is incorrect.', { field: 'currentPassword' });
      }
      passwordLimiter.clear(id);
      const problem = validateNewPassword(newPassword, user.username);
      if (problem) return fail(res, 400, problem, { field: 'newPassword' });
      if (verifyPassword(String(newPassword), user.password)) {
        return fail(res, 400, 'Choose a password different from your current one.', { field: 'newPassword' });
      }
      await prisma.user.update({
        where: { id },
        data: { password: hashPassword(String(newPassword).trim()), mustChangePassword: false, sessionVersion: { increment: 1 } }
      });
      void auditEvent('PASSWORD_CHANGED', { entity: 'User', entityId: id, label: user.username, distributorId: user.distributorId });
      return res.json(sessionResponse(await loadMe(req), false));
    } catch (err) {
      console.error('[Auth] Password change failed:', err);
      return fail(res, 500, 'Could not change the password.');
    }
  });

  // Sign out on every phone and computer (for a lost phone, or a shared computer left signed in).
  app.post('/api/account/sign-out-everywhere', async (req: Request, res: Response) => {
    try {
      const id = req.authUser!.id;
      const user = await prisma.user.update({ where: { id }, data: { sessionVersion: { increment: 1 } } });
      void auditEvent('SIGNED_OUT_EVERYWHERE', { entity: 'User', entityId: id, label: user.username, distributorId: user.distributorId });
      return res.json(sessionResponse(await loadMe(req), passwordStillRequired(req)));
    } catch (err) {
      console.error('[Auth] Sign out everywhere failed:', err);
      return fail(res, 500, 'Could not sign out other devices.');
    }
  });

  // ------------------------------------------------------------------
  // Other people's logins (branch admins: their branch; head office: everyone)
  // ------------------------------------------------------------------

  /** The login another user may manage here, or an error response. */
  async function managedLogin(req: Request, res: Response) {
    const me = req.authUser!;
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    // Branch users' queries are already limited to their branch, so another branch's login is "not found".
    if (!target) { fail(res, 404, 'Login not found'); return null; }
    if (target.id === me.id) { fail(res, 400, 'Use "My sign-in & security" for your own login.'); return null; }
    if (me.role !== 'SUPPLIER' && (target.role === 'SUPPLIER' || target.distributorId !== me.distributorId)) {
      fail(res, 403, 'Head office logins are managed by head office.');
      return null;
    }
    return target;
  }

  app.get('/api/security/logins', async (req: Request, res: Response) => {
    try {
      const users = await prisma.user.findMany({
        orderBy: [{ role: 'asc' }, { username: 'asc' }],
        select: {
          id: true, username: true, fullName: true, role: true, status: true, distributorId: true,
          totpSecret: true, totpEnabledAt: true, lastLoginAt: true, mustChangePassword: true,
          distributor: { select: { code: true, name: true } }
        }
      });
      return res.json({
        policy: getSecurityPolicy(),
        logins: users.map(({ totpSecret, totpEnabledAt, ...u }) => ({
          ...u,
          twoFactorEnabled: Boolean(totpSecret && totpEnabledAt),
          twoFactorRequired: twoFactorRequiredFor(u.role),
          isMe: u.id === req.authUser!.id
        }))
      });
    } catch (err) {
      console.error('[Security] List logins failed:', err);
      return fail(res, 500, 'Could not load the logins.');
    }
  });

  // A temporary password, shown once. The person must choose their own at next sign-in.
  app.post('/api/security/logins/:id/reset-password', async (req: Request, res: Response) => {
    try {
      const target = await managedLogin(req, res);
      if (!target) return;
      const temp = temporaryPassword();
      await prisma.user.update({
        where: { id: target.id },
        data: { password: hashPassword(temp), mustChangePassword: true, sessionVersion: { increment: 1 } }
      });
      void auditEvent('PASSWORD_RESET', { entity: 'User', entityId: target.id, label: target.username, distributorId: target.distributorId });
      return res.json({ temporaryPassword: temp, username: target.username });
    } catch (err) {
      console.error('[Security] Password reset failed:', err);
      return fail(res, 500, 'Could not reset the password.');
    }
  });

  // For a lost or replaced phone: they set up the authenticator app again at next sign-in.
  app.post('/api/security/logins/:id/reset-2fa', async (req: Request, res: Response) => {
    try {
      const target = await managedLogin(req, res);
      if (!target) return;
      await prisma.user.update({
        where: { id: target.id },
        data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null, recoveryCodes: null, sessionVersion: { increment: 1 } }
      });
      void auditEvent('TWO_FACTOR_RESET', { entity: 'User', entityId: target.id, label: target.username, distributorId: target.distributorId });
      return res.json({ success: true });
    } catch (err) {
      console.error('[Security] 2FA reset failed:', err);
      return fail(res, 500, 'Could not reset two-step sign-in.');
    }
  });

  app.post('/api/security/logins/:id/sign-out', async (req: Request, res: Response) => {
    try {
      const target = await managedLogin(req, res);
      if (!target) return;
      await prisma.user.update({ where: { id: target.id }, data: { sessionVersion: { increment: 1 } } });
      void auditEvent('SIGNED_OUT_EVERYWHERE', { entity: 'User', entityId: target.id, label: target.username, distributorId: target.distributorId, changes: { by: req.authUser!.username } });
      return res.json({ success: true });
    } catch (err) {
      console.error('[Security] Sign out failed:', err);
      return fail(res, 500, 'Could not sign this login out.');
    }
  });

  app.get('/api/security/policy', (_req: Request, res: Response) => res.json(getSecurityPolicy()));

  app.put('/api/security/policy', async (req: Request, res: Response) => {
    try {
      const before = getSecurityPolicy();
      const next = { requireTwoFactorForOffices: Boolean(req.body?.requireTwoFactorForOffices) };
      await saveSecurityPolicy(next);
      if (before.requireTwoFactorForOffices !== next.requireTwoFactorForOffices) {
        void auditEvent('SECURITY_POLICY_CHANGED', {
          label: 'Two-step sign-in for branch offices',
          changes: { requireTwoFactorForOffices: [before.requireTwoFactorForOffices, next.requireTwoFactorForOffices] }
        });
      }
      return res.json(getSecurityPolicy());
    } catch (err) {
      console.error('[Security] Policy save failed:', err);
      return fail(res, 500, 'Could not save the policy.');
    }
  });
}

