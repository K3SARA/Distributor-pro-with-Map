import './timezone';
import express from 'express';
import type { Request, Response } from 'express';
import cors from 'cors';
import compression from 'compression';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { loadSettings, getSettings, saveSettings, SUPPLIER_BRAND, rebrandLegacyCompanyDetails } from './appSettings';
import { nextDocumentNumber, ensureNumberingTable, NUMBERS } from './numbering';
import { StockShortfallError, lockAndCheckAvailability, normalizeLines, reservedByProduct, availabilityList } from './stock';
import { loadLorryInTx, unloadLorryInTx } from './lorryOps';
import { changeStock, readOne, readStock, withBranchStock } from './branchStock';
import { currentDistributorId, runUnscoped } from './tenancy';
import { assertOwned, isWalkIn } from './ownership';
import { assignUnownedRecords, moveMainStockToDefaultDistributor } from './tenancyMigration';
import { registerPreOrderRoutes } from './preOrders';
import { registerAssistantRoutes } from './assistant';
import { registerProfitControlRoutes, earnedIncentives } from './profitControl';
import { registerShopOrderRoutes } from './shopOrders';
import { registerDataWipeRoutes } from './dataWipe';
import { registerBranchBackupRoutes, BRANCH_BACKUP_SCOPE } from './branchBackup';
import { securityHeaders, hideInternalErrors, failureLimiter, clientIp } from './security';
import { auditEvent } from './audit';
import { registerAuditRoutes } from './auditRoutes';
import { AUTO_ATTENDANCE_MESSAGE, autoTrackedEmployeeIds, clockTime, dutyAndOvertime, missedCheckInDays, startOfDay } from './repAttendance';
import {
  requireAuth,
  hashPassword,
  ensureHashedPassword,
  isHashedPassword,
  verifyPassword,
  issueToken,
  initAuthSecret,
  isLoginLocked,
  recordLoginFailure,
  clearLoginFailures,
  isDefaultPassword,
  validateNewPassword,
  validateNewPin,
  setPinSetupCheck,
  setupStateFor,
  needsDistributor,
  NOT_LINKED_MESSAGE,
  hasTwoFactor,
  issueTwoFactorChallenge,
  loadSecurityPolicy
} from './auth';
import { registerAccountSecurityRoutes } from './accountSecurity';
import { registerMonthCloseRoutes } from './monthClose';
import { withoutPeriodLock } from './periodLock';

const app = express();
const PORT = process.env.PORT || 4812;
const HOST = process.env.HOST || '0.0.0.0';

// Match addresses exactly as written. Express ignores case by default, so /API/users reached
// the /api/users route while the login check (which looks for "/api/") let it through.
// Must be set before the first app.use, which creates the router.
app.set('case sensitive routing', true);
app.disable('x-powered-by');
// On Railway the app sits behind one proxy, which puts the caller's address in X-Forwarded-For.
// Trust exactly that hop so req.ip is the real caller (login lockout and rate limits use it).
if (process.env.TRUST_PROXY || process.env.RAILWAY_ENVIRONMENT) {
  app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
}

app.use(securityHeaders(path.join(__dirname, '../dist/index.html')));
// The login token travels in the Authorization header, never in a cookie, so another site
// cannot make a signed-in request on a user's behalf; any origin may call the API.
app.use(cors({ origin: '*' }));
// Gzip responses: the web app's 2 MB script goes out as about 0.5 MB, and big JSON lists
// shrink too. Less outbound data on the host and faster loading on slow mobile data.
app.use(compression());
// Small request bodies everywhere except the few uploads that carry a whole file.
const LARGE_BODY_PATHS = new Set(['/api/backup/import', '/api/branch-data/restore', '/api/products/bulk-import']);
const largeJson = express.json({ limit: '50mb' });
const smallJson = express.json({ limit: '2mb' });
app.use((req, res, next) => (LARGE_BODY_PATHS.has(req.path) ? largeJson : smallJson)(req, res, next));
app.use(express.urlencoded({ limit: '2mb', extended: true }));
app.use(hideInternalErrors);

// Never send password fields (hashes included) in any JSON response.
// The same for the authenticator key and backup codes of two-step sign-in.
const NEVER_SENT = new Set(['password', 'totpSecret', 'recoveryCodes', 'totpLastStep']);
app.set('json replacer', (key: string, value: unknown) => (NEVER_SENT.has(key) ? undefined : value));

// Request logging in dev
app.use((req, _res, next) => {
  // Shop order links carry a secret token: keep it out of the logs.
  console.log(`[API] ${req.method} ${req.url.replace(/^\/o\/[^/?]+/, '/o/<link>')}`);
  next();
});

// Every /api route except /api/health and /api/auth/login requires a valid login token.
app.use(requireAuth);

// A full restore and a data wipe replace whole months on purpose: closed months do not stop them
// (both are head-office or PIN-protected, and recorded in the activity history).
app.use(['/api/backup/import', '/api/branch-data/restore', '/api/branch-data/wipe', '/api/database/wipe'], (_req, _res, next) =>
  withoutPeriodLock(() => next())
);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Pre-order selling (take -> load -> confirm)
registerPreOrderRoutes(app, { createLorryBillInTx, sendStockError });

// In-app data assistant (read-only; see server/assistant.ts).
registerAssistantRoutes(app);
// Route profitability, rep incentives, cheque and cash control (see server/profitControl.ts).
registerProfitControlRoutes(app);
registerShopOrderRoutes(app);
registerDataWipeRoutes(app);
registerBranchBackupRoutes(app);
// Activity history (who changed what): see server/audit.ts and server/auditRoutes.ts.
registerAuditRoutes(app);
// Closing a month (see server/periodLock.ts and server/monthClose.ts).
registerMonthCloseRoutes(app);

// System settings live in the database (see appSettings.ts) and are loaded at startup.

/**
 * Older settings stored the PIN in plain text. A strong one is hashed;
 * the shipped default (8888) or another weak PIN is dropped so an admin must choose a new one.
 */
function migrateLegacyPin(settings: Record<string, any>) {
  if (typeof settings.adminCreditPasscode !== 'string') return settings;
  const legacy = settings.adminCreditPasscode.trim();
  delete settings.adminCreditPasscode;
  if (!settings.adminCreditPasscodeHash && legacy && !validateNewPin(legacy)) {
    settings.adminCreditPasscodeHash = hashPassword(legacy);
  }
  return settings;
}

function isCreditPinSet(): boolean {
  return Boolean(getSettings().adminCreditPasscodeHash);
}
setPinSetupCheck(() => !isCreditPinSet());

/** Settings as sent to clients: never the PIN or its hash, only whether one is set. */
function publicSettings() {
  const { adminCreditPasscode: _plain, adminCreditPasscodeHash: _hash, ...rest } = getSettings();
  return { ...rest, adminCreditPasscodeSet: Boolean(_hash) };
}

// Helper: Calculate Customer Credit Risk, Average Days to Pay & Aging
function computeCustomerCreditRisk(
  customer: { id: string; creditLimit?: number | null; outstandingBalance?: number | null; creditFrozen?: boolean | null; creditFrozenReason?: string | null },
  customerOrders: any[],
  settings: any
) {
  const maxAllowedDays = typeof settings.maxCreditDays === 'number' && settings.maxCreditDays > 0 ? settings.maxCreditDays : 30;
  const now = Date.now();
  const ONE_DAY_MS = 1000 * 60 * 60 * 24;

  let current = 0;
  let days16to30 = 0;
  let days31to60 = 0;
  let over60 = 0;
  let oldestUnpaidDays = 0;
  let unpaidBillsCount = 0;

  // Track days to pay for settled bills to calculate DSO turnaround
  const paymentDaysList: number[] = [];

  for (const order of customerOrders) {
    if (order.status === 'CANCELLED') continue;

    const orderTime = new Date(order.createdAt).getTime();
    const daysOpen = Math.max(0, Math.floor((now - orderTime) / ONE_DAY_MS));

    const bal = typeof order.balanceAmount === 'number' && order.balanceAmount > 0
      ? order.balanceAmount
      : Math.max(0, (order.netTotal || 0) - (order.paidAmount || 0));

    const isPaid = order.paymentStatus === 'PAID' || bal <= 0;

    if (!isPaid) {
      unpaidBillsCount++;
      if (daysOpen > oldestUnpaidDays) {
        oldestUnpaidDays = daysOpen;
      }

      if (daysOpen <= 15) {
        current += bal;
      } else if (daysOpen <= 30) {
        days16to30 += bal;
      } else if (daysOpen <= 60) {
        days31to60 += bal;
      } else {
        over60 += bal;
      }
    } else {
      // Settled order turnaround
      if (order.allocations && order.allocations.length > 0) {
        let latestAllocTime = orderTime;
        for (const alloc of order.allocations) {
          const aTime = new Date(alloc.createdAt || (alloc.payment && alloc.payment.createdAt) || order.createdAt).getTime();
          if (aTime > latestAllocTime) latestAllocTime = aTime;
        }
        const payDays = Math.max(0, Math.round((latestAllocTime - orderTime) / ONE_DAY_MS));
        paymentDaysList.push(payDays);
      } else {
        // Paid immediately upon invoice issuance
        paymentDaysList.push(0);
      }
    }
  }

  current = Math.round(current * 100) / 100;
  days16to30 = Math.round(days16to30 * 100) / 100;
  days31to60 = Math.round(days31to60 * 100) / 100;
  over60 = Math.round(over60 * 100) / 100;
  const totalOverdue = Math.round((days31to60 + over60) * 100) / 100;

  let averageDaysToPay: number | null = null;
  if (paymentDaysList.length > 0) {
    const sum = paymentDaysList.reduce((a, b) => a + b, 0);
    averageDaysToPay = Math.round((sum / paymentDaysList.length) * 10) / 10;
  }

  const outstanding = typeof customer.outstandingBalance === 'number' ? customer.outstandingBalance : 0;
  const creditLimit = typeof customer.creditLimit === 'number' ? customer.creditLimit : 0;

  const isOverdueStop = oldestUnpaidDays > maxAllowedDays;
  const isLimitStop = creditLimit > 0 && outstanding > creditLimit;
  const isFrozen = Boolean(customer.creditFrozen);
  const isCreditBlocked = isFrozen || isOverdueStop || isLimitStop;

  let blockReason: string | null = null;
  if (isFrozen) {
    blockReason = `Credit frozen: ${customer.creditFrozenReason || 'set by the office'}. Cash only.`;
  } else if (isOverdueStop && isLimitStop) {
    blockReason = `Bills ${oldestUnpaidDays} days overdue (> ${maxAllowedDays}d limit) & credit limit exceeded`;
  } else if (isOverdueStop) {
    blockReason = `Bills overdue for ${oldestUnpaidDays} days (exceeds ${maxAllowedDays}-day credit terms)`;
  } else if (isLimitStop) {
    blockReason = `Outstanding balance (Rs. ${outstanding.toLocaleString()}) exceeds credit limit (Rs. ${creditLimit.toLocaleString()})`;
  }

  let reliability: 'EXCELLENT' | 'GOOD' | 'MODERATE' | 'HIGH_RISK' = 'EXCELLENT';
  let reliabilityLabel = 'Prompt Payer';

  if (isCreditBlocked || totalOverdue > 0 || (averageDaysToPay !== null && averageDaysToPay > 45)) {
    reliability = 'HIGH_RISK';
    reliabilityLabel = oldestUnpaidDays > 0 ? `${oldestUnpaidDays}d Overdue` : 'High Risk';
  } else if ((averageDaysToPay !== null && averageDaysToPay > 30) || oldestUnpaidDays > 15) {
    reliability = 'MODERATE';
    reliabilityLabel = 'Moderate Risk';
  } else if ((averageDaysToPay !== null && averageDaysToPay > 14) || oldestUnpaidDays > 0) {
    reliability = 'GOOD';
    reliabilityLabel = 'Good Standing';
  } else {
    reliability = 'EXCELLENT';
    reliabilityLabel = 'Prompt Payer';
  }

  return {
    averageDaysToPay,
    reliability,
    reliabilityLabel,
    aging: {
      current,
      days16to30,
      days31to60,
      over60,
      totalOverdue,
      oldestUnpaidDays,
      unpaidBillsCount
    },
    isCreditBlocked,
    isFrozen,
    blockReason,
    maxCreditDays: maxAllowedDays
  };
}

// Passcode verification helper: checks the master PIN (set by an admin; there is no default)
// or any active ADMIN user password
async function verifyAdminCreditPasscode(passcode: string | undefined): Promise<{ authorized: boolean; authorizedBy?: string; name?: string }> {
  if (!passcode || typeof passcode !== 'string') {
    return { authorized: false };
  }
  const clean = passcode.trim();
  if (!clean) return { authorized: false };

  const pinHash = getSettings().adminCreditPasscodeHash;
  if (pinHash && verifyPassword(clean, pinHash)) {
    return { authorized: true, authorizedBy: 'MASTER_PIN', name: 'Master PIN Override' };
  }

  const activeAdmins = await prisma.user.findMany({
    where: { role: 'ADMIN', status: 'ACTIVE' }
  });
  const adminUser = activeAdmins.find(a => verifyPassword(clean, a.password));

  if (adminUser) {
    return { authorized: true, authorizedBy: 'ADMIN_USER', name: adminUser.fullName || adminUser.username };
  }

  return { authorized: false };
}

/** Stock shortfalls answer 409 with every short line, so screens can show them inline; other errors 400. */
function sendStockError(res: Response, error: any) {
  if (error instanceof StockShortfallError) {
    return res.status(409).json({ error: error.message, shortfalls: error.shortfalls, reservedOnly: error.reservedOnly });
  }
  return res.status(400).json({ error: error?.message || String(error) });
}

// Auto-generate unique Employee sequence numbers (EMP-001, EMP-002...)
async function generateNextEmployeeNumber(): Promise<string> {
  return nextDocumentNumber(prisma, NUMBERS.employee);
}

// Auto-detect and sync sales reps and lorry drivers from fleet into staff directory
async function syncFleetAndRepsToEmployees() {
  try {
    const [reps, lorries] = await Promise.all([
      prisma.user.findMany({
        where: { role: { in: ['REP', 'rep'] } },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    // 1. Sync Sales Reps into Employee directory
    for (const rep of reps) {
      const trimmedRepName = rep.fullName.trim();
      const callingName = rep.username?.trim() || trimmedRepName.split(' ')[0];
      const repPhone = rep.phone?.trim() || null;
      const expectedStatus = rep.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      // 1. Try finding employee by linked userId
      let emp = await prisma.employee.findFirst({
        where: { userId: rep.id }
      });

      // 2. If not found by userId, try matching unlinked employee by fullName or callingName (case-insensitive)
      if (!emp) {
        const allEmps = await prisma.employee.findMany();
        emp = allEmps.find(e =>
          !e.userId && (
            e.fullName.trim().toLowerCase() === trimmedRepName.toLowerCase() ||
            (e.callingName && e.callingName.trim().toLowerCase() === rep.username.trim().toLowerCase())
          )
        ) || null;
      }

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedRepName,
            callingName,
            phone: repPhone || '077 000 0000',
            designation: 'Sales Representative',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 45000,
            allowances: 5000,
            otHourlyRate: 350,
            commissionRate: 1.5,
            userId: rep.id,
            lorryId: rep.lorryId || null,
            status: expectedStatus,
            joinDate: rep.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.userId !== rep.id) updateData.userId = rep.id;
        if (emp.fullName !== trimmedRepName) updateData.fullName = trimmedRepName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (repPhone && emp.phone !== repPhone) updateData.phone = repPhone;
        if (emp.lorryId !== (rep.lorryId || null)) updateData.lorryId = rep.lorryId || null;
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }

    // 2. Sync Lorry Drivers into Employee directory
    for (const lorry of lorries) {
      if (!lorry.driverName || lorry.driverName.trim() === '') continue;

      const trimmedDriverName = lorry.driverName.trim();
      const callingName = trimmedDriverName.split(' ')[0];
      const driverPhone = lorry.driverPhone?.trim() || null;
      const expectedStatus = lorry.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      let emp = await prisma.employee.findFirst({
        where: {
          OR: [
            { lorryId: lorry.id, designation: { contains: 'Driver' } },
            { fullName: trimmedDriverName }
          ]
        }
      });

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedDriverName,
            callingName,
            phone: driverPhone || '077 000 0000',
            designation: 'Lorry Driver',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 40000,
            dailyRate: 1500,
            otHourlyRate: 350,
            allowances: 4000,
            commissionRate: 0.5,
            lorryId: lorry.id,
            status: expectedStatus,
            joinDate: lorry.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.lorryId !== lorry.id) updateData.lorryId = lorry.id;
        if (emp.fullName !== trimmedDriverName) updateData.fullName = trimmedDriverName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (driverPhone && emp.phone !== driverPhone) {
          updateData.phone = driverPhone;
        }
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }
  } catch (err) {
    console.error('[Sync Fleet & Reps Error]', err);
  }
}

// ========================================================
// 0. AUTHENTICATION & USER MANAGEMENT (ADMIN & ROUTE REPS)
// ========================================================

// Login endpoint (separates Admin vs Rep by role)
app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password).trim();

    if (isLoginLocked(req, cleanUsername)) {
      void auditEvent('LOGIN_LOCKED', { label: cleanUsername.slice(0, 60) }, { userId: null, username: cleanUsername.slice(0, 60), role: '', distributorId: null, requestId: crypto.randomUUID(), route: 'POST /api/auth/login', ip: clientIp(req) });
      return res.status(429).json({ error: 'Too many failed attempts. Please wait 15 minutes and try again.' });
    }

    let user = await prisma.user.findFirst({
      where: {
        username: { equals: cleanUsername },
        status: 'ACTIVE'
      },
      include: {
        lorry: {
          include: {
            route: true
          }
        },
        supplier: true,
        distributor: true
      }
    });

    if (!user || !verifyPassword(cleanPassword, user.password)) {
      recordLoginFailure(req, cleanUsername);
      void auditEvent('LOGIN_FAILED', { label: cleanUsername.slice(0, 60), entity: 'User', entityId: user?.id ?? null }, { userId: user?.id ?? null, username: cleanUsername.slice(0, 60), role: user?.role ?? '', distributorId: user?.distributorId ?? null, requestId: crypto.randomUUID(), route: 'POST /api/auth/login', ip: clientIp(req) });
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    clearLoginFailures(req, cleanUsername);

    if (needsDistributor(user.role) && !user.distributorId) {
      return res.status(403).json({ error: NOT_LINKED_MESSAGE, code: 'NO_DISTRIBUTOR' });
    }

    // Upgrade legacy plain-text passwords to a hash on first successful login
    if (!isHashedPassword(user.password)) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { password: hashPassword(cleanPassword) },
        include: { lorry: { include: { route: true } }, supplier: true, distributor: true }
      });
    }

    // A shipped default password (or one equal to the username) must be replaced before anything else.
    const passwordChangeRequired = isDefaultPassword(cleanPassword, user.username);

    // Two-step sign-in: the password was right; now the code from the authenticator app
    // (POST /api/auth/login/2fa, see accountSecurity.ts). Nothing usable is issued yet.
    if (hasTwoFactor(user)) {
      return res.json({ twoFactorRequired: true, challenge: issueTwoFactorChallenge(user, { setupRequired: passwordChangeRequired }) });
    }

    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    void auditEvent('LOGIN', { entity: 'User', entityId: user.id, label: user.username }, { userId: user.id, username: user.username, role: user.role, distributorId: user.distributorId ?? null, requestId: crypto.randomUUID(), route: 'POST /api/auth/login', ip: clientIp(req) });
    return res.json(sessionResponse(user, passwordChangeRequired));
  } catch (err: any) {
    console.error('[API Auth] Login error:', err);
    return res.status(500).json({ error: 'Authentication failed' });
  }
});

const SESSION_USER_INCLUDE = { lorry: { include: { route: true } }, supplier: true, distributor: true } as const;

/** Token + signed-in user payload returned by login and first-run setup. */
function sessionResponse(user: any, passwordChangeRequired: boolean) {
  return {
    token: issueToken(user, { setupRequired: passwordChangeRequired }),
    // What the user must still do before using the app: { changePassword, setPin, twoFactor }
    setup: setupStateFor(user, passwordChangeRequired),
    user: {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      role: user.role, // 'ADMIN' | 'REP' | 'SUPPLIER' | 'DISTRIBUTOR'
      phone: user.phone,
      lorryId: user.lorryId,
      supplierId: user.supplierId,
      distributorId: user.distributorId,
      distributor: user.distributor ? {
        id: user.distributor.id,
        code: user.distributor.code,
        name: user.distributor.name,
        phone: user.distributor.phone,
        city: user.distributor.city
      } : null,
      supplier: user.supplier ? {
        id: user.supplier.id,
        code: user.supplier.code,
        name: user.supplier.name,
        phone: user.supplier.phone,
        email: user.supplier.email,
        outstandingBalance: user.supplier.outstandingBalance
      } : null,
      lorry: user.lorry ? {
        id: user.lorry.id,
        vehicleNumber: user.lorry.vehicleNumber,
        driverName: user.lorry.driverName,
        routeId: user.lorry.routeId,
        routeName: user.lorry.route?.name || 'Assigned Route',
        routeCode: user.lorry.route?.code || ''
      } : null
    }
  };
}

// Two-step sign-in, passwords, sessions and other logins: see server/accountSecurity.ts.
registerAccountSecurityRoutes(app, { sessionResponse, sessionUserInclude: SESSION_USER_INCLUDE });

// First-run setup: replace a default password and, for admins, choose the credit-override PIN.
// Reachable while every other route answers SETUP_REQUIRED.
app.post('/api/auth/first-run', async (req: Request, res: Response) => {
  try {
    const authUser = req.authUser!;
    const setup = authUser.setup || { changePassword: false, setPin: false, twoFactor: false };
    const { currentPassword, newPassword, newPin } = req.body || {};

    const user = await prisma.user.findUnique({ where: { id: authUser.id } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    let passwordToStore: string | null = null;
    if (setup.changePassword) {
      const problem = validateNewPassword(newPassword, user.username);
      if (problem) return res.status(400).json({ error: problem, field: 'newPassword' });
      if (!verifyPassword(String(currentPassword || ''), user.password)) {
        return res.status(400).json({ error: 'Your current password is incorrect.', field: 'currentPassword' });
      }
      if (verifyPassword(String(newPassword), user.password)) {
        return res.status(400).json({ error: 'Choose a password different from your current one.', field: 'newPassword' });
      }
      passwordToStore = hashPassword(String(newPassword).trim());
    }

    if (setup.setPin) {
      const problem = validateNewPin(newPin);
      if (problem) return res.status(400).json({ error: problem, field: 'newPin' });
    }

    // Validate everything first, then save, so a rejected PIN does not leave a half-finished setup.
    if (setup.setPin) {
      await saveSettings({ ...getSettings(), adminCreditPasscodeHash: hashPassword(String(newPin).trim()) });
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      // A new password signs out every other device too.
      data: passwordToStore ? { password: passwordToStore, mustChangePassword: false, sessionVersion: { increment: 1 } } : {},
      include: SESSION_USER_INCLUDE
    });

    // New token: the password fingerprint changed, and setup is no longer required.
    return res.json(sessionResponse(updated, false));
  } catch (err: any) {
    console.error('[API Auth] First-run setup error:', err);
    return res.status(500).json({ error: 'Could not complete setup' });
  }
});

// List users (for admin management) with performance targets & progress
app.get('/api/users', async (req: Request, res: Response) => {
  try {
    const scopeDistributorId =
      (typeof req.query.distributorId === 'string' && req.query.distributorId) ||
      (typeof req.headers['x-distributor-id'] === 'string' && req.headers['x-distributor-id']) ||
      undefined;
    const where: any = {};
    if (scopeDistributorId) {
      where.distributorId = scopeDistributorId;
    }

    const users = await prisma.user.findMany({
      where,
      include: {
        supplier: true,
        distributor: true,
        lorry: {
          include: {
            route: true
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    // Compute month-to-date sales progress for sales reps
    const enhancedUsers = await Promise.all(
      users.map(async (u) => {
        let actualSalesThisMonth = 0;
        if (u.role === 'REP' && u.lorryId) {
          const salesAgg = await prisma.order.aggregate({
            _sum: { netTotal: true },
            where: {
              lorryId: u.lorryId,
              createdAt: { gte: startOfMonth }
            }
          });
          actualSalesThisMonth = salesAgg._sum.netTotal || 0;
        }

        const monthlyTarget = u.monthlyTarget || 0;
        const achievementPercentage =
          monthlyTarget > 0 ? Math.round((actualSalesThisMonth / monthlyTarget) * 100) : 0;

        return {
          ...u,
          actualSalesThisMonth,
          achievementPercentage
        };
      })
    );

    return res.json(enhancedUsers);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Create new user (admin adds reps, distributors, or admins with targets)
app.post('/api/users', async (req: Request, res: Response) => {
  try {
    const { username, password, fullName, role, phone, lorryId, supplierId, distributorId, monthlyTarget, dailyTarget, targetNewClients } = req.body;
    const scopedDistributorId =
      distributorId ||
      (typeof req.headers['x-distributor-id'] === 'string' ? req.headers['x-distributor-id'] : null) ||
      null;
    if (!username || !password || !fullName) {
      return res.status(400).json({ error: 'Username, password and full name required' });
    }
    const passwordProblem = validateNewPassword(String(password).trim(), String(username).trim());
    if (passwordProblem) return res.status(400).json({ error: passwordProblem, field: 'password' });

    const existing = await prisma.user.findUnique({
      where: { username: String(username).trim() }
    });
    if (existing) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    const isBranchAdmin = req.authUser?.role === 'DISTRIBUTOR';
    // Branch admins may only add reps; an office admin may add reps and office users of their
    // own distributor. Head-office (SUPPLIER) logins are made by head office only.
    const validRole = isBranchAdmin
      ? 'REP'
      : (role === 'ADMIN' ? 'ADMIN' : (role === 'DISTRIBUTOR' ? 'DISTRIBUTOR' : 'REP'));
    await assertOwned('lorry', lorryId);

    const user = await prisma.user.create({
      data: {
        username: String(username).trim(),
        password: hashPassword(String(password).trim()),
        // Someone else chose it: the new user replaces it at first sign-in.
        mustChangePassword: true,
        fullName: String(fullName).trim(),
        role: validRole,
        phone: phone ? String(phone).trim() : null,
        lorryId: lorryId || null,
        supplierId: null,
        distributorId: scopedDistributorId,
        status: 'ACTIVE',
        monthlyTarget: monthlyTarget ? Number(monthlyTarget) : 0,
        dailyTarget: dailyTarget ? Number(dailyTarget) : 0,
        targetNewClients: targetNewClients ? Number(targetNewClients) : 0
      },
      include: {
        supplier: true,
        distributor: true,
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    if (user.role === 'REP') {
      await syncFleetAndRepsToEmployees();
    }

    return res.status(201).json(user);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Update user / reset password / update sales targets
app.put('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { password, fullName, role, phone, lorryId, supplierId, status, monthlyTarget, dailyTarget, targetNewClients } = req.body;
    await assertOwned('lorry', lorryId);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }
    const isBranchAdmin = req.authUser?.role === 'DISTRIBUTOR';
    if (isBranchAdmin && (target.distributorId !== req.authUser?.distributorId || target.role !== 'REP')) {
      return res.status(403).json({ error: 'You can only manage reps in your own branch.' });
    }

    // Head-office (SUPPLIER) logins see every branch: they are never made or edited from a
    // branch office, and nobody changes their own role.
    if (target.role === 'SUPPLIER') {
      return res.status(403).json({ error: 'Head office logins are managed by head office.' });
    }
    if (role && target.id === req.authUser?.id && role !== target.role) {
      return res.status(400).json({ error: 'You cannot change your own role.' });
    }

    const data: any = {};
    if (password) {
      const problem = validateNewPassword(String(password).trim(), target.username);
      if (problem) return res.status(400).json({ error: problem, field: 'password' });
      data.password = hashPassword(String(password).trim());
      // A password set for someone else is temporary, and their other sessions end.
      if (target.id !== req.authUser?.id) data.mustChangePassword = true;
      data.sessionVersion = { increment: 1 };
    }
    if (fullName) data.fullName = String(fullName).trim();
    if (role && !isBranchAdmin) {
      data.role = role === 'ADMIN' ? 'ADMIN' : (role === 'DISTRIBUTOR' ? 'DISTRIBUTOR' : 'REP');
    }
    if (phone !== undefined) data.phone = phone ? String(phone).trim() : null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    // supplierId (head-office link) is not changed from the office console.
    if (status) data.status = status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    if (monthlyTarget !== undefined) data.monthlyTarget = Number(monthlyTarget) || 0;
    if (dailyTarget !== undefined) data.dailyTarget = Number(dailyTarget) || 0;
    if (targetNewClients !== undefined) data.targetNewClients = Number(targetNewClients) || 0;

    const updated = await prisma.user.update({
      where: { id },
      data,
      include: {
        supplier: true,
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    await syncFleetAndRepsToEmployees();

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Delete or deactivate user
app.delete('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.json({ success: true, message: 'User already removed or does not exist' });
    }
    if (req.authUser?.role === 'DISTRIBUTOR' && (user.distributorId !== req.authUser.distributorId || user.role !== 'REP')) {
      return res.status(403).json({ error: 'You can only manage reps in your own branch.' });
    }
    if (user.id === req.authUser?.id) {
      return res.status(400).json({ error: 'You cannot delete your own account.' });
    }

    try {
      await prisma.user.delete({ where: { id } });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE', userId: null }
      });
    } catch {
      await prisma.user.update({
        where: { id },
        data: { status: 'INACTIVE', lorryId: null }
      });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE' }
      });
    }

    await syncFleetAndRepsToEmployees();

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// SUPPLIER EXECUTIVE PORTAL API (TIER 1 ENTERPRISE)
// ========================================================

// 1. Supplier Dashboard Overview
// Head office: compare every distributor over a period (sales trend, payment mix, credit, stock, reach).
app.get('/api/supplier-portal/analytics', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(7, parseInt(String(req.query.days || '30'), 10) || 30));
    const to = new Date();
    to.setHours(23, 59, 59, 999);
    const from = new Date(to);
    from.setDate(from.getDate() - (days - 1));
    from.setHours(0, 0, 0, 0);
    const bucket: 'day' | 'week' = days <= 31 ? 'day' : 'week';

    const [distributors, orders, payments, customers, reps, inventories] = await Promise.all([
      prisma.distributor.findMany({ select: { id: true, code: true, name: true, isActive: true }, orderBy: { code: 'asc' } }),
      prisma.order.findMany({
        where: { status: { not: 'CANCELLED' }, distributorId: { not: null }, createdAt: { gte: from, lte: to } },
        select: {
          distributorId: true, customerId: true, createdAt: true, netTotal: true, cashReceived: true,
          paymentMethod: true, returnAmount: true,
          items: { select: { productId: true, quantity: true, lineTotal: true, product: { select: { name: true } } } }
        }
      }),
      prisma.customerPayment.findMany({
        where: { createdAt: { gte: from, lte: to } },
        select: { amount: true, customer: { select: { distributorId: true } } }
      }),
      prisma.customer.findMany({
        where: { distributorId: { not: null } },
        select: { distributorId: true, outstandingBalance: true, creditLimit: true }
      }),
      prisma.user.findMany({ where: { role: 'REP', status: 'ACTIVE', distributorId: { not: null } }, select: { distributorId: true } }),
      prisma.distributorInventory.findMany({
        select: { distributorId: true, stockQuantity: true, product: { select: { unitPrice: true } } }
      })
    ]);

    const round = (n: number) => Math.round(n * 100) / 100;
    const stats = new Map(distributors.map(d => [d.id, {
      id: d.id, code: d.code, name: d.name, isActive: d.isActive,
      sales: 0, bills: 0, cashSales: 0, creditSales: 0, chequeSales: 0, collections: 0, returns: 0,
      outstanding: 0, creditLimit: 0, customers: 0, activeCustomers: 0, reps: 0, stockUnits: 0, stockValue: 0,
      _active: new Set<string>()
    }]));

    // Trend buckets: one per day, or per week (starting on the period's first day).
    const bucketKey = (d: Date) => {
      const dayIndex = Math.floor((new Date(d).setHours(0, 0, 0, 0) - from.getTime()) / 86400000);
      return bucket === 'day' ? dayIndex : Math.floor(dayIndex / 7);
    };
    const bucketCount = bucket === 'day' ? days : Math.ceil(days / 7);
    const trend = Array.from({ length: bucketCount }, (_, b) => {
      const start = new Date(from);
      start.setDate(start.getDate() + (bucket === 'day' ? b : b * 7));
      const row: Record<string, number | string> = { date: start.toISOString().slice(0, 10) };
      distributors.forEach(d => { row[d.id] = 0; });
      return row;
    });

    const productTotals = new Map<string, { name: string; total: number; units: number; byDist: Record<string, number> }>();

    for (const o of orders) {
      const st = stats.get(o.distributorId as string);
      if (!st) continue;
      const net = o.netTotal || 0;
      st.sales += net;
      st.bills += 1;
      st.returns += o.returnAmount || 0;
      st._active.add(o.customerId);
      if (o.paymentMethod === 'CHEQUE') st.chequeSales += net;
      else {
        const cash = Math.min(Math.max(net, 0), Math.max(o.cashReceived || 0, 0));
        st.cashSales += cash;
        st.creditSales += Math.max(0, net - cash);
      }
      const b = bucketKey(o.createdAt);
      if (trend[b]) trend[b][st.id] = (trend[b][st.id] as number) + net;
      for (const it of o.items) {
        const pt = productTotals.get(it.productId) || { name: it.product?.name || 'Unknown', total: 0, units: 0, byDist: {} };
        pt.total += it.lineTotal || 0;
        pt.units += it.quantity || 0;
        pt.byDist[st.id] = (pt.byDist[st.id] || 0) + (it.lineTotal || 0);
        productTotals.set(it.productId, pt);
      }
    }
    for (const pmt of payments) {
      const st = stats.get(pmt.customer?.distributorId as string);
      if (st) st.collections += pmt.amount || 0;
    }
    for (const c of customers) {
      const st = stats.get(c.distributorId as string);
      if (!st) continue;
      st.customers += 1;
      st.outstanding += c.outstandingBalance || 0;
      st.creditLimit += c.creditLimit || 0;
    }
    for (const r of reps) {
      const st = stats.get(r.distributorId as string);
      if (st) st.reps += 1;
    }
    for (const inv of inventories) {
      const st = stats.get(inv.distributorId);
      if (!st) continue;
      st.stockUnits += inv.stockQuantity || 0;
      st.stockValue += (inv.stockQuantity || 0) * (inv.product?.unitPrice || 0);
    }

    const result = [...stats.values()].map(({ _active, ...st }) => ({
      ...st,
      activeCustomers: _active.size,
      sales: round(st.sales), cashSales: round(st.cashSales), creditSales: round(st.creditSales),
      chequeSales: round(st.chequeSales), collections: round(st.collections), returns: round(st.returns),
      outstanding: round(st.outstanding), creditLimit: round(st.creditLimit), stockValue: round(st.stockValue),
      avgBill: st.bills ? round(st.sales / st.bills) : 0,
      returnRate: st.sales + st.returns > 0 ? round((st.returns / (st.sales + st.returns)) * 100) : 0,
      coverage: st.customers ? round((_active.size / st.customers) * 100) : 0
    }));

    const topProducts = [...productTotals.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, 8)
      .map(p => ({ ...p, total: round(p.total) }));

    res.json({ from: from.toISOString(), to: to.toISOString(), days, bucket, distributors: result, trend, topProducts });
  } catch (error: any) {
    console.error('[API Supplier Analytics] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/supplier-portal/dashboard', async (req: Request, res: Response) => {
  try {
    const { supplierId } = req.query;

    let targetSupplier: any = null;
    if (supplierId && typeof supplierId === 'string') {
      targetSupplier = await prisma.supplier.findUnique({
        where: { id: supplierId }
      });
    }

    if (!targetSupplier) {
      targetSupplier = await prisma.supplier.findFirst({
        orderBy: { createdAt: 'asc' }
      });
    }

    if (!targetSupplier) {
      return res.json({
        supplier: null,
        stats: {
          totalProducts: 0,
          totalWarehouseStock: 0,
          totalFloatingStock: 0,
          lowStockCount: 0,
          todaySales: 0,
          monthSales: 0,
          allTimeSales: 0,
          outstandingBalance: 0
        },
        products: [],
        lorries: [],
        recentDispatches: [],
        topSelling: []
      });
    }

    // 1. All products for this supplier
    const products = await prisma.product.findMany({
      where: { supplierId: targetSupplier.id },
      orderBy: { name: 'asc' }
    });

    const productIds = products.map(p => p.id);

    // Stock totals
    const totalWarehouseStock = products.reduce((acc, p) => acc + (p.currentStock || 0), 0);
    const lowStockCount = products.filter(p => p.currentStock <= p.minStockAlert).length;

    // 2. Lorry floating stock for supplier's products
    let totalFloatingStock = 0;
    const lorryStocks = productIds.length > 0 ? await prisma.lorryStock.findMany({
      where: { productId: { in: productIds } },
      include: {
        lorry: {
          include: {
            route: true
          }
        },
        product: true
      }
    }) : [];

    totalFloatingStock = lorryStocks.reduce((acc, s) => acc + (s.quantity || 0) + (s.freeQuantity || 0), 0);

    // Group floating stock by lorry
    const lorryStockMap = new Map<string, { lorry: any; itemsCount: number; unitsCount: number }>();
    lorryStocks.forEach(ls => {
      if (!ls.lorry) return;
      const existing = lorryStockMap.get(ls.lorry.id) || {
        lorry: {
          id: ls.lorry.id,
          vehicleNumber: ls.lorry.vehicleNumber,
          driverName: ls.lorry.driverName,
          driverPhone: ls.lorry.driverPhone,
          route: ls.lorry.route?.name || 'Assigned Route',
          currentLatitude: ls.lorry.currentLatitude,
          currentLongitude: ls.lorry.currentLongitude,
          speed: ls.lorry.speed,
          heading: ls.lorry.heading,
          lastLocationUpdate: ls.lorry.lastLocationUpdate
        },
        itemsCount: 0,
        unitsCount: 0
      };
      existing.itemsCount += 1;
      existing.unitsCount += (ls.quantity || 0) + (ls.freeQuantity || 0);
      lorryStockMap.set(ls.lorry.id, existing);
    });

    // 3. Sales statistics for supplier products
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    let todaySales = 0;
    let monthSales = 0;
    let allTimeSales = 0;
    let topSelling: any[] = [];

    if (productIds.length > 0) {
      const allOrderItems = await prisma.orderItem.findMany({
        where: {
          productId: { in: productIds },
          order: { status: { not: 'CANCELLED' } }
        },
        include: {
          order: {
            select: {
              createdAt: true,
              deliveredAt: true
            }
          },
          product: {
            select: {
              name: true,
              sku: true
            }
          }
        }
      });

      const productSalesMap = new Map<string, { name: string; sku: string; unitsSold: number; totalRevenue: number }>();

      allOrderItems.forEach(item => {
        const itemRevenue = item.lineTotal || (item.quantity * item.unitPrice);
        allTimeSales += itemRevenue;

        const orderDate = new Date(item.order.deliveredAt || item.order.createdAt);
        if (orderDate >= startOfToday) {
          todaySales += itemRevenue;
        }
        if (orderDate >= startOfMonth) {
          monthSales += itemRevenue;
        }

        const pData = productSalesMap.get(item.productId) || {
          name: item.product.name,
          sku: item.product.sku,
          unitsSold: 0,
          totalRevenue: 0
        };
        pData.unitsSold += item.quantity;
        pData.totalRevenue += itemRevenue;
        productSalesMap.set(item.productId, pData);
      });

      topSelling = Array.from(productSalesMap.values())
        .sort((a, b) => b.totalRevenue - a.totalRevenue)
        .slice(0, 5);
    }

    // 4. All active fleet lorries (with live GPS)
    const activeLorries = await prisma.lorry.findMany({
      where: { status: 'ACTIVE' },
      include: { route: true }
    });

    const fleetLorries = activeLorries.map(l => {
      const supplierStockOnBoard = lorryStockMap.get(l.id)?.unitsCount || 0;
      return {
        id: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        driverPhone: l.driverPhone,
        routeName: l.route?.name || 'Unassigned Route',
        routeCode: l.route?.code || '',
        currentLatitude: l.currentLatitude,
        currentLongitude: l.currentLongitude,
        speed: l.speed,
        heading: l.heading,
        lastLocationUpdate: l.lastLocationUpdate,
        supplierUnitsOnBoard: supplierStockOnBoard
      };
    });

    // 5. Recent dispatches / Purchase Orders from supplier
    const recentDispatches = await prisma.purchaseOrder.findMany({
      where: { supplierId: targetSupplier.id },
      orderBy: { date: 'desc' },
      take: 6,
      include: {
        items: {
          include: { product: true }
        }
      }
    });

    return res.json({
      supplier: {
        id: targetSupplier.id,
        code: targetSupplier.code,
        name: targetSupplier.name,
        contactPerson: targetSupplier.contactPerson,
        phone: targetSupplier.phone,
        email: targetSupplier.email,
        city: targetSupplier.city,
        paymentTerms: targetSupplier.paymentTerms,
        outstandingBalance: targetSupplier.outstandingBalance || 0
      },
      stats: {
        totalProducts: products.length,
        totalWarehouseStock,
        totalFloatingStock,
        lowStockCount,
        todaySales: Math.round(todaySales),
        monthSales: Math.round(monthSales),
        allTimeSales: Math.round(allTimeSales),
        outstandingBalance: targetSupplier.outstandingBalance || 0
      },
      products: products.map(p => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        category: p.category,
        unit: p.unit,
        unitPrice: p.unitPrice,
        costPrice: p.costPrice,
        currentStock: p.currentStock,
        freeStock: p.freeStock,
        damageStock: p.damageStock,
        minStockAlert: p.minStockAlert,
        freeRatioBuy: p.freeRatioBuy,
        freeRatioGet: p.freeRatioGet
      })),
      lorries: fleetLorries,
      recentDispatches,
      topSelling
    });
  } catch (err: any) {
    console.error('[API Supplier Portal] Dashboard error:', err);
    return res.status(500).json({ error: err.message || 'Failed to load supplier dashboard' });
  }
});

// 2. Supplier Dispatches New Stock to Distributor Warehouse (PO / Dispatch)
app.post('/api/supplier-portal/dispatch', async (req: Request, res: Response) => {
  try {
    const { supplierId, items, notes, supplierInvoiceNumber } = req.body;
    if (!supplierId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'supplierId and at least one item are required' });
    }

    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    let subtotal = 0;
    const poItemsData = items.map((item: any) => {
      const qty = Number(item.quantity) || 0;
      const freeQty = Number(item.freeQuantity) || 0;
      const cost = Number(item.costPrice) || 0;
      const lineTotal = qty * cost;
      subtotal += lineTotal;
      return {
        productId: item.productId,
        quantity: qty,
        freeQuantity: freeQty,
        costPrice: cost,
        lineTotal
      };
    });

    const orderNumber = `SUP-DISP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

    const newPO = await prisma.purchaseOrder.create({
      data: {
        orderNumber,
        supplierInvoiceNumber: supplierInvoiceNumber ? String(supplierInvoiceNumber).trim() : null,
        supplierId,
        status: 'RECEIVED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'BANK_TRANSFER',
        date: new Date(),
        subtotal,
        totalAmount: subtotal,
        paidAmount: 0,
        notes: notes ? String(notes).trim() : 'Dispatched via Supplier Portal',
        receivedAt: new Date(),
        items: {
          create: poItemsData
        }
      },
      include: {
        items: {
          include: { product: true }
        }
      }
    });

    // Update warehouse stock & log stock movement
    for (const item of poItemsData) {
      await prisma.product.update({
        where: { id: item.productId },
        data: {
          currentStock: { increment: item.quantity },
          freeStock: { increment: item.freeQuantity },
          costPrice: item.costPrice > 0 ? item.costPrice : undefined
        }
      });

      await prisma.stockMovement.create({
        data: {
          productId: item.productId,
          type: 'INBOUND',
          quantity: item.quantity,
          isFreeIssue: false,
          referenceId: newPO.id,
          notes: `Supplier Portal Dispatch: ${orderNumber}`
        }
      });

      if (item.freeQuantity > 0) {
        await prisma.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'INBOUND',
            quantity: item.freeQuantity,
            isFreeIssue: true,
            referenceId: newPO.id,
            notes: `Supplier Portal Free Issue: ${orderNumber}`
          }
        });
      }
    }

    // Update supplier outstanding balance
    await prisma.supplier.update({
      where: { id: supplierId },
      data: {
        outstandingBalance: { increment: subtotal }
      }
    });

    return res.status(201).json(newPO);
  } catch (err: any) {
    console.error('[API Supplier Portal] Dispatch creation error:', err);
    return res.status(500).json({ error: err.message || 'Failed to dispatch stock' });
  }
});

// 3. List All Suppliers
app.get('/api/supplier-portal/suppliers', async (_req: Request, res: Response) => {
  try {
    const suppliers = await prisma.supplier.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: {
            products: true,
            purchaseOrders: true
          }
        }
      }
    });
    return res.json(suppliers);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Live Target & Achieved Progress for Mobile Sales Rep
app.get('/api/reps/my-targets', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId } = req.query;

    let targetUser: any = null;
    if (userId && typeof userId === 'string') {
      targetUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Fallback if userId not provided or not found: find active REP user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        where: { role: 'REP', status: 'ACTIVE' },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Final fallback to any user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        include: { lorry: { include: { route: true } } }
      });
    }

    const effectiveLorryId = (lorryId as string) || targetUser?.lorryId || null;

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);

    const orderWhereToday: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startOfDay }
    };

    const orderWhereMonth: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startOfMonth }
    };

    if (effectiveLorryId) {
      orderWhereToday.lorryId = effectiveLorryId;
      orderWhereMonth.lorryId = effectiveLorryId;
    }

    const todayAgg = await prisma.order.aggregate({
      _sum: { netTotal: true },
      _count: { id: true },
      where: orderWhereToday
    });
    const achievedToday = todayAgg._sum.netTotal || 0;
    const todayBillsCount = todayAgg._count.id || 0;

    const monthAgg = await prisma.order.aggregate({
      _sum: { netTotal: true },
      _count: { id: true },
      where: orderWhereMonth
    });
    const achievedMonth = monthAgg._sum.netTotal || 0;
    const monthBillsCount = monthAgg._count.id || 0;

    const dailyTarget = targetUser?.dailyTarget || 20000;
    const monthlyTarget = targetUser?.monthlyTarget || 500000;
    const targetNewClients = targetUser?.targetNewClients || 5;

    const dailyPercentage = dailyTarget > 0 ? Math.round((achievedToday / dailyTarget) * 100) : 0;
    const monthlyPercentage = monthlyTarget > 0 ? Math.round((achievedMonth / monthlyTarget) * 100) : 0;
    const dailyRemaining = Math.max(0, dailyTarget - achievedToday);
    const monthlyRemaining = Math.max(0, monthlyTarget - achievedMonth);

    return res.json({
      dailyTarget,
      monthlyTarget,
      targetNewClients,
      achievedToday,
      achievedMonth,
      todayBillsCount,
      monthBillsCount,
      dailyPercentage,
      monthlyPercentage,
      dailyRemaining,
      monthlyRemaining,
      repName: targetUser?.fullName || 'Sales Rep',
      lorryVehicle: targetUser?.lorry?.vehicleNumber || null,
      routeName: targetUser?.lorry?.route?.name || null
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// 0.1B SALES REP FIELD ATTENDANCE & AUTOMATIC PAYROLL
// ========================================================

// The rep's own staff record, found by their login. A rep with none yet gets one from the
// staff sync, so attendance and pay are never recorded against another person.
async function getOrLinkRepEmployee(userId?: string, _lorryId?: string) {
  if (!userId) throw new Error('Sign in as a rep to record attendance.');
  const existing = await prisma.employee.findFirst({ where: { userId } });
  if (existing) return existing;
  await syncFleetAndRepsToEmployees();
  const synced = await prisma.employee.findFirst({ where: { userId } });
  if (synced) return synced;
  throw new Error('No staff record was found for this rep. Ask the office to open Staff & Payroll once.');
}

/** The rep the attendance is for: a rep always records their own; the office may name one. */
function attendanceUserId(req: Request, given: unknown): string | undefined {
  if (req.authUser?.role === 'REP') return req.authUser.id;
  return (typeof given === 'string' && given) || req.authUser?.id;
}

// 1. GET Rep Attendance Status for Today
app.get('/api/rep/attendance/today', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId } = req.query;
    const employee = await getOrLinkRepEmployee(attendanceUserId(req, userId), lorryId as string);

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    const attendance = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        date: { gte: startOfDay, lte: endOfDay }
      }
    });

    const isCheckedIn = Boolean(attendance && attendance.checkInTime);
    const isCheckedOut = Boolean(attendance && attendance.checkOutTime);

    res.json({
      employee,
      attendance,
      isCheckedIn,
      checkInTime: attendance?.checkInTime || null,
      isCheckedOut,
      checkOutTime: attendance?.checkOutTime || null,
      dutyHours: attendance?.dutyHours || 0,
      otHours: attendance?.otHours || 0,
      status: attendance?.status || 'ABSENT'
    });
  } catch (err: any) {
    console.error('Error fetching today rep attendance:', err);
    res.status(500).json({ error: err.message || 'Failed to fetch attendance status' });
  }
});

// 2. POST Rep Check-In (Morning Route Departure): marks the day PRESENT in HR automatically.
app.post('/api/rep/attendance/check-in', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId, latitude, longitude, notes } = req.body;
    const employee = await getOrLinkRepEmployee(attendanceUserId(req, userId), lorryId);

    const now = new Date();
    const day = startOfDay(now);
    const checkInTime = clockTime(now);
    const lat = typeof latitude === 'number' ? latitude : null;
    const lng = typeof longitude === 'number' ? longitude : null;

    const existing = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId: employee.id, date: day } }
    });
    if (existing?.checkInTime) {
      return res.json({
        success: true,
        message: `Already checked in at ${existing.checkInTime}.`,
        attendance: existing,
        employee
      });
    }

    // Upsert on (employee, day): two taps at once cannot make two records. A day marked as
    // leave becomes a working day once the rep checks in.
    const attendance = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: employee.id, date: day } },
      update: {
        status: 'PRESENT',
        checkInTime,
        checkInLatitude: lat,
        checkInLongitude: lng,
        notes: notes ? String(notes).trim() : 'Checked in from the rep app'
      },
      create: {
        employeeId: employee.id,
        date: day,
        status: 'PRESENT',
        checkInTime,
        checkInLatitude: lat,
        checkInLongitude: lng,
        notes: notes ? String(notes).trim() : 'Checked in from the rep app'
      }
    });

    res.json({
      success: true,
      message: `Checked in at ${checkInTime}. You are marked present for today.`,
      attendance,
      employee
    });
  } catch (err: any) {
    console.error('Error during rep check-in:', err);
    res.status(400).json({ error: err.message || 'Failed to check in' });
  }
});

// 3. POST Rep Check-Out (Evening Shift End): records duty and overtime hours for payroll.
app.post('/api/rep/attendance/check-out', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId, latitude, longitude, notes } = req.body;
    const employee = await getOrLinkRepEmployee(attendanceUserId(req, userId), lorryId);

    const now = new Date();
    const day = startOfDay(now);
    const checkOutTime = clockTime(now);

    const attendance0 = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId: employee.id, date: day } }
    });
    if (!attendance0?.checkInTime) {
      return res.status(400).json({ error: 'You have not checked in today. Check in first.' });
    }

    const { dutyHours, otHours } = dutyAndOvertime(attendance0.checkInTime, checkOutTime);
    const attendance = await prisma.attendance.update({
      where: { id: attendance0.id },
      data: {
        checkOutTime,
        checkOutLatitude: typeof latitude === 'number' ? latitude : null,
        checkOutLongitude: typeof longitude === 'number' ? longitude : null,
        dutyHours,
        otHours,
        notes: notes ? `${attendance0.notes ? `${attendance0.notes} | ` : ''}${notes}` : attendance0.notes
      }
    });

    res.json({
      success: true,
      message: `Checked out at ${checkOutTime}. (${dutyHours} hrs worked • ${otHours} hrs OT).`,
      attendance,
      dutyHours,
      otHours,
      employee
    });
  } catch (err: any) {
    console.error('Error during rep check-out:', err);
    res.status(400).json({ error: err.message || 'Failed to check out' });
  }
});

// 4. GET Live Salary Slip & Payroll Preview for Rep
app.get('/api/rep/salary-slip/current', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId, month: qMonth, year: qYear } = req.query;
    const employee = await getOrLinkRepEmployee(attendanceUserId(req, userId), lorryId as string);

    const now = new Date();
    const month = qMonth ? parseInt(qMonth as string, 10) : (now.getMonth() + 1);
    const year = qYear ? parseInt(qYear as string, 10) : now.getFullYear();

    const startOfMonth = new Date(year, month - 1, 1, 0, 0, 0, 0);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Attendance aggregation
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId: employee.id,
        date: { gte: startOfMonth, lte: endOfMonth }
      },
      orderBy: { date: 'asc' }
    });

    const presentDays = attendances.filter(a => a.status === 'PRESENT').length;
    const halfDays = attendances.filter(a => a.status === 'HALF_DAY').length;
    const workedDays = presentDays + (halfDays * 0.5);
    // No check-in on a working day counts as absent.
    const absentDays = attendances.filter(a => a.status === 'ABSENT').length
      + missedCheckInDays(attendances, startOfMonth, endOfMonth, employee.joinDate);
    const leaveDays = attendances.filter(a => a.status === 'LEAVE').length;
    const totalDutyHours = attendances.reduce((acc, a) => acc + (a.dutyHours || 0), 0);
    const totalOtHours = attendances.reduce((acc, a) => acc + (a.otHours || 0), 0);

    // 2. Base salary & OT
    let basicSalary = employee.basicSalary || 45000;
    if (employee.employmentType === 'DAILY_WAGE' && employee.dailyRate > 0) {
      basicSalary = employee.dailyRate * workedDays;
    }
    const otRate = employee.otHourlyRate || 350;
    const otAmount = Math.round(totalOtHours * otRate);
    const allowances = employee.allowances || 0;

    // 3. Sales Commission calculation
    const effectiveLorryId = employee.lorryId || (lorryId as string) || null;
    let monthlySalesTotal = 0;
    let salesCommission = 0;
    const commissionRate = employee.commissionRate || 1.5;

    if (effectiveLorryId) {
      const deliveredOrders = await prisma.order.findMany({
        where: {
          lorryId: effectiveLorryId,
          status: { not: 'CANCELLED' },
          createdAt: { gte: startOfMonth, lte: endOfMonth }
        },
        select: { netTotal: true }
      });
      monthlySalesTotal = deliveredOrders.reduce((acc, o) => acc + o.netTotal, 0);
      salesCommission = Math.round((monthlySalesTotal * commissionRate) / 100);
    }

    // Paid only when the office adds it on the payroll screen (earned incentives are shown there).
    const performanceBonus = 0;
    const grossEarnings = basicSalary + otAmount + allowances + salesCommission + performanceBonus;

    // 4. Advances deduction
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId: employee.id,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc, a) => acc + a.amount, 0);

    // 5. EPF/ETF statutory deduction
    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.03) : 0;

    const otherDeductions = 0;
    const totalDeductions = advancesDeducted + epfDeduction + otherDeductions;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    // Check if formal payslip already generated
    const existingPayroll = await prisma.payroll.findFirst({
      where: { employeeId: employee.id, month, year }
    });

    res.json({
      employee,
      period: { month, year },
      attendanceMetrics: {
        workedDays,
        presentDays,
        halfDays,
        absentDays,
        leaveDays,
        totalDutyHours,
        totalOtHours,
        records: attendances
      },
      earnings: {
        basicSalary,
        otAmount,
        otRate,
        allowances,
        monthlySalesTotal,
        commissionRate,
        salesCommission,
        performanceBonus,
        grossEarnings
      },
      deductions: {
        advancesDeducted,
        pendingAdvances,
        epfDeduction,
        employerEpf,
        employerEtf,
        otherDeductions,
        totalDeductions
      },
      netPayable,
      isFinalized: Boolean(existingPayroll),
      payrollRecord: existingPayroll
    });
  } catch (err: any) {
    console.error('Error generating rep salary slip:', err);
    res.status(500).json({ error: err.message || 'Failed to generate salary slip' });
  }
});

// ========================================================
// 0.2 BACKUP & DATA MIGRATION ENGINE (CLOUD -> OFFLINE DESKTOP)
// ========================================================

// 1. Export complete system snapshot as JSON
app.get('/api/backup/export', async (_req: Request, res: Response) => {
  try {
    void auditEvent('BACKUP_DOWNLOADED', { label: 'Full backup (all branches)' });
    const settings = getSettings();
    const [
      users,
      suppliers,
      products,
      routes,
      lorries,
      lorryStocks,
      customers,
      loadings,
      orders,
      customerPayments,
      billPaymentAllocations,
      expenses,
      recipes,
      productionRuns,
      employees,
      attendances,
      salaryAdvances,
      payrolls
    ] = await Promise.all([
      prisma.user.findMany(),
      prisma.supplier.findMany(),
      prisma.product.findMany(),
      prisma.route.findMany(),
      prisma.lorry.findMany(),
      prisma.lorryStock.findMany(),
      prisma.customer.findMany(),
      prisma.lorryLoading.findMany({ include: { items: true } }),
      prisma.order.findMany({ include: { items: true, returns: true } }),
      prisma.customerPayment.findMany(),
      prisma.billPaymentAllocation.findMany(),
      prisma.expense.findMany(),
      prisma.recipe.findMany({ include: { items: true } }),
      prisma.productionRun.findMany({ include: { items: true } }),
      prisma.employee.findMany(),
      prisma.attendance.findMany(),
      prisma.salaryAdvance.findMany(),
      prisma.payroll.findMany()
    ]);

    const backupPayload = {
      version: '1.0.0',
      system: 'Wasthra Ceylon Distribution System',
      exportedAt: new Date().toISOString(),
      counts: {
        users: users.length,
        suppliers: suppliers.length,
        products: products.length,
        routes: routes.length,
        lorries: lorries.length,
        customers: customers.length,
        loadings: loadings.length,
        orders: orders.length,
        payments: customerPayments.length,
        allocations: billPaymentAllocations.length,
        expenses: expenses.length,
        recipes: recipes.length,
        productionRuns: productionRuns.length,
        employees: employees.length,
        attendances: attendances.length,
        salaryAdvances: salaryAdvances.length,
        payrolls: payrolls.length
      },
      data: {
        settings,
        users,
        suppliers,
        products,
        routes,
        lorries,
        lorryStocks,
        customers,
        loadings,
        orders,
        customerPayments,
        billPaymentAllocations,
        expenses,
        recipes,
        productionRuns,
        employees,
        attendances,
        salaryAdvances,
        payrolls
      }
    };

    const filename = `distributor_backup_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/json');
    // Sent without the password-stripping replacer so a restore keeps users' (hashed) passwords.
    return res.send(JSON.stringify(backupPayload));
  } catch (err: any) {
    console.error('[Backup Export Error]', err);
    return res.status(500).json({ error: 'Failed to generate backup: ' + err.message });
  }
});

// 2. Ingest and restore JSON snapshot into local database
app.post('/api/backup/import', async (req: Request, res: Response) => {
  try {
    const backup = req.body;
    void auditEvent('BACKUP_RESTORE_STARTED', { label: 'Full backup', changes: { exportedAt: backup?.exportedAt ?? null, scope: backup?.scope ?? 'FULL' } });
    if (backup?.scope === BRANCH_BACKUP_SCOPE) {
      // A branch's own download: a record of one branch, not a whole-system backup.
      return res.status(400).json({ error: 'This is a branch backup (one branch\'s records). It cannot be restored as a full system backup.' });
    }
    const data = backup.data || backup;
    if (!data) {
      return res.status(400).json({ error: 'Invalid backup format: missing "data" node.' });
    }

    const {
      settings,
      users = [],
      suppliers = [],
      products = [],
      routes = [],
      lorries = [],
      lorryStocks = [],
      customers = [],
      loadings = [],
      orders = [],
      customerPayments = [],
      billPaymentAllocations = [],
      expenses = [],
      recipes = [],
      productionRuns = [],
      employees = [],
      attendances = [],
      salaryAdvances = [],
      payrolls = []
    } = data;

    // 1. Settings
    if (settings && typeof settings === 'object') {
      // Keep values the backup does not have (such as the current PIN), and hash a plain-text
      // PIN from an older backup.
      const restored: Record<string, any> = { ...getSettings(), ...settings };
      if (typeof settings.adminCreditPasscode === 'string' && !settings.adminCreditPasscodeHash) {
        delete restored.adminCreditPasscodeHash;
      }
      await saveSettings(migrateLegacyPin(restored));
    }

    // 2. Routes (first, before lorries & customers)
    for (const r of routes) {
      await prisma.route.upsert({
        where: { id: r.id },
        update: { code: r.code, name: r.name, description: r.description },
        create: { id: r.id, code: r.code, name: r.name, description: r.description }
      });
    }

    // 3. Lorries
    for (const l of lorries) {
      await prisma.lorry.upsert({
        where: { id: l.id },
        update: {
          vehicleNumber: l.vehicleNumber,
          driverName: l.driverName,
          driverPhone: l.driverPhone,
          routeId: l.routeId || null,
          status: l.status || 'ACTIVE'
        },
        create: {
          id: l.id,
          vehicleNumber: l.vehicleNumber,
          driverName: l.driverName,
          driverPhone: l.driverPhone,
          routeId: l.routeId || null,
          status: l.status || 'ACTIVE'
        }
      });
    }

    // 4. Users
    for (const u of users) {
      // Older backups hold plain-text passwords; store them hashed. A user with no password in the
      // backup keeps their current one, or (if new) gets an unusable random one until an admin resets it.
      const importedPassword = typeof u.password === 'string' && u.password ? ensureHashedPassword(u.password) : undefined;
      await prisma.user.upsert({
        where: { username: u.username },
        update: {
          password: importedPassword,
          fullName: u.fullName,
          role: u.role || 'REP',
          phone: u.phone || null,
          lorryId: u.lorryId || null,
          status: u.status || 'ACTIVE',
          monthlyTarget: Number(u.monthlyTarget) || 0,
          dailyTarget: Number(u.dailyTarget) || 0,
          targetNewClients: Number(u.targetNewClients) || 0
        },
        create: {
          id: u.id,
          username: u.username,
          password: importedPassword || hashPassword(crypto.randomUUID()),
          fullName: u.fullName,
          role: u.role || 'REP',
          phone: u.phone || null,
          lorryId: u.lorryId || null,
          status: u.status || 'ACTIVE',
          monthlyTarget: Number(u.monthlyTarget) || 0,
          dailyTarget: Number(u.dailyTarget) || 0,
          targetNewClients: Number(u.targetNewClients) || 0
        }
      });
    }

    // 5. Suppliers
    for (const s of suppliers) {
      await prisma.supplier.upsert({
        where: { id: s.id },
        update: {
          code: s.code,
          name: s.name,
          contactPerson: s.contactPerson || null,
          phone: s.phone,
          email: s.email || null,
          address: s.address || null,
          city: s.city || 'Colombo',
          paymentTerms: s.paymentTerms || 'NET 30',
          outstandingBalance: s.outstandingBalance || 0
        },
        create: {
          id: s.id,
          code: s.code,
          name: s.name,
          contactPerson: s.contactPerson || null,
          phone: s.phone,
          email: s.email || null,
          address: s.address || null,
          city: s.city || 'Colombo',
          paymentTerms: s.paymentTerms || 'NET 30',
          outstandingBalance: s.outstandingBalance || 0
        }
      });
    }

    // 6. Products
    for (const p of products) {
      await prisma.product.upsert({
        where: { id: p.id },
        update: {
          sku: p.sku,
          name: p.name,
          category: p.category,
          unit: p.unit,
          unitPrice: p.unitPrice,
          costPrice: p.costPrice,
          currentStock: p.currentStock,
          minStockAlert: p.minStockAlert,
          freeRatioBuy: p.freeRatioBuy || 0,
          freeRatioGet: p.freeRatioGet || 0,
          isRawMaterial: p.isRawMaterial || false,
          supplierId: p.supplierId || null
        },
        create: {
          id: p.id,
          sku: p.sku,
          name: p.name,
          category: p.category,
          unit: p.unit,
          unitPrice: p.unitPrice,
          costPrice: p.costPrice,
          currentStock: p.currentStock,
          minStockAlert: p.minStockAlert,
          freeRatioBuy: p.freeRatioBuy || 0,
          freeRatioGet: p.freeRatioGet || 0,
          isRawMaterial: p.isRawMaterial || false,
          supplierId: p.supplierId || null
        }
      });
    }

    // 7. Lorry Stocks
    for (const ls of lorryStocks) {
      await prisma.lorryStock.upsert({
        where: {
          lorryId_productId: {
            lorryId: ls.lorryId,
            productId: ls.productId
          }
        },
        update: { quantity: ls.quantity },
        create: {
          id: ls.id,
          lorryId: ls.lorryId,
          productId: ls.productId,
          quantity: ls.quantity
        }
      });
    }

    // 8. Customers
    for (const c of customers) {
      await prisma.customer.upsert({
        where: { id: c.id },
        update: {
          code: c.code,
          name: c.name,
          companyName: c.companyName || null,
          phone: c.phone,
          deliveryAddress: c.deliveryAddress,
          city: c.city || 'Local',
          routeId: c.routeId || null,
          pricingTier: c.pricingTier || 'STANDARD',
          creditLimit: c.creditLimit || 50000,
          discountPercentage: c.discountPercentage || 0,
          outstandingBalance: c.outstandingBalance || 0,
          maxCreditInvoices: c.maxCreditInvoices || 1
        },
        create: {
          id: c.id,
          code: c.code,
          name: c.name,
          companyName: c.companyName || null,
          phone: c.phone,
          deliveryAddress: c.deliveryAddress,
          city: c.city || 'Local',
          routeId: c.routeId || null,
          pricingTier: c.pricingTier || 'STANDARD',
          creditLimit: c.creditLimit || 50000,
          discountPercentage: c.discountPercentage || 0,
          outstandingBalance: c.outstandingBalance || 0,
          maxCreditInvoices: c.maxCreditInvoices || 1
        }
      });
    }

    // 9. Loadings and Loading Items
    for (const ld of loadings) {
      await prisma.lorryLoading.upsert({
        where: { id: ld.id },
        update: {
          loadingNumber: ld.loadingNumber,
          lorryId: ld.lorryId,
          routeId: ld.routeId || null,
          date: new Date(ld.date),
          status: ld.status || 'LOADED',
          notes: ld.notes || null,
          totalLoadedItems: ld.totalLoadedItems || 0,
          totalSoldItems: ld.totalSoldItems || 0,
          totalFreeItems: ld.totalFreeItems || 0,
          totalReturnedItems: ld.totalReturnedItems || 0,
          totalSalesAmount: ld.totalSalesAmount || 0,
          cashCollected: ld.cashCollected || 0
        },
        create: {
          id: ld.id,
          loadingNumber: ld.loadingNumber,
          lorryId: ld.lorryId,
          routeId: ld.routeId || null,
          date: new Date(ld.date),
          status: ld.status || 'LOADED',
          notes: ld.notes || null,
          totalLoadedItems: ld.totalLoadedItems || 0,
          totalSoldItems: ld.totalSoldItems || 0,
          totalFreeItems: ld.totalFreeItems || 0,
          totalReturnedItems: ld.totalReturnedItems || 0,
          totalSalesAmount: ld.totalSalesAmount || 0,
          cashCollected: ld.cashCollected || 0
        }
      });

      if (Array.isArray(ld.items)) {
        for (const item of ld.items) {
          await prisma.lorryLoadingItem.upsert({
            where: { id: item.id },
            update: {
              loadingId: ld.id,
              productId: item.productId,
              loadedQty: item.loadedQty || 0,
              soldQty: item.soldQty || 0,
              freeQty: item.freeQty || 0,
              returnedQty: item.returnedQty || 0,
              discrepancyQty: item.discrepancyQty || 0
            },
            create: {
              id: item.id,
              loadingId: ld.id,
              productId: item.productId,
              loadedQty: item.loadedQty || 0,
              soldQty: item.soldQty || 0,
              freeQty: item.freeQty || 0,
              returnedQty: item.returnedQty || 0,
              discrepancyQty: item.discrepancyQty || 0
            }
          });
        }
      }
    }

    // 10. Orders & Order Items
    for (const ord of orders) {
      await prisma.order.upsert({
        where: { id: ord.id },
        update: {
          orderNumber: ord.orderNumber,
          paperBillNumber: ord.paperBillNumber || null,
          customerId: ord.customerId,
          lorryId: ord.lorryId || null,
          routeId: ord.routeId || null,
          subtotal: ord.subtotal || 0,
          discountAmount: ord.discountAmount || 0,
          taxAmount: ord.taxAmount || 0,
          netTotal: ord.netTotal || 0,
          cashReceived: ord.cashReceived || 0,
          paidAmount: ord.paidAmount || 0,
          balanceAmount: ord.balanceAmount || 0,
          paymentMethod: ord.paymentMethod || 'CASH',
          paymentStatus: ord.paymentStatus || 'PAID',
          status: ord.status || 'COMPLETED',
          notes: ord.notes || null,
          createdAt: new Date(ord.createdAt)
        },
        create: {
          id: ord.id,
          orderNumber: ord.orderNumber,
          paperBillNumber: ord.paperBillNumber || null,
          customerId: ord.customerId,
          lorryId: ord.lorryId || null,
          routeId: ord.routeId || null,
          subtotal: ord.subtotal || 0,
          discountAmount: ord.discountAmount || 0,
          taxAmount: ord.taxAmount || 0,
          netTotal: ord.netTotal || 0,
          cashReceived: ord.cashReceived || 0,
          paidAmount: ord.paidAmount || 0,
          balanceAmount: ord.balanceAmount || 0,
          paymentMethod: ord.paymentMethod || 'CASH',
          paymentStatus: ord.paymentStatus || 'PAID',
          status: ord.status || 'COMPLETED',
          notes: ord.notes || null,
          createdAt: new Date(ord.createdAt)
        }
      });

      if (Array.isArray(ord.items)) {
        for (const it of ord.items) {
          await prisma.orderItem.upsert({
            where: { id: it.id },
            update: {
              orderId: ord.id,
              productId: it.productId,
              unitPrice: it.unitPrice || 0,
              quantity: it.quantity || 1,
              freeQuantity: it.freeQuantity || 0,
              lineTotal: it.lineTotal || 0
            },
            create: {
              id: it.id,
              orderId: ord.id,
              productId: it.productId,
              unitPrice: it.unitPrice || 0,
              quantity: it.quantity || 1,
              freeQuantity: it.freeQuantity || 0,
              lineTotal: it.lineTotal || 0
            }
          });
        }
      }

      if (Array.isArray(ord.returns)) {
        for (const ret of ord.returns) {
          await prisma.orderReturn.upsert({
            where: { id: ret.id },
            update: {
              orderId: ord.id,
              productId: ret.productId,
              quantity: ret.quantity || 0,
              unitPrice: ret.unitPrice || 0,
              total: ret.total || 0,
              returnType: ret.returnType || 'DAMAGE',
              reason: ret.reason || null
            },
            create: {
              id: ret.id,
              orderId: ord.id,
              productId: ret.productId,
              quantity: ret.quantity || 0,
              unitPrice: ret.unitPrice || 0,
              total: ret.total || 0,
              returnType: ret.returnType || 'DAMAGE',
              reason: ret.reason || null
            }
          });
        }
      }
    }

    // 11. Customer Payments
    for (const cp of customerPayments) {
      await prisma.customerPayment.upsert({
        where: { id: cp.id },
        update: {
          receiptNumber: cp.receiptNumber,
          customerId: cp.customerId,
          lorryId: cp.lorryId || null,
          amount: cp.amount,
          paymentMethod: cp.paymentMethod || 'CASH',
          chequeNumber: cp.chequeNumber || null,
          bankName: cp.bankName || null,
          reference: cp.reference || null,
          notes: cp.notes || null,
          collectedBy: cp.collectedBy || null,
          createdAt: new Date(cp.createdAt)
        },
        create: {
          id: cp.id,
          receiptNumber: cp.receiptNumber,
          customerId: cp.customerId,
          lorryId: cp.lorryId || null,
          amount: cp.amount,
          paymentMethod: cp.paymentMethod || 'CASH',
          chequeNumber: cp.chequeNumber || null,
          bankName: cp.bankName || null,
          reference: cp.reference || null,
          notes: cp.notes || null,
          collectedBy: cp.collectedBy || null,
          createdAt: new Date(cp.createdAt)
        }
      });
    }

    // 11.1 Bill Payment Allocations
    for (const bpa of billPaymentAllocations) {
      await prisma.billPaymentAllocation.upsert({
        where: { id: bpa.id },
        update: {
          paymentId: bpa.paymentId,
          orderId: bpa.orderId,
          amount: bpa.amount
        },
        create: {
          id: bpa.id,
          paymentId: bpa.paymentId,
          orderId: bpa.orderId,
          amount: bpa.amount
        }
      });
    }

    // 12. Expenses
    for (const exp of expenses) {
      await prisma.expense.upsert({
        where: { id: exp.id },
        update: {
          expenseNumber: exp.expenseNumber,
          category: exp.category,
          title: exp.title,
          amount: exp.amount,
          paymentMethod: exp.paymentMethod || 'CASH',
          referenceNumber: exp.referenceNumber || null,
          paidTo: exp.paidTo || null,
          notes: exp.notes || null,
          lorryId: exp.lorryId || null,
          date: new Date(exp.date),
          createdAt: new Date(exp.createdAt)
        },
        create: {
          id: exp.id,
          expenseNumber: exp.expenseNumber,
          category: exp.category,
          title: exp.title,
          amount: exp.amount,
          paymentMethod: exp.paymentMethod || 'CASH',
          referenceNumber: exp.referenceNumber || null,
          paidTo: exp.paidTo || null,
          notes: exp.notes || null,
          lorryId: exp.lorryId || null,
          date: new Date(exp.date),
          createdAt: new Date(exp.createdAt)
        }
      });
    }



    // 13. Recipes & Recipe Items
    for (const r of recipes) {
      await prisma.recipe.upsert({
        where: { id: r.id },
        update: {
          code: r.code,
          name: r.name,
          productId: r.productId,
          outputYield: r.outputYield || 1,
          estimatedOverheadCost: r.estimatedOverheadCost || 0,
          notes: r.notes || null
        },
        create: {
          id: r.id,
          code: r.code,
          name: r.name,
          productId: r.productId,
          outputYield: r.outputYield || 1,
          estimatedOverheadCost: r.estimatedOverheadCost || 0,
          notes: r.notes || null
        }
      });

      if (Array.isArray(r.items)) {
        for (const item of r.items) {
          await prisma.recipeItem.upsert({
            where: { id: item.id },
            update: {
              recipeId: r.id,
              componentProductId: item.componentProductId,
              quantity: item.quantity,
              notes: item.notes || null
            },
            create: {
              id: item.id,
              recipeId: r.id,
              componentProductId: item.componentProductId,
              quantity: item.quantity,
              notes: item.notes || null
            }
          });
        }
      }
    }

    // 14. Production Runs & Items
    for (const pr of productionRuns) {
      await prisma.productionRun.upsert({
        where: { id: pr.id },
        update: {
          batchNumber: pr.batchNumber,
          recipeId: pr.recipeId,
          targetQuantity: pr.targetQuantity,
          actualQuantity: pr.actualQuantity || 0,
          status: pr.status || 'COMPLETED',
          totalRawMaterialCost: pr.totalRawMaterialCost || 0,
          overheadCost: pr.overheadCost || 0,
          totalProductionCost: pr.totalProductionCost || 0,
          unitCost: pr.unitCost || 0,
          producedBy: pr.producedBy || null,
          notes: pr.notes || null,
          startDate: new Date(pr.startDate),
          completedAt: pr.completedAt ? new Date(pr.completedAt) : null
        },
        create: {
          id: pr.id,
          batchNumber: pr.batchNumber,
          recipeId: pr.recipeId,
          targetQuantity: pr.targetQuantity,
          actualQuantity: pr.actualQuantity || 0,
          status: pr.status || 'COMPLETED',
          totalRawMaterialCost: pr.totalRawMaterialCost || 0,
          overheadCost: pr.overheadCost || 0,
          totalProductionCost: pr.totalProductionCost || 0,
          unitCost: pr.unitCost || 0,
          producedBy: pr.producedBy || null,
          notes: pr.notes || null,
          startDate: new Date(pr.startDate),
          completedAt: pr.completedAt ? new Date(pr.completedAt) : null
        }
      });

      if (Array.isArray(pr.items)) {
        for (const it of pr.items) {
          await prisma.productionRunItem.upsert({
            where: { id: it.id },
            update: {
              productionRunId: pr.id,
              productId: it.productId,
              plannedQuantity: it.plannedQuantity,
              actualQuantity: it.actualQuantity,
              unitCost: it.unitCost,
              lineCost: it.lineCost
            },
            create: {
              id: it.id,
              productionRunId: pr.id,
              productId: it.productId,
              plannedQuantity: it.plannedQuantity,
              actualQuantity: it.actualQuantity,
              unitCost: it.unitCost,
              lineCost: it.lineCost
            }
          });
        }
      }
    }

    // 15. Employees
    for (const emp of employees) {
      await prisma.employee.upsert({
        where: { id: emp.id },
        update: {
          employeeNumber: emp.employeeNumber,
          fullName: emp.fullName,
          callingName: emp.callingName || null,
          nicNumber: emp.nicNumber || null,
          phone: emp.phone,
          address: emp.address || null,
          designation: emp.designation,
          department: emp.department || 'SALES_FLEET',
          employmentType: emp.employmentType || 'FULL_TIME',
          joinDate: new Date(emp.joinDate || Date.now()),
          status: emp.status || 'ACTIVE',
          basicSalary: emp.basicSalary || 0,
          dailyRate: emp.dailyRate || 0,
          otHourlyRate: emp.otHourlyRate || 0,
          allowances: emp.allowances || 0,
          commissionRate: emp.commissionRate || 0,
          bankName: emp.bankName || null,
          branchName: emp.branchName || null,
          accountNumber: emp.accountNumber || null,
          epfNumber: emp.epfNumber || null,
          userId: emp.userId || null,
          lorryId: emp.lorryId || null,
          notes: emp.notes || null
        },
        create: {
          id: emp.id,
          employeeNumber: emp.employeeNumber,
          fullName: emp.fullName,
          callingName: emp.callingName || null,
          nicNumber: emp.nicNumber || null,
          phone: emp.phone,
          address: emp.address || null,
          designation: emp.designation,
          department: emp.department || 'SALES_FLEET',
          employmentType: emp.employmentType || 'FULL_TIME',
          joinDate: new Date(emp.joinDate || Date.now()),
          status: emp.status || 'ACTIVE',
          basicSalary: emp.basicSalary || 0,
          dailyRate: emp.dailyRate || 0,
          otHourlyRate: emp.otHourlyRate || 0,
          allowances: emp.allowances || 0,
          commissionRate: emp.commissionRate || 0,
          bankName: emp.bankName || null,
          branchName: emp.branchName || null,
          accountNumber: emp.accountNumber || null,
          epfNumber: emp.epfNumber || null,
          userId: emp.userId || null,
          lorryId: emp.lorryId || null,
          notes: emp.notes || null
        }
      });
    }

    // 16. Attendances
    for (const att of attendances) {
      await prisma.attendance.upsert({
        where: { id: att.id },
        update: {
          employeeId: att.employeeId,
          date: new Date(att.date),
          status: att.status || 'PRESENT',
          checkInTime: att.checkInTime || null,
          checkOutTime: att.checkOutTime || null,
          otHours: att.otHours || 0,
          notes: att.notes || null
        },
        create: {
          id: att.id,
          employeeId: att.employeeId,
          date: new Date(att.date),
          status: att.status || 'PRESENT',
          checkInTime: att.checkInTime || null,
          checkOutTime: att.checkOutTime || null,
          otHours: att.otHours || 0,
          notes: att.notes || null
        }
      });
    }

    // 17. Salary Advances
    for (const adv of salaryAdvances) {
      await prisma.salaryAdvance.upsert({
        where: { id: adv.id },
        update: {
          advanceNumber: adv.advanceNumber,
          employeeId: adv.employeeId,
          amount: adv.amount,
          date: new Date(adv.date),
          reason: adv.reason || null,
          paymentMethod: adv.paymentMethod || 'CASH',
          status: adv.status || 'PENDING',
          payrollId: adv.payrollId || null,
          notes: adv.notes || null
        },
        create: {
          id: adv.id,
          advanceNumber: adv.advanceNumber,
          employeeId: adv.employeeId,
          amount: adv.amount,
          date: new Date(adv.date),
          reason: adv.reason || null,
          paymentMethod: adv.paymentMethod || 'CASH',
          status: adv.status || 'PENDING',
          payrollId: adv.payrollId || null,
          notes: adv.notes || null
        }
      });
    }

    // 18. Payrolls
    for (const pay of payrolls) {
      await prisma.payroll.upsert({
        where: { id: pay.id },
        update: {
          payslipNumber: pay.payslipNumber,
          employeeId: pay.employeeId,
          month: pay.month,
          year: pay.year,
          workedDays: pay.workedDays || 0,
          absentDays: pay.absentDays || 0,
          leaveDays: pay.leaveDays || 0,
          otHours: pay.otHours || 0,
          basicSalary: pay.basicSalary || 0,
          otAmount: pay.otAmount || 0,
          allowances: pay.allowances || 0,
          salesCommission: pay.salesCommission || 0,
          performanceBonus: pay.performanceBonus || 0,
          grossEarnings: pay.grossEarnings || 0,
          advancesDeducted: pay.advancesDeducted || 0,
          epfDeduction: pay.epfDeduction || 0,
          employerEpf: pay.employerEpf || 0,
          employerEtf: pay.employerEtf || 0,
          otherDeductions: pay.otherDeductions || 0,
          totalDeductions: pay.totalDeductions || 0,
          netPayable: pay.netPayable || 0,
          paymentStatus: pay.paymentStatus || 'PAID',
          paymentMethod: pay.paymentMethod || 'CASH',
          paidAt: pay.paidAt ? new Date(pay.paidAt) : null,
          expenseId: pay.expenseId || null,
          notes: pay.notes || null
        },
        create: {
          id: pay.id,
          payslipNumber: pay.payslipNumber,
          employeeId: pay.employeeId,
          month: pay.month,
          year: pay.year,
          workedDays: pay.workedDays || 0,
          absentDays: pay.absentDays || 0,
          leaveDays: pay.leaveDays || 0,
          otHours: pay.otHours || 0,
          basicSalary: pay.basicSalary || 0,
          otAmount: pay.otAmount || 0,
          allowances: pay.allowances || 0,
          salesCommission: pay.salesCommission || 0,
          performanceBonus: pay.performanceBonus || 0,
          grossEarnings: pay.grossEarnings || 0,
          advancesDeducted: pay.advancesDeducted || 0,
          epfDeduction: pay.epfDeduction || 0,
          employerEpf: pay.employerEpf || 0,
          employerEtf: pay.employerEtf || 0,
          otherDeductions: pay.otherDeductions || 0,
          totalDeductions: pay.totalDeductions || 0,
          netPayable: pay.netPayable || 0,
          paymentStatus: pay.paymentStatus || 'PAID',
          paymentMethod: pay.paymentMethod || 'CASH',
          paidAt: pay.paidAt ? new Date(pay.paidAt) : null,
          expenseId: pay.expenseId || null,
          notes: pay.notes || null
        }
      });
    }

    return res.json({
      success: true,
      message: 'Cloud backup successfully restored into database!',
      importedCounts: {
        users: users.length,
        suppliers: suppliers.length,
        products: products.length,
        routes: routes.length,
        lorries: lorries.length,
        customers: customers.length,
        loadings: loadings.length,
        orders: orders.length,
        payments: customerPayments.length,
        expenses: expenses.length,
        recipes: recipes.length,
        productionRuns: productionRuns.length,
        employees: employees.length,
        attendances: attendances.length,
        salaryAdvances: salaryAdvances.length,
        payrolls: payrolls.length
      }
    });
  } catch (err: any) {
    console.error('[Backup Import Error]', err);
    return res.status(500).json({ error: 'Failed to restore backup: ' + err.message });
  }
});

// Selective data wipe: see ./dataWipe.ts (registered with the other route modules).

// ========================================================
// 1. INVENTORY & WAREHOUSE MANAGEMENT
// ========================================================

// List all products
app.get('/api/products', async (req: Request, res: Response) => {
  try {
    const { lowStock, search, isRawMaterial } = req.query;
    const where: any = {};

    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { sku: { contains: search } },
        { barcode: { contains: search } } as any,
        { category: { contains: search } }
      ];
    }

    if (isRawMaterial !== undefined && isRawMaterial !== 'ALL') {
      where.isRawMaterial = isRawMaterial === 'true';
    }

    // Stock figures are the caller's own warehouse: a distributor's branch stock, or the
    // head-office warehouse for head office. Lorry stock shows only the caller's lorries.
    const scopeId = currentDistributorId();
    const products = await prisma.product.findMany({
      where,
      include: {
        supplier: true,
        lorryStocks: {
          where: scopeId ? { lorry: { distributorId: scopeId } } : undefined,
          include: { lorry: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    const shown = await withBranchStock(prisma, products);

    if (lowStock === 'true') {
      return res.json(shown.filter(p => p.currentStock <= p.minStockAlert));
    }

    res.json(shown);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 1.1 CAMERA BARCODE & QR CODE SCAN LOOKUP
// --------------------------------------------------------
app.get('/api/products/scan/:code', async (req: Request, res: Response) => {
  try {
    const rawCode = decodeURIComponent(req.params.code).trim();
    const { lorryId } = req.query;

    if (!rawCode) {
      return res.status(400).json({ error: 'Barcode or SKU code is required.' });
    }

    const scanScope = currentDistributorId();
    const scanLorryFilter: any = {
      ...(lorryId ? { lorryId: lorryId as string } : {}),
      ...(scanScope ? { lorry: { distributorId: scanScope } } : {})
    };

    // Exact lookup by barcode, sku, or id
    let product: any = await (prisma.product as any).findFirst({
      where: {
        OR: [
          { sku: rawCode },
          { barcode: rawCode },
          { id: rawCode },
          { sku: { equals: rawCode.toUpperCase() } }
        ]
      },
      include: { supplier: true, lorryStocks: { where: scanLorryFilter } }
    });

    // Fallback: case-insensitive partial match
    if (!product) {
      product = await (prisma.product as any).findFirst({
        where: {
          OR: [
            { sku: { contains: rawCode } },
            { barcode: { contains: rawCode } }
          ]
        },
        include: { supplier: true, lorryStocks: { where: scanLorryFilter } }
      });
    }

    if (!product) {
      return res.status(404).json({
        found: false,
        code: rawCode,
        message: `No product found matching barcode or SKU "${rawCode}".`
      });
    }

    let lorryStock = 0;
    let lorryFreeStock = 0;
    if (lorryId && Array.isArray(product.lorryStocks) && product.lorryStocks.length > 0) {
      lorryStock = product.lorryStocks[0].quantity;
      lorryFreeStock = product.lorryStocks[0].freeQuantity || 0;
    }

    [product] = await withBranchStock(prisma, [product]);

    return res.json({
      found: true,
      product,
      lorryStock,
      lorryFreeStock
    });
  } catch (error: any) {
    console.error('[API Scan] Error scanning barcode:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Create product
app.post('/api/products', async (req: Request, res: Response) => {
  try {
    const { sku, barcode, name, category, unit, unitPrice, costPrice, currentStock, freeStock, minStockAlert, freeRatioBuy, freeRatioGet, isRawMaterial, supplierId } = req.body;

    if (!sku || !name) {
      return res.status(400).json({ error: 'SKU and Name are required.' });
    }

    const isRaw = Boolean(isRawMaterial);

    if (!isRaw && (unitPrice === undefined || unitPrice === null || unitPrice === '')) {
      return res.status(400).json({ error: 'Selling Unit Price is required for finished goods.' });
    }

    const initialCurrentStock = parseInt(currentStock || 0, 10);
    const initialFreeStock = parseInt(freeStock || 0, 10);

    const product = await (prisma.product as any).create({
      data: {
        sku: sku.trim().toUpperCase(),
        barcode: barcode?.trim() || null,
        name: name.trim(),
        category: category?.trim() || (isRaw ? 'Raw Materials' : 'General'),
        unit: unit?.trim() || (isRaw ? 'Kg' : 'Unit'),
        unitPrice: isRaw ? (unitPrice ? parseFloat(unitPrice) : 0) : parseFloat(unitPrice),
        costPrice: parseFloat(costPrice || 0),
        currentStock: initialCurrentStock,
        freeStock: initialFreeStock,
        minStockAlert: parseInt(minStockAlert || 10, 10),
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy ? parseInt(freeRatioBuy, 10) : 0),
        freeRatioGet: isRaw ? 0 : (freeRatioGet ? parseInt(freeRatioGet, 10) : 0),
        isRawMaterial: isRaw,
        supplierId: supplierId || null
      },
      include: {
        supplier: true
      }
    });

    if (initialCurrentStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialCurrentStock,
          isFreeIssue: false,
          notes: isRaw ? 'Initial raw material intake stock' : 'Initial warehouse intake stock'
        }
      });
    }

    if (initialFreeStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialFreeStock,
          isFreeIssue: true,
          notes: 'Initial promotional free issue stock intake (Cost: Rs. 0.00)'
        }
      });
    }

    res.status(201).json(product);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update product
app.put('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { sku, barcode, name, category, unit, unitPrice, costPrice, freeStock, minStockAlert, freeRatioBuy, freeRatioGet, isRawMaterial, supplierId } = req.body;
    const isRaw = isRawMaterial !== undefined ? Boolean(isRawMaterial) : undefined;

    const updated = await (prisma.product as any).update({
      where: { id },
      data: {
        sku: sku?.trim().toUpperCase(),
        barcode: barcode !== undefined ? (barcode?.trim() || null) : undefined,
        name: name?.trim(),
        category: category?.trim(),
        unit: unit?.trim(),
        unitPrice: isRaw ? 0 : (unitPrice !== undefined ? parseFloat(unitPrice) : undefined),
        costPrice: costPrice !== undefined ? parseFloat(costPrice) : undefined,
        freeStock: freeStock !== undefined ? parseInt(freeStock, 10) : undefined,
        minStockAlert: minStockAlert !== undefined ? parseInt(minStockAlert, 10) : undefined,
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy !== undefined ? parseInt(freeRatioBuy, 10) : undefined),
        freeRatioGet: isRaw ? 0 : (freeRatioGet !== undefined ? parseInt(freeRatioGet, 10) : undefined),
        isRawMaterial: isRaw,
        supplierId: supplierId !== undefined ? (supplierId || null) : undefined
      },
      include: {
        supplier: true
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Bulk import products from CSV
app.post('/api/products/bulk-import', async (req: Request, res: Response) => {
  try {
    const { products, stockMode = 'OVERWRITE' } = req.body;
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Products array is required and cannot be empty.' });
    }

    let createdCount = 0;
    let updatedCount = 0;
    const errors: string[] = [];

    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < products.length; i++) {
        const item = products[i];
        const rowNum = i + 1;
        const sku = String(item.sku || '').trim().toUpperCase();
        const name = String(item.name || '').trim();

        if (!sku) {
          errors.push(`Row ${rowNum}: SKU is missing.`);
          continue;
        }
        if (!name) {
          errors.push(`Row ${rowNum} (${sku}): Name is missing.`);
          continue;
        }

        const barcode = item.barcode ? String(item.barcode).trim() : null;
        const category = String(item.category || 'General').trim();
        const unit = String(item.unit || 'Unit').trim();
        const costPrice = parseFloat(item.costPrice || 0) || 0;
        const unitPrice = parseFloat(item.unitPrice || 0) || 0;
        const currentStock = parseInt(item.currentStock || 0, 10) || 0;
        const freeStock = parseInt(item.freeStock || 0, 10) || 0;
        const minStockAlert = parseInt(item.minStockAlert || 10, 10) || 10;
        const freeRatioBuy = parseInt(item.freeRatioBuy || 0, 10) || 0;
        const freeRatioGet = parseInt(item.freeRatioGet || 0, 10) || 0;
        const isRawMaterial = Boolean(item.isRawMaterial);

        const existing = await tx.product.findUnique({
          where: { sku }
        });

        if (existing) {
          let newCurrentStock = existing.currentStock;
          let newFreeStock = existing.freeStock;

          if (stockMode === 'INCREMENT') {
            newCurrentStock = existing.currentStock + currentStock;
            newFreeStock = existing.freeStock + freeStock;
          } else {
            // OVERWRITE: set to specified stock in CSV
            newCurrentStock = currentStock;
            newFreeStock = freeStock;
          }

          const stockDiff = newCurrentStock - existing.currentStock;
          const freeDiff = newFreeStock - existing.freeStock;

          await tx.product.update({
            where: { id: existing.id },
            data: {
              name,
              barcode: barcode !== null ? barcode : existing.barcode,
              category: category || existing.category,
              unit: unit || existing.unit,
              costPrice: costPrice > 0 ? costPrice : existing.costPrice,
              unitPrice: unitPrice > 0 ? unitPrice : existing.unitPrice,
              currentStock: newCurrentStock,
              freeStock: newFreeStock,
              minStockAlert,
              freeRatioBuy,
              freeRatioGet,
              isRawMaterial
            }
          });

          if (stockDiff !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: stockDiff > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: stockDiff,
                isFreeIssue: false,
                notes: `Bulk CSV Import (${stockMode}): ${stockDiff > 0 ? '+' : ''}${stockDiff} units`
              }
            });
          }

          if (freeDiff !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: freeDiff > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: freeDiff,
                isFreeIssue: true,
                notes: `Bulk CSV Import Free Issue (${stockMode}): ${freeDiff > 0 ? '+' : ''}${freeDiff} units`
              }
            });
          }

          updatedCount++;
        } else {
          // Create new product
          const created = await tx.product.create({
            data: {
              sku,
              barcode,
              name,
              category,
              unit,
              costPrice,
              unitPrice,
              currentStock,
              freeStock,
              minStockAlert,
              freeRatioBuy,
              freeRatioGet,
              isRawMaterial
            }
          });

          if (currentStock > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: currentStock,
                isFreeIssue: false,
                notes: 'Initial Bulk CSV Import Stock'
              }
            });
          }

          if (freeStock > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: freeStock,
                isFreeIssue: true,
                notes: 'Initial Bulk CSV Import Free Stock'
              }
            });
          }

          createdCount++;
        }
      }
    });

    res.json({
      success: true,
      created: createdCount,
      updated: updatedCount,
      errors,
      message: `Successfully processed ${createdCount + updatedCount} products (${createdCount} added, ${updatedCount} updated).`
    });
  } catch (error: any) {
    console.error('Bulk product import error:', error);
    res.status(400).json({ error: error.message || 'Failed to process bulk product import.' });
  }
});

// Inbound Stock / Adjustment (Supplier Bulk Inward / Physical Count)
app.post('/api/products/:id/stock-adjust', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { quantity, type, notes, referenceId, isFreeIssue } = req.body;
  const isFree = Boolean(isFreeIssue);

  try {
    const parsedQty = parseInt(quantity, 10);
    if (isNaN(parsedQty) || parsedQty === 0) {
      return res.status(400).json({ error: 'Valid non-zero quantity is required.' });
    }

    const updatedProduct = await prisma.$transaction(async (tx) => {
      // Adjusts the caller's own warehouse (branch stock for a distributor).
      const catalogItem = await tx.product.findUniqueOrThrow({ where: { id } });
      await changeStock(tx, id, isFree ? { free: parsedQty } : { stock: parsedQty });
      const now = await readOne(tx, id);
      const product = { ...catalogItem, currentStock: now.stock, freeStock: now.free, damageStock: now.damage };

      if (isFree && product.freeStock < 0) {
        throw new Error('Adjustment would result in negative free issue inventory.');
      } else if (!isFree && product.currentStock < 0) {
        throw new Error('Adjustment would result in negative warehouse inventory.');
      }

      await tx.stockMovement.create({
        data: {
          productId: id,
          type: type || 'INBOUND',
          quantity: parsedQty,
          isFreeIssue: isFree,
          referenceId: referenceId?.trim() || null,
          notes: notes?.trim() || (isFree ? 'Free issue stock adjustment (Cost: Rs. 0.00)' : null)
        }
      });

      // Allowed (it records what is physically there), but say so when waiting pre-orders
      // now promise more than the warehouse holds.
      const reserved = (await reservedByProduct(tx, [id])).get(id);
      let reservationWarning: string | null = null;
      if (reserved && parsedQty < 0) {
        const shortReg = Math.max(0, reserved.quantity - product.currentStock);
        const shortFree = Math.max(0, reserved.freeQuantity - product.freeStock);
        if (shortReg > 0 || shortFree > 0) {
          reservationWarning = `Waiting pre-orders need ${shortReg > 0 ? `${shortReg} more ${product.unit}` : `${shortFree} more free ${product.unit}`} of "${product.name}" than the warehouse now holds.`;
        }
      }

      return { ...product, reservationWarning };
    });

    res.json(updatedProduct);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete product
app.delete('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Product already removed or does not exist.' });
    }

    const orderItemsCount = await prisma.orderItem.count({ where: { productId: id } });
    if (orderItemsCount > 0) {
      return res.status(400).json({ error: 'Cannot delete product with existing order history.' });
    }

    await prisma.product.delete({ where: { id } });
    res.json({ message: 'Product deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Product already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 1.5. SUPPLIERS & PROCUREMENT (WAREHOUSE INBOUND STOCK)
// ========================================================

// List all suppliers
app.get('/api/suppliers', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { contactPerson: { contains: search } },
        { phone: { contains: search } }
      ];
    }

    const suppliers = await prisma.supplier.findMany({
      where,
      include: {
        _count: {
          select: { products: true, purchaseOrders: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    res.json(suppliers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single supplier with products & past purchase orders
app.get('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const supplier = await prisma.supplier.findUniqueOrThrow({
      where: { id },
      include: {
        products: true,
        purchaseOrders: {
          include: {
            items: { include: { product: true } }
          },
          orderBy: { date: 'desc' },
          take: 25
        }
      }
    });
    res.json(supplier);
  } catch (error: any) {
    res.status(404).json({ error: 'Supplier not found.' });
  }
});

// Create supplier
app.post('/api/suppliers', async (req: Request, res: Response) => {
  try {
    // Lock: Wasthra Ceylon is the sole primary supplier; distributors cannot add suppliers
    const isDistributor = Boolean(req.headers['x-distributor-id'] || req.headers['x-user-role'] === 'DISTRIBUTOR');
    if (isDistributor) {
      return res.status(403).json({ error: 'Distributor branches cannot register new suppliers. "Wasthra Ceylon" is the sole authorized supplier.' });
    }

    const existingCount = await prisma.supplier.count();
    if (existingCount >= 1) {
      return res.status(403).json({ error: 'Supplier configuration is locked to "Wasthra Ceylon". Additional suppliers cannot be registered in this edition.' });
    }

    const { code, name, contactPerson, phone, email, address, city, paymentTerms } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'Supplier name and contact phone are required.' });
    }

    let supplierCode = code?.trim()?.toUpperCase();
    if (!supplierCode) {
      supplierCode = await nextDocumentNumber(prisma, NUMBERS.supplier);
    }

    const supplier = await prisma.supplier.create({
      data: {
        code: supplierCode,
        name: name.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim() || 'Colombo',
        paymentTerms: paymentTerms?.trim() || 'NET 30',
        outstandingBalance: 0.0
      }
    });

    res.json(supplier);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update supplier
app.put('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, contactPerson, phone, email, address, city, paymentTerms } = req.body;

    const updated = await prisma.supplier.update({
      where: { id },
      data: {
        name: name?.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone?.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim(),
        paymentTerms: paymentTerms?.trim()
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Record supplier payment (settles outstanding balance owed)
app.post('/api/suppliers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { amount } = req.body;
    const payAmount = parseFloat(amount);

    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id } });
    const updated = await prisma.supplier.update({
      where: { id },
      data: {
        outstandingBalance: { decrement: payAmount }
      }
    });

    res.json({
      message: `Payment of ${payAmount} recorded for ${supplier.name}.`,
      supplier: updated
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete supplier
app.delete('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const isDistributor = Boolean(req.headers['x-distributor-id'] || req.headers['x-user-role'] === 'DISTRIBUTOR');
    if (isDistributor) {
      return res.status(403).json({ error: 'Distributors are not permitted to delete suppliers.' });
    }

    const { id } = req.params;
    const existing = await prisma.supplier.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }

    // Wasthra Ceylon is the permanent locked supplier
    if (existing.name.toLowerCase().includes('wasthra') || (await prisma.supplier.count()) <= 1) {
      return res.status(403).json({ error: 'Action Forbidden: "Wasthra Ceylon" is the locked principal supplier and cannot be deleted.' });
    }

    const poCount = await prisma.purchaseOrder.count({ where: { supplierId: id } });
    if (poCount > 0) {
      return res.status(400).json({ error: 'Cannot delete supplier with linked purchase orders.' });
    }

    // Unlink any products referencing this supplier before deletion
    await prisma.product.updateMany({
      where: { supplierId: id },
      data: { supplierId: null }
    });

    await prisma.supplier.delete({ where: { id } });
    res.json({ message: 'Supplier deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// List Inbound Goods Receipts / Purchase Orders
app.get('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const { supplierId, from, to } = req.query;
    const where: any = {};

    if (supplierId && typeof supplierId === 'string' && supplierId !== 'ALL') {
      where.supplierId = supplierId;
    }
    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const orders = await prisma.purchaseOrder.findMany({
      where,
      include: {
        supplier: true,
        items: {
          include: { product: true }
        }
      },
      orderBy: { date: 'desc' }
    });

    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create Inbound Goods Received Note (GRN) - DIRECTLY WIRED WITH WAREHOUSE STOCK
app.post('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const {
      supplierId,
      supplierInvoiceNumber,
      date,
      paymentStatus,
      paymentMethod,
      paidAmount,
      notes,
      items
    } = req.body;

    if (!supplierId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Supplier and at least one received item are required.' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });

      let subtotal = 0;
      const validItems = [];

      for (const item of items) {
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;
        const cost = parseFloat(item.costPrice);

        if (qty <= 0 && freeQty <= 0) continue;
        if (isNaN(cost) || cost < 0) continue;

        // Line total strictly charges for purchased units. Free issue units have Cost = Rs. 0.00
        const lineTotal = qty * cost;
        subtotal += lineTotal;

        validItems.push({
          productId: item.productId,
          quantity: qty,
          freeQuantity: freeQty,
          costPrice: cost,
          lineTotal
        });
      }

      if (validItems.length === 0) {
        throw new Error('Please specify valid product quantities and unit costs.');
      }

      const totalAmount = subtotal;
      const actualPaid = parseFloat(paidAmount !== undefined ? paidAmount : (paymentStatus === 'PAID' ? totalAmount : 0)) || 0;
      const actualPaymentStatus = paymentStatus || (actualPaid >= totalAmount ? 'PAID' : actualPaid > 0 ? 'PARTIAL' : 'UNPAID');

      // Auto-generate PO / GRN number
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const orderNumber = await nextDocumentNumber(tx, NUMBERS.goodsReceived(dateStr));

      // 1. Create Purchase Order / GRN
      const createdPO = await tx.purchaseOrder.create({
        data: {
          orderNumber,
          supplierInvoiceNumber: supplierInvoiceNumber?.trim() || null,
          supplierId,
          status: 'RECEIVED',
          paymentStatus: actualPaymentStatus,
          paymentMethod: paymentMethod || 'BANK_TRANSFER',
          date: date ? new Date(date) : new Date(),
          subtotal,
          taxAmount: 0.0,
          totalAmount,
          paidAmount: actualPaid,
          notes: notes?.trim() || null,
          receivedAt: new Date(),
          items: {
            create: validItems
          }
        },
        include: {
          supplier: true,
          items: { include: { product: true } }
        }
      });

      // 2. WIRE WITH WAREHOUSE STOCK FOR EACH ITEM:
      for (const item of validItems) {
        // Increment warehouse central paid stock & free issue stock, update cost price
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { increment: item.quantity },
            freeStock: { increment: item.freeQuantity },
            costPrice: item.costPrice,
            supplierId: supplier.id
          }
        });

        // Record Inbound Regular Stock Movement
        if (item.quantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.quantity,
              isFreeIssue: false,
              referenceId: createdPO.orderNumber,
              notes: `Inbound GRN from ${supplier.name}${supplierInvoiceNumber ? ` (Inv #${supplierInvoiceNumber})` : ''}`
            }
          });
        }

        // Record Inbound Free Issue Movement (Cost: Rs. 0.00)
        if (item.freeQuantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.freeQuantity,
              isFreeIssue: true,
              referenceId: createdPO.orderNumber,
              notes: `Supplier promotional free issue from ${supplier.name} (Cost: Rs. 0.00)`
            }
          });
        }
      }

      // 3. If unpaid balance, update supplier outstanding payable balance
      const unpaidBalance = totalAmount - actualPaid;
      if (unpaidBalance > 0) {
        await tx.supplier.update({
          where: { id: supplier.id },
          data: {
            outstandingBalance: { increment: unpaidBalance }
          }
        });
      }

      return createdPO;
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 2. ROUTES & FLEET (3 LORRIES ON 3 ROUTES)
// ========================================================

// List routes
app.get('/api/routes', async (_req: Request, res: Response) => {
  try {
    const routes = await prisma.route.findMany({
      include: {
        lorries: true,
        _count: { select: { customers: true, orders: true } }
      },
      orderBy: { code: 'asc' }
    });
    res.json(routes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create/Update Route
app.post('/api/routes', async (req: Request, res: Response) => {
  try {
    const { code, name, description } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'Route code and name are required.' });
    }

    const route = await prisma.route.upsert({
      where: { code: code.trim().toUpperCase() },
      update: { name: name.trim(), description: description?.trim() },
      create: {
        code: code.trim().toUpperCase(),
        name: name.trim(),
        description: description?.trim()
      }
    });
    res.json(route);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// HAVERSINE DISTANCE HELPER (Kilometers)
// ========================================================
function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth's mean radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// --------------------------------------------------------
// 2.1 AI / HEURISTIC ROUTE OPTIMIZER & SEQUENCER (TSP)
// --------------------------------------------------------
app.get('/api/routes/:id/optimized', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { lorryId, currentLatitude, currentLongitude } = req.query;

    const route = await prisma.route.findUnique({
      where: { id },
      include: {
        customers: true,
        lorries: true
      }
    });

    if (!route) {
      return res.status(404).json({ error: 'Route not found.' });
    }

    // Default depot: Wasthra Ceylon, Hambanthota (approximate town-centre coordinates)
    const DEPOT_COORDS = { lat: 6.1241, lng: 81.1185, name: 'Wasthra Ceylon Hambanthota Depot' };

    let startLat = DEPOT_COORDS.lat;
    let startLng = DEPOT_COORDS.lng;

    if (currentLatitude && currentLongitude) {
      const pLat = parseFloat(currentLatitude as string);
      const pLng = parseFloat(currentLongitude as string);
      if (!isNaN(pLat) && !isNaN(pLng)) {
        startLat = pLat;
        startLng = pLng;
      }
    } else if (lorryId) {
      const lorry = await prisma.lorry.findUnique({ where: { id: lorryId as string } });
      if (lorry && lorry.currentLatitude != null && lorry.currentLongitude != null) {
        startLat = lorry.currentLatitude;
        startLng = lorry.currentLongitude;
      }
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const customerIds = route.customers.map(c => c.id);

    const [todayVisits, todayOrders, allCustomerOrders] = await Promise.all([
      prisma.customerVisit.findMany({
        where: {
          customerId: { in: customerIds },
          date: { gte: todayStart }
        }
      }),
      prisma.order.findMany({
        where: {
          customerId: { in: customerIds },
          createdAt: { gte: todayStart },
          status: { not: 'CANCELLED' }
        }
      }),
      prisma.order.findMany({
        where: {
          customerId: { in: customerIds },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          customerId: true,
          status: true,
          paymentStatus: true,
          paymentMethod: true,
          netTotal: true,
          paidAmount: true,
          balanceAmount: true,
          createdAt: true,
          allocations: { select: { createdAt: true } }
        }
      })
    ]);

    const ordersByCust = new Map<string, any[]>();
    for (const ord of allCustomerOrders) {
      let list = ordersByCust.get(ord.customerId);
      if (!list) {
        list = [];
        ordersByCust.set(ord.customerId, list);
      }
      list.push(ord);
    }

    const currentSettings = getSettings();
    const enrichedRouteCustomers = route.customers.map(c => ({
      ...c,
      creditRisk: computeCustomerCreditRisk(c, ordersByCust.get(c.id) || [], currentSettings)
    }));

    const visitedMap = new Map<string, any>();
    todayVisits.forEach(v => visitedMap.set(v.customerId, v));

    const orderMap = new Map<string, number>();
    todayOrders.forEach(o => {
      orderMap.set(o.customerId, (orderMap.get(o.customerId) || 0) + o.netTotal);
    });

    // Separate mapped and unmapped customers
    const validCustomers = enrichedRouteCustomers.filter(c => c.latitude != null && c.longitude != null);
    const unmappedCustomers = enrichedRouteCustomers.filter(c => c.latitude == null || c.longitude == null);

    // Calculate baseline unoptimized distance (original order in database)
    let unoptimizedDistanceKm = 0;
    if (validCustomers.length > 0) {
      let prevLat = startLat;
      let prevLng = startLng;
      for (const c of validCustomers) {
        unoptimizedDistanceKm += calculateDistanceKm(prevLat, prevLng, c.latitude!, c.longitude!);
        prevLat = c.latitude!;
        prevLng = c.longitude!;
      }
    }

    // TSP Optimization: Nearest Neighbor + 2-Opt refinement
    let orderedCustomers: typeof validCustomers = [];
    if (validCustomers.length <= 2) {
      orderedCustomers = [...validCustomers];
    } else {
      // 1. Nearest Neighbor heuristic
      const remaining = [...validCustomers];
      let curLat = startLat;
      let curLng = startLng;

      while (remaining.length > 0) {
        let nearestIdx = 0;
        let nearestDist = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const d = calculateDistanceKm(curLat, curLng, remaining[i].latitude!, remaining[i].longitude!);
          if (d < nearestDist) {
            nearestDist = d;
            nearestIdx = i;
          }
        }
        const [nextStop] = remaining.splice(nearestIdx, 1);
        orderedCustomers.push(nextStop);
        curLat = nextStop.latitude!;
        curLng = nextStop.longitude!;
      }

      // 2. 2-Opt local search improvement
      let improved = true;
      let iterations = 0;
      const maxIter = 50;

      while (improved && iterations < maxIter) {
        improved = false;
        iterations++;
        for (let i = 0; i < orderedCustomers.length - 1; i++) {
          for (let k = i + 1; k < orderedCustomers.length; k++) {
            const p1 = i === 0 ? { lat: startLat, lng: startLng } : { lat: orderedCustomers[i - 1].latitude!, lng: orderedCustomers[i - 1].longitude! };
            const p2 = { lat: orderedCustomers[i].latitude!, lng: orderedCustomers[i].longitude! };
            const p3 = { lat: orderedCustomers[k].latitude!, lng: orderedCustomers[k].longitude! };
            const p4 = k + 1 < orderedCustomers.length ? { lat: orderedCustomers[k + 1].latitude!, lng: orderedCustomers[k + 1].longitude! } : null;

            const currentD = calculateDistanceKm(p1.lat, p1.lng, p2.lat, p2.lng) + (p4 ? calculateDistanceKm(p3.lat, p3.lng, p4.lat, p4.lng) : 0);
            const newD = calculateDistanceKm(p1.lat, p1.lng, p3.lat, p3.lng) + (p4 ? calculateDistanceKm(p2.lat, p2.lng, p4.lat, p4.lng) : 0);

            if (newD < currentD - 0.01) {
              // 2-opt swap
              const reversed = orderedCustomers.slice(i, k + 1).reverse();
              orderedCustomers.splice(i, reversed.length, ...reversed);
              improved = true;
              break;
            }
          }
          if (improved) break;
        }
      }
    }

    // Append unmapped customers at the end
    const allStops = [...orderedCustomers, ...unmappedCustomers];

    let runningDistKm = 0;
    let prevStopLat = startLat;
    let prevStopLng = startLng;
    let foundNext = false;

    const stops = allStops.map((cust, idx) => {
      const hasCoords = cust.latitude != null && cust.longitude != null;
      const legDist = hasCoords ? calculateDistanceKm(prevStopLat, prevStopLng, cust.latitude!, cust.longitude!) : 0;
      if (hasCoords) {
        runningDistKm += legDist;
        prevStopLat = cust.latitude!;
        prevStopLng = cust.longitude!;
      }

      const distFromCurrent = hasCoords ? calculateDistanceKm(startLat, startLng, cust.latitude!, cust.longitude!) : 999;
      const isWithinGeofence = distFromCurrent <= 0.075; // 75 meters

      const visit = visitedMap.get(cust.id) || null;
      const orderTotal = orderMap.get(cust.id) || 0;
      const isVisited = !!visit || orderTotal > 0;

      let status: 'VISITED' | 'NEXT' | 'PENDING' = 'PENDING';
      if (isVisited) {
        status = 'VISITED';
      } else if (!foundNext) {
        status = 'NEXT';
        foundNext = true;
      }

      // Est drive time: 30 km/h average + 10 mins service time
      const estDriveTimeMins = Math.round((legDist / 30) * 60);

      return {
        sequence: idx + 1,
        customer: cust,
        distanceFromPrevKm: parseFloat(legDist.toFixed(2)),
        estimatedDriveTimeMinutes: estDriveTimeMins,
        status,
        isWithinGeofence,
        distanceFromCurrentKm: parseFloat(distFromCurrent.toFixed(2)),
        todayVisit: visit,
        todayOrderTotal: orderTotal
      };
    });

    const optimizedDist = parseFloat(runningDistKm.toFixed(2));
    const unoptDist = parseFloat(unoptimizedDistanceKm.toFixed(2));
    const savedDist = Math.max(0, parseFloat((unoptDist - optimizedDist).toFixed(2)));
    const savedPct = unoptDist > 0 ? Math.round((savedDist / unoptDist) * 100) : 0;

    const nextStop = stops.find(s => s.status === 'NEXT') || null;
    const visitedCount = stops.filter(s => s.status === 'VISITED').length;

    return res.json({
      routeId: route.id,
      routeCode: route.code,
      routeName: route.name,
      totalDistanceKm: optimizedDist,
      totalEstimatedTimeMinutes: Math.round((optimizedDist / 30) * 60) + stops.length * 10,
      unoptimizedDistanceKm: unoptDist,
      savedDistanceKm: savedDist,
      savedPercentage: savedPct,
      stops,
      nextStop,
      visitedCount,
      totalCount: stops.length
    });
  } catch (error: any) {
    console.error('[API Route Optimize] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 2.2 GEOFENCE CHECK-IN (ANTI-FRAUD VISIT VERIFICATION)
// --------------------------------------------------------
app.post('/api/routes/geofence-checkin', async (req: Request, res: Response) => {
  try {
    const { customerId, lorryId, currentLatitude, currentLongitude, userId, notes, forceManual } = req.body;
    await assertOwned('lorry', lorryId);
    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required.' });
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId }
    });
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found.' });
    }

    const now = new Date();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    let distanceMeters: number | null = null;
    let isWithinGeofence = false;

    if (currentLatitude != null && currentLongitude != null && customer.latitude != null && customer.longitude != null) {
      const distKm = calculateDistanceKm(
        parseFloat(currentLatitude),
        parseFloat(currentLongitude),
        customer.latitude,
        customer.longitude
      );
      distanceMeters = Math.round(distKm * 1000);
      isWithinGeofence = distanceMeters <= 75;
    }

    const status = isWithinGeofence ? 'VERIFIED' : forceManual ? 'MANUAL' : 'OUT_OF_RANGE';

    if (!isWithinGeofence && !forceManual) {
      return res.status(400).json({
        success: false,
        verified: false,
        distanceMeters,
        message: `Lorry is ${distanceMeters ?? 'unknown'}m away from ${customer.name}. You must be within 75m to auto-verify, or confirm manual visit.`
      });
    }

    let visit = await prisma.customerVisit.findFirst({
      where: {
        customerId,
        lorryId: lorryId || undefined,
        date: { gte: todayStart }
      }
    });

    if (!visit) {
      visit = await prisma.customerVisit.create({
        data: {
          customerId,
          lorryId: lorryId || '',
          userId: userId || null,
          date: now,
          checkInTime: now,
          distanceMeters,
          status: status === 'OUT_OF_RANGE' ? 'MANUAL' : status,
          notes: notes || (isWithinGeofence ? `Geofence verified (${distanceMeters}m)` : `Manual visit logged (${distanceMeters}m away)`)
        }
      });
    } else {
      const durationMins = Math.max(1, Math.round((now.getTime() - new Date(visit.checkInTime).getTime()) / 60000));
      visit = await prisma.customerVisit.update({
        where: { id: visit.id },
        data: {
          checkOutTime: now,
          durationMinutes: durationMins,
          distanceMeters: distanceMeters ?? visit.distanceMeters,
          status: isWithinGeofence ? 'VERIFIED' : visit.status,
          notes: notes || visit.notes
        }
      });
    }

    return res.json({
      success: true,
      verified: isWithinGeofence,
      distanceMeters,
      visit
    });
  } catch (error: any) {
    console.error('[API Checkin] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 2.3 LORRY ROUTE STATUS & SKIPPED SHOPS AUDIT
// --------------------------------------------------------
app.get('/api/lorries/:id/route-status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lorry = await prisma.lorry.findUnique({
      where: { id },
      include: { route: true }
    });

    if (!lorry) {
      return res.status(404).json({ error: 'Lorry not found.' });
    }

    if (!lorry.routeId) {
      return res.json({
        lorryId: id,
        vehicleNumber: lorry.vehicleNumber,
        driverName: lorry.driverName,
        route: null,
        totalCustomers: 0,
        visitedCount: 0,
        unvisitedCount: 0,
        isComplete: true,
        visitedCustomers: [],
        unvisitedCustomers: []
      });
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const customers = await prisma.customer.findMany({
      where: { routeId: lorry.routeId },
      orderBy: { name: 'asc' }
    });

    const visits = await prisma.customerVisit.findMany({
      where: {
        lorryId: id,
        date: { gte: todayStart }
      }
    });

    const orders = await prisma.order.findMany({
      where: {
        lorryId: id,
        createdAt: { gte: todayStart },
        status: { not: 'CANCELLED' }
      }
    });

    const visitedCustomerIds = new Set([
      ...visits.map(v => v.customerId),
      ...orders.map(o => o.customerId)
    ]);

    const visitedList: any[] = [];
    const unvisitedList: any[] = [];

    customers.forEach(cust => {
      const isVisited = visitedCustomerIds.has(cust.id);
      const custVisit = visits.find(v => v.customerId === cust.id);
      const custOrder = orders.find(o => o.customerId === cust.id);

      const item = {
        id: cust.id,
        name: cust.name,
        companyName: cust.companyName,
        phone: cust.phone,
        deliveryAddress: cust.deliveryAddress,
        city: cust.city,
        latitude: cust.latitude,
        longitude: cust.longitude,
        outstandingBalance: cust.outstandingBalance,
        isVisited,
        visitTime: custVisit?.checkInTime ? custVisit.checkInTime.toISOString() : null,
        durationMinutes: custVisit?.durationMinutes ?? null,
        visitStatus: custVisit?.status || (custOrder ? 'VERIFIED' : 'PENDING'),
        orderPlaced: !!custOrder,
        orderTotal: custOrder?.netTotal || 0
      };

      if (isVisited) {
        visitedList.push(item);
      } else {
        unvisitedList.push(item);
      }
    });

    return res.json({
      lorryId: id,
      vehicleNumber: lorry.vehicleNumber,
      driverName: lorry.driverName,
      route: lorry.route,
      totalCustomers: customers.length,
      visitedCount: visitedList.length,
      unvisitedCount: unvisitedList.length,
      isComplete: unvisitedList.length === 0,
      visitedCustomers: visitedList,
      unvisitedCustomers: unvisitedList
    });
  } catch (error: any) {
    console.error('[API Route Status] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// List 3 Lorries with real-time floating stock & active morning loading
app.get('/api/lorries', async (_req: Request, res: Response) => {
  try {
    const lorries = await prisma.lorry.findMany({
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 1,
          include: {
            items: { include: { product: true } }
          }
        }
      },
      orderBy: { vehicleNumber: 'asc' }
    });
    res.json(lorries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single lorry details
app.get('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lorry = await prisma.lorry.findUniqueOrThrow({
      where: { id },
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 5,
          include: {
            items: { include: { product: true } }
          }
        }
      }
    });
    res.json(lorry);
  } catch (error: any) {
    res.status(404).json({ error: 'Lorry not found' });
  }
});

// Create a new Lorry
app.post('/api/lorries', async (req: Request, res: Response) => {
  try {
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;
    await assertOwned('route', routeId);
    if (!vehicleNumber || !driverName) {
      return res.status(400).json({ error: 'Vehicle number and Driver name are required.' });
    }

    const lorry = await prisma.lorry.create({
      data: {
        vehicleNumber: vehicleNumber.trim().toUpperCase(),
        driverName: driverName.trim(),
        driverPhone: driverPhone?.trim() || null,
        routeId: routeId || null,
        status: status || 'ACTIVE'
      },
      include: { route: true }
    });

    await syncFleetAndRepsToEmployees();

    res.json(lorry);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Lorry details (driver name, vehicle plate number, route, phone, status)
app.put('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;
    await assertOwned('route', routeId);

    const data: any = {};
    if (vehicleNumber !== undefined && vehicleNumber.trim() !== '') {
      data.vehicleNumber = vehicleNumber.trim().toUpperCase();
    }
    if (driverName !== undefined && driverName.trim() !== '') {
      data.driverName = driverName.trim();
    }
    if (driverPhone !== undefined) {
      data.driverPhone = driverPhone.trim();
    }
    if (routeId !== undefined) {
      data.routeId = routeId || null;
    }
    if (status !== undefined) {
      data.status = status;
    }

    const updated = await prisma.lorry.update({
      where: { id },
      data,
      include: {
        route: true,
        lorryStocks: { include: { product: true } }
      }
    });

    await syncFleetAndRepsToEmployees();

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 2.1 REAL-TIME DRIVER GPS LOCATION TRACKING & FLEET MAP
// ========================================================

// Real-time GPS location update from driver/rep handheld mobile device
app.post('/api/lorries/:id/location', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { latitude, longitude, speed, heading, battery, userId } = req.body;

    // Guard: Verify that the user broadcasting GPS is a registered Sales Rep (role === 'REP')
    // Office Administrators or desktop users must NEVER broadcast their office location as a lorry position!
    if (userId) {
      const pingUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, fullName: true }
      });
      if (pingUser && pingUser.role === 'ADMIN') {
        console.warn(`[API Location] Ignored GPS ping from Admin account "${pingUser.fullName}". Admin office locations cannot overwrite lorry coordinates.`);
        return res.status(200).json({
          ignored: true,
          message: 'Office Administrator locations cannot broadcast lorry positions.'
        });
      }
    }

    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ error: 'Valid numerical latitude and longitude are required.' });
    }

    const now = new Date();

    // Was the lorry already here? A parked lorry still sends a ping now and then (and older app
    // versions ping every 15 s); those only refresh "last seen" and add no history row.
    const prevPos = await prisma.lorry.findUnique({
      where: { id },
      select: { currentLatitude: true, currentLongitude: true }
    });
    const movedMeters = prevPos?.currentLatitude != null && prevPos?.currentLongitude != null
      ? calculateDistanceKm(lat, lng, prevPos.currentLatitude, prevPos.currentLongitude) * 1000
      : Infinity;
    const hasMoved = movedMeters >= GPS_MIN_MOVE_METERS;

    // 1. Update Lorry's real-time live position
    const updatedLorry = await prisma.lorry.update({
      where: { id },
      data: {
        currentLatitude: lat,
        currentLongitude: lng,
        speed: speed !== undefined && speed !== null && !isNaN(parseFloat(speed)) ? parseFloat(speed) : null,
        heading: heading !== undefined && heading !== null && !isNaN(parseFloat(heading)) ? parseFloat(heading) : null,
        lastLocationUpdate: now
      },
      include: { route: true }
    });

    // 2. Append breadcrumb to historical location log (only when the lorry moved)
    if (hasMoved) await prisma.lorryLocationHistory.create({
      data: {
        lorryId: id,
        userId: userId || null,
        latitude: lat,
        longitude: lng,
        speed: speed !== undefined && speed !== null && !isNaN(parseFloat(speed)) ? parseFloat(speed) : null,
        heading: heading !== undefined && heading !== null && !isNaN(parseFloat(heading)) ? parseFloat(heading) : null,
        battery: battery !== undefined && battery !== null && !isNaN(parseFloat(battery)) ? parseFloat(battery) : null,
        recordedAt: now
      }
    });

    // 3. Automatic Geofence Store Visit Verification (50-75m radius)
    let autoVisitedShop: string | null = null;
    try {
      if (updatedLorry.routeId) {
        const routeCustomers = await prisma.customer.findMany({
          where: {
            routeId: updatedLorry.routeId,
            latitude: { not: null },
            longitude: { not: null }
          },
          select: { id: true, name: true, latitude: true, longitude: true }
        });

        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        for (const customer of routeCustomers) {
          if (customer.latitude != null && customer.longitude != null) {
            const distKm = calculateDistanceKm(lat, lng, customer.latitude, customer.longitude);
            const distMeters = Math.round(distKm * 1000);

            if (distMeters <= 75) {
              const existingVisit = await prisma.customerVisit.findFirst({
                where: {
                  customerId: customer.id,
                  lorryId: id,
                  date: { gte: startOfToday }
                }
              });

              if (!existingVisit) {
                await prisma.customerVisit.create({
                  data: {
                    customerId: customer.id,
                    lorryId: id,
                    userId: userId || null,
                    date: now,
                    checkInTime: now,
                    distanceMeters: distMeters,
                    status: 'VERIFIED',
                    notes: `Auto-verified within ${distMeters}m geofence`
                  }
                });
                autoVisitedShop = customer.name;
              } else {
                const durationMins = Math.max(1, Math.round((now.getTime() - new Date(existingVisit.checkInTime).getTime()) / 60000));
                await prisma.customerVisit.update({
                  where: { id: existingVisit.id },
                  data: {
                    checkOutTime: now,
                    durationMinutes: durationMins,
                    distanceMeters: Math.min(existingVisit.distanceMeters ?? distMeters, distMeters)
                  }
                });
              }
            }
          }
        }
      }
    } catch (geoErr) {
      console.warn('[Geofence Location Ping] Verification warning:', geoErr);
    }

    return res.json({
      success: true,
      lorryId: id,
      lastLocationUpdate: now,
      vehicleNumber: updatedLorry.vehicleNumber,
      driverName: updatedLorry.driverName,
      autoVisitedShop
    });
  } catch (error: any) {
    console.error('[API Location] Error recording driver location:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Retrieve driver historical breadcrumb trail (polyline) for a specific date
app.get('/api/lorries/:id/trail', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { date } = req.query;

    let startDate: Date;
    let endDate: Date;

    if (date && typeof date === 'string') {
      startDate = new Date(`${date}T00:00:00.000Z`);
      endDate = new Date(`${date}T23:59:59.999Z`);
    } else {
      // Default to last 24 hours
      endDate = new Date();
      startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    }

    const trail = await prisma.lorryLocationHistory.findMany({
      where: {
        lorryId: id,
        recordedAt: {
          gte: startDate,
          lte: endDate
        }
      },
      orderBy: { recordedAt: 'asc' },
      take: 1000 // safe guard
    });

    return res.json(trail);
  } catch (error: any) {
    console.error('[API Location] Error fetching driver trail:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Comprehensive Fleet & Route Map overview endpoint
app.get('/api/map/fleet', async (req: Request, res: Response) => {
  try {
    const { routeId } = req.query;
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    // 1. Fetch lorries
    const lorryWhere: any = { status: 'ACTIVE' };
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      lorryWhere.routeId = routeId;
    }

    const lorries = await prisma.lorry.findMany({
      where: lorryWhere,
      include: {
        route: true,
        loadings: {
          where: { status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { date: 'desc' },
          take: 1,
          include: {
            items: {
              include: { product: true }
            }
          }
        },
        orders: {
          where: {
            createdAt: { gte: startOfToday },
            status: { not: 'CANCELLED' }
          },
          select: {
            id: true,
            netTotal: true
          }
        }
      }
    });

    // 2. Fetch customers
    const customerWhere: any = {};
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      customerWhere.routeId = routeId;
    }

    const customers = await prisma.customer.findMany({
      where: customerWhere,
      include: {
        route: true,
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true }
        },
        _count: {
          select: { orders: true }
        }
      },
      orderBy: { name: 'asc' }
    });

    // 3. Fetch routes
    const routes = await prisma.route.findMany({
      orderBy: { code: 'asc' }
    });

    // Process Lorries with online calculation and today metrics
    const mappedLorries = lorries.map(l => {
      let isOnline = false;
      let minutesSinceLastPing: number | null = null;

      if (l.lastLocationUpdate) {
        const diffMs = now.getTime() - new Date(l.lastLocationUpdate).getTime();
        minutesSinceLastPing = Math.round(diffMs / (1000 * 60));
        // Consider driver online if pinged within the last 5 minutes
        isOnline = minutesSinceLastPing <= 5;
      }

      const todaySales = l.orders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const todayBillsCount = l.orders.length;
      const currentLoading = l.loadings.length > 0 ? l.loadings[0] : null;

      const { orders, ...lorryData } = l;
      return {
        ...lorryData,
        isOnline,
        minutesSinceLastPing,
        todaySales,
        todayBillsCount,
        currentLoading
      };
    });

    const mappedCustomers = customers.map(c => ({
      ...c,
      lastOrderDate: c.orders.length > 0 ? c.orders[0].createdAt : null,
      totalOrdersCount: c._count.orders
    }));

    const totalActiveLorries = mappedLorries.length;
    const onlineLorriesCount = mappedLorries.filter(l => l.isOnline).length;
    const totalPinnedCustomers = mappedCustomers.filter(c => c.latitude !== null && c.longitude !== null).length;
    const unpinnedCustomersCount = mappedCustomers.length - totalPinnedCustomers;
    const todayTotalSales = mappedLorries.reduce((sum, l) => sum + (l.todaySales || 0), 0);

    return res.json({
      lorries: mappedLorries,
      customers: mappedCustomers,
      routes,
      stats: {
        totalActiveLorries,
        onlineLorriesCount,
        totalPinnedCustomers,
        unpinnedCustomersCount,
        todayTotalSales
      }
    });
  } catch (error: any) {
    console.error('[API Map] Error loading fleet data:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 3. MORNING LORRY LOADING (WAREHOUSE -> LORRY TRANSFER)
// ========================================================
// Every morning, items are loaded from warehouse into the lorry.
// Warehouse stock is reduced immediately.
app.post('/api/lorries/:id/load', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { items, notes, adminOverridePasscode } = req.body;
  // items: [{ productId: string, quantity: number, freeQuantity?: number }]

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required for morning lorry loading.' });
  }

  try {
    // Stock reserved for pre-orders can only be loaded with the admin PIN.
    let ignoreReservations = false;
    if (adminOverridePasscode) {
      const auth = await verifyAdminCreditPasscode(adminOverridePasscode);
      if (!auth.authorized) return res.status(403).json({ error: 'Incorrect admin PIN.' });
      ignoreReservations = true;
    }
    const loadingSession = await prisma.$transaction((tx) =>
      loadLorryInTx(tx, { lorryId, items, notes, check: { ignoreReservations } })
    );
    res.status(201).json(loadingSession);
  } catch (error: any) {
    sendStockError(res, error);
  }
});

// ========================================================
// UNLOAD STOCK FROM LORRY BACK TO CENTRAL WAREHOUSE
// (e.g. during morning loading when returning leftover or wrong stock)
// ========================================================
app.post('/api/lorries/:id/unload', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { items, notes } = req.body;
  // items: [{ productId: string, quantity: number, freeQuantity?: number }]

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required for lorry unloading.' });
  }

  try {
    const result = await prisma.$transaction((tx) => unloadLorryInTx(tx, { lorryId, items, notes }));
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Get current active loading sheet for a lorry
app.get('/api/lorries/:id/current-loading', async (req: Request, res: Response) => {
  try {
    const { id: lorryId } = req.params;
    const activeLoading = await prisma.lorryLoading.findFirst({
      where: {
        lorryId,
        status: { in: ['LOADED', 'IN_TRANSIT'] }
      },
      orderBy: { date: 'desc' },
      include: {
        lorry: { include: { route: true } },
        items: { include: { product: true } },
        expenses: true
      }
    });

    res.json(activeLoading || null);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// LORRY SALES BILL (shared by the bill route and pre-order confirmation)
// ========================================================
/**
 * Creates a DELIVERED sales bill from the lorry's stock, inside the caller's transaction:
 * lorry stock and loading-sheet sold counts, returns, discounts, the hard credit stop
 * (admin PIN in `body.adminOverridePasscode`), cheque receipts, customer balances,
 * previous-bill knock-offs and the store visit. `body` has the same shape as the
 * POST /api/lorries/:id/bills request body.
 */
async function createLorryBillInTx(tx: Prisma.TransactionClient, lorryId: string, body: any) {
  const {
    paperBillNumber,
    customerId,
    items,
    returnItems,
    paymentMethod, // CASH, CREDIT, CHEQUE
    cashReceived,
    notes,
    chequeNumber,
    bankName,
    chequeDate,
    settlePreviousBills, // optional array: [{ orderId: string, amount: number, paymentMethod?: string }]
    latitude,
    longitude
  } = body;
  const cleanPaperBill = typeof paperBillNumber === 'string' && paperBillNumber.trim().length > 0 ? paperBillNumber.trim() : null;

  // Internal transaction idempotency safeguard
  if (cleanPaperBill) {
    const existingInTx = await tx.order.findFirst({
      where: {
        paperBillNumber: cleanPaperBill,
        lorryId,
        status: { not: 'CANCELLED' }
      },
      include: {
        customer: true,
        lorry: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      }
    });
    if (existingInTx) {
      console.log(`[Idempotency TX] Existing order found: ${existingInTx.orderNumber}`);
      return existingInTx;
    }
  }

  const lorry = await tx.lorry.findUniqueOrThrow({
    where: { id: lorryId },
    include: { route: true }
  });

  const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });

  // Find current active loading sheet for this lorry
  let activeLoading = await tx.lorryLoading.findFirst({
    where: {
      lorryId,
      status: { in: ['LOADED', 'IN_TRANSIT'] }
    },
    orderBy: { date: 'desc' },
    include: { items: true }
  });

  let subtotal = 0;
  let totalItemDiscounts = 0;
  const orderItemsToCreate = [];

  // Validate Lorry floating inventory
  for (const item of items) {
    const qty = parseInt(item.quantity, 10) || 0;
    const freeQty = parseInt(item.freeQuantity, 10) || 0;
    if (qty <= 0 && freeQty <= 0) continue;

    const totalNeeded = qty + freeQty;

    const lorryStock = await tx.lorryStock.findUnique({
      where: {
        lorryId_productId: {
          lorryId,
          productId: item.productId
        }
      },
      include: { product: true }
    });

    const product = lorryStock?.product || await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
    const availableRegular = lorryStock?.quantity || 0;
    const availableFree = lorryStock?.freeQuantity || 0;
    const totalAvailable = availableRegular + availableFree;

    if (totalAvailable < totalNeeded) {
      throw new Error(
        `Insufficient stock on Lorry ${lorry.vehicleNumber} for "${product.name}". Available in lorry: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), bill requires: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
      );
    }

    const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
      ? parseFloat(item.unitPrice)
      : product.unitPrice;

    const itemDiscountPercent = item.discountPercent !== undefined && !isNaN(parseFloat(item.discountPercent)) && parseFloat(item.discountPercent) >= 0
      ? parseFloat(item.discountPercent)
      : 0;

    let itemDiscountAmount = item.discountAmount !== undefined && !isNaN(parseFloat(item.discountAmount)) && parseFloat(item.discountAmount) >= 0
      ? parseFloat(item.discountAmount)
      : 0;

    const rawItemGross = itemUnitPrice * qty;
    if (itemDiscountPercent > 0 && itemDiscountAmount === 0) {
      itemDiscountAmount = (rawItemGross * itemDiscountPercent) / 100;
    }

    const lineTotal = Math.max(0, rawItemGross - itemDiscountAmount);
    subtotal += rawItemGross;
    totalItemDiscounts += itemDiscountAmount;

    orderItemsToCreate.push({
      productId: product.id,
      quantity: qty,
      freeQuantity: freeQty,
      unitPrice: itemUnitPrice,
      discountPercent: itemDiscountPercent,
      discountAmount: itemDiscountAmount,
      lineTotal
    });

    // 1. Deduct from Lorry Floating Stock:
    // Free issue units deduct from freeQuantity bucket first; remainder deducts from regular stock
    const deductFromFree = Math.min(availableFree, freeQty);
    const freeRemainder = freeQty - deductFromFree;
    const deductFromRegular = qty + freeRemainder;

    await tx.lorryStock.update({
      where: {
        lorryId_productId: {
          lorryId,
          productId: item.productId
        }
      },
      data: {
        quantity: deductFromRegular > 0 ? { decrement: deductFromRegular } : undefined,
        freeQuantity: deductFromFree > 0 ? { decrement: deductFromFree } : undefined
      }
    });

    // 2. Update active loading sheet sold & free quantities if exists
    if (activeLoading) {
      const loadingItem = activeLoading.items.find(li => li.productId === item.productId);
      if (loadingItem) {
        await tx.lorryLoadingItem.update({
          where: { id: loadingItem.id },
          data: {
            soldQty: { increment: qty },
            freeQty: { increment: freeQty }
          }
        });
      }
    }
  }

  // Process Returns & Damages
  let returnAmount = 0;
  const orderReturnsToCreate: any[] = [];
  if (Array.isArray(returnItems) && returnItems.length > 0) {
    for (const ret of returnItems) {
      const retQty = parseInt(ret.quantity, 10) || 0;
      if (retQty <= 0) continue;

      const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });

      // STRICT CHECK: Customer must have purchased this product in a completed bill
      if (customer && !isWalkIn(customer)) {
        const purchasedRecord = await tx.orderItem.findFirst({
          where: {
            productId: ret.productId,
            order: {
              customerId: customer.id,
              status: { not: 'CANCELLED' }
            }
          }
        });
        if (!purchasedRecord) {
          throw new Error(`Cannot return "${retProduct.name}": ${customer.name} has no completed purchase bill records for this product.`);
        }
      }
      const retUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
        ? parseFloat(ret.unitPrice)
        : retProduct.unitPrice;
      const lineTotal = retQty * retUnitPrice;
      returnAmount += lineTotal;
      const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

      orderReturnsToCreate.push({
        productId: retProduct.id,
        quantity: retQty,
        unitPrice: retUnitPrice,
        total: lineTotal,
        returnType,
        reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
      });

      if (returnType === 'RESALE') {
        // Good condition items returned to inventory (warehouse stock)
        await changeStock(tx, retProduct.id, { stock: retQty });
        await tx.stockMovement.create({
          data: {
            productId: retProduct.id,
            type: 'RETURN',
            quantity: retQty,
            isFreeIssue: false,
            referenceId: paperBillNumber?.trim() || null,
            notes: `Customer return in good condition (Bill #${paperBillNumber || 'Lorry'})`
          }
        });
      } else {
        // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
        await changeStock(tx, retProduct.id, { damage: retQty });
        await tx.stockMovement.create({
          data: {
            productId: retProduct.id,
            type: 'DAMAGE_RETURN',
            quantity: retQty,
            isFreeIssue: false,
            referenceId: paperBillNumber?.trim() || null,
            notes: `Customer return - Damaged/Expired (Bill #${paperBillNumber || 'Lorry'}: ${ret.reason || 'Damage'})`
          }
        });
      }
    }
  }

  // Calculations: allow custom discountAmount/discountPercentage or fall back to customer profile discount
  const reqDiscountAmount = body.discountAmount !== undefined ? parseFloat(body.discountAmount) : null;
  const reqDiscountPercent = body.discountPercentage !== undefined ? parseFloat(body.discountPercentage) : null;

  const subtotalAfterItemDiscounts = Math.max(0, subtotal - totalItemDiscounts);
  let billDiscountAmount = 0;
  let finalDiscountPercentage = 0;

  if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
    billDiscountAmount = reqDiscountAmount;
    finalDiscountPercentage = subtotalAfterItemDiscounts > 0 ? (billDiscountAmount / subtotalAfterItemDiscounts) * 100 : 0;
  } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
    finalDiscountPercentage = reqDiscountPercent;
    billDiscountAmount = (subtotalAfterItemDiscounts * reqDiscountPercent) / 100;
  } else {
    finalDiscountPercentage = customer.discountPercentage || 0;
    billDiscountAmount = (subtotalAfterItemDiscounts * finalDiscountPercentage) / 100;
  }

  const totalDiscountAmount = totalItemDiscounts + billDiscountAmount;

  const reqAppliedCredit = body.appliedCreditAmount !== undefined ? parseFloat(body.appliedCreditAmount) : 0;
  const customerReturnCredit = customer.returnCreditBalance || 0;
  const appliedCreditAmount = Math.min(Math.max(0, reqAppliedCredit), customerReturnCredit);

  const netBeforeCredit = Math.max(0, subtotal - totalDiscountAmount - returnAmount);
  const netTotal = Math.max(0, netBeforeCredit - appliedCreditAmount);

  const isCheque = paymentMethod === 'CHEQUE';
  const rawPaid = isCheque
    ? netTotal
    : parseFloat(cashReceived !== undefined && cashReceived !== null && cashReceived !== '' ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0));
  // Never more than the bill: cash typed above the total is change given back, not money kept.
  const paidAmount = Math.min(netTotal, Number.isFinite(rawPaid) && rawPaid > 0 ? rawPaid : 0);
  const paymentStatus = paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID');
  const balanceAmount = Math.max(0, netTotal - paidAmount);

  // Enforce Hard Credit Stop if this is a credit invoice (unpaid balance)
  let orderNotes = notes?.trim() || `Driver: ${lorry.driverName} (${lorry.vehicleNumber})`;
  // A shop whose credit is frozen (bounced cheque) buys for cash only, unless the admin PIN is given.
  if (customer.creditFrozen && (balanceAmount > 0 || paymentMethod === 'CREDIT' || paymentMethod === 'CHEQUE')) {
    const authCheck = await verifyAdminCreditPasscode(body.adminOverridePasscode);
    if (!authCheck.authorized) {
      throw new Error(`HARD CREDIT STOP: ${customer.name}'s credit is frozen (${customer.creditFrozenReason || 'set by the office'}). Take cash, or enter the admin PIN to allow credit or cheque.`);
    }
    const frozenTag = `[Frozen-credit sale authorized by ${authCheck.name}]`;
    orderNotes = orderNotes ? `${orderNotes} | ${frozenTag}` : frozenTag;
  }
  if (balanceAmount > 0 || paymentMethod === 'CREDIT') {
    const unpaidCustomerOrders = await tx.order.findMany({
      where: {
        customerId,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        status: { not: 'CANCELLED' }
      },
      select: {
        createdAt: true,
        netTotal: true,
        paidAmount: true,
        balanceAmount: true
      }
    });

    const sysSettings = getSettings();
    const maxAllowedDays = typeof sysSettings.maxCreditDays === 'number' && sysSettings.maxCreditDays > 0 ? sysSettings.maxCreditDays : 30;
    const nowMs = Date.now();
    const ONE_DAY_MS = 1000 * 60 * 60 * 24;
    let oldestDays = 0;
    for (const uOrder of unpaidCustomerOrders) {
      const dOpen = Math.max(0, Math.floor((nowMs - new Date(uOrder.createdAt).getTime()) / ONE_DAY_MS));
      if (dOpen > oldestDays) oldestDays = dOpen;
    }

    const isOverdue = oldestDays > maxAllowedDays;
    const isExceedLimit = (customer.creditLimit || 0) > 0 && ((customer.outstandingBalance || 0) + balanceAmount) > (customer.creditLimit || 0);

    if (isOverdue || isExceedLimit) {
      const { adminOverridePasscode } = body;
      const authCheck = await verifyAdminCreditPasscode(adminOverridePasscode);
      if (!authCheck.authorized) {
        const reason = isOverdue
          ? `Customer has unpaid bills ${oldestDays} days overdue (allowed credit terms: ${maxAllowedDays} days).`
          : `Customer outstanding balance will exceed credit limit (Rs. ${(customer.creditLimit || 0).toLocaleString()}).`;
        throw new Error(`HARD CREDIT STOP: ${reason} Admin Passcode is required to authorize credit sale. Or switch payment to CASH/CHEQUE.`);
      }
      const authTag = `[Credit Override Authorized by ${authCheck.name}]`;
      orderNotes = orderNotes ? `${orderNotes} | ${authTag}` : authTag;
    }
  }

  // Order number
  const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const isPureReturn = (!Array.isArray(items) || items.length === 0) && returnAmount > 0;
  const isExchangeOrder = Boolean(body.isExchangeOrder) || ((Array.isArray(items) && items.length > 0) && (Array.isArray(returnItems) && returnItems.length > 0));
  const orderKind = isPureReturn ? 'RET' : (isExchangeOrder ? 'EXC' : 'ORD');
  const orderNumber = await nextDocumentNumber(tx, NUMBERS.order(orderKind, todayStr));

  // 3. Create Order
  const newOrder = await tx.order.create({
    data: {
      orderNumber,
      paperBillNumber: paperBillNumber?.trim() || null,
      customerId,
      lorryId,
      routeId: lorry.routeId || customer.routeId || null,
      status: 'DELIVERED',
      paymentStatus,
      paymentMethod: paymentMethod || 'CASH',
      chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
      bankName: isCheque ? (bankName?.trim() || null) : null,
      chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
      subtotal,
      discountPercentage: finalDiscountPercentage,
      discountAmount: totalDiscountAmount,
      taxAmount: 0.0,
      returnAmount,
      appliedCreditAmount,
      isExchangeOrder,
      netTotal,
      cashReceived: isCheque ? 0 : paidAmount,
      paidAmount,
      balanceAmount,
      notes: orderNotes,
      dispatchedAt: new Date(),
      deliveredAt: new Date(),
      latitude: latitude !== undefined && latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : (customer.latitude || null),
      longitude: longitude !== undefined && longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : (customer.longitude || null),
      items: {
        create: orderItemsToCreate
      },
      returns: {
        create: orderReturnsToCreate
      }
    } as any,
    include: {
      customer: true,
      lorry: { include: { route: true } },
      route: true,
      items: { include: { product: true } },
      returns: { include: { product: true } }
    }
  });

  // 3.1 If paid by Cheque, record a CustomerPayment so Cheque Management can track & clear it
  if (isCheque && netTotal > 0) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    const rcptNum = await nextDocumentNumber(tx, NUMBERS.receipt(todayStr));

    const chqPayment = await tx.customerPayment.create({
      data: {
        receiptNumber: rcptNum,
        customerId,
        amount: netTotal,
        paymentMethod: 'CHEQUE',
        chequeNumber: chequeNumber?.trim() || `CHQ-${newOrder.orderNumber}`,
        bankName: bankName?.trim() || null,
        chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
        chequeStatus: 'PENDING',
        notes: `Rep Cheque Payment for ${newOrder.orderNumber}`,
        collectedBy: lorry.driverName || 'Rep',
        lorryId
      } as any
    });

    await tx.billPaymentAllocation.create({
      data: {
        paymentId: chqPayment.id,
        orderId: newOrder.id,
        amount: netTotal,
        notes: `Cheque #${chequeNumber?.trim() || 'N/A'} for bill ${newOrder.orderNumber}`
      }
    });
  }

  // 4. Update Customer Return Credit Balance for Next Bill & Outstanding Due
  if (appliedCreditAmount > 0) {
    await tx.customer.update({
      where: { id: customerId },
      data: { returnCreditBalance: { decrement: appliedCreditAmount } }
    });
  }

  const billGross = Math.max(0, subtotal - totalDiscountAmount);
  const surplusReturnCredit = Math.max(0, returnAmount - billGross);
  // A return-only bill is credited below: first against what the customer owes, then the rest
  // as credit for the next bill. Crediting it here too gave the customer the money twice.
  if (surplusReturnCredit > 0 && !isPureReturn) {
    await tx.customer.update({
      where: { id: customerId },
      data: { returnCreditBalance: { increment: surplusReturnCredit } }
    });
  }

  const creditAmount = balanceAmount;
  if (creditAmount > 0) {
    await tx.customer.update({
      where: { id: customerId },
      data: { outstandingBalance: { increment: creditAmount } }
    });
  } else if (isPureReturn && returnAmount > 0) {
    // Direct Return Credit: reduce customer's pending outstanding balance
    const currentBal = Math.max(0, customer.outstandingBalance || 0);
    const creditToApply = Math.min(currentBal, returnAmount);
    const leftOverCredit = returnAmount - creditToApply;
    if (leftOverCredit > 0) {
      await tx.customer.update({
        where: { id: customerId },
        data: { returnCreditBalance: { increment: leftOverCredit } }
      });
    }
    if (creditToApply > 0) {
      await tx.customer.update({
        where: { id: customerId },
        data: { outstandingBalance: { decrement: creditToApply } }
      });

      // Knock off oldest unpaid bills with the return credit
      let remCredit = creditToApply;
      const unpaidOrders = await tx.order.findMany({
        where: {
          customerId,
          paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
          status: { not: 'CANCELLED' }
        },
        orderBy: { createdAt: 'asc' }
      });

      for (const uOrd of unpaidOrders) {
        if (remCredit <= 0) break;
        const due = uOrd.balanceAmount > 0 ? uOrd.balanceAmount : Math.max(0, uOrd.netTotal - (uOrd.paidAmount || 0));
        if (due <= 0) continue;
        const applyAmt = Math.min(remCredit, due);
        const newPaid = (uOrd.paidAmount || 0) + applyAmt;
        const newBal = due - applyAmt;
        const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

        await tx.order.update({
          where: { id: uOrd.id },
          data: {
            paidAmount: newPaid,
            balanceAmount: newBal,
            paymentStatus: newStatus
          }
        });
        remCredit -= applyAmt;
      }
    }
  }

  // 5. Process Previous Bill Clearance (Bill-to-Bill Knock-off collected on this delivery visit)
  let totalPreviousBillCollected = 0;
  let totalPreviousBillCashCollected = 0;
  const settledReceipts: any[] = [];

  if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    for (const prevBill of settlePreviousBills) {
      const prevPayAmount = parseFloat(prevBill.amount);
      if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

      const targetOrder = await tx.order.findUnique({
        where: { id: prevBill.orderId }
      });
      if (!targetOrder) continue;
      if (targetOrder.customerId !== customerId || targetOrder.status === 'CANCELLED') {
        throw new Error(`Bill ${targetOrder.orderNumber} is not an open bill of this customer.`);
      }

      const currentPaid = targetOrder.paidAmount || 0;
      const currentBal = targetOrder.balanceAmount > 0
        ? targetOrder.balanceAmount
        : Math.max(0, targetOrder.netTotal - currentPaid);
      const applyAmt = Math.min(prevPayAmount, currentBal);
      if (applyAmt <= 0) continue;

      const rcptNum: string = await nextDocumentNumber(tx, NUMBERS.receipt(todayStr));

      const prevMethod = prevBill.paymentMethod || 'CASH';

      // Create payment receipt for previous bill clearance
      const paymentReceipt: any = await tx.customerPayment.create({
        data: {
          receiptNumber: rcptNum,
          customerId,
          amount: applyAmt,
          paymentMethod: prevMethod,
          notes: `Cleared Previous Bill ${targetOrder.orderNumber} during Delivery ${orderNumber}`,
          collectedBy: lorry.driverName || 'Driver',
          lorryId
        }
      });

      // Create allocation link
      await tx.billPaymentAllocation.create({
        data: {
          paymentId: paymentReceipt.id,
          orderId: targetOrder.id,
          amount: applyAmt,
          notes: `Delivery knock-off on ${orderNumber}`
        }
      });

      // Update previous order paid amount and balance
      const updatedPaid = currentPaid + applyAmt;
      const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
      const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

      await tx.order.update({
        where: { id: targetOrder.id },
        data: {
          paidAmount: updatedPaid,
          balanceAmount: updatedBal,
          cashReceived: prevMethod === 'CASH' ? updatedPaid : targetOrder.cashReceived,
          paymentStatus: updatedStatus
        }
      });

      // Decrement customer outstanding balance for cleared previous bill
      await tx.customer.update({
        where: { id: customerId },
        data: { outstandingBalance: { decrement: applyAmt } }
      });

      if (prevMethod === 'CASH') {
        totalPreviousBillCashCollected += applyAmt;
      }
      totalPreviousBillCollected += applyAmt;
      settledReceipts.push(paymentReceipt);
    }
  }

  // 6. Update Loading sheet cumulative stats (Current bill cash + previous bill collected cash)
  // Note: Only physical cash increments cashCollected so day-end physical cash handover reconciles accurately
  const currentBillCash = isCheque ? 0 : paidAmount;
  const totalCashFromVisit = currentBillCash + totalPreviousBillCashCollected;
  if (activeLoading) {
    await tx.lorryLoading.update({
      where: { id: activeLoading.id },
      data: {
        totalSoldItems: { increment: orderItemsToCreate.reduce((a, b) => a + b.quantity, 0) },
        totalFreeItems: { increment: orderItemsToCreate.reduce((a, b) => a + (b.freeQuantity || 0), 0) },
        totalSalesAmount: { increment: netTotal },
        cashCollected: { increment: totalCashFromVisit },
        creditGiven: { increment: creditAmount > 0 ? creditAmount : 0 }
      }
    });
  }

  // 7. Auto-verify Store Visit on bill completion
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const existingVisit = await tx.customerVisit.findFirst({
      where: {
        customerId,
        lorryId,
        date: { gte: startOfToday }
      }
    });

    if (existingVisit) {
      await tx.customerVisit.update({
        where: { id: existingVisit.id },
        data: {
          orderId: newOrder.id,
          status: 'VERIFIED',
          notes: existingVisit.notes ? `${existingVisit.notes} | Billed ${newOrder.orderNumber}` : `Billed ${newOrder.orderNumber}`
        }
      });
    } else {
      await tx.customerVisit.create({
        data: {
          customerId,
          lorryId,
          date: new Date(),
          checkInTime: new Date(),
          checkOutTime: new Date(),
          durationMinutes: 5,
          status: 'VERIFIED',
          orderId: newOrder.id,
          notes: `Order created: ${newOrder.orderNumber}`
        }
      });
    }
  } catch (visitErr) {
    console.warn('[Visit Verify] Note:', visitErr);
  }

  return {
    ...newOrder,
    previousBillsSettled: settledReceipts,
    totalPreviousBillCollected
  };
}

// ========================================================
// 4. EVENING OFFICE BILL ENTRY (DRIVER PAPER BILLS -> SYSTEM)
// ========================================================
// Office manager receives physical bills from driver and enters them.
// Stock is deducted from the LORRY's floating stock (not warehouse).
app.post('/api/lorries/:id/bills', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const {
    paperBillNumber,
    customerId,
    items,
    returnItems,
    paymentMethod, // CASH, CREDIT, CHEQUE
    cashReceived,
    notes,
    chequeNumber,
    bankName,
    chequeDate,
    settlePreviousBills, // optional array: [{ orderId: string, amount: number, paymentMethod?: string }]
    latitude,
    longitude
  } = req.body;

  if (!customerId || ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0))) {
    return res.status(400).json({ error: 'Customer and at least one bill item or return item are required.' });
  }

  // 1. Idempotency Check by paperBillNumber (client unique bill reference / offline sync id)
  const cleanPaperBill = typeof paperBillNumber === 'string' && paperBillNumber.trim().length > 0 ? paperBillNumber.trim() : null;
  if (cleanPaperBill) {
    try {
      const existingOrder = await prisma.order.findFirst({
        where: {
          paperBillNumber: cleanPaperBill,
          lorryId,
          status: { not: 'CANCELLED' }
        },
        include: {
          customer: true,
          lorry: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });
      if (existingOrder) {
        console.log(`[Idempotency] Bill with paperBillNumber "${cleanPaperBill}" already exists (${existingOrder.orderNumber}). Returning existing order.`);
        return res.json(existingOrder);
      }
    } catch (e) {
      console.warn('[Idempotency] Failed initial paperBillNumber check', e);
    }
  }

  // 2. Rapid Duplicate Protection: prevent identical duplicate bills within 20 seconds.
  // Only for bills without a bill reference: with one, the check above is exact, and this guess
  // dropped real bills (for example two offline bills for the same shop synced together).
  if (!cleanPaperBill) try {
    const twentySecsAgo = new Date(Date.now() - 20000);
    const recentOrders = await prisma.order.findMany({
      where: {
        customerId,
        lorryId,
        status: { not: 'CANCELLED' },
        createdAt: { gte: twentySecsAgo }
      },
      include: {
        customer: true,
        lorry: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    if (recentOrders.length > 0) {
      const incomingItemCount = Array.isArray(items) ? items.length : 0;
      for (const ro of recentOrders) {
        if (ro.items.length === incomingItemCount) {
          console.log(`[Idempotency] Rapid duplicate bill detected within 20s for customer ${customerId} on lorry ${lorryId}. Returning existing order ${ro.orderNumber}.`);
          return res.json(ro);
        }
      }
    }
  } catch (e) {
    console.warn('[Idempotency] Failed rapid duplicate check', e);
  }

  try {
    const orderResult = await prisma.$transaction((tx) => createLorryBillInTx(tx, lorryId, req.body));

    res.status(201).json(orderResult);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 5. DAY-END LORRY SETTLEMENT & UNSOLD RETURN TO WAREHOUSE
// ========================================================
// Reconcile loaded vs sold vs returned.
// Any returned unsold stock is credited back to Main Warehouse stock.
app.post('/api/lorries/:id/settle', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { loadingId, returns, cashHandover, notes } = req.body;
  // returns: [{ productId: string, returnedQty: number }]

  try {
    const settlementSummary = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      const loading = await tx.lorryLoading.findUniqueOrThrow({
        where: { id: loadingId },
        include: { items: { include: { product: true } } }
      });
      if (loading.lorryId !== lorryId) throw new Error('This loading sheet belongs to another lorry.');

      // Claim the sheet first: a second settlement (double tap, two office users) stops here
      // instead of adding the returned stock to the warehouse again.
      const claimed = await tx.lorryLoading.updateMany({
        where: { id: loadingId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        data: { status: 'SETTLED' }
      });
      if (claimed.count === 0) throw new Error('This loading sheet is already settled.');

      // Returns can't be more than is actually on the lorry, or the warehouse gains stock that
      // doesn't exist.
      for (const ret of returns || []) {
        const returnQty = Math.max(0, parseInt(ret.returnedQty, 10) || 0);
        const returnFreeQty = Math.max(0, parseInt(ret.returnedFreeQty, 10) || 0);
        if (returnQty === 0 && returnFreeQty === 0) continue;
        const onLorry = await tx.lorryStock.findUnique({
          where: { lorryId_productId: { lorryId, productId: ret.productId } },
          include: { product: true }
        });
        const regular = onLorry?.quantity || 0;
        const free = onLorry?.freeQuantity || 0;
        if (returnQty > regular || returnFreeQty > free) {
          const name = onLorry?.product?.name || (await tx.product.findUnique({ where: { id: ret.productId } }))?.name || 'a product';
          throw new Error(`Only ${regular} regular and ${free} free units of "${name}" are on lorry ${lorry.vehicleNumber}, but ${returnQty} regular and ${returnFreeQty} free were entered as returned.`);
        }
      }

      let totalReturned = 0;
      let totalReturnedFree = 0;

      // Process each returned product
      for (const ret of returns || []) {
        const returnQty = parseInt(ret.returnedQty, 10) || 0;
        const returnFreeQty = parseInt(ret.returnedFreeQty, 10) || 0;
        if (returnQty < 0 && returnFreeQty < 0) continue;

        totalReturned += Math.max(0, returnQty);
        totalReturnedFree += Math.max(0, returnFreeQty);

        // 1. Credit back to Main Warehouse (Regular and Free Issue separately)
        if (returnQty > 0 || returnFreeQty > 0) {
          await changeStock(tx, ret.productId, { stock: Math.max(0, returnQty), free: Math.max(0, returnFreeQty) });

          if (returnQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnQty,
                isFreeIssue: false,
                referenceId: loading.loadingNumber,
                notes: `Unsold regular stock returned from Lorry ${lorry.vehicleNumber}`
              }
            });
          }

          if (returnFreeQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnFreeQty,
                isFreeIssue: true,
                referenceId: loading.loadingNumber,
                notes: `Unsold free issue stock returned from Lorry ${lorry.vehicleNumber} (Cost: Rs. 0.00)`
              }
            });
          }
        }

        // 2. Update loading item line (returned + calculate discrepancy)
        const itemLine = loading.items.find(i => i.productId === ret.productId);
        if (itemLine) {
          const totalDispatched = itemLine.soldQty + (itemLine.freeQty || 0);
          const totalLoaded = itemLine.loadedQty + (itemLine.loadedFreeQty || 0);
          const discrepancy = totalLoaded - (totalDispatched + returnQty + returnFreeQty);
          await tx.lorryLoadingItem.update({
            where: { id: itemLine.id },
            data: {
              returnedQty: returnQty,
              returnedFreeQty: returnFreeQty,
              discrepancyQty: discrepancy
            }
          });
        }

        // 3. Clear Lorry Floating Stock for settled products
        await tx.lorryStock.upsert({
          where: {
            lorryId_productId: {
              lorryId,
              productId: ret.productId
            }
          },
          update: { quantity: 0, freeQuantity: 0 },
          create: {
            lorryId,
            productId: ret.productId,
            quantity: 0,
            freeQuantity: 0
          }
        });
      }

      // Mark Loading Sheet as SETTLED
      const settledLoading = await tx.lorryLoading.update({
        where: { id: loadingId },
        data: {
          status: 'SETTLED',
          settledAt: new Date(),
          totalReturnedItems: totalReturned + totalReturnedFree,
          // cashCollected stays what the bills say was collected; the cash actually handed over
          // is kept beside it, so a shortage stays visible.
          cashHandedOver: cashHandover !== undefined && Number.isFinite(parseFloat(cashHandover)) ? parseFloat(cashHandover) : null,
          notes: notes?.trim() || loading.notes
        },
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });

      return settledLoading;
    });

    res.json(settlementSummary);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 5.5 LORRY-TO-LORRY STOCK TRANSFERS & MUTUAL EXCHANGES
// ========================================================

// List recent transfers
app.get('/api/lorries/transfers', async (req: Request, res: Response) => {
  try {
    const { lorryId, limit } = req.query;
    const where: any = {};
    if (lorryId && typeof lorryId === 'string') {
      where.OR = [{ fromLorryId: lorryId }, { toLorryId: lorryId }];
    }

    const transfers = await prisma.lorryStockTransfer.findMany({
      where,
      orderBy: { transferredAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : 50,
      include: {
        items: true
      }
    });

    const lorryIds = Array.from(new Set(transfers.flatMap(t => [t.fromLorryId, t.toLorryId])));
    const productIds = Array.from(new Set(transfers.flatMap(t => t.items.map(i => i.productId))));

    const [lorries, products] = await Promise.all([
      prisma.lorry.findMany({
        where: { id: { in: lorryIds } },
        select: { id: true, vehicleNumber: true, driverName: true }
      }),
      prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, sku: true, unit: true, unitPrice: true }
      })
    ]);

    const lorryMap = new Map(lorries.map(l => [l.id, l]));
    const productMap = new Map(products.map(p => [p.id, p]));

    const enriched = transfers.map(t => ({
      ...t,
      fromLorry: lorryMap.get(t.fromLorryId) || { id: t.fromLorryId, vehicleNumber: 'Unknown', driverName: 'N/A' },
      toLorry: lorryMap.get(t.toLorryId) || { id: t.toLorryId, vehicleNumber: 'Unknown', driverName: 'N/A' },
      items: t.items.map(item => ({
        ...item,
        product: productMap.get(item.productId) || { id: item.productId, name: 'Unknown', sku: '', unit: 'Unit', unitPrice: 0 }
      }))
    }));

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Execute Lorry-to-Lorry Stock Transfer or Mutual Exchange
app.post('/api/lorries/transfer-stock', async (req: Request, res: Response) => {
  const { fromLorryId, toLorryId, items, exchangeItems, notes } = req.body;

  if (!fromLorryId || !toLorryId) {
    return res.status(400).json({ error: 'Both Source and Destination lorries are required.' });
  }

  if (fromLorryId === toLorryId) {
    return res.status(400).json({ error: 'Cannot transfer items to the same lorry.' });
  }

  const forwardItems = Array.isArray(items) ? items.filter((i: any) => (parseInt(i.quantity, 10) || 0) > 0 || (parseInt(i.freeQuantity, 10) || 0) > 0) : [];
  const reverseItems = Array.isArray(exchangeItems) ? exchangeItems.filter((i: any) => (parseInt(i.quantity, 10) || 0) > 0 || (parseInt(i.freeQuantity, 10) || 0) > 0) : [];

  if (forwardItems.length === 0 && reverseItems.length === 0) {
    return res.status(400).json({ error: 'At least one item must be selected for transfer or exchange.' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const [fromLorry, toLorry] = await Promise.all([
        tx.lorry.findUniqueOrThrow({ where: { id: fromLorryId }, include: { lorryStocks: true } }),
        tx.lorry.findUniqueOrThrow({ where: { id: toLorryId }, include: { lorryStocks: true } })
      ]);

      const fromStockMap = new Map(fromLorry.lorryStocks.map(s => [s.productId, s]));
      const toStockMap = new Map(toLorry.lorryStocks.map(s => [s.productId, s]));

      // 1. Verify forward stock (From -> To)
      for (const item of forwardItems) {
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;
        const available = fromStockMap.get(item.productId);
        const availQty = available?.quantity || 0;
        const availFreeQty = available?.freeQuantity || 0;

        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        const prodName = prod?.name || 'Selected product';

        if (qty > availQty) {
          throw new Error(`Lorry ${fromLorry.vehicleNumber} only has ${availQty} units of "${prodName}" available (requested ${qty}).`);
        }
        if (freeQty > availFreeQty) {
          throw new Error(`Lorry ${fromLorry.vehicleNumber} only has ${availFreeQty} free units of "${prodName}" available (requested ${freeQty}).`);
        }
      }

      // 2. Verify reverse stock (To -> From Exchange)
      for (const item of reverseItems) {
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;
        const available = toStockMap.get(item.productId);
        const availQty = available?.quantity || 0;
        const availFreeQty = available?.freeQuantity || 0;

        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        const prodName = prod?.name || 'Selected product';

        if (qty > availQty) {
          throw new Error(`Lorry ${toLorry.vehicleNumber} only has ${availQty} units of "${prodName}" available (requested ${qty}).`);
        }
        if (freeQty > availFreeQty) {
          throw new Error(`Lorry ${toLorry.vehicleNumber} only has ${availFreeQty} free units of "${prodName}" available (requested ${freeQty}).`);
        }
      }

      // Generate Transfer Number (e.g. TRF-20261120-001)
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const transferNumber = await nextDocumentNumber(tx, NUMBERS.transfer(dateStr));

      // Create Transfer Header Record
      const transfer = await tx.lorryStockTransfer.create({
        data: {
          transferNumber,
          fromLorryId,
          toLorryId,
          notes: notes?.trim() || null,
          transferredAt: new Date()
        }
      });

      // Find active daily loadings
      const [fromLoading, toLoading] = await Promise.all([
        tx.lorryLoading.findFirst({
          where: { lorryId: fromLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { createdAt: 'desc' }
        }),
        tx.lorryLoading.findFirst({
          where: { lorryId: toLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { createdAt: 'desc' }
        })
      ]);

      // 3. Apply Forward Transfers (fromLorry -> toLorry)
      for (const item of forwardItems) {
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;

        // Decrement From Lorry
        await tx.lorryStock.update({
          where: { lorryId_productId: { lorryId: fromLorryId, productId: item.productId } },
          data: {
            quantity: { decrement: qty },
            freeQuantity: { decrement: freeQty }
          }
        });

        // Increment To Lorry
        await tx.lorryStock.upsert({
          where: { lorryId_productId: { lorryId: toLorryId, productId: item.productId } },
          update: {
            quantity: { increment: qty },
            freeQuantity: { increment: freeQty }
          },
          create: {
            lorryId: toLorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Transfer Item
        await tx.lorryStockTransferItem.create({
          data: {
            transferId: transfer.id,
            productId: item.productId,
            direction: 'FORWARD',
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Stock Movements
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Transferred from ${fromLorry.vehicleNumber} to ${toLorry.vehicleNumber}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Received by ${toLorry.vehicleNumber} from ${fromLorry.vehicleNumber}`
            }
          });
        }

        // Adjust active loadings so evening settlement balances
        if (toLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: toLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
            });
          } else {
            await tx.lorryLoadingItem.create({
              data: {
                loadingId: toLoading.id,
                productId: item.productId,
                loadedQty: qty,
                loadedFreeQty: freeQty,
                soldQty: 0,
                freeQty: 0,
                returnedQty: 0,
                returnedFreeQty: 0,
                discrepancyQty: 0
              }
            });
          }
        }

        if (fromLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: fromLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: {
                loadedQty: { decrement: Math.min(existing.loadedQty, qty) },
                loadedFreeQty: { decrement: Math.min(existing.loadedFreeQty, freeQty) }
              }
            });
          }
        }
      }

      // 4. Apply Reverse Exchange Transfers (toLorry -> fromLorry)
      for (const item of reverseItems) {
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;

        // Decrement To Lorry
        await tx.lorryStock.update({
          where: { lorryId_productId: { lorryId: toLorryId, productId: item.productId } },
          data: {
            quantity: { decrement: qty },
            freeQuantity: { decrement: freeQty }
          }
        });

        // Increment From Lorry
        await tx.lorryStock.upsert({
          where: { lorryId_productId: { lorryId: fromLorryId, productId: item.productId } },
          update: {
            quantity: { increment: qty },
            freeQuantity: { increment: freeQty }
          },
          create: {
            lorryId: fromLorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Transfer Item
        await tx.lorryStockTransferItem.create({
          data: {
            transferId: transfer.id,
            productId: item.productId,
            direction: 'REVERSE',
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Stock Movements
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Exchange item sent from ${toLorry.vehicleNumber} to ${fromLorry.vehicleNumber}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Exchange item received by ${fromLorry.vehicleNumber} from ${toLorry.vehicleNumber}`
            }
          });
        }

        // Adjust active loadings
        if (fromLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: fromLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
            });
          } else {
            await tx.lorryLoadingItem.create({
              data: {
                loadingId: fromLoading.id,
                productId: item.productId,
                loadedQty: qty,
                loadedFreeQty: freeQty,
                soldQty: 0,
                freeQty: 0,
                returnedQty: 0,
                returnedFreeQty: 0,
                discrepancyQty: 0
              }
            });
          }
        }

        if (toLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: toLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: {
                loadedQty: { decrement: Math.min(existing.loadedQty, qty) },
                loadedFreeQty: { decrement: Math.min(existing.loadedFreeQty, freeQty) }
              }
            });
          }
        }
      }

      return {
        success: true,
        transferNumber,
        transferId: transfer.id,
        forwardCount: forwardItems.length,
        reverseCount: reverseItems.length
      };
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6. CUSTOMER & CLIENT DIRECTORY
// ========================================================

// List customers
app.get('/api/customers', async (req: Request, res: Response) => {
  try {
    const { search, routeId } = req.query;
    const where: any = {};

    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { phone: { contains: search } },
        { companyName: { contains: search } }
      ];
    }

    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const customers = await prisma.customer.findMany({
      where,
      include: {
        route: true,
        _count: { select: { orders: true, payments: true } }
      },
      orderBy: { name: 'asc' }
    });

    if (customers.length === 0) {
      return res.json([]);
    }

    const customerIds = customers.map(c => c.id);
    const customerOrders = await prisma.order.findMany({
      where: { customerId: { in: customerIds }, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        customerId: true,
        status: true,
        paymentStatus: true,
        paymentMethod: true,
        netTotal: true,
        paidAmount: true,
        balanceAmount: true,
        createdAt: true,
        allocations: {
          select: {
            createdAt: true
          }
        }
      }
    });

    const ordersByCust = new Map<string, any[]>();
    for (const ord of customerOrders) {
      let list = ordersByCust.get(ord.customerId);
      if (!list) {
        list = [];
        ordersByCust.set(ord.customerId, list);
      }
      list.push(ord);
    }

    const currentSettings = getSettings();
    const enriched = customers.map(c => ({
      ...c,
      creditRisk: computeCustomerCreditRisk(c, ordersByCust.get(c.id) || [], currentSettings)
    }));

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single customer details with full credit risk and aging
app.get('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        route: true,
        _count: { select: { orders: true, payments: true } }
      }
    });

    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const customerOrders = await prisma.order.findMany({
      where: { customerId: id, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        customerId: true,
        status: true,
        paymentStatus: true,
        paymentMethod: true,
        netTotal: true,
        paidAmount: true,
        balanceAmount: true,
        createdAt: true,
        allocations: {
          select: {
            createdAt: true
          }
        }
      }
    });

    const currentSettings = getSettings();
    const creditRisk = computeCustomerCreditRisk(customer, customerOrders, currentSettings);

    res.json({
      ...customer,
      creditRisk
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Verify Admin Passcode / PIN for Credit Stop Override
// 5 wrong PINs per login in 15 minutes locks the check: a 4-digit PIN cannot be guessed by trying them all.
const pinFailures = failureLimiter(5, 15 * 60 * 1000);

app.post('/api/customers/:id/verify-credit-override', async (req: Request, res: Response) => {
  try {
    const { passcode } = req.body;
    const who = req.authUser!.id;
    if (pinFailures.isLocked(who)) {
      return res.status(429).json({ authorized: false, error: 'Too many wrong PINs. Wait 15 minutes and try again.' });
    }
    const result = await verifyAdminCreditPasscode(passcode);
    const shop = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { id: true, name: true } }).catch(() => null);
    void auditEvent(result.authorized ? 'CREDIT_OVERRIDE_APPROVED' : 'CREDIT_OVERRIDE_REJECTED', {
      entity: 'Customer', entityId: shop?.id ?? req.params.id, label: shop?.name ?? null,
      changes: result.authorized ? { approvedWith: result.authorizedBy === 'MASTER_PIN' ? 'Credit PIN' : `Password of ${result.name}` } : null
    });
    if (!result.authorized) {
      pinFailures.fail(who);
      return res.status(403).json({
        authorized: false,
        error: 'Invalid Admin PIN or Password. Credit override rejected.'
      });
    }

    pinFailures.clear(who);
    res.json({
      authorized: true,
      authorizedBy: result.authorizedBy,
      name: result.name
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create customer
app.post('/api/customers', async (req: Request, res: Response) => {
  try {
    // A rep can add a shop but not set its price tier, discount or credit limit.
    const isRep = req.authUser?.role === 'REP';
    const { name, companyName, phone, deliveryAddress, city, routeId, latitude, longitude } = req.body;
    const { pricingTier, discountPercentage, creditLimit } = isRep ? {} as any : req.body;
    await assertOwned('route', routeId);

    if (!name || !phone || !deliveryAddress) {
      return res.status(400).json({ error: 'Name, Phone, and Delivery Address are required.' });
    }

    const code = await nextDocumentNumber(prisma, NUMBERS.customer);

    const customer = await prisma.customer.create({
      data: {
        code,
        name: name.trim(),
        companyName: companyName?.trim() || null,
        phone: phone.trim(),
        deliveryAddress: deliveryAddress.trim(),
        city: city?.trim() || '',
        routeId: routeId || null,
        pricingTier: pricingTier || 'STANDARD',
        discountPercentage: parseFloat(discountPercentage || 0),
        creditLimit: parseFloat(creditLimit || 50000),
        latitude: latitude !== undefined && latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : null,
        longitude: longitude !== undefined && longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : null
      },
      include: { route: true }
    });

    res.status(201).json(customer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update customer
app.put('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    // A rep can correct a shop's details but not its price tier, discount, credit limit or balance.
    const isRep = req.authUser?.role === 'REP';
    const { name, companyName, phone, deliveryAddress, city, routeId, latitude, longitude } = req.body;
    const { pricingTier, discountPercentage, creditLimit, outstandingBalance } = isRep ? {} as any : req.body;
    await assertOwned('route', routeId);

    const updated = await prisma.customer.update({
      where: { id },
      data: {
        name: name?.trim(),
        companyName: companyName?.trim(),
        phone: phone?.trim(),
        deliveryAddress: deliveryAddress?.trim(),
        city: city?.trim(),
        routeId: routeId !== undefined ? routeId : undefined,
        pricingTier,
        discountPercentage: discountPercentage !== undefined ? parseFloat(discountPercentage) : undefined,
        creditLimit: creditLimit !== undefined ? parseFloat(creditLimit) : undefined,
        outstandingBalance: outstandingBalance !== undefined ? parseFloat(outstandingBalance) : undefined,
        latitude: latitude !== undefined ? (latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : null) : undefined,
        longitude: longitude !== undefined ? (longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : null) : undefined
      },
      include: { route: true }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Customer order history
app.get('/api/customers/:id/orders', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orders = await prisma.order.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get unpaid / partially paid bills for a customer (for Bill-to-Bill knock-off)
app.get('/api/customers/:id/unpaid-bills', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const unpaidOrders = await prisma.order.findMany({
      where: {
        customerId: id,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        status: { not: 'CANCELLED' }
      },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: {
          include: { payment: true },
          orderBy: { createdAt: 'desc' }
        }
      },
      orderBy: { createdAt: 'asc' } // Oldest first (FIFO)
    });

    const now = new Date().getTime();
    const formatted = unpaidOrders.map(order => {
      // Dynamic balance calculation if balanceAmount wasn't explicitly populated
      const computedBalance = order.balanceAmount > 0
        ? order.balanceAmount
        : Math.max(0, order.netTotal - (order.paidAmount || 0));
      const daysOpen = Math.floor((now - new Date(order.createdAt).getTime()) / (1000 * 60 * 60 * 24));

      return {
        ...order,
        balanceAmount: computedBalance,
        daysOpen
      };
    });

    res.json(formatted);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get returnable products for a customer (strictly from completed sales bills)
app.get('/api/customers/:id/returnable-products', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // 1. Fetch completed sales bills for this customer (not cancelled, has items)
    const orders = await prisma.order.findMany({
      where: {
        customerId: id,
        status: { not: 'CANCELLED' },
        items: { some: {} }
      },
      include: {
        items: {
          include: {
            product: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // 2. Fetch all returns previously recorded for this customer
    const allCustomerReturns = await prisma.orderReturn.findMany({
      where: {
        order: {
          customerId: id,
          status: { not: 'CANCELLED' }
        }
      }
    });

    // Sum returned quantities per product
    const returnedQtyMap = new Map<string, number>();
    for (const ret of allCustomerReturns) {
      const cur = returnedQtyMap.get(ret.productId) || 0;
      returnedQtyMap.set(ret.productId, cur + ret.quantity);
    }

    // Map of productId -> aggregated info
    const productMap = new Map<string, {
      productId: string;
      product: any;
      latestUnitPrice: number;
      totalPurchasedQty: number;
      totalReturnedQty: number;
      maxReturnableQty: number;
      bills: {
        orderId: string;
        orderNumber: string;
        paperBillNumber: string | null;
        date: string;
        quantity: number;
        freeQuantity: number;
        unitPrice: number;
      }[];
    }>();

    for (const order of orders) {
      for (const item of order.items) {
        if (!item.product) continue;
        const pId = item.productId;
        const existing = productMap.get(pId);
        const billEntry = {
          orderId: order.id,
          orderNumber: order.orderNumber,
          paperBillNumber: order.paperBillNumber || null,
          date: (order.deliveredAt || order.createdAt).toISOString(),
          quantity: item.quantity,
          freeQuantity: item.freeQuantity || 0,
          unitPrice: item.unitPrice
        };

        if (!existing) {
          productMap.set(pId, {
            productId: pId,
            product: item.product,
            latestUnitPrice: item.unitPrice,
            totalPurchasedQty: item.quantity,
            totalReturnedQty: 0,
            maxReturnableQty: 0,
            bills: [billEntry]
          });
        } else {
          existing.totalPurchasedQty += item.quantity;
          existing.bills.push(billEntry);
        }
      }
    }

    const result: any[] = [];
    for (const [pId, entry] of productMap.entries()) {
      const retQty = returnedQtyMap.get(pId) || 0;
      entry.totalReturnedQty = retQty;
      entry.maxReturnableQty = Math.max(0, entry.totalPurchasedQty - retQty);
      result.push(entry);
    }

    // Sort: items with available returnable qty first, then alphabetically
    result.sort((a, b) => {
      if (a.maxReturnableQty > 0 && b.maxReturnableQty === 0) return -1;
      if (a.maxReturnableQty === 0 && b.maxReturnableQty > 0) return 1;
      return a.product.name.localeCompare(b.product.name);
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record customer payment (settles credit balance owed with bill-to-bill knock-off)
app.post('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      amount,
      paymentMethod,
      chequeNumber,
      bankName,
      chequeDate,
      reference,
      notes,
      collectedBy,
      lorryId,
      allocations // optional array of { orderId: string, amount: number }
    } = req.body;

    const payAmount = parseFloat(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const customer = await prisma.customer.findUniqueOrThrow({
      where: { id },
      include: { route: true }
    });

    // Generate unique receipt number: RCPT-YYYYMMDD-XXXX
    const today = new Date();
    const dateStr = today.toISOString().slice(0, 10).replace(/-/g, '');
    const startOfToday = new Date(today);
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(today);
    endOfToday.setHours(23, 59, 59, 999);

    const receiptNumber = await nextDocumentNumber(prisma, NUMBERS.receipt(dateStr));

    // Execute in transaction: create payment receipt, create allocations, update bill balances, decrement customer balance
    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.customerPayment.create({
        data: {
          receiptNumber,
          customerId: id,
          amount: payAmount,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: chequeNumber?.trim() || null,
          bankName: bankName?.trim() || null,
          chequeDate: chequeDate ? new Date(chequeDate) : null,
          chequeStatus: paymentMethod === 'CHEQUE' ? 'PENDING' : null,
          reference: reference?.trim() || null,
          notes: notes?.trim() || null,
          collectedBy: collectedBy?.trim() || null,
          lorryId: lorryId || null
        } as any,
        include: {
          customer: true,
          lorry: true
        }
      });

      // Bill-to-Bill Knock-off Allocation
      let remainingToAllocate = payAmount;
      const allocationRecords = [];

      if (Array.isArray(allocations) && allocations.length > 0) {
        // Specific user-defined allocations
        for (const alloc of allocations) {
          const allocAmt = parseFloat(alloc.amount);
          if (!Number.isFinite(allocAmt) || allocAmt <= 0 || remainingToAllocate <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: alloc.orderId } });
          if (!targetOrder) continue;
          if (targetOrder.customerId !== id || targetOrder.status === 'CANCELLED') {
            throw new Error(`Bill ${targetOrder.orderNumber} is not an open bill of this customer.`);
          }

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0 ? targetOrder.balanceAmount : Math.max(0, targetOrder.netTotal - currentPaid);
          // The bills together never get more than the payment.
          const applyAmt = Math.min(allocAmt, currentBal, remainingToAllocate);
          if (applyAmt <= 0) continue;
          remainingToAllocate -= applyAmt;
          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, targetOrder.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Allocated to Bill ${targetOrder.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
      } else {
        // Automatic FIFO (First-In, First-Out) knock-off against oldest unpaid bills
        const unpaidBills = await tx.order.findMany({
          where: {
            customerId: id,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          orderBy: { createdAt: 'asc' }
        });

        for (const bill of unpaidBills) {
          if (remainingToAllocate <= 0) break;

          const currentPaid = bill.paidAmount || 0;
          const currentBal = bill.balanceAmount > 0 ? bill.balanceAmount : Math.max(0, bill.netTotal - currentPaid);
          if (currentBal <= 0) continue;

          const applyAmt = Math.min(remainingToAllocate, currentBal);
          remainingToAllocate -= applyAmt;

          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, bill.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: bill.id,
              amount: applyAmt,
              notes: `Auto FIFO knock-off for Bill ${bill.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: bill.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
      }

      const updatedCustomer = await tx.customer.update({
        where: { id },
        data: {
          outstandingBalance: { decrement: payAmount }
        },
        include: { route: true }
      });

      return { payment, allocations: allocationRecords, customer: updatedCustomer };
    });

    res.status(201).json({
      message: `Payment of ${payAmount} recorded for ${customer.name}. Receipt: ${receiptNumber}.`,
      payment: result.payment,
      allocations: result.allocations,
      customer: result.customer
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// List customer payment receipts
app.get('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payments = await prisma.customerPayment.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        allocations: {
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                netTotal: true,
                paperBillNumber: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(payments);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Void / Delete customer payment (restores credit balance and reverses allocations)
app.delete('/api/customer-payments/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: { allocations: true }
    });
    // A bounced cheque already took its amount off the bills and put it back on the customer's
    // balance. Voiding it must not do that a second time.
    const alreadyReversed = (payment as any).chequeStatus === 'BOUNCED';

    await prisma.$transaction(async (tx) => {
      // Revert allocations from orders
      for (const alloc of payment.allocations) {
        const order = alreadyReversed ? null : await tx.order.findUnique({ where: { id: alloc.orderId } });
        if (order) {
          const newPaid = Math.max(0, (order.paidAmount || 0) - alloc.amount);
          const newBal = Math.max(0, order.netTotal - newPaid);
          const newStatus = newPaid <= 0 ? 'UNPAID' : (newBal <= 0 ? 'PAID' : 'PARTIAL');

          await tx.order.update({
            where: { id: order.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
        await tx.billPaymentAllocation.delete({ where: { id: alloc.id } });
      }

      if (!alreadyReversed) {
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { increment: payment.amount }
          }
        });
      }

      await tx.customerPayment.delete({
        where: { id }
      });
    });

    res.json({
      message: alreadyReversed
        ? `Payment receipt ${payment.receiptNumber} voided. Its bounced cheque had already been added back to the customer's balance.`
        : `Payment receipt ${payment.receiptNumber} voided. Customer balance restored by ${payment.amount}.`
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6.1 CHEQUE MANAGEMENT (REP & OFFICE CHEQUES)
// ========================================================

// Get all cheques with search and status filtering
app.get('/api/cheques', async (req: Request, res: Response) => {
  try {
    const { status, search } = req.query;
    const where: any = {
      paymentMethod: 'CHEQUE'
    };

    if (status && status !== 'ALL') {
      where.chequeStatus = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { chequeNumber: { contains: q } },
        { bankName: { contains: q } },
        { receiptNumber: { contains: q } },
        { notes: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { code: { contains: q } } }
      ];
    }

    const cheques = await prisma.customerPayment.findMany({
      where,
      orderBy: [
        { chequeDate: 'asc' },
        { createdAt: 'desc' }
      ],
      include: {
        customer: {
          include: { route: true }
        },
        lorry: true,
        allocations: {
          include: {
            order: true
          }
        }
      }
    });

    res.json(cheques);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get Cheque Management statistics & summary KPIs
app.get('/api/cheques/stats', async (_req: Request, res: Response) => {
  try {
    const allCheques = await prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE' }
    });

    const now = new Date();
    now.setHours(23, 59, 59, 999);

    let pendingCount = 0;
    let pendingAmount = 0;
    let maturedCount = 0;
    let maturedAmount = 0;
    let depositedCount = 0;
    let depositedAmount = 0;
    let clearedCount = 0;
    let clearedAmount = 0;
    let bouncedCount = 0;
    let bouncedAmount = 0;
    let totalCount = allCheques.length;
    let totalAmount = 0;

    for (const chq of allCheques) {
      const amt = chq.amount || 0;
      totalAmount += amt;
      const status = (chq as any).chequeStatus || 'PENDING';

      if (status === 'PENDING') {
        pendingCount++;
        pendingAmount += amt;
        if (chq.chequeDate && new Date(chq.chequeDate) <= now) {
          maturedCount++;
          maturedAmount += amt;
        }
      } else if (status === 'DEPOSITED') {
        depositedCount++;
        depositedAmount += amt;
      } else if (status === 'CLEARED') {
        clearedCount++;
        clearedAmount += amt;
      } else if (status === 'BOUNCED') {
        bouncedCount++;
        bouncedAmount += amt;
      }
    }

    res.json({
      totalCount,
      totalAmount,
      pendingCount,
      pendingAmount,
      maturedCount,
      maturedAmount,
      depositedCount,
      depositedAmount,
      clearedCount,
      clearedAmount,
      bouncedCount,
      bouncedAmount
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update Cheque status (PENDING, DEPOSITED, CLEARED, BOUNCED)
app.put('/api/cheques/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, depositBank, depositDate, clearedDate, bounceReason, notes } = req.body;

    if (!['PENDING', 'DEPOSITED', 'CLEARED', 'BOUNCED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid cheque status.' });
    }

    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: {
        allocations: {
          include: { order: true }
        },
        customer: true
      }
    });

    const previousStatus = (payment as any).chequeStatus || 'PENDING';

    await prisma.$transaction(async (tx) => {
      const updateData: any = {
        chequeStatus: status
      };

      if (notes !== undefined) updateData.notes = notes;

      // Claim the change: if another request changed the status since we read it, stop.
      const claimed = await tx.customerPayment.updateMany({
        where: { id, chequeStatus: (payment as any).chequeStatus ?? null } as any,
        data: { chequeStatus: status } as any
      });
      if (claimed.count === 0) throw new Error('This cheque was just changed by someone else. Refresh and try again.');

      if (status === 'DEPOSITED') {
        updateData.depositDate = depositDate ? new Date(depositDate) : new Date();
        if (depositBank) updateData.depositBank = depositBank.trim();
      } else if (status === 'CLEARED') {
        updateData.clearedDate = clearedDate ? new Date(clearedDate) : new Date();
      } else if (status === 'BOUNCED') {
        updateData.bouncedDate = new Date();
        updateData.bounceReason = bounceReason?.trim() || 'Payment bounced / returned by bank';
      }

      // If transition to BOUNCED: reverse order payments and restore customer outstanding credit
      if (status === 'BOUNCED' && previousStatus !== 'BOUNCED') {
        for (const alloc of payment.allocations) {
          const order = alloc.order;
          if (order) {
            const newPaid = Math.max(0, (order.paidAmount || 0) - alloc.amount);
            const newBal = Math.max(0, order.netTotal - newPaid);
            const newStatus = newPaid <= 0 ? 'UNPAID' : (newBal <= 0 ? 'PAID' : 'PARTIAL');

            await tx.order.update({
              where: { id: order.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBal,
                paymentStatus: newStatus
              }
            });
          }
        }

        // Re-open debt on customer balance, and freeze the shop's credit until the office lifts it.
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { increment: payment.amount },
            creditFrozen: true,
            creditFrozenAt: new Date(),
            creditFrozenReason: `Cheque #${(payment as any).chequeNumber || '?'} for Rs. ${payment.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} bounced on ${new Date().toLocaleDateString('en-GB')}`
          }
        });
      }

      // If recovering from a BOUNCED state back to PENDING/DEPOSITED/CLEARED
      if (previousStatus === 'BOUNCED' && status !== 'BOUNCED') {
        for (const alloc of payment.allocations) {
          const order = alloc.order;
          if (order) {
            const newPaid = Math.min(order.netTotal, (order.paidAmount || 0) + alloc.amount);
            const newBal = Math.max(0, order.netTotal - newPaid);
            const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

            await tx.order.update({
              where: { id: order.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBal,
                paymentStatus: newStatus
              }
            });
          }
        }

        // Decrement customer outstanding balance as cheque is no longer bounced
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { decrement: payment.amount }
          }
        });

        // Lift the automatic freeze when no other cheque of this shop is still bounced.
        const otherBounced = await tx.customerPayment.count({
          where: { customerId: payment.customerId, id: { not: id }, chequeStatus: 'BOUNCED' } as any
        });
        const shop = await tx.customer.findUnique({ where: { id: payment.customerId }, select: { creditFrozen: true, creditFrozenReason: true } });
        if (otherBounced === 0 && shop?.creditFrozen && (shop.creditFrozenReason || '').startsWith('Cheque #')) {
          await tx.customer.update({
            where: { id: payment.customerId },
            data: { creditFrozen: false, creditFrozenReason: null, creditFrozenAt: null }
          });
        }
      }

      await tx.customerPayment.update({
        where: { id },
        data: updateData
      });
    });

    const updated = await prisma.customerPayment.findUnique({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Cheque details (edit Cheque #, bank, maturity date, notes)
app.put('/api/cheques/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { chequeNumber, bankName, chequeDate, notes, depositBank } = req.body;

    const data: any = {};
    if (chequeNumber !== undefined) data.chequeNumber = chequeNumber.trim();
    if (bankName !== undefined) data.bankName = bankName ? bankName.trim() : null;
    if (chequeDate !== undefined) data.chequeDate = chequeDate ? new Date(chequeDate) : null;
    if (notes !== undefined) data.notes = notes ? notes.trim() : null;
    if (depositBank !== undefined) data.depositBank = depositBank ? depositBank.trim() : null;

    const updated = await prisma.customerPayment.update({
      where: { id },
      data,
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 7. ORDERS & BILL HISTORY
// ========================================================

// List orders with filter
app.get('/api/orders', async (req: Request, res: Response) => {
  try {
    const { status, lorryId, routeId, limit, from, to, startDate, endDate } = req.query;
    const where: any = {};
    const distId = ((req.headers['x-distributor-id'] as string) || (req.query.distributorId as string) || '').trim();
    if (distId) {
      where.distributorId = distId;
    }
    if (status && typeof status === 'string' && status !== 'ALL') {
      where.status = status;
    }
    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }
    const fromVal = (from || startDate) as string | undefined;
    const toVal = (to || endDate) as string | undefined;
    if (fromVal || toVal) {
      where.createdAt = {};
      if (fromVal) {
        where.createdAt.gte = new Date(fromVal);
      }
      if (toVal) {
        where.createdAt.lte = new Date(toVal);
      }
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : undefined
    });

    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single order
app.get('/api/orders/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const order = await prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      }
    });
    res.json(order);
  } catch (error: any) {
    res.status(404).json({ error: 'Order not found' });
  }
});

// Create counter POS order (Direct warehouse sale for Walk-in or direct customers)
app.post('/api/orders', async (req: Request, res: Response) => {
  const {
    customerId,
    walkInName,
    walkInPhone,
    paperBillNumber,
    items,
    returnItems,
    notes,
    paymentStatus,
    paymentMethod,
    cashReceived,
    chequeNumber,
    bankName,
    chequeDate,
    lorryId,
    settlePreviousBills
  } = req.body;

  if (lorryId) {
    // Forward to lorry bill entry logic
    return res.redirect(307, `/api/lorries/${lorryId}/bills`);
  }

  if ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0)) {
    return res.status(400).json({ error: 'At least one bill item or return item is required for the bill.' });
  }

  // Idempotency Check by paperBillNumber
  const cleanPaperBill = typeof paperBillNumber === 'string' && paperBillNumber.trim().length > 0 ? paperBillNumber.trim() : null;
  if (cleanPaperBill) {
    try {
      const existingOrder = await prisma.order.findFirst({
        where: {
          paperBillNumber: cleanPaperBill,
          status: { not: 'CANCELLED' }
        },
        include: {
          customer: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });
      if (existingOrder) {
        console.log(`[Idempotency] Direct order with paperBillNumber "${cleanPaperBill}" already exists (${existingOrder.orderNumber}). Returning existing.`);
        return res.json(existingOrder);
      }
    } catch (e) {
      console.warn('[Idempotency] Failed paperBillNumber check in /api/orders', e);
    }
  }

  try {
    // Goods promised to pre-orders cannot be sold over the counter without the admin PIN.
    let ignoreReservations = false;
    if (req.body.adminOverridePasscode) {
      ignoreReservations = (await verifyAdminCreditPasscode(req.body.adminOverridePasscode)).authorized;
    }
    const newOrder = await prisma.$transaction(async (tx) => {
      await lockAndCheckAvailability(tx, normalizeLines(items), { pooled: true, ignoreReservations });
      let customer;
      if (!customerId || customerId === 'walk-in' || customerId === 'WALK-IN') {
        customer = await tx.customer.findFirst({ where: { code: { startsWith: 'WALK-IN' } } });
        if (!customer) {
          customer = await tx.customer.create({
            data: {
              code: currentDistributorId() ? `WALK-IN-${currentDistributorId()!.slice(0, 8).toUpperCase()}` : 'WALK-IN',
              name: walkInName ? `Walk-in: ${walkInName.trim()}` : 'Walk-in Cash Customer',
              companyName: 'Counter Customer',
              phone: walkInPhone?.trim() || '—',
              deliveryAddress: 'Direct Warehouse Sales Counter',
              city: 'Warehouse Counter',
              pricingTier: 'STANDARD',
              discountPercentage: 0.0,
              creditLimit: 0,
              outstandingBalance: 0
            }
          });
        }
      } else {
        customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
      }

      let subtotal = 0;
      let totalItemDiscounts = 0;
      let totalBilledUnits = 0;
      let totalFreeUnits = 0;
      const orderItemsToCreate = [];

      for (const item of items) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const qty = parseInt(item.quantity, 10) || 0;
        const freeQty = parseInt(item.freeQuantity, 10) || 0;
        const totalNeeded = qty + freeQty;

        if (qty <= 0 && freeQty <= 0) continue;

        const warehouse = await readOne(tx, product.id);
        const availableRegular = warehouse.stock;
        const availableFree = warehouse.free;
        const totalAvailable = availableRegular + availableFree;

        if (totalAvailable < totalNeeded) {
          throw new Error(
            `Insufficient warehouse stock for "${product.name}". Available: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), required: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
          );
        }

        const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
          ? parseFloat(item.unitPrice)
          : product.unitPrice;

        const itemDiscountPercent = item.discountPercent !== undefined && !isNaN(parseFloat(item.discountPercent)) && parseFloat(item.discountPercent) >= 0
          ? parseFloat(item.discountPercent)
          : 0;

        let itemDiscountAmount = item.discountAmount !== undefined && !isNaN(parseFloat(item.discountAmount)) && parseFloat(item.discountAmount) >= 0
          ? parseFloat(item.discountAmount)
          : 0;

        const rawItemGross = itemUnitPrice * qty;
        if (itemDiscountPercent > 0 && itemDiscountAmount === 0) {
          itemDiscountAmount = (rawItemGross * itemDiscountPercent) / 100;
        }

        const lineTotal = Math.max(0, rawItemGross - itemDiscountAmount);
        subtotal += rawItemGross;
        totalItemDiscounts += itemDiscountAmount;
        totalBilledUnits += qty;
        totalFreeUnits += freeQty;

        orderItemsToCreate.push({
          productId: product.id,
          quantity: qty,
          freeQuantity: freeQty,
          unitPrice: itemUnitPrice,
          discountPercent: itemDiscountPercent,
          discountAmount: itemDiscountAmount,
          lineTotal
        });

        // Deduct from Warehouse Stock (Promotional free units consume freeStock first)
        const deductFromFree = Math.min(availableFree, freeQty);
        const freeRemainder = freeQty - deductFromFree;
        const deductFromRegular = qty + freeRemainder;

        await changeStock(tx, product.id, { stock: -deductFromRegular, free: -deductFromFree });

        if (deductFromRegular > 0) {
          await tx.stockMovement.create({
            data: {
              productId: product.id,
              type: 'OUTBOUND',
              quantity: -deductFromRegular,
              isFreeIssue: false,
              notes: `Counter sales bill order (Regular stock)`
            }
          });
        }

        if (deductFromFree > 0) {
          await tx.stockMovement.create({
            data: {
              productId: product.id,
              type: 'OUTBOUND',
              quantity: -deductFromFree,
              isFreeIssue: true,
              notes: `Promotional free issue issued on counter sales (Cost: Rs. 0.00)`
            }
          });
        }
      }

      if (orderItemsToCreate.length === 0) {
        throw new Error('All bill item quantities are zero.');
      }

      // Process Returns & Damages
      let returnAmount = 0;
      const orderReturnsToCreate: any[] = [];
      if (Array.isArray(returnItems) && returnItems.length > 0) {
        for (const ret of returnItems) {
          const retQty = parseInt(ret.quantity, 10) || 0;
          if (retQty <= 0) continue;

          const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });

          // STRICT CHECK: Customer must have purchased this product in a completed bill
          if (customer && !isWalkIn(customer)) {
            const purchasedRecord = await tx.orderItem.findFirst({
              where: {
                productId: ret.productId,
                order: {
                  customerId: customer.id,
                  status: { not: 'CANCELLED' }
                }
              }
            });
            if (!purchasedRecord) {
              throw new Error(`Cannot return "${retProduct.name}": ${customer.name} has no completed purchase bill records for this product.`);
            }
          }
          const retUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
            ? parseFloat(ret.unitPrice)
            : retProduct.unitPrice;
          const retTotal = retQty * retUnitPrice;
          returnAmount += retTotal;
          const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

          orderReturnsToCreate.push({
            productId: retProduct.id,
            quantity: retQty,
            unitPrice: retUnitPrice,
            total: retTotal,
            returnType,
            reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
          });

          if (returnType === 'RESALE') {
            // Good condition items returned to inventory (warehouse stock)
            await changeStock(tx, retProduct.id, { stock: retQty });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return in good condition (Bill #${paperBillNumber || 'Counter'})`
              }
            });
          } else {
            // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
            await changeStock(tx, retProduct.id, { damage: retQty });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'DAMAGE_RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return - Damaged/Expired (Bill #${paperBillNumber || 'Counter'}: ${ret.reason || 'Damage'})`
              }
            });
          }
        }
      }

      const reqDiscountAmount = req.body.discountAmount !== undefined ? parseFloat(req.body.discountAmount) : null;
      const reqDiscountPercent = req.body.discountPercentage !== undefined ? parseFloat(req.body.discountPercentage) : null;

      const subtotalAfterItemDiscounts = Math.max(0, subtotal - totalItemDiscounts);
      let billDiscountAmount = 0;
      let finalDiscountPercentage = 0;

      if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
        billDiscountAmount = reqDiscountAmount;
        finalDiscountPercentage = subtotalAfterItemDiscounts > 0 ? (billDiscountAmount / subtotalAfterItemDiscounts) * 100 : 0;
      } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
        finalDiscountPercentage = reqDiscountPercent;
        billDiscountAmount = (subtotalAfterItemDiscounts * reqDiscountPercent) / 100;
      } else {
        finalDiscountPercentage = customer.discountPercentage || 0;
        billDiscountAmount = (subtotalAfterItemDiscounts * finalDiscountPercentage) / 100;
      }

      const totalDiscountAmount = totalItemDiscounts + billDiscountAmount;

      const reqAppliedCredit = req.body.appliedCreditAmount !== undefined ? parseFloat(req.body.appliedCreditAmount) : 0;
      const customerReturnCredit = customer.returnCreditBalance || 0;
      const appliedCreditAmount = Math.min(Math.max(0, reqAppliedCredit), customerReturnCredit);

      const netBeforeCredit = Math.max(0, subtotal - totalDiscountAmount - returnAmount);
      const netTotal = Math.max(0, netBeforeCredit - appliedCreditAmount);

      const isCheque = paymentMethod === 'CHEQUE';
      const rawPaid = isCheque
        ? netTotal
        : parseFloat(cashReceived !== undefined && cashReceived !== null && cashReceived !== '' ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0));
      // Never more than the bill: cash typed above the total is change given back, not money kept.
      const paidAmount = Math.min(netTotal, Number.isFinite(rawPaid) && rawPaid > 0 ? rawPaid : 0);
      // Worked out from the money, never taken from the request.
      const calculatedPaymentStatus = paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID');
      const balanceAmount = Math.max(0, netTotal - paidAmount);

      // Enforce Hard Credit Stop for registered customers if credit/unpaid
      let orderNotes = notes?.trim() || (walkInName ? `Walk-in: ${walkInName}` : 'Warehouse Direct Counter Sale');
      // A shop whose credit is frozen (bounced cheque) buys for cash only, unless the admin PIN is given.
      if (!isWalkIn(customer) && customer.creditFrozen && (balanceAmount > 0 || paymentMethod === 'CREDIT' || paymentMethod === 'CHEQUE')) {
        const authCheck = await verifyAdminCreditPasscode(req.body.adminOverridePasscode);
        if (!authCheck.authorized) {
          throw new Error(`HARD CREDIT STOP: ${customer.name}'s credit is frozen (${customer.creditFrozenReason || 'set by the office'}). Take cash, or enter the admin PIN to allow credit or cheque.`);
        }
        const frozenTag = `[Frozen-credit sale authorized by ${authCheck.name}]`;
        orderNotes = orderNotes ? `${orderNotes} | ${frozenTag}` : frozenTag;
      }
      if (!isWalkIn(customer) && (balanceAmount > 0 || paymentMethod === 'CREDIT')) {
        const unpaidCustomerOrders = await tx.order.findMany({
          where: {
            customerId: customer.id,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          select: {
            createdAt: true,
            netTotal: true,
            paidAmount: true,
            balanceAmount: true
          }
        });

        const sysSettings = getSettings();
        const maxAllowedDays = typeof sysSettings.maxCreditDays === 'number' && sysSettings.maxCreditDays > 0 ? sysSettings.maxCreditDays : 30;
        const nowMs = Date.now();
        const ONE_DAY_MS = 1000 * 60 * 60 * 24;
        let oldestDays = 0;
        for (const uOrder of unpaidCustomerOrders) {
          const dOpen = Math.max(0, Math.floor((nowMs - new Date(uOrder.createdAt).getTime()) / ONE_DAY_MS));
          if (dOpen > oldestDays) oldestDays = dOpen;
        }

        const isOverdue = oldestDays > maxAllowedDays;
        const isExceedLimit = (customer.creditLimit || 0) > 0 && ((customer.outstandingBalance || 0) + balanceAmount) > (customer.creditLimit || 0);

        if (isOverdue || isExceedLimit) {
          const { adminOverridePasscode } = req.body;
          const authCheck = await verifyAdminCreditPasscode(adminOverridePasscode);
          if (!authCheck.authorized) {
            const reason = isOverdue
              ? `Customer has unpaid bills ${oldestDays} days overdue (allowed credit terms: ${maxAllowedDays} days).`
              : `Customer outstanding balance will exceed credit limit (Rs. ${(customer.creditLimit || 0).toLocaleString()}).`;
            throw new Error(`HARD CREDIT STOP: ${reason} Admin Passcode is required to authorize credit sale. Or switch payment to CASH/CHEQUE.`);
          }
          const authTag = `[Credit Override Authorized by ${authCheck.name}]`;
          orderNotes = orderNotes ? `${orderNotes} | ${authTag}` : authTag;
        }
      }

      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const isPureReturn = (!Array.isArray(items) || items.length === 0) && returnAmount > 0;
      const isExchangeOrder = Boolean(req.body.isExchangeOrder) || ((Array.isArray(items) && items.length > 0) && (Array.isArray(returnItems) && returnItems.length > 0));
      const orderKind = isPureReturn ? 'RET' : (isExchangeOrder ? 'EXC' : 'ORD');
      const orderNumber = await nextDocumentNumber(tx, NUMBERS.order(orderKind, todayStr));

      const createdOrder = await tx.order.create({
        data: {
          orderNumber,
          paperBillNumber: paperBillNumber?.trim() || null,
          customerId: customer.id,
          distributorId: req.body.distributorId || ((req.headers['x-distributor-id'] as string) || '').trim() || null,
          lorryId: req.body.lorryId || null,
          routeId: req.body.routeId || customer.routeId || null,
          status: 'DELIVERED',
          paymentStatus: calculatedPaymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
          bankName: isCheque ? (bankName?.trim() || null) : null,
          chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
          subtotal,
          discountPercentage: finalDiscountPercentage,
          discountAmount: totalDiscountAmount,
          taxAmount: 0.0,
          returnAmount,
          appliedCreditAmount,
          isExchangeOrder,
          netTotal,
          cashReceived: isCheque ? 0 : paidAmount,
          paidAmount,
          balanceAmount,
          notes: orderNotes,
          items: {
            create: orderItemsToCreate
          },
          returns: {
            create: orderReturnsToCreate
          }
        } as any,
        include: {
          customer: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });

      // If paid by Cheque, create CustomerPayment for Cheque Management
      if (isCheque && netTotal > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        const rcptNum = await nextDocumentNumber(tx, NUMBERS.receipt(todayStr));

        const chqPayment = await tx.customerPayment.create({
          data: {
            receiptNumber: rcptNum,
            customerId: customer.id,
            amount: netTotal,
            paymentMethod: 'CHEQUE',
            chequeNumber: chequeNumber?.trim() || `CHQ-${createdOrder.orderNumber}`,
            bankName: bankName?.trim() || null,
            chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
            chequeStatus: 'PENDING',
            notes: `Counter Cheque Payment for ${createdOrder.orderNumber}`,
            collectedBy: 'Warehouse Counter',
            lorryId: null
          } as any
        });

        await tx.billPaymentAllocation.create({
          data: {
            paymentId: chqPayment.id,
            orderId: createdOrder.id,
            amount: netTotal,
            notes: `Counter bill payment via Cheque #${chequeNumber?.trim() || 'N/A'}`
          }
        });
      }

      // Record Stock Movement Outbound
      for (const item of orderItemsToCreate) {
        const totalOut = item.quantity + (item.freeQuantity || 0);
        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'OUTBOUND',
            quantity: -totalOut,
            referenceId: createdOrder.orderNumber,
            notes: `Counter Sale ${createdOrder.orderNumber} to ${customer.name}${item.freeQuantity ? ` (${item.freeQuantity} free promo)` : ''}`
          }
        });
      }

      // Deduct applied return credit or add surplus return credit to customer's account
      if (appliedCreditAmount > 0 && !isWalkIn(customer)) {
        await tx.customer.update({
          where: { id: customer.id },
          data: { returnCreditBalance: { decrement: appliedCreditAmount } }
        });
      }

      const billGross2 = Math.max(0, subtotal - totalDiscountAmount);
      const surplusReturnCredit2 = Math.max(0, returnAmount - billGross2);
      if (surplusReturnCredit2 > 0 && !isWalkIn(customer)) {
        await tx.customer.update({
          where: { id: customer.id },
          data: { returnCreditBalance: { increment: surplusReturnCredit2 } }
        });
      }

      // If credit given and customer is an account holder
      if (calculatedPaymentStatus !== 'PAID' && !isWalkIn(customer)) {
        const remainingCredit = balanceAmount;
        if (remainingCredit > 0) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { outstandingBalance: { increment: remainingCredit } }
          });
        }
      }

      // Settle previous bills if provided for warehouse direct customer
      const settledReceipts: any[] = [];
      if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0 && !isWalkIn(customer)) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        for (const prevBill of settlePreviousBills) {
          const prevPayAmount = parseFloat(prevBill.amount);
          if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: prevBill.orderId } });
          if (!targetOrder) continue;
          if (targetOrder.customerId !== customer.id || targetOrder.status === 'CANCELLED') {
            throw new Error(`Bill ${targetOrder.orderNumber} is not an open bill of this customer.`);
          }

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0
            ? targetOrder.balanceAmount
            : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(prevPayAmount, currentBal);
          if (applyAmt <= 0) continue;

          const rcptNum: string = await nextDocumentNumber(tx, NUMBERS.receipt(todayStr));

          const paymentReceipt: any = await tx.customerPayment.create({
            data: {
              receiptNumber: rcptNum,
              customerId: customer.id,
              amount: applyAmt,
              paymentMethod: prevBill.paymentMethod || 'CASH',
              notes: `Cleared Previous Bill ${targetOrder.orderNumber} at Sales Counter`,
              collectedBy: 'Warehouse Counter'
            }
          });

          await tx.billPaymentAllocation.create({
            data: {
              paymentId: paymentReceipt.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Counter knock-off on ${orderNumber}`
            }
          });

          const updatedPaid = currentPaid + applyAmt;
          const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
          const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: updatedPaid,
              balanceAmount: updatedBal,
              cashReceived: updatedPaid,
              paymentStatus: updatedStatus
            }
          });

          await tx.customer.update({
            where: { id: customer.id },
            data: { outstandingBalance: { decrement: applyAmt } }
          });

          settledReceipts.push(paymentReceipt);
        }
      }

      // Auto-verify Store Visit if billed by lorry
      if (req.body.lorryId) {
        try {
          const startOfToday = new Date();
          startOfToday.setHours(0, 0, 0, 0);
          const existingVisit = await tx.customerVisit.findFirst({
            where: {
              customerId: customer.id,
              lorryId: req.body.lorryId,
              date: { gte: startOfToday }
            }
          });

          if (existingVisit) {
            await tx.customerVisit.update({
              where: { id: existingVisit.id },
              data: {
                orderId: createdOrder.id,
                status: 'VERIFIED',
                notes: existingVisit.notes ? `${existingVisit.notes} | Billed ${createdOrder.orderNumber}` : `Billed ${createdOrder.orderNumber}`
              }
            });
          } else {
            await tx.customerVisit.create({
              data: {
                customerId: customer.id,
                lorryId: req.body.lorryId,
                date: new Date(),
                checkInTime: new Date(),
                checkOutTime: new Date(),
                durationMinutes: 5,
                status: 'VERIFIED',
                orderId: createdOrder.id,
                notes: `Order created: ${createdOrder.orderNumber}`
              }
            });
          }
        } catch (visitErr) {
          console.warn('[Visit Verify] Note:', visitErr);
        }
      }

      return {
        ...createdOrder,
        previousBillsSettled: settledReceipts
      };
    });

    res.status(201).json(newOrder);
  } catch (error: any) {
    sendStockError(res, error);
  }
});

// Update order status
// Cancel a bill (office only, admin PIN). Puts the goods back where they now are, takes the
// bill off the customer's balance and the lorry's day totals, and gives back any return credit
// the bill used. A bill another receipt has paid is refused until that receipt is voided, so
// money is never undone silently. Bills with returns or made from a pre-order can't be cancelled
// here. A cancelled bill stays cancelled.
app.patch('/api/orders/:id/status', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status, adminPasscode, reason } = req.body || {};

  try {
    if (req.authUser?.role === 'REP') {
      return res.status(403).json({ error: 'Only the office can cancel a bill.' });
    }
    if (status !== 'CANCELLED') {
      return res.status(400).json({ error: 'A bill can only be cancelled here.' });
    }
    const auth = await verifyAdminCreditPasscode(adminPasscode);
    if (!auth.authorized) {
      return res.status(403).json({ error: 'The admin PIN is needed to cancel a bill.' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      // Claim the bill first, so two cancels at once can't undo it twice.
      const claimed = await tx.order.updateMany({ where: { id, status: { not: 'CANCELLED' } }, data: { status: 'CANCELLED' } });
      if (claimed.count === 0) {
        await tx.order.findUniqueOrThrow({ where: { id } });
        throw new Error('This bill is already cancelled.');
      }
      const order = await tx.order.findUniqueOrThrow({
        where: { id },
        include: {
          items: { include: { product: true } },
          returns: true,
          customer: true,
          allocations: { include: { payment: { include: { allocations: true } } } }
        }
      });

      if (order.returns.length > 0) {
        throw new Error('Bills with returned goods can\'t be cancelled. Enter a correcting bill instead.');
      }
      const preOrder = await tx.preOrder.findFirst({ where: { OR: [{ orderId: id }, { fulfilledOrderId: id }] } });
      if (preOrder) {
        throw new Error(`This bill was made from pre-order ${preOrder.preOrderNumber} and can't be cancelled here.`);
      }

      // Payments: the bill's own cheque (not yet deposited) is voided with it. Any other receipt
      // must be voided first, so the money is dealt with on purpose.
      for (const alloc of order.allocations) {
        const pay: any = alloc.payment;
        const ownCheque = pay.paymentMethod === 'CHEQUE'
          && pay.allocations.length === 1
          && ['PENDING', 'BOUNCED', null].includes(pay.chequeStatus ?? null);
        if (!ownCheque) {
          throw new Error(`Receipt ${pay.receiptNumber} paid this bill${pay.paymentMethod === 'CHEQUE' ? ' with a cheque that is already ' + String(pay.chequeStatus).toLowerCase() : ''}. Void that receipt first (Customers → payment history), then cancel the bill.`);
        }
      }
      for (const alloc of order.allocations) {
        await tx.billPaymentAllocation.delete({ where: { id: alloc.id } });
        await tx.customerPayment.delete({ where: { id: alloc.paymentId } });
      }

      // Customer: the unpaid part comes off their balance; return credit the bill used comes back.
      if (!isWalkIn(order.customer)) {
        const data: any = {};
        if (order.balanceAmount > 0) data.outstandingBalance = { decrement: order.balanceAmount };
        if ((order.appliedCreditAmount || 0) > 0) data.returnCreditBalance = { increment: order.appliedCreditAmount };
        if (Object.keys(data).length) await tx.customer.update({ where: { id: order.customerId }, data });
      }

      // Goods: back on the lorry if its day is still open, otherwise into the warehouse.
      const openLoading = order.lorryId
        ? await tx.lorryLoading.findFirst({
            where: { lorryId: order.lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] }, date: { lte: order.createdAt } },
            orderBy: { date: 'desc' },
            include: { items: true }
          })
        : null;

      for (const item of order.items) {
        const qty = item.quantity || 0;
        const free = item.freeQuantity || 0;
        if (qty + free === 0) continue;
        if (openLoading && order.lorryId) {
          await tx.lorryStock.upsert({
            where: { lorryId_productId: { lorryId: order.lorryId, productId: item.productId } },
            update: { quantity: { increment: qty }, freeQuantity: { increment: free } },
            create: { lorryId: order.lorryId, productId: item.productId, quantity: qty, freeQuantity: free }
          });
          const line = openLoading.items.find(li => li.productId === item.productId);
          if (line) {
            await tx.lorryLoadingItem.update({
              where: { id: line.id },
              data: { soldQty: { decrement: Math.min(qty, line.soldQty) }, freeQty: { decrement: Math.min(free, line.freeQty || 0) } }
            });
          }
        } else {
          await changeStock(tx, item.productId, { stock: qty, free });
        }
        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'RETURN',
            quantity: qty + free,
            referenceId: order.orderNumber,
            notes: `Bill ${order.orderNumber} cancelled: ${qty}${free ? ` + ${free} free` : ''} put back ${openLoading ? 'on the lorry' : 'in the warehouse'}`
          }
        });
      }

      // The lorry's day totals no longer include this bill.
      if (openLoading) {
        const cashOnBill = order.paymentMethod === 'CHEQUE' ? 0 : (order.cashReceived || 0);
        const creditOnBill = order.paymentMethod === 'CHEQUE' ? 0 : (order.balanceAmount || 0);
        await tx.lorryLoading.update({
          where: { id: openLoading.id },
          data: {
            totalSoldItems: { decrement: Math.min(openLoading.totalSoldItems, order.items.reduce((a, it) => a + (it.quantity || 0), 0)) },
            totalFreeItems: { decrement: Math.min(openLoading.totalFreeItems, order.items.reduce((a, it) => a + (it.freeQuantity || 0), 0)) },
            totalSalesAmount: { decrement: Math.min(openLoading.totalSalesAmount, order.netTotal) },
            cashCollected: { decrement: Math.min(openLoading.cashCollected, cashOnBill) },
            creditGiven: { decrement: Math.min(openLoading.creditGiven, creditOnBill) }
          }
        });
      }

      const note = `[Cancelled by ${auth.name || 'admin'} on ${new Date().toLocaleString('en-GB')}${reason ? `: ${String(reason).trim()}` : ''}]`;
      return tx.order.update({
        where: { id },
        data: { notes: order.notes ? `${order.notes} | ${note}` : note },
        include: { customer: true, lorry: true, route: true, items: { include: { product: true } } }
      });
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Pre-orders: see server/preOrders.ts (registered near the top of this file).

// ========================================================
// 8. REPORTING & ANALYTICS (LORRY PERFORMANCE, ROUTES, CASH)
// ========================================================

// Dashboard statistics with date range support
// Distributor office: compare its own lorries/reps and routes over a period.
// Every query below runs inside the caller's distributor scope (see server/tenancy.ts).
// Notifications for the office dashboard bell: products at or below their minimum stock, and shops
// whose bills are past the credit terms, about to be, or over their credit limit. Scoped like every
// other query, so each distributor sees only its own.
app.get('/api/notifications', async (_req: Request, res: Response) => {
  try {
    const settings: any = getSettings();
    const creditDays = typeof settings.maxCreditDays === 'number' && settings.maxCreditDays > 0 ? settings.maxCreditDays : 30;
    const DUE_SOON_DAYS = 3;
    const DAY = 86_400_000;
    const now = Date.now();

    const [products, owing, unpaid, shopPreOrders] = await Promise.all([
      prisma.product.findMany({ where: { isRawMaterial: false }, select: { id: true, name: true, sku: true, currentStock: true, minStockAlert: true } }),
      prisma.customer.findMany({ where: { outstandingBalance: { gt: 0.009 } }, select: { id: true, name: true, phone: true, outstandingBalance: true, creditLimit: true, route: { select: { name: true } } } }),
      prisma.order.findMany({ where: { status: { not: 'CANCELLED' }, balanceAmount: { gt: 0.009 } }, select: { customerId: true, createdAt: true } }),
      // Orders shops placed through their order link and that nobody has loaded yet.
      prisma.preOrder.findMany({
        where: { source: 'SHOP', mode: 'RESERVATION', status: 'PENDING' },
        select: { id: true, preOrderNumber: true, createdAt: true, lorryId: true, customer: { select: { name: true, discountPercentage: true, route: { select: { name: true } } } }, items: { select: { quantity: true, lineTotal: true } } },
        orderBy: { createdAt: 'desc' },
        take: 50
      })
    ]);

    const lowStock = (await withBranchStock(prisma, products as any[]))
      .filter((p: any) => p.currentStock <= p.minStockAlert)
      .map((p: any) => ({ id: p.id, name: p.name, sku: p.sku, stock: p.currentStock, minimum: p.minStockAlert }))
      .sort((a: any, b: any) => a.stock - b.stock);

    const oldest = new Map<string, { at: number; bills: number }>();
    for (const o of unpaid) {
      const at = new Date(o.createdAt).getTime();
      const cur = oldest.get(o.customerId);
      oldest.set(o.customerId, { at: cur ? Math.min(cur.at, at) : at, bills: (cur?.bills || 0) + 1 });
    }

    const dueCustomers = owing.map(c => {
      const o = oldest.get(c.id);
      const daysOld = o ? Math.floor((now - o.at) / DAY) : 0;
      const daysLeft = creditDays - daysOld;
      const overLimit = c.creditLimit > 0 && c.outstandingBalance > c.creditLimit;
      const status = daysLeft < 0 ? 'OVERDUE' : daysLeft <= DUE_SOON_DAYS && o ? 'DUE_SOON' : overLimit ? 'OVER_LIMIT' : null;
      return status && {
        id: c.id, name: c.name, phone: c.phone, route: c.route?.name || null,
        balance: c.outstandingBalance, creditLimit: c.creditLimit, overLimit,
        unpaidBills: o?.bills || 0, oldestDays: daysOld, daysLeft, status
      };
    }).filter(Boolean).sort((a: any, b: any) => a.daysLeft - b.daysLeft || b.balance - a.balance);

    const shopOrders = shopPreOrders.map(p => {
      const sub = p.items.reduce((a, i) => a + i.lineTotal, 0);
      return {
      id: p.id, number: p.preOrderNumber, at: p.createdAt, shop: p.customer?.name || '', route: p.customer?.route?.name || null,
      units: p.items.reduce((a, i) => a + i.quantity, 0),
      // Same figure the shop and the Pre-Orders page show: after the shop's discount.
      total: Math.round((sub - (sub * (p.customer?.discountPercentage || 0)) / 100) * 100) / 100,
      needsLorry: !p.lorryId
    };
    });

    res.json({ creditDays, lowStock, dueCustomers, shopOrders });
  } catch (error: any) {
    console.error('[Notifications] Error:', error);
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

app.get('/api/reports/branch-analytics', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(7, parseInt(String(req.query.days || '30'), 10) || 30));
    const to = new Date();
    to.setHours(23, 59, 59, 999);
    const from = new Date(to);
    from.setDate(from.getDate() - (days - 1));
    from.setHours(0, 0, 0, 0);
    const monthStart = new Date(to.getFullYear(), to.getMonth(), 1);
    const bucket: 'day' | 'week' = days <= 31 ? 'day' : 'week';
    const COUNTER = 'COUNTER';

    const [lorries, routes, orders, monthOrders, payments, customers, expenses, lorryStocks, reps, inventory] = await Promise.all([
      prisma.lorry.findMany({ select: { id: true, vehicleNumber: true, driverName: true }, orderBy: { vehicleNumber: 'asc' } }),
      prisma.route.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      prisma.order.findMany({
        where: { status: { not: 'CANCELLED' }, createdAt: { gte: from, lte: to } },
        select: {
          lorryId: true, customerId: true, createdAt: true, netTotal: true, cashReceived: true, paymentMethod: true, returnAmount: true,
          customer: { select: { routeId: true } },
          items: { select: { productId: true, quantity: true, lineTotal: true, product: { select: { name: true } } } }
        }
      }),
      prisma.order.findMany({
        where: { status: { not: 'CANCELLED' }, createdAt: { gte: monthStart, lte: to }, lorryId: { not: null } },
        select: { lorryId: true, netTotal: true }
      }),
      prisma.customerPayment.findMany({ where: { createdAt: { gte: from, lte: to } }, select: { amount: true, lorryId: true } }),
      prisma.customer.findMany({ select: { id: true, routeId: true, outstandingBalance: true, creditLimit: true, code: true } }),
      prisma.expense.findMany({ where: { date: { gte: from, lte: to } }, select: { amount: true, lorryId: true } }),
      prisma.lorryStock.findMany({ select: { lorryId: true, quantity: true, product: { select: { unitPrice: true } } } }),
      prisma.user.findMany({ where: { role: 'REP', lorryId: { not: null } }, select: { fullName: true, lorryId: true, monthlyTarget: true } }),
      prisma.distributorInventory.findMany({ select: { stockQuantity: true, product: { select: { unitPrice: true } } } })
    ]);

    const round = (n: number) => Math.round(n * 100) / 100;
    const repByLorry = new Map(reps.map(r => [r.lorryId as string, r]));
    const blank = () => ({
      sales: 0, bills: 0, cashSales: 0, creditSales: 0, chequeSales: 0, collections: 0, returns: 0, expenses: 0,
      stockUnits: 0, stockValue: 0, monthSales: 0
    });
    const units = new Map<string, any>(lorries.map(l => {
      const rep = repByLorry.get(l.id);
      return [l.id, {
        id: l.id, kind: 'LORRY', name: rep?.fullName ? `${l.vehicleNumber} · ${rep.fullName}` : `${l.vehicleNumber} · ${l.driverName}`,
        vehicleNumber: l.vehicleNumber, repName: rep?.fullName || l.driverName, monthlyTarget: rep?.monthlyTarget || 0, ...blank()
      }];
    }));
    units.set(COUNTER, { id: COUNTER, kind: 'COUNTER', name: 'Counter sales', vehicleNumber: '', repName: '', monthlyTarget: 0, ...blank() });
    const unitOf = (lorryId: string | null | undefined) => units.get(lorryId && units.has(lorryId) ? lorryId : COUNTER);

    const routeStats = new Map<string, any>(routes.map(r => [r.id, { id: r.id, name: r.name, sales: 0, outstanding: 0, creditLimit: 0, customers: 0, _active: new Set<string>() }]));
    const NO_ROUTE = 'NO_ROUTE';
    routeStats.set(NO_ROUTE, { id: NO_ROUTE, name: 'No route', sales: 0, outstanding: 0, creditLimit: 0, customers: 0, _active: new Set<string>() });
    const routeOf = (routeId: string | null | undefined) => routeStats.get(routeId && routeStats.has(routeId) ? routeId : NO_ROUTE);

    const bucketCount = bucket === 'day' ? days : Math.ceil(days / 7);
    const trend = Array.from({ length: bucketCount }, (_, b) => {
      const start = new Date(from);
      start.setDate(start.getDate() + (bucket === 'day' ? b : b * 7));
      const row: Record<string, number | string> = { date: start.toISOString().slice(0, 10) };
      units.forEach((_u, id) => { row[id] = 0; });
      return row;
    });
    const bucketKey = (d: Date) => {
      const dayIndex = Math.floor((new Date(d).setHours(0, 0, 0, 0) - from.getTime()) / 86400000);
      return bucket === 'day' ? dayIndex : Math.floor(dayIndex / 7);
    };
    const productTotals = new Map<string, { name: string; total: number; units: number; byUnit: Record<string, number> }>();

    for (const o of orders) {
      const u = unitOf(o.lorryId);
      const net = o.netTotal || 0;
      u.sales += net;
      u.bills += 1;
      u.returns += o.returnAmount || 0;
      if (o.paymentMethod === 'CHEQUE') u.chequeSales += net;
      else {
        const cash = Math.min(Math.max(net, 0), Math.max(o.cashReceived || 0, 0));
        u.cashSales += cash;
        u.creditSales += Math.max(0, net - cash);
      }
      const b = bucketKey(o.createdAt);
      if (trend[b]) trend[b][u.id] = (trend[b][u.id] as number) + net;
      const r = routeOf(o.customer?.routeId);
      r.sales += net;
      r._active.add(o.customerId);
      for (const it of o.items) {
        const pt = productTotals.get(it.productId) || { name: it.product?.name || 'Unknown', total: 0, units: 0, byUnit: {} };
        pt.total += it.lineTotal || 0;
        pt.units += it.quantity || 0;
        pt.byUnit[u.id] = (pt.byUnit[u.id] || 0) + (it.lineTotal || 0);
        productTotals.set(it.productId, pt);
      }
    }
    for (const o of monthOrders) { const u = units.get(o.lorryId as string); if (u) u.monthSales += o.netTotal || 0; }
    for (const pmt of payments) unitOf(pmt.lorryId).collections += pmt.amount || 0;
    for (const e of expenses) unitOf(e.lorryId).expenses += e.amount || 0;
    for (const ls of lorryStocks) {
      const u = units.get(ls.lorryId);
      if (!u) continue;
      u.stockUnits += ls.quantity || 0;
      u.stockValue += (ls.quantity || 0) * (ls.product?.unitPrice || 0);
    }
    for (const c of customers) {
      if (c.code?.startsWith('WALK-IN')) continue;
      const r = routeOf(c.routeId);
      r.customers += 1;
      r.outstanding += c.outstandingBalance || 0;
      r.creditLimit += c.creditLimit || 0;
    }

    const unitList = [...units.values()]
      // Counter only when it was used; lorries always, so every lorry keeps its colour.
      .filter(u => u.kind === 'LORRY' || u.sales > 0 || u.collections > 0 || u.expenses > 0)
      .map(u => ({
        ...u,
        sales: round(u.sales), cashSales: round(u.cashSales), creditSales: round(u.creditSales), chequeSales: round(u.chequeSales),
        collections: round(u.collections), returns: round(u.returns), expenses: round(u.expenses),
        stockValue: round(u.stockValue), monthSales: round(u.monthSales),
        avgBill: u.bills ? round(u.sales / u.bills) : 0,
        returnRate: u.sales + u.returns > 0 ? round((u.returns / (u.sales + u.returns)) * 100) : 0,
        expenseRate: u.sales > 0 ? round((u.expenses / u.sales) * 100) : 0,
        targetPct: u.monthlyTarget > 0 ? round((u.monthSales / u.monthlyTarget) * 100) : null
      }));

    const routeList = [...routeStats.values()]
      .filter(r => r.id !== NO_ROUTE || r.customers > 0 || r.sales > 0)
      .map(({ _active, ...r }) => ({
        ...r, sales: round(r.sales), outstanding: round(r.outstanding), creditLimit: round(r.creditLimit),
        activeCustomers: _active.size, coverage: r.customers ? round((_active.size / r.customers) * 100) : 0
      }));

    const warehouseUnits = inventory.reduce((a, i) => a + (i.stockQuantity || 0), 0);
    const warehouseValue = round(inventory.reduce((a, i) => a + (i.stockQuantity || 0) * (i.product?.unitPrice || 0), 0));

    res.json({
      from: from.toISOString(), to: to.toISOString(), days, bucket, monthStart: monthStart.toISOString(),
      units: unitList, routes: routeList, trend,
      topProducts: [...productTotals.values()].sort((a, b) => b.total - a.total).slice(0, 8).map(p => ({ ...p, total: round(p.total) })),
      warehouse: { units: warehouseUnits, value: warehouseValue }
    });
  } catch (error: any) {
    console.error('[API Branch Analytics] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/reports/dashboard-stats', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));
    const distId = ((req.headers['x-distributor-id'] as string) || (req.query.distributorId as string) || '').trim();

    const orderWhere: any = {
      createdAt: {
        gte: startDate,
        lte: endDate
      }
    };
    if (distId) {
      orderWhere.distributorId = distId;
    }

    const [periodOrders, allProducts, customerBalances, lorries, periodExpenses, customerPaymentsPeriod, reps] = await Promise.all([
      // Totals need only a few numbers per bill; full bills are loaded below for the latest 15 only.
      prisma.order.findMany({
        where: orderWhere,
        select: { id: true, status: true, netTotal: true, cashReceived: true, balanceAmount: true, paymentMethod: true, lorryId: true },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.product.findMany(),
      prisma.customer.aggregate({
        _sum: { outstandingBalance: true }
      }),
      prisma.lorry.findMany({
        include: {
          route: true,
          lorryStocks: { select: { quantity: true } },
          loadings: {
            where: {
              date: {
                gte: startDate,
                lte: endDate
              }
            },
            orderBy: { date: 'desc' },
            select: { status: true, totalSalesAmount: true, cashCollected: true }
          }
        }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        }
      }),
      prisma.customerPayment.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        }
      }),
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      })
    ]);

    const branchProducts = await withBranchStock(prisma, allProducts as any[]);
    const lowStockProducts = branchProducts.filter((p: any) => p.currentStock <= p.minStockAlert);
    const validOrders = (periodOrders as any[]).filter((o: any) => o.status !== 'CANCELLED');
    const revenueToday = validOrders.reduce((acc: number, order: any) => acc + order.netTotal, 0);
    const cashToday = validOrders.reduce((acc: number, order: any) => acc + (order.cashReceived || 0), 0);
    const chequesToday = validOrders.filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, order: any) => acc + order.netTotal, 0);
    const creditToday = validOrders.reduce((acc: number, order: any) => {
      if (order.paymentMethod === 'CHEQUE') return acc;
      return acc + (order.balanceAmount !== undefined ? order.balanceAmount : Math.max(0, order.netTotal - (order.cashReceived || 0)));
    }, 0);
    const expensesToday = (periodExpenses as any[]).reduce((acc: number, exp: any) => acc + exp.amount, 0);
    const netProfitToday = revenueToday - expensesToday;
    const creditCollectionsToday = (customerPaymentsPeriod || []).reduce((acc: number, p: any) => acc + p.amount, 0);

    // Lorry fleet status breakdown
    const fleetStatus = (lorries as any[]).map((l: any) => {
      const activeLoading = l.loadings?.[0];
      const floatingStockUnits = (l.lorryStocks || []).reduce((a: number, b: any) => a + b.quantity, 0);
      const lorryExpenses = (periodExpenses as any[]).filter((e: any) => e.lorryId === l.id);
      const todayExpenses = lorryExpenses.reduce((acc: number, e: any) => acc + e.amount, 0);

      return {
        id: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || 'Unassigned',
        status: activeLoading ? (activeLoading.status === 'SETTLED' ? 'SETTLED' : 'ACTIVE') : 'READY_TO_LOAD',
        floatingStockUnits,
        todaySales: activeLoading?.totalSalesAmount || 0,
        todayCash: activeLoading?.cashCollected || 0,
        todayExpenses
      };
    });

    // Sales Reps live performance breakdown

    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const mtdOrders = await prisma.order.findMany({
      where: {
        createdAt: { gte: startOfMonth },
        status: { not: 'CANCELLED' }
      },
      select: {
        id: true,
        lorryId: true,
        netTotal: true
      }
    });

    const repLiveStatus = (reps as any[]).map((r: any) => {
      const repOrdersToday = validOrders.filter((o: any) => o.lorryId === r.lorryId);
      const todaySales = repOrdersToday.reduce((acc: number, o: any) => acc + o.netTotal, 0);
      const todayCash = repOrdersToday.reduce((acc: number, o: any) => acc + Math.min(o.netTotal, o.cashReceived || 0), 0);
      const todayCheque = repOrdersToday.filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
      const todayCredit = repOrdersToday.reduce((acc: number, o: any) => {
        if (o.paymentMethod === 'CHEQUE') return acc;
        return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
      }, 0);
      const todayBillsCount = repOrdersToday.length;

      const repMtdOrders = (mtdOrders as any[]).filter((o: any) => o.lorryId === r.lorryId);
      const monthToDateSales = repMtdOrders.reduce((acc: number, o: any) => acc + o.netTotal, 0);

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      const dailyAchievementPercentage = dailyTarget > 0 ? Math.round((todaySales / dailyTarget) * 100) : 0;
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      return {
        id: r.id,
        fullName: r.fullName,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || 'Assigned Route',
        todaySales,
        todayCash,
        todayCredit,
        todayCheque,
        todayBillsCount,
        dailyTarget,
        dailyAchievementPercentage,
        monthlyTarget,
        monthToDateSales,
        monthlyAchievementPercentage
      };
    });

    res.json({
      revenueToday,
      cashToday,
      creditToday,
      chequesToday,
      expensesToday,
      netProfitToday,
      creditCollectionsToday,
      ordersTodayCount: validOrders.length,
      lowStockCount: lowStockProducts.length,
      totalOutstanding: customerBalances._sum.outstandingBalance || 0,
      fleetStatus,
      repLiveStatus,
      recentOrders: await prisma.order.findMany({
        where: orderWhere,
        include: {
          customer: true,
          lorry: true,
          route: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: 15
      }),
      lowStockItems: lowStockProducts.slice(0, 5),
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Lorry Performance & Settlement Report with date filtering
app.get('/api/reports/lorry-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const loadingWhere: any = {};
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      const gte = from ? new Date(from as string) : undefined;
      const lte = to ? new Date(to as string) : undefined;
      loadingWhere.date = { gte, lte };
      orderWhere.createdAt = { gte, lte };
    }

    const [loadings, lorries, orders] = await Promise.all([
      prisma.lorryLoading.findMany({
        where: loadingWhere,
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: 100
      }),
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          lorryId: true,
          netTotal: true,
          cashReceived: true,
          createdAt: true
        }
      })
    ]);

    // Compute sales, cash, credit for each loading sheet
    const enrichedLoadings = loadings.map(load => {
      const loadDateStr = new Date(load.date).toISOString().slice(0, 10);
      const matchingOrders = orders.filter(o => 
        o.lorryId === load.lorryId && 
        new Date(o.createdAt).toISOString().slice(0, 10) === loadDateStr
      );

      const ordersTotal = matchingOrders.reduce((acc, o) => acc + (o.netTotal || 0), 0);
      const ordersCash = matchingOrders.reduce((acc, o) => acc + Math.min(o.netTotal || 0, o.cashReceived || 0), 0);

      const totalAllSales = Math.max(load.totalSalesAmount || 0, ordersTotal);
      const totalCashSales = load.cashCollected > 0 ? load.cashCollected : ordersCash;
      const totalCreditSale = load.creditGiven > 0 ? load.creditGiven : Math.max(0, totalAllSales - totalCashSales);

      return {
        ...load,
        totalAllSales,
        totalCashSales,
        totalCreditSale
      };
    });

    // Compute lorry-wise summaries
    const lorrySummaries = lorries.map(l => {
      const lorryLoads = enrichedLoadings.filter(ld => ld.lorryId === l.id);
      const lorryOrders = orders.filter(o => o.lorryId === l.id);

      const loadsSales = lorryLoads.reduce((sum, ld) => sum + ld.totalAllSales, 0);
      const loadsCash = lorryLoads.reduce((sum, ld) => sum + ld.totalCashSales, 0);
      const loadsCredit = lorryLoads.reduce((sum, ld) => sum + ld.totalCreditSale, 0);

      const ordersSales = lorryOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const ordersCash = lorryOrders.reduce((sum, o) => sum + Math.min(o.netTotal || 0, o.cashReceived || 0), 0);

      const totalAllSales = Math.max(loadsSales, ordersSales);
      const totalCashSales = loadsCash > 0 ? loadsCash : ordersCash;
      const totalCreditSale = loadsCredit > 0 ? loadsCredit : Math.max(0, totalAllSales - totalCashSales);
      const cashRatio = totalAllSales > 0 ? (totalCashSales / totalAllSales) * 100 : 0;
      const totalSoldItems = lorryLoads.reduce((sum, ld) => sum + ld.totalSoldItems, 0);

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        loadingsCount: lorryLoads.length,
        ordersCount: lorryOrders.length,
        totalAllSales,
        totalCashSales,
        totalCreditSale,
        cashRatio,
        totalSoldItems
      };
    });

    // Compute fleet-wide totals
    const totalAllSales = lorrySummaries.reduce((sum, l) => sum + l.totalAllSales, 0);
    const totalCashSales = lorrySummaries.reduce((sum, l) => sum + l.totalCashSales, 0);
    const totalCreditSale = lorrySummaries.reduce((sum, l) => sum + l.totalCreditSale, 0);
    const totalLoadedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalLoadedItems, 0);
    const totalSoldItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalSoldItems, 0);
    const totalFreeItems = enrichedLoadings.reduce((sum, ld) => sum + (ld.totalFreeItems || 0), 0);
    const totalReturnedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalReturnedItems, 0);

    const summary = {
      totalAllSales,
      totalCashSales,
      totalCreditSale,
      totalLoadedItems,
      totalSoldItems,
      totalFreeItems,
      totalReturnedItems,
      activeLorriesCount: lorries.length,
      totalLoadingsCount: enrichedLoadings.length
    };

    res.json({
      summary,
      lorrySummaries,
      loadings: enrichedLoadings
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Vehicle-wise Returns & Damages Report (Minimal, Clean & Clear)
app.get('/api/reports/vehicle-returns', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId } = req.query;
    const dateFilter: any = {};
    if (from || to) {
      if (from) dateFilter.gte = new Date(from as string);
      if (to) dateFilter.lte = new Date(to as string);
    }

    const orderWhere: any = {
      status: { not: 'CANCELLED' }
    };
    if (from || to) {
      orderWhere.createdAt = dateFilter;
    }
    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      if (lorryId === 'COUNTER') {
        orderWhere.lorryId = null;
      } else {
        orderWhere.lorryId = lorryId;
      }
    }

    const [lorries, returnRecords, loadings] = await Promise.all([
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      }),
      prisma.orderReturn.findMany({
        where: {
          order: orderWhere
        },
        include: {
          product: true,
          order: {
            include: {
              customer: true,
              lorry: { include: { route: true } },
              route: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorryLoading.findMany({
        where: (from || to) ? { date: dateFilter } : undefined,
        select: {
          id: true,
          lorryId: true,
          totalReturnedItems: true
        }
      })
    ]);

    // Map return records into flat details
    const returnDetails = returnRecords.map(r => ({
      id: r.id,
      orderId: r.orderId,
      orderNumber: r.order.orderNumber,
      paperBillNumber: r.order.paperBillNumber,
      date: r.createdAt.toISOString(),
      customerId: r.order.customerId,
      customerName: r.order.customer?.name || 'Customer',
      lorryId: r.order.lorryId,
      vehicleNumber: r.order.lorry?.vehicleNumber || (r.order.lorryId ? 'Unknown Lorry' : 'Warehouse Counter'),
      driverName: r.order.lorry?.driverName || (r.order.lorryId ? 'Driver' : 'Counter Sale'),
      routeName: r.order.route?.name || r.order.lorry?.route?.name || (r.order.lorryId ? 'Route' : 'Direct Counter'),
      productId: r.productId,
      productName: r.product?.name || 'Product',
      sku: r.product?.sku || '',
      unit: r.product?.unit || 'Unit',
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      total: r.total,
      returnType: (r.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE') as 'DAMAGE' | 'RESALE',
      reason: r.reason
    }));

    // Build vehicle-wise summaries
    const vehicleSummaries: any[] = lorries.map(l => {
      const vItems = returnDetails.filter(item => item.lorryId === l.id);
      const vOrders = new Set(vItems.map(i => i.orderId));

      const damageItems = vItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = vItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      const eveningUnsoldReturnsCount = loadings
        .filter(ld => ld.lorryId === l.id)
        .reduce((acc, ld) => acc + (ld.totalReturnedItems || 0), 0);

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount,
        billsWithReturnsCount: vOrders.size,
        items: vItems
      };
    });

    // Also include Counter returns if any or if specifically requested
    const counterItems = returnDetails.filter(item => !item.lorryId);
    if (counterItems.length > 0 || lorryId === 'COUNTER') {
      const counterOrders = new Set(counterItems.map(i => i.orderId));
      const damageItems = counterItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = counterItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      vehicleSummaries.push({
        lorryId: null,
        vehicleNumber: 'Warehouse Counter',
        driverName: 'Direct Walk-in / Office',
        routeName: 'Central Warehouse',
        routeCode: 'WH-01',
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount: 0,
        billsWithReturnsCount: counterOrders.size,
        items: counterItems
      });
    }

    // Filter if specific vehicle requested
    const filteredVehicles = (lorryId && lorryId !== 'ALL')
      ? vehicleSummaries.filter(v => (lorryId === 'COUNTER' ? v.lorryId === null : v.lorryId === lorryId))
      : vehicleSummaries;

    // Overall fleet totals
    const totalReturnValue = returnDetails.reduce((sum, i) => sum + i.total, 0);
    const totalDamageValue = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.total, 0);
    const totalDamageUnits = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.quantity, 0);
    const totalResaleValue = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.total, 0);
    const totalResaleUnits = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.quantity, 0);
    const totalEveningUnsoldUnits = loadings.reduce((sum, ld) => sum + (ld.totalReturnedItems || 0), 0);
    const totalVehiclesWithReturns = vehicleSummaries.filter(v => v.totalReturnsCount > 0).length;
    const totalBillsWithReturns = new Set(returnDetails.map(i => i.orderId)).size;

    res.json({
      summary: {
        totalReturnValue,
        totalDamageValue,
        totalDamageUnits,
        totalResaleValue,
        totalResaleUnits,
        totalEveningUnsoldUnits,
        totalVehiclesWithReturns,
        totalBillsWithReturns
      },
      vehicles: filteredVehicles,
      recentReturnItems: returnDetails
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Rep Performance, Targets & Route Distribution Report with date filtering
app.get('/api/reports/rep-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

    const [reps, ordersInPeriod, mtdOrders, customersInPeriod] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        include: {
          customer: true,
          lorry: { include: { route: true } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.order.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          lorryId: true,
          netTotal: true
        }
      }),
      prisma.customer.findMany({
        where: from || to ? {
          createdAt: {
            gte: from ? new Date(from as string) : undefined,
            lte: to ? new Date(to as string) : undefined
          }
        } : {},
        select: {
          id: true,
          routeId: true
        }
      })
    ]);

    // Build Rep Summaries
    const repSummaries = reps.map(r => {
      const repOrders = ordersInPeriod.filter(o => o.lorryId === r.lorryId);
      const periodSales = repOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const periodCash = repOrders.reduce((sum, o) => sum + Math.min(o.netTotal || 0, o.cashReceived || 0), 0);
      const periodCredit = Math.max(0, periodSales - periodCash);
      const cashRatio = periodSales > 0 ? (periodCash / periodSales) * 100 : 0;
      const ordersCount = repOrders.length;

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      const targetNewClients = r.targetNewClients || 5;

      const dailyAchievementPercentage = dailyTarget > 0 ? Math.round((periodSales / dailyTarget) * 100) : 0;

      const repMtdOrders = mtdOrders.filter(o => o.lorryId === r.lorryId);
      const monthToDateSales = repMtdOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      const newClientsCount = customersInPeriod.filter(c => c.routeId && c.routeId === r.lorry?.routeId).length;

      const statusBadge: 'MET_TARGET' | 'ON_TRACK' | 'IN_PROGRESS' =
        dailyAchievementPercentage >= 100
          ? 'MET_TARGET'
          : dailyAchievementPercentage >= 70
            ? 'ON_TRACK'
            : 'IN_PROGRESS';

      return {
        repId: r.id,
        fullName: r.fullName,
        username: r.username,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        lorryId: r.lorryId,
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || null,
        routeCode: r.lorry?.route?.code || null,
        dailyTarget,
        monthlyTarget,
        targetNewClients,
        periodSales,
        periodCash,
        periodCredit,
        cashRatio,
        ordersCount,
        dailyAchievementPercentage,
        monthToDateSales,
        monthlyAchievementPercentage,
        newClientsCount,
        statusBadge
      };
    });

    // Build Rep Orders Detailed Log
    const repOrders = ordersInPeriod.map(o => {
      const rep = reps.find(r => r.lorryId === o.lorryId);
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        paperBillNumber: o.paperBillNumber,
        customerId: o.customerId,
        customerName: o.customer?.name || 'Walk-in',
        customerCode: o.customer?.code || '',
        repId: rep?.id || null,
        repName: rep?.fullName || o.lorry?.driverName || 'Driver Rep',
        lorryId: o.lorryId,
        vehicleNumber: o.lorry?.vehicleNumber || null,
        routeName: o.lorry?.route?.name || (o as any).route?.name || null,
        netTotal: o.netTotal,
        cashReceived: o.cashReceived,
        paidAmount: o.paidAmount,
        balanceAmount: o.balanceAmount,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        chequeNumber: (o as any).chequeNumber || null,
        bankName: (o as any).bankName || null,
        createdAt: o.createdAt.toISOString()
      };
    });

    // Compute Summary totals across all reps
    const totalRepSales = repSummaries.reduce((sum, r) => sum + r.periodSales, 0);
    const totalRepCash = repSummaries.reduce((sum, r) => sum + r.periodCash, 0);
    const totalRepCredit = repSummaries.reduce((sum, r) => sum + r.periodCredit, 0);
    const totalRepBills = repSummaries.reduce((sum, r) => sum + r.ordersCount, 0);
    const totalDailyTarget = repSummaries.reduce((sum, r) => sum + r.dailyTarget, 0);
    const totalMonthlyTarget = repSummaries.reduce((sum, r) => sum + r.monthlyTarget, 0);
    const avgDailyAchievement =
      totalDailyTarget > 0 ? Math.round((totalRepSales / totalDailyTarget) * 100) : 0;
    const totalMtdSales = repSummaries.reduce((sum, r) => sum + r.monthToDateSales, 0);
    const avgMonthlyAchievement =
      totalMonthlyTarget > 0 ? Math.round((totalMtdSales / totalMonthlyTarget) * 100) : 0;

    const summary = {
      totalRepSales,
      totalRepCash,
      totalRepCredit,
      totalRepBills,
      totalDailyTarget,
      totalMonthlyTarget,
      avgDailyAchievement,
      avgMonthlyAchievement,
      activeRepsCount: repSummaries.filter(r => r.status === 'ACTIVE').length
    };

    res.json({
      summary,
      repSummaries,
      repOrders
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales summary by route with date filtering
app.get('/api/reports/route-sales', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const [routes, allOrders] = await Promise.all([
      prisma.route.findMany({
        include: {
          lorries: true,
          customers: true,
          orders: {
            where: orderWhere,
            include: { items: true }
          }
        },
        orderBy: { code: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          routeId: true,
          lorryId: true,
          customerId: true,
          netTotal: true,
          cashReceived: true,
          paymentMethod: true,
          paymentStatus: true
        }
      })
    ]);

    const routeSummaries = routes.map(r => {
      const lorryIds = new Set(r.lorries.map(l => l.id));
      const customerIds = new Set(r.customers.map(c => c.id));

      // Match orders for this route: directly by routeId, or by assigned lorry or assigned customer
      const routeOrders = allOrders.filter(o => 
        o.routeId === r.id || 
        (o.lorryId && lorryIds.has(o.lorryId)) || 
        (o.customerId && customerIds.has(o.customerId))
      );

      const totalSales = routeOrders.reduce((acc, o) => acc + (o.netTotal || 0), 0);
      const totalCash = routeOrders.reduce((acc, o) => acc + (o.cashReceived || 0), 0);
      const totalCredit = routeOrders.reduce((acc, o) => acc + Math.max(0, (o.netTotal || 0) - (o.cashReceived || 0)), 0);
      const totalBills = routeOrders.length;
      const cashBillsCount = routeOrders.filter(o => (o.cashReceived || 0) >= (o.netTotal || 0)).length;
      const creditBillsCount = routeOrders.filter(o => (o.cashReceived || 0) < (o.netTotal || 0)).length;

      return {
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description,
        lorry: r.lorries[0] || null,
        customerCount: r.customers.length,
        totalBills,
        cashBillsCount,
        creditBillsCount,
        totalSales,
        totalCash,
        totalCredit
      };
    });

    res.json(routeSummaries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// End-of-day sales summary
app.get('/api/reports/sales-summary', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId, routeId } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const where: any = {
      createdAt: {
        gte: startDate,
        lte: endDate
      }
    };

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const validOrders = orders.filter(o => o.status !== 'CANCELLED');
    const totalGross = validOrders.reduce((acc, o) => acc + o.subtotal, 0);
    const totalDiscounts = validOrders.reduce((acc, o) => acc + o.discountAmount, 0);
    const totalNet = validOrders.reduce((acc, o) => acc + o.netTotal, 0);
    const totalCash = validOrders.reduce((acc, o) => acc + o.cashReceived, 0);

    res.json({
      from: startDate.toISOString(),
      to: endDate.toISOString(),
      ordersCount: validOrders.length,
      totalGross,
      totalDiscounts,
      totalNet,
      totalCash,
      totalCredit: totalNet - totalCash,
      orders
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Stock movement history with date filtering
app.get('/api/reports/stock-movements', async (req: Request, res: Response) => {
  try {
    const { type, limit, from, to } = req.query;
    const where: any = {};
    if (type && typeof type === 'string' && type !== 'ALL') {
      where.type = type;
    }
    if (from || to) {
      where.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const movements = await prisma.stockMovement.findMany({
      where,
      include: { product: true },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : 100
    });

    res.json(movements);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Customer outstanding balances
app.get('/api/reports/customer-balances', async (_req: Request, res: Response) => {
  try {
    const customers = await prisma.customer.findMany({
      where: { outstandingBalance: { gt: 0 } },
      include: { route: true },
      orderBy: { outstandingBalance: 'desc' }
    });

    const totalOutstanding = customers.reduce((acc, c) => acc + c.outstandingBalance, 0);

    res.json({
      totalOutstanding,
      count: customers.length,
      customers
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Profit and Loss Statement with full financial breakdown & date filtering
app.get('/api/reports/profit-and-loss', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [orders, lorries, periodExpenses] = await Promise.all([
      prisma.order.findMany({
        where: {
          status: { not: 'CANCELLED' },
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: {
          items: {
            include: { product: true }
          },
          customer: true,
          lorry: {
            include: { route: true }
          },
          route: true
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorry.findMany({
        include: { route: true }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      })
    ]);

    let grossRevenue = 0;
    let discounts = 0;
    let netRevenue = 0;
    let cogs = 0;
    let freeIssueCost = 0;
    let totalUnitsSold = 0;
    let totalFreeUnits = 0;
    let cashCollected = 0;

    // Track product-level breakdown
    const productStatsMap = new Map<string, {
      productId: string;
      name: string;
      sku: string;
      category: string;
      unit: string;
      unitPrice: number;
      costPrice: number;
      unitsSold: number;
      unitsFree: number;
      revenue: number;
      cogs: number;
      freeCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Track channel breakdown
    const channelMap = new Map<string, {
      id: string;
      channelName: string;
      subtext: string;
      billsCount: number;
      netRevenue: number;
      cogs: number;
      freeIssueCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Initialize lorries in channel map
    for (const lorry of lorries) {
      channelMap.set(lorry.id, {
        id: lorry.id,
        channelName: lorry.vehicleNumber,
        subtext: `${lorry.driverName} • ${lorry.route?.name || 'Assigned Route'}`,
        billsCount: 0,
        netRevenue: 0,
        cogs: 0,
        freeIssueCost: 0,
        totalCost: 0,
        grossProfit: 0,
        margin: 0
      });
    }

    // Warehouse direct counter channel
    const COUNTER_CHANNEL_ID = 'warehouse-counter';
    channelMap.set(COUNTER_CHANNEL_ID, {
      id: COUNTER_CHANNEL_ID,
      channelName: 'Warehouse Sales Counter',
      subtext: 'Direct Counter & Walk-in Cash Sales',
      billsCount: 0,
      netRevenue: 0,
      cogs: 0,
      freeIssueCost: 0,
      totalCost: 0,
      grossProfit: 0,
      margin: 0
    });

    // Daily breakdown map
    const dailyMap = new Map<string, {
      date: string;
      revenue: number;
      cost: number;
      profit: number;
      margin: number;
    }>();

    for (const order of orders) {
      grossRevenue += order.subtotal;
      discounts += order.discountAmount;
      netRevenue += order.netTotal;
      cashCollected += order.cashReceived;

      const channelKey = order.lorryId || COUNTER_CHANNEL_ID;
      const channel = channelMap.get(channelKey);
      if (channel) {
        channel.billsCount += 1;
        channel.netRevenue += order.netTotal;
      }

      const dateKey = order.createdAt.toISOString().slice(0, 10);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      dayStat.revenue += order.netTotal;

      for (const item of order.items) {
        const prod = item.product;
        const soldQty = item.quantity;
        const freeQty = item.freeQuantity || 0;
        const itemCogs = soldQty * prod.costPrice;
        // Cost is NOT counted on free issues (free promotional units are acquired at Rs. 0.00 cost)
        const itemFreeCost = 0;
        const itemLineTotal = item.lineTotal;

        cogs += itemCogs;
        freeIssueCost += itemFreeCost;
        totalUnitsSold += soldQty;
        totalFreeUnits += freeQty;

        if (channel) {
          channel.cogs += itemCogs;
          channel.freeIssueCost += itemFreeCost;
          channel.totalCost += (itemCogs + itemFreeCost);
        }

        dayStat.cost += (itemCogs + itemFreeCost);

        // Product map
        let prodStat = productStatsMap.get(prod.id);
        if (!prodStat) {
          prodStat = {
            productId: prod.id,
            name: prod.name,
            sku: prod.sku,
            category: prod.category,
            unit: prod.unit,
            unitPrice: prod.unitPrice,
            costPrice: prod.costPrice,
            unitsSold: 0,
            unitsFree: 0,
            revenue: 0,
            cogs: 0,
            freeCost: 0,
            totalCost: 0,
            grossProfit: 0,
            margin: 0
          };
          productStatsMap.set(prod.id, prodStat);
        }

        prodStat.unitsSold += soldQty;
        prodStat.unitsFree += freeQty;
        prodStat.revenue += itemLineTotal;
        prodStat.cogs += itemCogs;
        prodStat.freeCost += itemFreeCost;
        prodStat.totalCost += (itemCogs + itemFreeCost);
      }
    }

    const totalCostOfSales = cogs + freeIssueCost;
    const grossProfit = netRevenue - totalCostOfSales;
    const grossProfitMargin = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
    const markupPercentage = totalCostOfSales > 0 ? (grossProfit / totalCostOfSales) * 100 : 0;
    const chequesCollected = (orders as any[]).filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
    const creditReceivables = (orders as any[]).reduce((acc: number, o: any) => {
      if (o.paymentMethod === 'CHEQUE') return acc;
      return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
    }, 0);

    // Process Operating Expenditures (OPEX)
    const totalExpenses = periodExpenses.reduce((acc, exp) => acc + exp.amount, 0);
    const netOperatingProfit = grossProfit - totalExpenses;
    const netProfitMargin = netRevenue > 0 ? (netOperatingProfit / netRevenue) * 100 : 0;

    let fleetExpenses = 0;
    let overheadExpenses = 0;
    const expenseCategoryMap = new Map<string, { category: string; amount: number; count: number }>();

    for (const exp of periodExpenses) {
      let catStat = expenseCategoryMap.get(exp.category);
      if (!catStat) {
        catStat = { category: exp.category, amount: 0, count: 0 };
        expenseCategoryMap.set(exp.category, catStat);
      }
      catStat.amount += exp.amount;
      catStat.count += 1;

      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        const channel = channelMap.get(exp.lorryId);
        if (channel) {
          (channel as any).expenses = ((channel as any).expenses || 0) + exp.amount;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // Add expense to daily breakdown
      const dateKey = exp.date.toISOString().slice(0, 10);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      (dayStat as any).expenses = ((dayStat as any).expenses || 0) + exp.amount;
    }

    // Compute margins and net channel profit for channels
    const channelBreakdown = Array.from(channelMap.values()).map(c => {
      c.grossProfit = c.netRevenue - c.totalCost;
      c.margin = c.netRevenue > 0 ? (c.grossProfit / c.netRevenue) * 100 : 0;
      const channelExp = (c as any).expenses || 0;
      (c as any).expenses = channelExp;
      (c as any).netProfit = c.grossProfit - channelExp;
      return c;
    });

    // Compute margins for products & sort by profit descending
    const productBreakdown = Array.from(productStatsMap.values()).map(p => {
      p.grossProfit = p.revenue - p.totalCost;
      p.margin = p.revenue > 0 ? (p.grossProfit / p.revenue) * 100 : 0;
      return p;
    }).sort((a, b) => b.grossProfit - a.grossProfit);

    // Daily breakdown sorted by date
    const dailyBreakdown = Array.from(dailyMap.values()).map(d => {
      d.profit = d.revenue - d.cost;
      d.margin = d.revenue > 0 ? (d.profit / d.revenue) * 100 : 0;
      return d;
    }).sort((a, b) => a.date.localeCompare(b.date));

    res.json({
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      },
      summary: {
        grossRevenue,
        discounts,
        netRevenue,
        cogs,
        freeIssueCost,
        totalCostOfSales,
        grossProfit,
        grossProfitMargin,
        markupPercentage,
        totalUnitsSold,
        totalFreeUnits,
        totalOrdersCount: orders.length,
        cashCollected,
        chequesCollected,
        creditReceivables,
        totalExpenses,
        netOperatingProfit,
        netProfitMargin,
        fleetExpenses,
        overheadExpenses
      },
      expensesByCategory: Array.from(expenseCategoryMap.values()),
      channelBreakdown,
      productBreakdown,
      dailyBreakdown
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 8.1 DISTRIBUTOR ENTERPRISE PERFORMANCE ANALYTICS
// ========================================================
app.get('/api/analytics/distributor-performance', async (req: Request, res: Response) => {
  try {
    const { from, to, timeframe, routeId } = req.query;

    const now = new Date();
    let startDate: Date;
    let endDate: Date;

    if (from && to) {
      startDate = new Date(from as string);
      endDate = new Date(to as string);
    } else if (timeframe === 'today') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    } else if (timeframe === 'week') {
      const d = new Date(now);
      d.setDate(d.getDate() - 7);
      startDate = new Date(d.setHours(0, 0, 0, 0));
      endDate = new Date(now.setHours(23, 59, 59, 999));
    } else if (timeframe === 'last_month') {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    } else if (timeframe === 'year') {
      startDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
    } else {
      // default: 'month' (Current month)
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    }

    const orderWhere: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startDate, lte: endDate }
    };
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      orderWhere.routeId = routeId;
    }

    const [
      orders,
      routes,
      lorries,
      reps,
      customers,
      visits
    ] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        include: {
          items: {
            include: { product: true }
          },
          returns: {
            include: { product: true }
          },
          customer: true,
          lorry: true,
          route: true
        },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.route.findMany({
        include: {
          lorries: true,
          customers: true
        }
      }),
      prisma.lorry.findMany({
        include: { route: true }
      }),
      prisma.user.findMany({
        where: { role: 'REP' },
        include: { lorry: { include: { route: true } } }
      }),
      prisma.customer.findMany({
        include: { route: true }
      }),
      prisma.customerVisit.findMany({
        where: {
          date: { gte: startDate, lte: endDate }
        }
      })
    ]);

    // 1. Executive Summary Calculations
    let grossRevenue = 0;
    let totalRevenue = 0;
    let discounts = 0;
    let returnsValue = 0;
    let cashSales = 0;
    let creditSales = 0;
    let chequeSales = 0;

    const activeCustomerSet = new Set<string>();
    const dailyMap = new Map<string, { date: string; label: string; sales: number; ordersCount: number; cash: number; credit: number }>();
    const productSalesMap = new Map<string, { id: string; sku: string; name: string; category: string; unitsSold: number; revenue: number }>();
    const categorySalesMap = new Map<string, { category: string; revenue: number; units: number }>();

    for (const order of orders) {
      grossRevenue += order.subtotal || 0;
      totalRevenue += order.netTotal || 0;
      discounts += order.discountAmount || 0;
      returnsValue += order.returnAmount || 0;

      if (order.customerId) {
        activeCustomerSet.add(order.customerId);
      }

      if (order.paymentMethod === 'CASH') {
        cashSales += order.netTotal;
      } else if (order.paymentMethod === 'CHEQUE') {
        chequeSales += order.netTotal;
      } else {
        creditSales += order.netTotal;
      }

      // Daily trend
      const dateKey = order.createdAt.toISOString().slice(0, 10);
      let dayItem = dailyMap.get(dateKey);
      if (!dayItem) {
        const dObj = new Date(order.createdAt);
        dayItem = {
          date: dateKey,
          label: dObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          sales: 0,
          ordersCount: 0,
          cash: 0,
          credit: 0
        };
        dailyMap.set(dateKey, dayItem);
      }
      dayItem.sales += order.netTotal;
      dayItem.ordersCount += 1;
      if (order.paymentMethod === 'CASH') dayItem.cash += order.netTotal;
      else dayItem.credit += order.netTotal;

      // Product sales
      for (const it of order.items) {
        const p = it.product;
        if (!p) continue;
        let pData = productSalesMap.get(p.id);
        if (!pData) {
          pData = {
            id: p.id,
            sku: p.sku,
            name: p.name,
            category: p.category || 'General',
            unitsSold: 0,
            revenue: 0
          };
          productSalesMap.set(p.id, pData);
        }
        pData.unitsSold += it.quantity;
        pData.revenue += it.lineTotal || (it.quantity * it.unitPrice);

        // Category
        const cat = p.category || 'General';
        let catData = categorySalesMap.get(cat);
        if (!catData) {
          catData = { category: cat, revenue: 0, units: 0 };
          categorySalesMap.set(cat, catData);
        }
        catData.revenue += it.lineTotal || (it.quantity * it.unitPrice);
        catData.units += it.quantity;
      }
    }

    const totalOrders = orders.length;
    const averageOrderValue = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
    const returnRate = grossRevenue > 0 ? +((returnsValue / grossRevenue) * 100).toFixed(2) : 0;
    const cashCollectionRate = totalRevenue > 0 ? +((cashSales / totalRevenue) * 100).toFixed(1) : 0;

    const totalOutstandingCredit = customers.reduce((sum, c) => sum + (c.outstandingBalance || 0), 0);
    const totalCreditLimit = customers.reduce((sum, c) => sum + (c.creditLimit || 0), 0);
    const totalCustomers = customers.length;
    const activeCustomers = activeCustomerSet.size;
    const coverageRate = totalCustomers > 0 ? +((activeCustomers / totalCustomers) * 100).toFixed(1) : 0;

    // Monthly Target calculation
    const baseTarget = reps.reduce((sum, r) => sum + (r.monthlyTarget || 0), 0);
    const monthlyTarget = baseTarget > 0 ? baseTarget : 1000000;
    const achievementPercentage = monthlyTarget > 0 ? +((totalRevenue / monthlyTarget) * 100).toFixed(1) : 0;

    const totalVisits = visits.length;
    const verifiedVisits = visits.filter(v => v.status === 'VERIFIED').length;
    const strikeRate = totalVisits > 0 ? +((totalOrders / totalVisits) * 100).toFixed(1) : 0;

    // 2. Route Matrix
    const routesData = routes.map(r => {
      const routeOrders = orders.filter(o => o.routeId === r.id);
      const routeSales = routeOrders.reduce((sum, o) => sum + o.netTotal, 0);
      const routeReturns = routeOrders.reduce((sum, o) => sum + o.returnAmount, 0);
      const activeOutlets = new Set(routeOrders.map(o => o.customerId)).size;
      const totalOutlets = r.customers.length;
      const coveragePct = totalOutlets > 0 ? +((activeOutlets / totalOutlets) * 100).toFixed(1) : 0;
      const outstandingCredit = r.customers.reduce((sum, c) => sum + (c.outstandingBalance || 0), 0);
      
      const routeTarget = (monthlyTarget / (routes.length || 1));
      const achievementPct = routeTarget > 0 ? +((routeSales / routeTarget) * 100).toFixed(1) : 0;
      const rReturnRate = routeSales > 0 ? +((routeReturns / routeSales) * 100).toFixed(2) : 0;

      const primaryLorry = r.lorries[0];
      const assignedRep = reps.find(rep => rep.lorryId === primaryLorry?.id);

      let status: 'TOP_PERFORMER' | 'ON_TRACK' | 'NEEDS_ATTENTION' = 'ON_TRACK';
      if (achievementPct >= 85) status = 'TOP_PERFORMER';
      else if (achievementPct < 50) status = 'NEEDS_ATTENTION';

      return {
        id: r.id,
        code: r.code,
        name: r.name,
        sales: Math.round(routeSales),
        ordersCount: routeOrders.length,
        target: Math.round(routeTarget),
        achievementPct,
        activeOutlets,
        totalOutlets,
        coveragePct,
        outstandingCredit: Math.round(outstandingCredit),
        returnsValue: Math.round(routeReturns),
        returnRate: rReturnRate,
        lorryNumber: primaryLorry?.vehicleNumber || 'Unassigned',
        repName: assignedRep?.fullName || primaryLorry?.driverName || 'No Rep Assigned',
        status
      };
    }).sort((a, b) => b.sales - a.sales);

    // 3. Sales Reps Leaderboard
    const repsData = reps.map((rep) => {
      const repOrders = orders.filter(o => o.lorryId === rep.lorryId);
      const achievedSales = repOrders.reduce((sum, o) => sum + o.netTotal, 0);
      const cashCollected = repOrders.filter(o => o.paymentMethod === 'CASH').reduce((sum, o) => sum + o.netTotal, 0);
      const creditIssued = repOrders.filter(o => o.paymentMethod === 'CREDIT').reduce((sum, o) => sum + o.netTotal, 0);
      const target = rep.monthlyTarget > 0 ? rep.monthlyTarget : (monthlyTarget / (reps.length || 1));
      const achievementPct = target > 0 ? +((achievedSales / target) * 100).toFixed(1) : 0;
      const averageBillValue = repOrders.length > 0 ? Math.round(achievedSales / repOrders.length) : 0;
      
      const repVisits = visits.filter(v => v.lorryId === rep.lorryId);
      const repStrike = repVisits.length > 0 ? +((repOrders.length / repVisits.length) * 100).toFixed(1) : 0;

      return {
        id: rep.id,
        fullName: rep.fullName,
        phone: rep.phone,
        lorryNumber: rep.lorry?.vehicleNumber || 'No Lorry',
        routeName: rep.lorry?.route?.name || 'Unassigned',
        monthlyTarget: Math.round(target),
        achievedSales: Math.round(achievedSales),
        achievementPct,
        ordersCount: repOrders.length,
        averageBillValue,
        cashCollected: Math.round(cashCollected),
        creditIssued: Math.round(creditIssued),
        strikeRate: repStrike,
        rank: 0
      };
    }).sort((a, b) => b.achievedSales - a.achievedSales);

    // Assign ranking
    repsData.forEach((r, idx) => { r.rank = idx + 1; });

    // 4. Credit Aging Breakdown
    const debtorCustomers = customers.filter(c => (c.outstandingBalance || 0) > 0);
    let currentBucket = { count: 0, amount: 0, label: '0-15 Days (Current)' };
    let bucket16to30 = { count: 0, amount: 0, label: '16-30 Days' };
    let bucket31to60 = { count: 0, amount: 0, label: '31-60 Days' };
    let bucketOver60 = { count: 0, amount: 0, label: '60+ Days (Overdue Alert)' };

    const nowTime = now.getTime();
    for (const c of debtorCustomers) {
      const updatedTime = new Date(c.updatedAt).getTime();
      const ageDays = Math.floor((nowTime - updatedTime) / (1000 * 60 * 60 * 24));
      const amt = c.outstandingBalance;

      if (ageDays <= 15) {
        currentBucket.count++;
        currentBucket.amount += amt;
      } else if (ageDays <= 30) {
        bucket16to30.count++;
        bucket16to30.amount += amt;
      } else if (ageDays <= 60) {
        bucket31to60.count++;
        bucket31to60.amount += amt;
      } else {
        bucketOver60.count++;
        bucketOver60.amount += amt;
      }
    }

    // Top 8 debtors
    const topDebtors = debtorCustomers
      .sort((a, b) => b.outstandingBalance - a.outstandingBalance)
      .slice(0, 8)
      .map(c => ({
        id: c.id,
        code: c.code,
        name: c.name,
        phone: c.phone,
        routeName: c.route?.name || 'Local Route',
        balance: Math.round(c.outstandingBalance),
        creditLimit: Math.round(c.creditLimit || 50000),
        ratio: +((c.outstandingBalance / (c.creditLimit || 50000)) * 100).toFixed(0)
      }));

    // 5. Products & Brand Movement
    const topProducts = Array.from(productSalesMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 6)
      .map(p => ({
        ...p,
        revenue: Math.round(p.revenue),
        percentage: totalRevenue > 0 ? +((p.revenue / totalRevenue) * 100).toFixed(1) : 0
      }));

    const categoryBreakdown = Array.from(categorySalesMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .map(c => ({
        ...c,
        revenue: Math.round(c.revenue),
        percentage: totalRevenue > 0 ? +((c.revenue / totalRevenue) * 100).toFixed(1) : 0
      }));

    const timeSeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return res.json({
      timeframe: (timeframe as string) || 'month',
      dateRange: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      },
      summary: {
        totalRevenue: Math.round(totalRevenue),
        grossRevenue: Math.round(grossRevenue),
        discounts: Math.round(discounts),
        returnsValue: Math.round(returnsValue),
        returnRate,
        totalOrders,
        averageOrderValue,
        cashSales: Math.round(cashSales),
        creditSales: Math.round(creditSales),
        chequeSales: Math.round(chequeSales),
        cashCollectionRate,
        totalOutstandingCredit: Math.round(totalOutstandingCredit),
        totalCreditLimit: Math.round(totalCreditLimit),
        totalCustomers,
        activeCustomers,
        coverageRate,
        monthlyTarget: Math.round(monthlyTarget),
        achievementPercentage,
        activeRoutesCount: routes.length,
        activeLorriesCount: lorries.filter(l => l.status === 'ACTIVE').length,
        activeRepsCount: reps.length,
        totalVisits,
        verifiedVisits,
        strikeRate
      },
      timeSeries,
      routes: routesData,
      reps: repsData,
      creditAging: {
        totalOutstanding: Math.round(totalOutstandingCredit),
        current: { count: currentBucket.count, amount: Math.round(currentBucket.amount), label: currentBucket.label },
        days16to30: { count: bucket16to30.count, amount: Math.round(bucket16to30.amount), label: bucket16to30.label },
        days31to60: { count: bucket31to60.count, amount: Math.round(bucket31to60.amount), label: bucket31to60.label },
        over60: { count: bucketOver60.count, amount: Math.round(bucketOver60.amount), label: bucketOver60.label },
        topDebtors
      },
      products: {
        topProducts,
        categoryBreakdown
      }
    });
  } catch (error: any) {
    console.error('[API Analytics] Distributor performance error:', error);
    return res.status(500).json({ error: error.message || 'Failed to load distributor performance analytics' });
  }
});

// ========================================================
// 9. EXPENSES & OPERATIONAL EXPENDITURES (OPEX)
// ========================================================

// List expenses with date, category, lorry, payment method & search filters
app.get('/api/expenses', async (req: Request, res: Response) => {
  try {
    const { from, to, category, lorryId, paymentMethod, search } = req.query;
    const where: any = {};

    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    if (category && typeof category === 'string' && category !== 'ALL') {
      where.category = category;
    }

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId === 'OVERHEAD' ? null : lorryId;
    }

    if (paymentMethod && typeof paymentMethod === 'string' && paymentMethod !== 'ALL') {
      where.paymentMethod = paymentMethod;
    }

    if (search && typeof search === 'string') {
      where.OR = [
        { title: { contains: search } },
        { expenseNumber: { contains: search } },
        { referenceNumber: { contains: search } },
        { paidTo: { contains: search } },
        { notes: { contains: search } }
      ];
    }

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        lorry: {
          include: { route: true }
        },
        loading: true
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
    });

    res.json(expenses);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Expense Summary KPIs & Category Breakdown
app.get('/api/expenses/summary', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [expenses, lorries] = await Promise.all([
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    const totalAmount = expenses.reduce((acc, exp) => acc + exp.amount, 0);
    const totalCount = expenses.length;

    let fleetExpenses = 0;
    let overheadExpenses = 0;

    const categoryMap = new Map<string, { category: string; amount: number; count: number }>();
    const lorryMap = new Map<string, { lorryId: string; vehicleNumber: string; driverName: string; amount: number; count: number }>();
    const paymentMap = new Map<string, number>();

    for (const l of lorries) {
      lorryMap.set(l.id, {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        amount: 0,
        count: 0
      });
    }

    for (const exp of expenses) {
      // By category
      let cat = categoryMap.get(exp.category);
      if (!cat) {
        cat = { category: exp.category, amount: 0, count: 0 };
        categoryMap.set(exp.category, cat);
      }
      cat.amount += exp.amount;
      cat.count += 1;

      // By lorry / fleet
      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        let lStat = lorryMap.get(exp.lorryId);
        if (lStat) {
          lStat.amount += exp.amount;
          lStat.count += 1;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // By payment method
      const currentPm = paymentMap.get(exp.paymentMethod) || 0;
      paymentMap.set(exp.paymentMethod, currentPm + exp.amount);
    }

    res.json({
      totalAmount,
      totalCount,
      fleetExpenses,
      overheadExpenses,
      byCategory: Array.from(categoryMap.values()).sort((a, b) => b.amount - a.amount),
      byLorry: Array.from(lorryMap.values()),
      byPaymentMethod: Array.from(paymentMap.entries()).map(([paymentMethod, amount]) => ({
        paymentMethod,
        amount
      }))
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single expense
app.get('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    if (!expense) {
      return res.status(404).json({ error: 'Expense record not found.' });
    }

    res.json(expense);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record a new Expense
app.post('/api/expenses', async (req: Request, res: Response) => {
  try {
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;
    await assertOwned('lorry', lorryId);

    if (!category || !title || amount === undefined || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: 'Valid category, title, and positive amount are required.' });
    }

    const expenseDate = date ? new Date(date) : new Date();
    const todayStr = expenseDate.toISOString().slice(0, 10).replace(/-/g, '');
    const expenseNumber = await nextDocumentNumber(prisma, NUMBERS.expense(todayStr));

    // Auto-link active loading if lorryId is specified without loadingId
    let finalLoadingId = loadingId || null;
    if (lorryId && !finalLoadingId) {
      const activeLoading = await prisma.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' }
      });
      if (activeLoading) {
        finalLoadingId = activeLoading.id;
      }
    }

    const created = await prisma.expense.create({
      data: {
        expenseNumber,
        category: category.trim().toUpperCase(),
        title: title.trim(),
        amount: parseFloat(amount),
        date: expenseDate,
        paymentMethod: paymentMethod || 'CASH',
        referenceNumber: referenceNumber?.trim() || null,
        paidTo: paidTo?.trim() || null,
        notes: notes?.trim() || null,
        lorryId: lorryId || null,
        loadingId: finalLoadingId
      },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    res.status(201).json(created);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update an Expense
app.put('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;
    await assertOwned('lorry', lorryId);

    const data: any = {};
    if (category !== undefined) data.category = category.trim().toUpperCase();
    if (title !== undefined) data.title = title.trim();
    if (amount !== undefined) {
      const numAmount = parseFloat(amount);
      if (isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ error: 'Amount must be a positive number.' });
      }
      data.amount = numAmount;
    }
    if (date !== undefined) data.date = new Date(date);
    if (paymentMethod !== undefined) data.paymentMethod = paymentMethod;
    if (referenceNumber !== undefined) data.referenceNumber = referenceNumber?.trim() || null;
    if (paidTo !== undefined) data.paidTo = paidTo?.trim() || null;
    if (notes !== undefined) data.notes = notes?.trim() || null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    if (loadingId !== undefined) data.loadingId = loadingId || null;

    const updated = await prisma.expense.update({
      where: { id },
      data,
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete an Expense
app.delete('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.expense.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    await prisma.expense.delete({
      where: { id }
    });
    res.json({ success: true, message: 'Expense record deleted.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 8. MANUFACTURING, BOM RECIPES & PRODUCTION RUNS
// ========================================================

// 1. List recipes with product and components
app.get('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { product: { name: { contains: search } } }
      ];
    }

    const recipes = await prisma.recipe.findMany({
      where,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        _count: { select: { productionRuns: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(recipes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Get single recipe by ID
app.get('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        productionRuns: {
          take: 10,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(recipe);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 3. Create a new BOM Recipe
app.post('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    if (!name || !productId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Recipe name, target finished product, and at least 1 raw material / component are required.' });
    }

    const code = await nextDocumentNumber(prisma, NUMBERS.recipe);

    const recipe = await prisma.recipe.create({
      data: {
        code,
        name: name.trim(),
        productId,
        outputYield: parseInt(outputYield || 1, 10),
        estimatedOverheadCost: parseFloat(estimatedOverheadCost || 0),
        notes: notes?.trim() || null,
        items: {
          create: items.map((it: any) => ({
            componentProductId: it.componentProductId,
            quantity: parseFloat(it.quantity || 1),
            notes: it.notes?.trim() || null
          }))
        }
      },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.status(201).json(recipe);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 4. Update a BOM Recipe
app.put('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    const data: any = {};
    if (name !== undefined) data.name = name.trim();
    if (productId !== undefined) data.productId = productId;
    if (outputYield !== undefined) data.outputYield = parseInt(outputYield, 10);
    if (estimatedOverheadCost !== undefined) data.estimatedOverheadCost = parseFloat(estimatedOverheadCost);
    if (notes !== undefined) data.notes = notes?.trim() || null;

    if (items && Array.isArray(items)) {
      // Replace items
      await prisma.recipeItem.deleteMany({ where: { recipeId: id } });
      data.items = {
        create: items.map((it: any) => ({
          componentProductId: it.componentProductId,
          quantity: parseFloat(it.quantity || 1),
          notes: it.notes?.trim() || null
        }))
      };
    }

    const updated = await prisma.recipe.update({
      where: { id },
      data,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 5. Delete a Recipe
app.delete('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.recipe.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    await prisma.recipe.delete({ where: { id } });
    res.json({ success: true, message: 'Recipe removed successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// 6. List Production Runs
app.get('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const { recipeId, status, from, to } = req.query;
    const where: any = {};
    if (recipeId && typeof recipeId === 'string' && recipeId !== 'ALL') where.recipeId = recipeId;
    if (status && typeof status === 'string' && status !== 'ALL') where.status = status;
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from as string);
      if (to) where.createdAt.lte = new Date(to as string);
    }

    const runs = await prisma.productionRun.findMany({
      where,
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(runs);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 7. Get single Production Run
app.get('/api/manufacturing/production-runs/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      }
    });
    res.json(run);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 8. Create & Execute a Production Run
app.post('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const {
      recipeId,
      targetQuantity,
      actualQuantity,
      overheadCost,
      producedBy,
      notes,
      completeImmediately = true
    } = req.body;

    const plannedQty = parseInt(targetQuantity, 10);
    if (isNaN(plannedQty) || plannedQty <= 0) {
      return res.status(400).json({ error: 'Valid positive target quantity required.' });
    }

    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id: recipeId },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    const outputQty = actualQuantity !== undefined ? parseInt(actualQuantity, 10) : plannedQty;
    const outputYield = recipe.outputYield || 1;
    const batchMultiplier = outputQty / outputYield;

    // Generate batch number BATCH-YYYYMMDD-XXXX
    const today = new Date();
    const dateStr = today.toISOString().slice(0, 10).replace(/-/g, '');
    const batchNumber = await nextDocumentNumber(prisma, NUMBERS.productionBatch(dateStr));

    // Calculate component quantities and costs
    let totalRawMaterialCost = 0;
    const itemsData = recipe.items.map((item) => {
      const requiredQty = item.quantity * batchMultiplier;
      const unitCost = item.componentProduct.costPrice || 0;
      const lineCost = requiredQty * unitCost;
      totalRawMaterialCost += lineCost;

      return {
        productId: item.componentProductId,
        plannedQuantity: requiredQty,
        actualQuantity: requiredQty,
        unitCost,
        lineCost
      };
    });

    const additionalOverhead = parseFloat(overheadCost !== undefined ? overheadCost : (recipe.estimatedOverheadCost * batchMultiplier)) || 0;
    const totalProductionCost = totalRawMaterialCost + additionalOverhead;
    const unitCost = outputQty > 0 ? (totalProductionCost / outputQty) : 0;

    const runStatus = completeImmediately ? 'COMPLETED' : 'IN_PROGRESS';

    // Execute in transaction
    const productionRun = await prisma.$transaction(async (tx) => {
      // Create ProductionRun record
      const run = await tx.productionRun.create({
        data: {
          batchNumber,
          recipeId,
          targetQuantity: plannedQty,
          actualQuantity: completeImmediately ? outputQty : 0,
          status: runStatus,
          totalRawMaterialCost,
          overheadCost: additionalOverhead,
          totalProductionCost,
          unitCost,
          producedBy: producedBy?.trim() || null,
          notes: notes?.trim() || null,
          startDate: today,
          completedAt: completeImmediately ? today : null,
          items: {
            create: itemsData
          }
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });

      if (completeImmediately) {
        // 1. Deduct raw materials from warehouse stock
        for (const item of itemsData) {
          await tx.product.update({
            where: { id: item.productId },
            data: {
              currentStock: { decrement: Math.round(item.actualQuantity) }
            }
          });

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'MANUFACTURING_CONSUMPTION',
              quantity: -Math.round(item.actualQuantity),
              referenceId: batchNumber,
              notes: `Consumed in production batch ${batchNumber} for ${recipe.product.name}`
            }
          });
        }

        // 2. Add finished product to warehouse stock and update costPrice
        await tx.product.update({
          where: { id: recipe.productId },
          data: {
            currentStock: { increment: outputQty },
            costPrice: unitCost > 0 ? parseFloat(unitCost.toFixed(2)) : undefined
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: recipe.productId,
            type: 'MANUFACTURING_OUTPUT',
            quantity: outputQty,
            referenceId: batchNumber,
            notes: `Manufactured ${outputQty} units in production batch ${batchNumber}`
          }
        });
      }

      return run;
    });

    res.status(201).json(productionRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 9. Complete an In-Progress Production Run
app.post('/api/manufacturing/production-runs/:id/complete', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { actualQuantity, notes } = req.body;

    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: { include: { product: true } },
        items: { include: { product: true } }
      }
    });

    if (run.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Production run is already marked as completed.' });
    }

    const outputQty = actualQuantity !== undefined ? parseInt(actualQuantity, 10) : run.targetQuantity;
    const completedAt = new Date();

    const updatedRun = await prisma.$transaction(async (tx) => {
      // 1. Deduct raw materials
      for (const item of run.items) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { decrement: Math.round(item.actualQuantity) }
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'MANUFACTURING_CONSUMPTION',
            quantity: -Math.round(item.actualQuantity),
            referenceId: run.batchNumber,
            notes: `Consumed in batch ${run.batchNumber}`
          }
        });
      }

      // 2. Add finished product
      await tx.product.update({
        where: { id: run.recipe.productId },
        data: {
          currentStock: { increment: outputQty },
          costPrice: run.unitCost > 0 ? parseFloat(run.unitCost.toFixed(2)) : undefined
        }
      });

      await tx.stockMovement.create({
        data: {
          productId: run.recipe.productId,
          type: 'MANUFACTURING_OUTPUT',
          quantity: outputQty,
          referenceId: run.batchNumber,
          notes: `Manufactured ${outputQty} units in batch ${run.batchNumber}`
        }
      });

      return tx.productionRun.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          actualQuantity: outputQty,
          completedAt,
          notes: notes !== undefined ? notes : run.notes
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });
    });

    res.json(updatedRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 10. Cancel a Production Run
app.post('/api/manufacturing/production-runs/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({ where: { id } });
    if (run.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Cannot cancel an already completed production run.' });
    }

    const updated = await prisma.productionRun.update({
      where: { id },
      data: { status: 'CANCELLED' }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 11. Manufacturing Summary Stats
app.get('/api/manufacturing/summary', async (_req: Request, res: Response) => {
  try {
    const [totalRuns, activeRecipes, completedRunsAgg] = await Promise.all([
      prisma.productionRun.count(),
      prisma.recipe.count(),
      prisma.productionRun.aggregate({
        where: { status: 'COMPLETED' },
        _sum: {
          actualQuantity: true,
          totalProductionCost: true
        }
      })
    ]);

    res.json({
      totalBatchesCount: totalRuns,
      totalUnitsManufactured: completedRunsAgg._sum.actualQuantity || 0,
      totalProductionCost: completedRunsAgg._sum.totalProductionCost || 0,
      activeRecipesCount: activeRecipes
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 8. GENERAL & BUSINESS SETTINGS
// ========================================================
// ========================================================
// 12. HR & PAYROLL MANAGEMENT (EMPLOYEES, ATTENDANCE, ADVANCES, PAYROLL)
// ========================================================

// 12.1 EMPLOYEES DIRECTORY
app.get('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    // Automatically detect and sync sales reps and lorry drivers from fleet into staff directory
    await syncFleetAndRepsToEmployees();

    const { department, status, search } = req.query;
    const where: any = {};

    if (department && department !== 'ALL') {
      where.department = department;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { fullName: { contains: q } },
        { callingName: { contains: q } },
        { employeeNumber: { contains: q } },
        { nicNumber: { contains: q } },
        { phone: { contains: q } },
        { designation: { contains: q } }
      ];
    }

    const employees = await prisma.employee.findMany({
      where,
      orderBy: { employeeNumber: 'asc' },
      include: {
        salaryAdvances: {
          where: { status: 'PENDING' }
        }
      }
    });

    res.json(employees);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Explicit endpoint to trigger Fleet & Rep sync
app.post('/api/hr/employees/sync', async (_req: Request, res: Response) => {
  try {
    await syncFleetAndRepsToEmployees();
    const count = await prisma.employee.count();
    res.json({ success: true, message: 'Staff directory successfully synced with fleet & reps', totalEmployees: count });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const employee = await prisma.employee.findUniqueOrThrow({
      where: { id },
      include: {
        attendances: {
          take: 31,
          orderBy: { date: 'desc' }
        },
        salaryAdvances: {
          orderBy: { date: 'desc' }
        },
        payrolls: {
          take: 12,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(employee);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.post('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;
    await assertOwned('user', userId);
    await assertOwned('lorry', lorryId);

    if (!fullName || !fullName.trim()) {
      return res.status(400).json({ error: 'Full name is required.' });
    }
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }
    if (!designation || !designation.trim()) {
      return res.status(400).json({ error: 'Designation / job role is required.' });
    }

    // Auto-generate employee number EMP-001, EMP-002...
    const employeeNumber = await nextDocumentNumber(prisma, NUMBERS.employee);

    const newEmployee = await prisma.employee.create({
      data: {
        employeeNumber,
        fullName: fullName.trim(),
        callingName: callingName?.trim() || null,
        nicNumber: nicNumber?.trim() || null,
        phone: phone.trim(),
        address: address?.trim() || null,
        designation: designation.trim(),
        department: department || 'SALES_FLEET',
        employmentType: employmentType || 'FULL_TIME',
        joinDate: joinDate ? new Date(joinDate) : new Date(),
        status: 'ACTIVE',
        basicSalary: parseFloat(basicSalary) || 0.0,
        dailyRate: parseFloat(dailyRate) || 0.0,
        otHourlyRate: parseFloat(otHourlyRate) || 0.0,
        allowances: parseFloat(allowances) || 0.0,
        commissionRate: parseFloat(commissionRate) || 0.0,
        bankName: bankName?.trim() || null,
        branchName: branchName?.trim() || null,
        accountNumber: accountNumber?.trim() || null,
        epfNumber: epfNumber?.trim() || null,
        userId: userId || null,
        lorryId: lorryId || null,
        notes: notes?.trim() || null
      }
    });

    res.status(201).json(newEmployee);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      status,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;
    await assertOwned('user', userId);
    await assertOwned('lorry', lorryId);

    const updated = await prisma.employee.update({
      where: { id },
      data: {
        fullName: fullName !== undefined ? fullName.trim() : undefined,
        callingName: callingName !== undefined ? callingName.trim() : undefined,
        nicNumber: nicNumber !== undefined ? nicNumber.trim() : undefined,
        phone: phone !== undefined ? phone.trim() : undefined,
        address: address !== undefined ? address.trim() : undefined,
        designation: designation !== undefined ? designation.trim() : undefined,
        department: department !== undefined ? department : undefined,
        employmentType: employmentType !== undefined ? employmentType : undefined,
        joinDate: joinDate ? new Date(joinDate) : undefined,
        status: status !== undefined ? status : undefined,
        basicSalary: basicSalary !== undefined ? parseFloat(basicSalary) : undefined,
        dailyRate: dailyRate !== undefined ? parseFloat(dailyRate) : undefined,
        otHourlyRate: otHourlyRate !== undefined ? parseFloat(otHourlyRate) : undefined,
        allowances: allowances !== undefined ? parseFloat(allowances) : undefined,
        commissionRate: commissionRate !== undefined ? parseFloat(commissionRate) : undefined,
        bankName: bankName !== undefined ? bankName.trim() : undefined,
        branchName: branchName !== undefined ? branchName.trim() : undefined,
        accountNumber: accountNumber !== undefined ? accountNumber.trim() : undefined,
        epfNumber: epfNumber !== undefined ? epfNumber.trim() : undefined,
        userId: userId !== undefined ? userId : undefined,
        lorryId: lorryId !== undefined ? lorryId : undefined,
        notes: notes !== undefined ? notes.trim() : undefined
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payrollCount = await prisma.payroll.count({ where: { employeeId: id } });

    if (payrollCount > 0) {
      // Soft-delete to preserve payroll audit history
      const updated = await prisma.employee.update({
        where: { id },
        data: { status: 'TERMINATED' }
      });
      return res.json({ message: `Employee record archived and set to TERMINATED due to existing payroll history.`, employee: updated });
    }

    await prisma.employee.delete({ where: { id } });
    res.json({ message: 'Employee deleted successfully.' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.2 DAILY ATTENDANCE
app.get('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { date } = req.query;
    const targetDate = date ? new Date(date as string) : new Date();
    targetDate.setHours(0, 0, 0, 0);

    const nextDate = new Date(targetDate);
    nextDate.setDate(nextDate.getDate() + 1);
    const isPastDay = targetDate < startOfDay(new Date());

    const [activeEmployees, attendances] = await Promise.all([
      prisma.employee.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { employeeNumber: 'asc' }
      }),
      prisma.attendance.findMany({
        where: {
          date: {
            gte: targetDate,
            lt: nextDate
          }
        },
        include: { employee: true }
      })
    ]);
    const autoIds = await autoTrackedEmployeeIds(activeEmployees);

    // Merge so every active employee has an entry for the day. Reps come from the app:
    // no check-in means absent (or "not checked in yet" today).
    const attendanceMap = new Map<string, any>(attendances.map((a: any) => [a.employeeId, a]));
    const merged = activeEmployees.map((emp: any) => {
      const record = attendanceMap.get(emp.id);
      const auto = autoIds.has(emp.id);
      return {
        employeeId: emp.id,
        employee: emp,
        attendanceId: record?.id || null,
        date: targetDate.toISOString(),
        autoTracked: auto,
        awaitingCheckIn: auto && !record && !isPastDay,
        status: record?.status || (auto ? 'ABSENT' : 'PRESENT'),
        checkInTime: record?.checkInTime || '',
        checkOutTime: record?.checkOutTime || '',
        dutyHours: record?.dutyHours || 0,
        otHours: record?.otHours || 0.0,
        notes: record?.notes || ''
      };
    });

    const count = (status: string) => merged.filter(m => (m.attendanceId || m.autoTracked) && !m.awaitingCheckIn && m.status === status).length;
    res.json({
      date: targetDate.toISOString(),
      attendances: merged,
      summary: {
        total: activeEmployees.length,
        present: count('PRESENT'),
        halfDay: count('HALF_DAY'),
        absent: count('ABSENT'),
        leave: count('LEAVE'),
        unmarked: merged.filter(m => !m.attendanceId && (!m.autoTracked || m.awaitingCheckIn)).length
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// One employee's attendance for a month, day by day, for the HR calendar view. Reps' days
// without a check-in show as absent (working days only, from their join date, before today).
app.get('/api/hr/attendance/calendar/:employeeId', async (req: Request, res: Response) => {
  try {
    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: req.params.employeeId } });
    const now = new Date();
    const month = parseInt(String(req.query.month || ''), 10) || now.getMonth() + 1;
    const year = parseInt(String(req.query.year || ''), 10) || now.getFullYear();
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);

    const records = await prisma.attendance.findMany({
      where: { employeeId: employee.id, date: { gte: monthStart, lte: monthEnd } },
      orderBy: { date: 'asc' }
    });
    const autoTracked = (await autoTrackedEmployeeIds([employee])).has(employee.id);
    const pad = (n: number) => String(n).padStart(2, '0');
    const key = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const byDay = new Map(records.map(r => [key(new Date(r.date)), r]));
    const today = startOfDay(now);
    const joined = employee.joinDate ? startOfDay(new Date(employee.joinDate)) : null;

    const days: { date: string; weekday: number; state: string; recorded: boolean; checkInTime: string | null; checkOutTime: string | null; dutyHours: number; otHours: number; notes: string | null }[] = [];
    for (let d = new Date(monthStart); d <= monthEnd; d.setDate(d.getDate() + 1)) {
      const k = key(d);
      const r = byDay.get(k);
      let state: string;
      if (r) state = r.status;
      else if (d > today) state = 'FUTURE';
      else if (joined && d < joined) state = 'BEFORE_JOIN';
      else if (d.getDay() === 0) state = 'DAY_OFF';
      else if (autoTracked) state = d.getTime() === today.getTime() ? 'AWAITING' : 'ABSENT';
      else state = 'UNMARKED';
      days.push({
        date: k,
        weekday: d.getDay(),
        state,
        recorded: Boolean(r),
        checkInTime: r?.checkInTime || null,
        checkOutTime: r?.checkOutTime || null,
        dutyHours: r?.dutyHours || 0,
        otHours: r?.otHours || 0,
        notes: r?.notes || null
      });
    }
    const count = (st: string) => days.filter(d => d.state === st).length;
    res.json({
      employee,
      autoTracked,
      month,
      year,
      days,
      totals: {
        present: count('PRESENT'),
        halfDay: count('HALF_DAY'),
        absent: count('ABSENT'),
        leave: count('LEAVE'),
        unmarked: count('UNMARKED'),
        dutyHours: Math.round(days.reduce((a, d) => a + d.dutyHours, 0) * 10) / 10,
        otHours: Math.round(days.reduce((a, d) => a + d.otHours, 0) * 10) / 10
      }
    });
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

/**
 * Saves one hand-marked attendance row. Rep rows are automatic: only leave can be marked, and
 * only on a day they did not check in. Returns null when the row was left unchanged.
 */
async function saveManualAttendance(
  row: { employeeId: string; status?: string; checkInTime?: string; checkOutTime?: string; otHours?: unknown; notes?: string },
  day: Date,
  autoTracked: boolean
) {
  const status = row.status || 'PRESENT';
  const where = { employeeId_date: { employeeId: row.employeeId, date: day } };
  if (autoTracked) {
    const existing = await prisma.attendance.findUnique({ where });
    if (existing?.checkInTime) return null;
    if (status === 'LEAVE') {
      return prisma.attendance.upsert({
        where,
        update: { status: 'LEAVE', notes: row.notes || existing?.notes || null },
        create: { employeeId: row.employeeId, date: day, status: 'LEAVE', notes: row.notes || null }
      });
    }
    // Taking leave back: the day returns to "no check-in" (absent).
    if (existing?.status === 'LEAVE') await prisma.attendance.delete({ where: { id: existing.id } });
    return null;
  }
  // Times are only changed when given, so saving the sheet never clears recorded times.
  return prisma.attendance.upsert({
    where,
    update: {
      status,
      checkInTime: row.checkInTime !== undefined ? row.checkInTime || null : undefined,
      checkOutTime: row.checkOutTime !== undefined ? row.checkOutTime || null : undefined,
      otHours: parseFloat(String(row.otHours)) || 0.0,
      notes: row.notes !== undefined ? row.notes || null : undefined
    },
    create: {
      employeeId: row.employeeId,
      date: day,
      status,
      checkInTime: row.checkInTime || null,
      checkOutTime: row.checkOutTime || null,
      otHours: parseFloat(String(row.otHours)) || 0.0,
      notes: row.notes || null
    }
  });
}

app.post('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { employeeId, date, status, checkInTime, checkOutTime, otHours, notes } = req.body;
    if (!employeeId) {
      return res.status(400).json({ error: 'Employee ID is required.' });
    }
    await assertOwned('employee', employeeId);
    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    const attendanceDate = date ? new Date(date) : new Date();
    attendanceDate.setHours(0, 0, 0, 0);

    const autoTracked = (await autoTrackedEmployeeIds([employee])).has(employee.id);
    if (autoTracked && status !== 'LEAVE') {
      return res.status(400).json({ error: AUTO_ATTENDANCE_MESSAGE });
    }
    const record = await saveManualAttendance({ employeeId, status, checkInTime, checkOutTime, otHours, notes }, attendanceDate, autoTracked);
    if (!record) return res.status(400).json({ error: AUTO_ATTENDANCE_MESSAGE });
    res.json(record);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/attendance/bulk', async (req: Request, res: Response) => {
  try {
    const { date, records, markAllPresent } = req.body;
    if (Array.isArray(records)) for (const r of records) await assertOwned('employee', r?.employeeId);
    const attendanceDate = date ? new Date(date) : new Date();
    attendanceDate.setHours(0, 0, 0, 0);

    const activeEmployees = await prisma.employee.findMany({ where: { status: 'ACTIVE' } });
    const autoIds = await autoTrackedEmployeeIds(activeEmployees);

    let rowsToProcess = records;
    if (markAllPresent) {
      // Reps are marked present by their own check-in, not by this button.
      rowsToProcess = activeEmployees.filter((emp: any) => !autoIds.has(emp.id)).map((emp: any) => ({
        employeeId: emp.id,
        status: 'PRESENT',
        otHours: 0,
        notes: 'Bulk marked present'
      }));
    }

    if (!Array.isArray(rowsToProcess) || rowsToProcess.length === 0) {
      return res.status(400).json({ error: 'No attendance records provided.' });
    }

    // Rep rows from other employees lists (not active now) are still automatic.
    const extraIds = rowsToProcess.map((r: any) => r?.employeeId).filter((id: any) => id && !activeEmployees.some(e => e.id === id));
    if (extraIds.length) {
      const extra = await prisma.employee.findMany({ where: { id: { in: extraIds } } });
      for (const id of await autoTrackedEmployeeIds(extra)) autoIds.add(id);
    }

    let saved = 0;
    let automatic = 0;
    for (const r of rowsToProcess) {
      if (!r?.employeeId) continue;
      const auto = autoIds.has(r.employeeId);
      const rec = await saveManualAttendance(r, attendanceDate, auto);
      if (rec && !auto) saved++;
      if (auto) automatic++;
    }

    res.json({
      message: `Saved attendance for ${saved} staff member(s).${automatic ? ` ${automatic} rep(s) are marked automatically from their app check-in.` : ''}`,
      count: saved,
      automatic
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.3 SALARY ADVANCES (WIRED TO OPEX & PAYROLL)
app.get('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, status } = req.query;
    const where: any = {};

    if (employeeId && employeeId !== 'ALL') {
      where.employeeId = employeeId;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    const advances = await prisma.salaryAdvance.findMany({
      where,
      include: { employee: true, payroll: true },
      orderBy: { date: 'desc' }
    });

    res.json(advances);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, amount, date, reason, paymentMethod, notes, syncToExpense = true } = req.body;

    const advAmount = parseFloat(amount);
    if (!employeeId || isNaN(advAmount) || advAmount <= 0) {
      return res.status(400).json({ error: 'Valid employee and positive advance amount required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const advanceNumber = await nextDocumentNumber(prisma, NUMBERS.salaryAdvance(todayStr));
    const advanceDate = date ? new Date(date) : new Date();

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Salary Advance Record
      const newAdvance = await tx.salaryAdvance.create({
        data: {
          advanceNumber,
          employeeId,
          amount: advAmount,
          date: advanceDate,
          reason: reason?.trim() || 'Mid-month cash advance',
          paymentMethod: paymentMethod || 'CASH',
          status: 'PENDING',
          notes: notes?.trim() || null
        },
        include: { employee: true }
      });

      // 2. WIRED TO WHOLE APP: Auto-create Expense entry under SALARIES so cash outflow is tracked immediately
      if (syncToExpense) {
        const expenseNumber = await nextDocumentNumber(tx, NUMBERS.expense(todayStr));

        await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary Advance: ${employee.fullName} (${advanceNumber})`,
            amount: advAmount,
            date: advanceDate,
            paymentMethod: paymentMethod || 'CASH',
            referenceNumber: advanceNumber,
            paidTo: employee.fullName,
            notes: `Salary advance issued to ${employee.designation} ${employee.fullName}. Reason: ${reason || 'N/A'}`,
            lorryId: employee.lorryId || null
          }
        });
      }

      return newAdvance;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/advances/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const advance = await prisma.salaryAdvance.findUniqueOrThrow({ where: { id } });

    if (advance.status === 'DEDUCTED') {
      return res.status(400).json({ error: 'Cannot delete advance that has already been deducted in a settled payroll.' });
    }

    // Delete advance and any auto-created expense linked via referenceNumber
    await prisma.$transaction(async (tx) => {
      await tx.expense.deleteMany({
        where: { referenceNumber: advance.advanceNumber }
      });
      await tx.salaryAdvance.delete({ where: { id } });
    });

    res.json({ message: `Salary advance ${advance.advanceNumber} voided successfully.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.4 PAYROLL PROCESSING & AUTOMATIC COMMISSION / EXPENSE WIRING
app.get('/api/hr/payroll', async (req: Request, res: Response) => {
  try {
    const { month, year, employeeId } = req.query;
    const where: any = {};

    if (month) where.month = parseInt(month as string, 10);
    if (year) where.year = parseInt(year as string, 10);
    if (employeeId && employeeId !== 'ALL') where.employeeId = employeeId;

    const payrolls = await prisma.payroll.findMany({
      where,
      include: {
        employee: true,
        salaryAdvances: true
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(payrolls);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// PREVIEW SALARY CALCULATION FOR AN EMPLOYEE BEFORE FINALIZING
app.get('/api/hr/payroll/preview/:employeeId', async (req: Request, res: Response) => {
  try {
    const { employeeId } = req.params;
    const month = req.query.month ? parseInt(req.query.month as string, 10) : new Date().getMonth() + 1;
    const year = req.query.year ? parseInt(req.query.year as string, 10) : new Date().getFullYear();

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Date bounds for the month
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Attendance aggregation
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        date: { gte: startOfMonth, lte: endOfMonth }
      }
    });

    const workedDays = attendances.filter((a: any) => a.status === 'PRESENT').length + (attendances.filter((a: any) => a.status === 'HALF_DAY').length * 0.5);
    const autoTracked = (await autoTrackedEmployeeIds([employee])).has(employee.id);
    // Reps: a working day with no check-in counts as absent.
    const absentDays = attendances.filter((a: any) => a.status === 'ABSENT').length
      + (autoTracked ? missedCheckInDays(attendances, startOfMonth, endOfMonth, employee.joinDate) : 0);
    const leaveDays = attendances.filter((a: any) => a.status === 'LEAVE').length;
    const totalOtHours = attendances.reduce((acc: number, a: any) => acc + (a.otHours || 0), 0);
    const dutyHours = attendances.reduce((acc: number, a: any) => acc + (a.dutyHours || 0), 0);
    const checkIns = attendances.filter((a: any) => a.checkInTime).length;

    // 2. Earnings calculation
    let basicSalary = employee.basicSalary;
    if (employee.employmentType === 'DAILY_WAGE' && employee.dailyRate > 0) {
      basicSalary = employee.dailyRate * workedDays;
    }

    const otAmount = totalOtHours * (employee.otHourlyRate || 0);
    const allowances = employee.allowances || 0;

    // 3. Sales Rep Commission Cross-Wiring
    let salesCommission = 0;
    let monthlySalesTotal = 0;
    if (employee.commissionRate > 0 && (employee.lorryId || employee.userId)) {
      const orderWhere: any = {
        status: { not: 'CANCELLED' },
        createdAt: { gte: startOfMonth, lte: endOfMonth }
      };
      if (employee.lorryId) {
        orderWhere.lorryId = employee.lorryId;
      }

      const deliveredOrders = await prisma.order.findMany({
        where: orderWhere,
        select: { netTotal: true }
      });

      monthlySalesTotal = deliveredOrders.reduce((acc: number, o: any) => acc + o.netTotal, 0);
      salesCommission = Math.round((monthlySalesTotal * employee.commissionRate) / 100);
    }

    const grossEarnings = basicSalary + otAmount + allowances + salesCommission;

    // Incentive rewards earned this month (Profit & Control > Rep incentives). Shown so the office can
    // add them as the performance bonus; not added automatically.
    const incentivesEarned = employee.userId
      ? await earnedIncentives(employee.userId, employee.lorryId || null, startOfMonth, endOfMonth)
      : 0;

    // 4. Pending Salary Advances to deduct
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, adv: any) => acc + adv.amount, 0);

    // 5. Statutory EPF / ETF (Sri Lankan standard)
    // Employee EPF: 8% of Basic
    // Employer EPF: 12% of Basic
    // Employer ETF: 3% of Basic
    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.03) : 0;

    const totalDeductions = advancesDeducted + epfDeduction;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    res.json({
      employee,
      period: { month, year },
      incentivesEarned,
      attendanceSource: autoTracked ? 'APP_CHECK_IN' : 'MANUAL',
      checkIns,
      dutyHours,
      workedDays,
      absentDays,
      leaveDays,
      otHours: totalOtHours,
      basicSalary,
      otAmount,
      allowances,
      monthlySalesTotal,
      commissionRate: employee.commissionRate,
      salesCommission,
      grossEarnings,
      advancesDeducted,
      pendingAdvances,
      epfDeduction,
      employerEpf,
      employerEtf,
      otherDeductions: 0,
      totalDeductions,
      netPayable
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/payroll/generate', async (req: Request, res: Response) => {
  try {
    const {
      employeeId,
      month,
      year,
      workedDays,
      absentDays,
      leaveDays,
      otHours,
      basicSalary,
      otAmount,
      allowances,
      salesCommission,
      performanceBonus,
      otherDeductions,
      paymentMethod = 'CASH',
      paymentStatus = 'PAID',
      notes,
      syncToExpense = true
    } = req.body;

    if (!employeeId || !month || !year) {
      return res.status(400).json({ error: 'Employee, month, and year are required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Check if payroll already exists for this employee for this month/year
    const existing = await prisma.payroll.findFirst({
      where: { employeeId, month: parseInt(month, 10), year: parseInt(year, 10) }
    });
    if (existing) {
      return res.status(400).json({ error: `Payslip already generated for ${employee.fullName} for ${month}/${year} (${existing.payslipNumber}).` });
    }

    const parsedMonth = parseInt(month, 10);
    const parsedYear = parseInt(year, 10);
    const endOfMonth = new Date(parsedYear, parsedMonth, 0, 23, 59, 59, 999);

    const bSalary = parseFloat(basicSalary) || employee.basicSalary;
    const ot = parseFloat(otAmount) || 0;
    const allow = parseFloat(allowances) || 0;
    const comm = parseFloat(salesCommission) || 0;
    const bonus = parseFloat(performanceBonus) || 0;
    const otherDed = parseFloat(otherDeductions) || 0;

    const grossEarnings = bSalary + ot + allow + comm + bonus;

    // Find and deduct unsettled advances
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);

    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.03) : 0;

    const totalDeductions = advancesDeducted + epfDeduction + otherDed;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const payslipNumber = await nextDocumentNumber(prisma, NUMBERS.payslip(`${parsedYear}${parsedMonth.toString().padStart(2, '0')}`));

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Payroll record
      const payroll = await tx.payroll.create({
        data: {
          payslipNumber,
          employeeId,
          month: parsedMonth,
          year: parsedYear,
          workedDays: parseInt(workedDays, 10) || 0,
          absentDays: parseInt(absentDays, 10) || 0,
          leaveDays: parseInt(leaveDays, 10) || 0,
          otHours: parseFloat(otHours) || 0.0,
          basicSalary: bSalary,
          otAmount: ot,
          allowances: allow,
          salesCommission: comm,
          performanceBonus: bonus,
          grossEarnings,
          advancesDeducted,
          epfDeduction,
          employerEpf,
          employerEtf,
          otherDeductions: otherDed,
          totalDeductions,
          netPayable,
          paymentStatus,
          paymentMethod,
          paidAt: paymentStatus === 'PAID' ? new Date() : null,
          notes: notes?.trim() || null
        },
        include: { employee: true }
      });

      // 2. Mark pending advances as DEDUCTED and link to this payroll
      if (pendingAdvances.length > 0) {
        await tx.salaryAdvance.updateMany({
          where: { id: { in: pendingAdvances.map((a: any) => a.id) } },
          data: {
            status: 'DEDUCTED',
            payrollId: payroll.id
          }
        });
      }

      // 3. WIRED TO WHOLE APP: Auto-create business Expense if PAID
      if (paymentStatus === 'PAID' && syncToExpense && netPayable > 0) {
        const expenseNumber = await nextDocumentNumber(tx, NUMBERS.expense(dateStr));

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${employee.fullName} (${parsedMonth}/${parsedYear})`,
            amount: netPayable,
            date: new Date(),
            paymentMethod,
            referenceNumber: payslipNumber,
            paidTo: employee.fullName,
            notes: `Monthly payroll ${payslipNumber} for ${employee.designation} ${employee.fullName}. Basic: ${bSalary}, Net: ${netPayable}`,
            lorryId: employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id: payroll.id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: {
        employee: true,
        salaryAdvances: true
      }
    });
    res.json(payroll);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.put('/api/hr/payroll/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, paymentMethod } = req.body;

    const existing = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: { employee: true }
    });

    const updated = await prisma.$transaction(async (tx) => {
      const payroll = await tx.payroll.update({
        where: { id },
        data: {
          paymentStatus: status,
          paymentMethod: paymentMethod || existing.paymentMethod,
          paidAt: status === 'PAID' ? new Date() : existing.paidAt
        },
        include: { employee: true }
      });

      // If transitioning to PAID and no expense exists yet, create OPEX record
      if (status === 'PAID' && !existing.expenseId && existing.netPayable > 0) {
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const expenseNumber = await nextDocumentNumber(tx, NUMBERS.expense(dateStr));

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${existing.employee.fullName} (${existing.month}/${existing.year})`,
            amount: existing.netPayable,
            date: new Date(),
            paymentMethod: paymentMethod || existing.paymentMethod || 'CASH',
            referenceNumber: existing.payslipNumber,
            paidTo: existing.employee.fullName,
            notes: `Payslip ${existing.payslipNumber} settled.`,
            lorryId: existing.employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({ where: { id } });

    await prisma.$transaction(async (tx) => {
      // Revert attached salary advances back to PENDING so they can be re-deducted
      await tx.salaryAdvance.updateMany({
        where: { payrollId: id },
        data: {
          status: 'PENDING',
          payrollId: null
        }
      });

      // Remove auto-created expense if exists
      if (payroll.expenseId) {
        await tx.expense.deleteMany({ where: { id: payroll.expenseId } });
      }
      await tx.expense.deleteMany({ where: { referenceNumber: payroll.payslipNumber } });

      await tx.payroll.delete({ where: { id } });
    });

    res.json({ message: `Payslip ${payroll.payslipNumber} deleted. Attached salary advances unlinked back to PENDING.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.5 HR DASHBOARD SUMMARY
app.get('/api/hr/summary', async (_req: Request, res: Response) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const currentMonth = new Date().getMonth() + 1;
    const currentYear = new Date().getFullYear();

    const [employees, todayAttendances, pendingAdvances, monthPayrolls] = await Promise.all([
      prisma.employee.findMany(),
      prisma.attendance.findMany({
        where: { date: { gte: today, lt: tomorrow } }
      }),
      prisma.salaryAdvance.findMany({
        where: { status: 'PENDING' }
      }),
      prisma.payroll.findMany({
        where: { month: currentMonth, year: currentYear }
      })
    ]);

    const activeEmployees = employees.filter((e: any) => e.status === 'ACTIVE');
    const todayPresentCount = todayAttendances.filter((a: any) => a.status === 'PRESENT').length;
    const todayAbsentCount = todayAttendances.filter((a: any) => a.status === 'ABSENT').length;
    const pendingAdvancesTotal = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);
    const currentMonthPayrollTotal = monthPayrolls.reduce((acc: number, p: any) => acc + p.netPayable, 0);

    const departmentCounts: Record<string, number> = {};
    for (const e of activeEmployees) {
      departmentCounts[e.department] = (departmentCounts[e.department] || 0) + 1;
    }

    res.json({
      totalEmployees: employees.length,
      activeEmployees: activeEmployees.length,
      todayPresentCount,
      todayAbsentCount,
      pendingAdvancesTotal,
      currentMonthPayrollTotal,
      departmentCounts
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// The credit-override PIN is never sent to any client; admins only see whether one is set.
app.get('/api/settings', (_req: Request, res: Response) => {
  res.json(publicSettings());
});

app.put('/api/settings', async (req: Request, res: Response) => {
  try {
    const {
      adminCreditPasscode: newPin,
      adminCreditPasscodeHash: _ignoredHash,
      adminCreditPasscodeSet: _ignoredFlag,
      ...changes
    } = req.body || {};
    const updated: any = { ...getSettings(), ...changes };

    // A non-empty adminCreditPasscode in the request means "change the PIN"; blank keeps it.
    if (typeof newPin === 'string' && newPin.trim()) {
      const problem = validateNewPin(newPin);
      if (problem) return res.status(400).json({ error: problem, field: 'adminCreditPasscode' });
      updated.adminCreditPasscodeHash = hashPassword(newPin.trim());
    }

    await saveSettings(updated);
    res.json(publicSettings());
  } catch (error: any) {
    console.error('[Settings] Save failed:', error);
    res.status(500).json({ error: 'Could not save settings: ' + error.message });
  }
});

// ========================================================
// BANK MANAGEMENT API
// ========================================================

// --- Bank Accounts ---
app.get('/api/bank/accounts', async (_req: Request, res: Response) => {
  try {
    const accounts = await prisma.bankAccount.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { transactions: true } } }
    });
    res.json(accounts);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/bank/accounts', async (req: Request, res: Response) => {
  try {
    const { name, bankName, accountNumber, accountType, balance, color, notes } = req.body;
    if (!name || !bankName || !accountNumber) {
      return res.status(400).json({ error: 'Name, bank name, and account number are required.' });
    }
    const account = await prisma.bankAccount.create({
      data: { name, bankName, accountNumber, accountType: accountType || 'CURRENT', balance: Number(balance) || 0, color: color || '#0C3B9B', notes }
    });
    res.json(account);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/bank/accounts/:id', async (req: Request, res: Response) => {
  try {
    const { name, bankName, accountNumber, accountType, color, notes, isActive } = req.body;
    const account = await prisma.bankAccount.update({
      where: { id: req.params.id },
      data: { name, bankName, accountNumber, accountType, color, notes, ...(isActive !== undefined ? { isActive } : {}) }
    });
    res.json(account);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/bank/accounts/:id', async (req: Request, res: Response) => {
  try {
    await prisma.bankAccount.update({ where: { id: req.params.id }, data: { isActive: false } });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bank Transactions ---
app.get('/api/bank/transactions', async (req: Request, res: Response) => {
  try {
    const { accountId, from, to, type, category } = req.query as Record<string, string>;
    const where: any = {};
    if (accountId) where.accountId = accountId;
    if (type) where.type = type;
    if (category) where.category = category;
    if (from || to) {
      where.transactedAt = {};
      if (from) where.transactedAt.gte = new Date(from);
      if (to) where.transactedAt.lte = new Date(to + 'T23:59:59.999Z');
    }
    const transactions = await prisma.bankTransaction.findMany({
      where,
      orderBy: { transactedAt: 'desc' },
      take: 500,
      include: { account: { select: { name: true, bankName: true, color: true } } }
    });
    res.json(transactions);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/bank/transactions', async (req: Request, res: Response) => {
  try {
    const { accountId, type, amount, category, description, reference, transactedAt, transferToAccountId, relatedOrderId, relatedSupplierId, relatedEmployeeId } = req.body;
    if (!accountId || !type || !amount || !description) {
      return res.status(400).json({ error: 'Account, type, amount, and description are required.' });
    }
    const amt = Math.abs(Number(amount));
    if (isNaN(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });

    const account = await prisma.bankAccount.findUnique({ where: { id: accountId } });
    if (!account) return res.status(404).json({ error: 'Bank account not found.' });

    const isCredit = ['DEPOSIT', 'TRANSFER_IN'].includes(type);
    const newBalance = account.balance + (isCredit ? amt : -amt);

    const txn = await prisma.$transaction(async (tx) => {
      const created = await tx.bankTransaction.create({
        data: {
          accountId, type, amount: amt, balanceAfter: newBalance,
          category: category || 'OTHER', description,
          reference: reference || null,
          transactedAt: transactedAt ? new Date(transactedAt) : new Date(),
          transferToAccountId: transferToAccountId || null,
          relatedOrderId: relatedOrderId || null,
          relatedSupplierId: relatedSupplierId || null,
          relatedEmployeeId: relatedEmployeeId || null,
        }
      });
      await tx.bankAccount.update({ where: { id: accountId }, data: { balance: newBalance } });
      return created;
    });

    // If transfer, create mirror entry in destination account
    if (type === 'TRANSFER_OUT' && transferToAccountId) {
      const toAccount = await prisma.bankAccount.findUnique({ where: { id: transferToAccountId } });
      if (toAccount) {
        const toNewBalance = toAccount.balance + amt;
        await prisma.$transaction(async (tx) => {
          await tx.bankTransaction.create({
            data: {
              accountId: transferToAccountId, type: 'TRANSFER_IN', amount: amt, balanceAfter: toNewBalance,
              category: 'TRANSFER', description: `Transfer from ${account.name}`,
              reference: reference || null,
              transactedAt: transactedAt ? new Date(transactedAt) : new Date(),
              transferToAccountId: accountId,
            }
          });
          await tx.bankAccount.update({ where: { id: transferToAccountId }, data: { balance: toNewBalance } });
        });
      }
    }

    res.json(txn);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/bank/transactions/:id', async (req: Request, res: Response) => {
  try {
    const txn = await prisma.bankTransaction.findUnique({ where: { id: req.params.id } });
    if (!txn) return res.status(404).json({ error: 'Transaction not found.' });

    // Reverse the balance effect
    const isCredit = ['DEPOSIT', 'TRANSFER_IN'].includes(txn.type);
    await prisma.$transaction(async (tx) => {
      await tx.bankTransaction.delete({ where: { id: req.params.id } });
      await tx.bankAccount.update({
        where: { id: txn.accountId },
        data: { balance: { increment: isCredit ? -txn.amount : txn.amount } }
      });
    });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bank Summary ---
app.get('/api/bank/summary', async (_req: Request, res: Response) => {
  try {
    const accounts = await prisma.bankAccount.findMany({ where: { isActive: true } });
    const totalBalance = accounts.reduce((s, a) => s + a.balance, 0);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthTxns = await prisma.bankTransaction.findMany({
      where: { transactedAt: { gte: startOfMonth } }
    });
    const monthIn = monthTxns.filter(t => ['DEPOSIT', 'TRANSFER_IN'].includes(t.type)).reduce((s, t) => s + t.amount, 0);
    const monthOut = monthTxns.filter(t => ['WITHDRAWAL', 'TRANSFER_OUT'].includes(t.type)).reduce((s, t) => s + t.amount, 0);

    const recentTxns = await prisma.bankTransaction.findMany({
      orderBy: { transactedAt: 'desc' },
      take: 10,
      include: { account: { select: { name: true, color: true } } }
    });

    res.json({ totalBalance, accountCount: accounts.length, monthIn, monthOut, recentTransactions: recentTxns });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// MULTI-TENANT 3-TIER HIERARCHY (SUPPLIER -> 8 DISTRIBUTORS -> REPS)
// ========================================================

// 1. List Distributors with 8-slot capacity metrics
app.get('/api/distributors', async (_req: Request, res: Response) => {
  try {
    const distributors = await prisma.distributor.findMany({
      include: {
        users: {
          select: { id: true, username: true, fullName: true, role: true, phone: true, status: true }
        },
        inventories: {
          select: { stockQuantity: true }
        },
        _count: {
          select: { purchaseOrders: true, dispatches: true, orders: true }
        }
      },
      orderBy: { code: 'asc' }
    });

    const activeCount = distributors.filter(d => d.isActive).length;
    const maxCapacity = 8;
    const remainingSlots = Math.max(0, maxCapacity - activeCount);

    const enriched = distributors.map(d => {
      const totalStockUnits = d.inventories.reduce((acc, inv) => acc + (inv.stockQuantity || 0), 0);
      const activeRepsCount = d.users.filter(u => u.role === 'REP' && u.status === 'ACTIVE').length;
      return {
        ...d,
        totalStockUnits,
        userCount: activeRepsCount,
        pendingPOCount: d._count.purchaseOrders
      };
    });

    return res.json({
      distributors: enriched,
      metrics: {
        totalDistributors: distributors.length,
        activeCount,
        maxCapacity,
        remainingSlots,
        isCapacityFull: activeCount >= maxCapacity
      }
    });
  } catch (err: any) {
    console.error('[API Distributors] List error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 1.1 Distributor Comparative Performance Analytics
app.get('/api/distributors/comparison', async (_req: Request, res: Response) => {
  try {
    const distributors = await prisma.distributor.findMany({
      include: {
        users: {
          select: { id: true, role: true, status: true }
        },
        inventories: {
          include: {
            product: { select: { unitPrice: true, costPrice: true } }
          }
        },
        purchaseOrders: {
          include: {
            items: true
          }
        },
        dispatches: {
          include: {
            items: true
          }
        },
        orders: {
          select: {
            id: true,
            netTotal: true,
            cashReceived: true,
            status: true,
            createdAt: true
          }
        },
        customers: {
          select: { id: true }
        }
      },
      orderBy: { code: 'asc' }
    });

    // Compute metrics per branch
    const comparison = distributors.map(dist => {
      const validOrders = dist.orders.filter(o => o.status !== 'CANCELLED');
      const totalSales = validOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const totalOrdersCount = validOrders.length;
      const cashCollected = validOrders.reduce((sum, o) => sum + (o.cashReceived || 0), 0);

      const totalPOValue = dist.purchaseOrders.reduce((sum, po) => sum + (po.totalAmount || 0), 0);
      const totalPOsCount = dist.purchaseOrders.length;
      const fulfilledPOsCount = dist.purchaseOrders.filter(po => po.status === 'RECEIVED' || po.status === 'DISPATCHED').length;
      const fulfillmentRate = totalPOsCount > 0 ? Math.round((fulfilledPOsCount / totalPOsCount) * 100) : 100;

      const totalStockUnits = dist.inventories.reduce((sum, inv) => sum + (inv.stockQuantity || 0), 0);
      const stockValuation = dist.inventories.reduce((sum, inv) => sum + ((inv.stockQuantity || 0) * (inv.product?.unitPrice || 0)), 0);

      const activeRepsCount = dist.users.filter(u => u.role === 'REP' && u.status === 'ACTIVE').length;
      const totalCustomersCount = dist.customers.length;
      const totalDispatchedUnits = dist.dispatches.reduce((sum, d) => sum + d.items.reduce((acc, it) => acc + (it.quantity || 0), 0), 0);

      return {
        id: dist.id,
        code: dist.code,
        name: dist.name,
        contactPerson: dist.contactPerson,
        phone: dist.phone,
        email: dist.email,
        city: dist.city,
        address: dist.address,
        isActive: dist.isActive,
        totalSales,
        totalOrdersCount,
        cashCollected,
        totalPOValue,
        totalPOsCount,
        fulfilledPOsCount,
        fulfillmentRate,
        totalStockUnits,
        stockValuation,
        activeRepsCount,
        totalCustomersCount,
        totalDispatchedUnits,
        overallScore: (totalSales * 1.5) + totalPOValue + (totalStockUnits * 10)
      };
    });

    // Sort by overallScore descending to assign rank
    const sorted = [...comparison].sort((a, b) => b.overallScore - a.overallScore);
    const ranked = sorted.map((d, index) => {
      let badge = 'On Track';
      if (index === 0 && d.overallScore > 0) badge = 'Top Performer';
      else if (d.fulfillmentRate === 100 && d.totalPOsCount > 0) badge = '100% Fulfilled';
      else if (d.totalStockUnits > 30) badge = 'High Inventory';
      else if (!d.isActive) badge = 'Paused';

      return {
        ...d,
        rank: index + 1,
        performanceBadge: badge
      };
    });

    // Summary totals across entire network
    const networkSummary = {
      totalDistributors: distributors.length,
      activeDistributors: distributors.filter(d => d.isActive).length,
      networkTotalSales: ranked.reduce((sum, d) => sum + d.totalSales, 0),
      networkTotalPOValue: ranked.reduce((sum, d) => sum + d.totalPOValue, 0),
      networkTotalStockUnits: ranked.reduce((sum, d) => sum + d.totalStockUnits, 0),
      networkTotalStockValuation: ranked.reduce((sum, d) => sum + d.stockValuation, 0),
      topPerformer: ranked[0] || null
    };

    return res.json({
      distributors: ranked,
      summary: networkSummary
    });
  } catch (err: any) {
    console.error('[API Distributors Comparison] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 2. Create Distributor (Enforces strict max 8 limit)
app.post('/api/distributors', async (req: Request, res: Response) => {
  try {
    const { name, contactPerson, phone, email, address, city, adminUsername, adminPassword } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'Distributor branch name and phone number are required' });
    }

    // Capacity constraint: Maximum 8 active distributors
    const activeCount = await prisma.distributor.count({ where: { isActive: true } });
    if (activeCount >= 8) {
      return res.status(400).json({
        error: 'Capacity Limit Exceeded: Maximum 8 active distributors allowed under this enterprise license.'
      });
    }

    // Auto-generate code DIST-01 to DIST-08
    const existing = await prisma.distributor.findMany({ select: { code: true } });
    const existingCodes = new Set(existing.map(e => e.code));
    let nextCode = 'DIST-01';
    for (let i = 1; i <= 8; i++) {
      const codeCandidate = `DIST-0${i}`;
      if (!existingCodes.has(codeCandidate)) {
        nextCode = codeCandidate;
        break;
      }
    }

    const distributor = await prisma.distributor.create({
      data: {
        code: nextCode,
        name: String(name).trim(),
        contactPerson: contactPerson ? String(contactPerson).trim() : null,
        phone: String(phone).trim(),
        email: email ? String(email).trim() : null,
        address: address ? String(address).trim() : null,
        city: city ? String(city).trim() : 'Colombo',
        isActive: true
      }
    });

    // Optionally create branch administrator user
    let createdAdminUser = null;
    if (adminUsername && adminPassword) {
      const existingUser = await prisma.user.findUnique({
        where: { username: String(adminUsername).trim() }
      });
      if (!existingUser) {
        createdAdminUser = await prisma.user.create({
          data: {
            username: String(adminUsername).trim(),
            password: hashPassword(String(adminPassword).trim()),
            mustChangePassword: true,
            fullName: `${distributor.name} Admin`,
            role: 'DISTRIBUTOR',
            phone: distributor.phone,
            distributorId: distributor.id,
            status: 'ACTIVE'
          }
        });
      }
    }

    // Auto-seed inventory ledger rows for all existing products with 0 stock
    const allProducts = await prisma.product.findMany({ select: { id: true } });
    if (allProducts.length > 0) {
      await prisma.distributorInventory.createMany({
        data: allProducts.map(p => ({
          distributorId: distributor.id,
          productId: p.id,
          stockQuantity: 0,
          minStockAlert: 10
        }))
      });
    }

    return res.status(201).json({
      distributor,
      adminUser: createdAdminUser
    });
  } catch (err: any) {
    console.error('[API Distributors] Create error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 3. Update Distributor
app.put('/api/distributors/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, contactPerson, phone, email, address, city, isActive, adminUsername, adminPassword } = req.body;

    // If attempting to activate, ensure we don't exceed 8
    if (isActive === true) {
      const current = await prisma.distributor.findUnique({ where: { id } });
      if (current && !current.isActive) {
        const activeCount = await prisma.distributor.count({ where: { isActive: true } });
        if (activeCount >= 8) {
          return res.status(400).json({
            error: 'Cannot activate: Maximum 8 active distributors allowed.'
          });
        }
      }
    }

    const cleanUsername = adminUsername !== undefined ? String(adminUsername).trim() : undefined;
    const cleanPassword = adminPassword !== undefined ? String(adminPassword).trim() : undefined;

    // Find primary branch admin user if credentials are being updated
    const existingBranchUser = await prisma.user.findFirst({
      where: { distributorId: id, role: 'DISTRIBUTOR' },
      orderBy: { createdAt: 'asc' }
    });

    if (cleanUsername) {
      const conflictUser = await prisma.user.findUnique({ where: { username: cleanUsername } });
      if (conflictUser && conflictUser.id !== existingBranchUser?.id) {
        return res.status(400).json({
          error: `Username "${cleanUsername}" is already in use by another account.`
        });
      }
    }

    const updated = await prisma.distributor.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: String(name).trim() }),
        ...(contactPerson !== undefined && { contactPerson: contactPerson ? String(contactPerson).trim() : null }),
        ...(phone !== undefined && { phone: String(phone).trim() }),
        ...(email !== undefined && { email: email ? String(email).trim() : null }),
        ...(address !== undefined && { address: address ? String(address).trim() : null }),
        ...(city !== undefined && { city: String(city).trim() }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) })
      }
    });

    // Update or create branch login user
    if (existingBranchUser) {
      if (cleanUsername || cleanPassword) {
        await prisma.user.update({
          where: { id: existingBranchUser.id },
          data: {
            ...(cleanUsername ? { username: cleanUsername } : {}),
            ...(cleanPassword ? { password: hashPassword(cleanPassword), mustChangePassword: true, sessionVersion: { increment: 1 } } : {}),
            ...(phone !== undefined ? { phone: String(phone).trim() } : {})
          }
        });
      }
    } else if (cleanUsername && cleanPassword) {
      await prisma.user.create({
        data: {
          username: cleanUsername,
          password: hashPassword(cleanPassword),
          mustChangePassword: true,
          fullName: `${updated.name} Admin`,
          role: 'DISTRIBUTOR',
          phone: updated.phone,
          distributorId: updated.id,
          status: 'ACTIVE'
        }
      });
    }

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 4. Branch Inventory (Isolated per distributor)
app.get('/api/distributor/inventory', async (req: Request, res: Response) => {
  try {
    const distributorId = ((req.query.distributorId as string) || (req.headers['x-distributor-id'] as string) || '').trim();
    const { search } = req.query;
    if (!distributorId) {
      return res.status(400).json({ error: 'distributorId query parameter or x-distributor-id header is required' });
    }

    const products = await prisma.product.findMany({
      where: {
        isRawMaterial: false,
        ...(search && typeof search === 'string' && {
          OR: [
            { name: { contains: search } },
            { sku: { contains: search } },
            { category: { contains: search } }
          ]
        })
      },
      include: {
        distributorInventories: {
          where: { distributorId }
        }
      },
      orderBy: { name: 'asc' }
    });

    let totalUnits = 0;
    let totalValuation = 0;
    let lowStockCount = 0;

    const inventoryList = products.map(prod => {
      const invRecord = prod.distributorInventories[0];
      const stockQuantity = invRecord ? invRecord.stockQuantity : 0;
      const minStockAlert = invRecord ? invRecord.minStockAlert : 10;
      const isLowStock = stockQuantity <= minStockAlert;

      totalUnits += stockQuantity;
      totalValuation += stockQuantity * (prod.costPrice || 0);
      if (isLowStock) lowStockCount++;

      return {
        id: invRecord ? invRecord.id : `virtual-${prod.id}`,
        distributorId,
        productId: prod.id,
        sku: prod.sku,
        name: prod.name,
        category: prod.category,
        unit: prod.unit,
        unitPrice: prod.unitPrice,
        costPrice: prod.costPrice,
        stockQuantity,
        minStockAlert,
        isLowStock,
        updatedAt: invRecord?.updatedAt || prod.updatedAt
      };
    });

    return res.json({
      items: inventoryList,
      summary: {
        totalSkus: inventoryList.length,
        totalUnits,
        totalValuation,
        lowStockCount
      }
    });
  } catch (err: any) {
    console.error('[API Distributor Inventory] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 5. Create Purchase Order (Distributor -> Supplier)
app.post('/api/distributor/pos', async (req: Request, res: Response) => {
  try {
    const { distributorId, notes, items } = req.body;
    if (!distributorId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'distributorId and at least one order item are required' });
    }

    // Verify distributor exists and is active
    const dist = await prisma.distributor.findUnique({ where: { id: distributorId } });
    if (!dist || !dist.isActive) {
      return res.status(400).json({ error: 'Distributor branch not found or inactive' });
    }

    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const poNumber = `DPO-${dist.code}-${dateStr}-${randomSuffix}`;

    let totalAmount = 0;
    const poItemsData = items.map((it: any) => {
      const qty = Math.max(1, Number(it.quantity) || 1);
      const price = Number(it.unitPrice) || 0;
      const total = qty * price;
      totalAmount += total;
      return {
        productId: it.productId,
        quantity: qty,
        unitPrice: price,
        totalPrice: total
      };
    });

    const po = await prisma.distributorPO.create({
      data: {
        poNumber,
        distributorId,
        status: 'SUBMITTED',
        totalAmount,
        notes: notes ? String(notes).trim() : null,
        items: {
          create: poItemsData
        }
      },
      include: {
        distributor: true,
        items: {
          include: { product: true }
        }
      }
    });

    return res.status(201).json(po);
  } catch (err: any) {
    console.error('[API Distributor PO] Create error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 6. List Purchase Orders (Scoped for distributor or global for supplier)
app.get('/api/distributor/pos', async (req: Request, res: Response) => {
  try {
    const { distributorId, status } = req.query;
    const where: any = {};
    if (distributorId && typeof distributorId === 'string') {
      where.distributorId = distributorId;
    }
    if (status && typeof status === 'string') {
      where.status = status;
    }

    const pos = await prisma.distributorPO.findMany({
      where,
      include: {
        distributor: {
          select: { id: true, code: true, name: true, phone: true, city: true }
        },
        items: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, unit: true, unitPrice: true, costPrice: true, currentStock: true }
            }
          }
        },
        dispatches: {
          include: {
            items: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    return res.json(pos);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 7. Update PO Status (Approve / Reject)
app.put('/api/distributor/pos/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required' });

    const po = await prisma.distributorPO.update({
      where: { id },
      data: { status: String(status) }
    });

    return res.json(po);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 8. Supplier Dispatches Stock Against PO (Fulfillment)
app.post('/api/supplier/pos/:id/dispatch', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { notes, items, dispatchedById } = req.body;

    const po = await prisma.distributorPO.findUnique({
      where: { id },
      include: {
        distributor: true,
        items: { include: { product: true } }
      }
    });

    if (!po) {
      return res.status(404).json({ error: 'Purchase Order not found' });
    }

    const dispatchItemsToProcess = (items && Array.isArray(items) && items.length > 0)
      ? items
      : po.items.map(it => ({ productId: it.productId, quantity: it.quantity }));

    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const dispatchNumber = `DSP-${po.distributor.code}-${dateStr}-${randomSuffix}`;

    // Goods promised to pre-orders cannot be dispatched without the admin PIN.
    let ignoreReservations = false;
    if (req.body.adminOverridePasscode) {
      ignoreReservations = (await verifyAdminCreditPasscode(req.body.adminOverridePasscode)).authorized;
    }

    // Transactional creation of dispatch & deduction from central warehouse stock
    const dispatch = await prisma.$transaction(async (tx) => {
      await lockAndCheckAvailability(tx, normalizeLines(dispatchItemsToProcess), { ignoreReservations });

      // 1. Create StockDispatch
      const newDispatch = await tx.stockDispatch.create({
        data: {
          dispatchNumber,
          poId: po.id,
          distributorId: po.distributorId,
          dispatchedById: dispatchedById || null,
          status: 'PENDING',
          notes: notes ? String(notes).trim() : `Dispatched against ${po.poNumber}`,
          items: {
            create: dispatchItemsToProcess.map((it: any) => ({
              productId: it.productId,
              quantity: Math.max(1, Number(it.quantity) || 1)
            }))
          }
        },
        include: {
          items: { include: { product: true } },
          distributor: true
        }
      });

      // 2. Mark PO as DISPATCHED
      await tx.distributorPO.update({
        where: { id: po.id },
        data: { status: 'DISPATCHED' }
      });

      // 3. Deduct from main warehouse product currentStock
      for (const item of dispatchItemsToProcess) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { decrement: Number(item.quantity) || 0 }
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'DISPATCH_TO_DISTRIBUTOR',
            quantity: -Math.abs(Number(item.quantity) || 0),
            referenceId: newDispatch.dispatchNumber,
            notes: `Dispatched to ${po.distributor.name} (${po.distributor.code})`
          }
        });
      }

      return newDispatch;
    });

    return res.status(201).json(dispatch);
  } catch (err: any) {
    if (err instanceof StockShortfallError) return sendStockError(res, err);
    console.error('[API Supplier Dispatch] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 9. List Stock Dispatches
app.get('/api/distributor/dispatches', async (req: Request, res: Response) => {
  try {
    const { distributorId, status } = req.query;
    const where: any = {};
    if (distributorId && typeof distributorId === 'string') {
      where.distributorId = distributorId;
    }
    if (status && typeof status === 'string') {
      where.status = status;
    }

    const dispatches = await prisma.stockDispatch.findMany({
      where,
      include: {
        distributor: {
          select: { id: true, code: true, name: true, city: true, phone: true }
        },
        po: {
          select: { id: true, poNumber: true, totalAmount: true, createdAt: true }
        },
        items: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, unit: true, unitPrice: true }
            }
          }
        }
      },
      orderBy: { dispatchedAt: 'desc' }
    });

    return res.json(dispatches);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 10. Confirm Receipt & Stock-In (Atomic Transaction)
app.post('/api/distributor/dispatches/:id/receive', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const dispatch = await prisma.stockDispatch.findUnique({
      where: { id },
      include: { items: true, distributor: true }
    });

    if (!dispatch) {
      return res.status(404).json({ error: 'Stock dispatch record not found' });
    }

    if (dispatch.status === 'RECEIVED') {
      return res.status(400).json({ error: 'This shipment has already been received into inventory' });
    }

    // Atomic transaction: updates dispatch status, linked PO status, and increments DistributorInventory
    const result = await prisma.$transaction(async (tx) => {
      // 1. Mark dispatch as RECEIVED
      const updatedDispatch = await tx.stockDispatch.update({
        where: { id },
        data: {
          status: 'RECEIVED',
          receivedAt: new Date()
        }
      });

      // 2. Increment stock in DistributorInventory
      for (const item of dispatch.items) {
        await tx.distributorInventory.upsert({
          where: {
            distributorId_productId: {
              distributorId: dispatch.distributorId,
              productId: item.productId
            }
          },
          update: {
            stockQuantity: { increment: item.quantity }
          },
          create: {
            distributorId: dispatch.distributorId,
            productId: item.productId,
            stockQuantity: item.quantity,
            minStockAlert: 10
          }
        });
      }

      // 3. Mark linked PO as RECEIVED if applicable
      if (dispatch.poId) {
        await tx.distributorPO.update({
          where: { id: dispatch.poId },
          data: { status: 'RECEIVED' }
        });
      }

      return updatedDispatch;
    });

    return res.json({
      success: true,
      message: `Stock successfully received and credited to ${dispatch.distributor.name}`,
      dispatch: result
    });
  } catch (err: any) {
    console.error('[API Dispatch Receive] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// SERVE PRODUCTION FRONTEND (RAILWAY / WEB HOSTING)
// ========================================================
const distPath = path.join(__dirname, '../dist');
if (fs.existsSync(distPath)) {
  console.log(`[Express] Serving static web bundle from ${distPath}`);
  // Files in /assets have a content hash in their name, so a browser can keep them for a year
  // and never download them again until a new version changes the name. index.html is always
  // checked, so a new deploy is picked up at once.
  app.use('/assets', express.static(path.join(distPath, 'assets'), { immutable: true, maxAge: '365d', index: false }));
  app.use(express.static(distPath, {
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
  }));

  app.get('*', (req: Request, res: Response) => {
    if (!req.path.startsWith('/api')) {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    } else {
      // Unknown API address: answer at once instead of leaving the connection hanging.
      res.status(404).json({ error: 'Not found' });
    }
  });
}

async function seedIfEmpty() {
  try {
    // Ensure default Administrator exists
    const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
    if (!adminUser) {
      console.log('[System Init] Creating initial administrator account...');
      await prisma.user.create({
        data: {
          username: 'admin',
          password: hashPassword('admin123'),
          fullName: 'Administrator',
          role: 'ADMIN'
        }
      });
      console.log('[System Init] Default admin user initialized: admin / admin123');
    }

    // Ensure default Enterprise Supplier exists (Tier 1 Principal)
    const supplierUser = await prisma.user.findFirst({ where: { role: 'SUPPLIER' } });
    if (!supplierUser) {
      console.log('[System Init] Initializing Enterprise Supplier Principal...');
      let firstSupplier = await prisma.supplier.findFirst();
      if (!firstSupplier) {
        firstSupplier = await prisma.supplier.create({
          data: {
            code: 'WAS-001',
            name: SUPPLIER_BRAND.legalName,
            contactPerson: SUPPLIER_BRAND.owner,
            phone: SUPPLIER_BRAND.phone,
            email: SUPPLIER_BRAND.email,
            address: SUPPLIER_BRAND.address,
            city: SUPPLIER_BRAND.city,
            paymentTerms: 'NET 30',
            outstandingBalance: 0.0
          }
        });
      }

      await prisma.user.create({
        data: {
          username: 'supplier',
          password: hashPassword('supplier123'),
          fullName: SUPPLIER_BRAND.owner,
          role: 'SUPPLIER',
          supplierId: firstSupplier.id
        }
      });
      console.log('[System Init] Default supplier user initialized: supplier / supplier123');

      // Link any unassigned products to this principal supplier so dashboard is populated
      if (firstSupplier) {
        await prisma.product.updateMany({
          where: { supplierId: null },
          data: { supplierId: firstSupplier.id }
        });
      }
    }

    // Ensure default Distributor exists (Tier 2 Branch 1 of 8)
    const distributorCount = await prisma.distributor.count();
    if (distributorCount === 0) {
      console.log('[System Init] Initializing Branch 1 Distributor (DIST-01)...');
      const dist1 = await prisma.distributor.create({
        data: {
          code: 'DIST-01',
          name: 'Colombo Central Distribution',
          contactPerson: 'Sunil Weerasinghe',
          phone: '+94 77 555 1234',
          email: 'colombo@distributor.lk',
          address: '88, High Level Road, Nugegoda',
          city: 'Colombo',
          isActive: true
        }
      });

      await prisma.user.create({
        data: {
          username: 'distributor1',
          password: hashPassword('dist123'),
          fullName: 'Sunil Weerasinghe (Branch Admin)',
          role: 'DISTRIBUTOR',
          phone: '+94 77 555 1234',
          distributorId: dist1.id,
          status: 'ACTIVE'
        }
      });
      console.log('[System Init] Seeded initial distributor: distributor1 / dist123 (DIST-01)');

      // Populate distributor inventory for existing products with initial balance
      const allProds = await prisma.product.findMany({ select: { id: true } });
      if (allProds.length > 0) {
        await prisma.distributorInventory.createMany({
          data: allProds.map(p => ({
            distributorId: dist1.id,
            productId: p.id,
            stockQuantity: 25,
            minStockAlert: 10
          }))
        });
      }
    }

    // Always ensure distributor1 user exists
    const dist1User = await prisma.user.findFirst({ where: { username: 'distributor1' } });
    if (!dist1User) {
      const firstDist = await prisma.distributor.findFirst();
      if (firstDist) {
        await prisma.user.create({
          data: {
            username: 'distributor1',
            password: hashPassword('dist123'),
            fullName: 'Sunil Weerasinghe (Branch Admin)',
            role: 'DISTRIBUTOR',
            phone: '+94 77 555 1234',
            distributorId: firstDist.id,
            status: 'ACTIVE'
          }
        });
        console.log('[System Init] Restored missing distributor1 user linked to ' + firstDist.code);
      }
    }

    const employeeCount = await prisma.employee.count();
    if (employeeCount === 0) {
      console.log('[System Init] Clean employee database detected. Initializing staff records...');
      const firstLorry = await prisma.lorry.findFirst();
      const firstRepUser = await prisma.user.findFirst({ where: { role: 'REP' } });

      await prisma.employee.createMany({
        data: [
          {
            employeeNumber: 'EMP-001',
            fullName: firstRepUser?.fullName || 'Sunimal Perera',
            callingName: firstRepUser?.username || 'Sunimal',
            nicNumber: '198824501234',
            phone: firstRepUser?.phone || '+94 77 123 4567',
            address: '45, Kandy Road, Kadugannawa',
            designation: 'Route Sales Representative',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 45000.0,
            dailyRate: 0.0,
            otHourlyRate: 350.0,
            allowances: 8000.0,
            commissionRate: 1.5,
            bankName: 'Commercial Bank',
            branchName: 'Kandy',
            accountNumber: '8004123890',
            epfNumber: 'EPF-88241',
            userId: firstRepUser?.id || null,
            lorryId: firstLorry?.id || null,
            notes: 'Senior route sales rep for city bread runs'
          },
          {
            employeeNumber: 'EMP-002',
            fullName: 'Nimal Bandara',
            callingName: 'Nimal',
            nicNumber: '198514506789',
            phone: '+94 71 987 6543',
            address: '12, Main Street, Mawanella',
            designation: 'Distribution Lorry Driver',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 40000.0,
            dailyRate: 0.0,
            otHourlyRate: 300.0,
            allowances: 6000.0,
            commissionRate: 0.5,
            bankName: 'People\'s Bank',
            branchName: 'Mawanella',
            accountNumber: '2045612345',
            epfNumber: 'EPF-85145',
            lorryId: firstLorry?.id || null,
            notes: 'Heavy vehicle licensed driver'
          },
          {
            employeeNumber: 'EMP-003',
            fullName: 'Chaminda Silva',
            callingName: 'Chaminda',
            nicNumber: '199021503456',
            phone: '+94 76 543 2109',
            address: '88, Temple Road, Pilimathalawa',
            designation: 'Head Master Baker',
            department: 'MANUFACTURING',
            employmentType: 'FULL_TIME',
            basicSalary: 55000.0,
            dailyRate: 0.0,
            otHourlyRate: 400.0,
            allowances: 5000.0,
            commissionRate: 0.0,
            bankName: 'Bank of Ceylon',
            branchName: 'Pilimathalawa',
            accountNumber: '7012345678',
            epfNumber: 'EPF-90215',
            notes: 'Bakery production and recipe manager'
          },
          {
            employeeNumber: 'EMP-004',
            fullName: 'K. G. Priyantha',
            callingName: 'Priyantha',
            nicNumber: '199218507890',
            phone: '+94 78 234 5678',
            address: SUPPLIER_BRAND.address,
            designation: 'Central Warehouse Storekeeper',
            department: 'WAREHOUSE',
            employmentType: 'FULL_TIME',
            basicSalary: 38000.0,
            dailyRate: 0.0,
            otHourlyRate: 280.0,
            allowances: 4000.0,
            commissionRate: 0.0,
            bankName: 'Hatton National Bank',
            branchName: 'Hambanthota',
            accountNumber: '1098765432',
            epfNumber: 'EPF-92185',
            notes: 'Morning lorry dispatch and warehouse inventory keeper'
          }
        ]
      });
      console.log('[System Init] Seeded 4 initial distribution staff records.');
    }
  } catch (err) {
    console.error('[System Init] User init check skipped:', err);
  }
}

/**
 * Databases created before the rebrand hold placeholder details for the Wasthra Ceylon supplier
 * (a Colombo phone number and a generic contact). Replace only those placeholders, so details
 * an admin has edited are never overwritten.
 */
async function rebrandSeededSupplier() {
  const supplier = await prisma.supplier.findFirst({ where: { code: 'WAS-001', phone: '+94 11 234 5678' } });
  if (supplier) {
    await prisma.supplier.update({
      where: { id: supplier.id },
      data: {
        name: SUPPLIER_BRAND.legalName,
        contactPerson: SUPPLIER_BRAND.owner,
        phone: SUPPLIER_BRAND.phone,
        email: SUPPLIER_BRAND.email,
        address: SUPPLIER_BRAND.address,
        city: SUPPLIER_BRAND.city
      }
    });
    console.log('[System Init] Updated Wasthra Ceylon supplier details.');
  }
  await prisma.user.updateMany({
    where: { role: 'SUPPLIER', fullName: 'Principal Supplier Director' },
    data: { fullName: SUPPLIER_BRAND.owner }
  });
}

// Settings and the login-token secret come from the database, so load them before serving requests.
// GPS: positions closer than this to the last one are not stored again.
const GPS_MIN_MOVE_METERS = 25;
// GPS history older than this is deleted, so the table does not grow forever.
const GPS_HISTORY_KEEP_DAYS = 30;

async function pruneOldGpsHistory() {
  try {
    const cutoff = new Date(Date.now() - GPS_HISTORY_KEEP_DAYS * 24 * 60 * 60 * 1000);
    const { count } = await prisma.lorryLocationHistory.deleteMany({ where: { recordedAt: { lt: cutoff } } });
    if (count > 0) console.log(`[GPS] Deleted ${count} location points older than ${GPS_HISTORY_KEEP_DAYS} days.`);
  } catch (err) {
    console.warn('[GPS] Could not delete old location history:', err);
  }
}

async function startServer() {
  await initAuthSecret();
  await loadSecurityPolicy();
  await ensureNumberingTable();
  await loadSettings(s => rebrandLegacyCompanyDetails(migrateLegacyPin(s)));
  await rebrandSeededSupplier();

  // Every office user, rep, lorry and customer must belong to a distributor before requests
  // are served (unlinked users cannot sign in).
  await seedIfEmpty();
  await assignUnownedRecords();
  await moveMainStockToDefaultDistributor();

  app.listen(Number(PORT), HOST, async () => {
    console.log(`[Express Backend] Distributor Server active on http://${HOST}:${PORT}`);
    await syncFleetAndRepsToEmployees();
    await assignUnownedRecords();
    await pruneOldGpsHistory();
    setInterval(pruneOldGpsHistory, 24 * 60 * 60 * 1000).unref();
  });
}

startServer().catch(err => {
  console.error('[Express Backend] Startup failed:', err);
  process.exit(1);
});
