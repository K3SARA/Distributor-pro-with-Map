#!/usr/bin/env node
/*
 * Last-resort sign-in recovery, for when nobody who could reset a login in the app can sign in
 * (for example head office lost the phone with the authenticator app and the backup codes).
 *
 *   node scripts/reset-login.js <username>
 *
 * Run it where the server runs, with that server's DATABASE_URL (on Railway: the service's
 * shell, or `railway run node scripts/reset-login.js <username>`). It:
 *   - sets a temporary password and prints it once (the person chooses their own at sign-in),
 *   - turns off two-step sign-in for the login (they set it up again at sign-in where required),
 *   - signs the login out on every device,
 *   - records SECURITY_RESET_BY_SCRIPT in the activity history.
 * Anyone who can run this already has the database, so it adds no new way in.
 */
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');

const username = process.argv[2];
if (!username) {
  console.error('Usage: node scripts/reset-login.js <username>');
  process.exit(1);
}

// Same format as hashPassword in server/auth.ts: scrypt$<salt>$<hash>
function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(plain, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function temporaryPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const chars = [...crypto.randomBytes(12)].map(b => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

(async () => {
  const prisma = new PrismaClient();
  try {
    const user = await prisma.user.findUnique({ where: { username } });
    if (!user) {
      console.error(`No login called "${username}".`);
      process.exit(1);
    }
    const temp = temporaryPassword();
    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: {
          password: hashPassword(temp),
          mustChangePassword: true,
          totpSecret: null,
          totpEnabledAt: null,
          totpLastStep: null,
          recoveryCodes: null,
          sessionVersion: { increment: 1 },
          status: 'ACTIVE'
        }
      }),
      prisma.auditLog.create({
        data: {
          action: 'SECURITY_RESET_BY_SCRIPT',
          entity: 'User',
          entityId: user.id,
          label: user.username,
          userName: 'System',
          distributorId: user.distributorId,
          changes: JSON.stringify({ note: 'Password reset, two-step sign-in turned off, signed out everywhere (scripts/reset-login.js)' })
        }
      })
    ]);
    console.log(`\nLogin "${user.username}" reset.`);
    console.log(`Temporary password: ${temp}`);
    console.log('They must choose a new password, and set up two-step sign-in again where required, when they sign in.\n');
  } finally {
    await prisma.$disconnect();
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
