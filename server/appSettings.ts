import * as fs from 'fs';
import * as path from 'path';
import { prisma } from './prisma';

// ========================================================
// PERSISTENT KEY/VALUE STORE (AppSetting table)
// Used for system settings and the token signing secret, so they survive
// redeploys (Railway wipes the filesystem) and work on read-only installs
// (the Electron app package). Values are JSON text.
// ========================================================

let tableReady = false;

/**
 * Desktop installs never run schema migrations on an existing database, so create the
 * table here when it is missing. The definition matches the AppSetting model in
 * schema.prisma, so `prisma db push` sees no difference.
 */
async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await prisma.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS "AppSetting" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL)'
  );
  tableReady = true;
}

export async function readStoredValue<T>(key: string): Promise<T | null> {
  await ensureTable();
  const row = await prisma.appSetting.findUnique({ where: { key } });
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    console.error(`[Settings] Stored value "${key}" is not valid JSON; ignoring it.`);
    return null;
  }
}

export async function writeStoredValue(key: string, value: unknown): Promise<void> {
  await ensureTable();
  const json = JSON.stringify(value);
  await prisma.appSetting.upsert({
    where: { key },
    update: { value: json },
    create: { key, value: json }
  });
}

// ========================================================
// SYSTEM SETTINGS
// Kept in memory for fast synchronous reads; every change is written to the
// database first, so the copy in memory never holds unsaved changes.
// ========================================================

const SETTINGS_KEY = 'system';
/** Where settings lived before they moved to the database; imported once if present. */
const LEGACY_SETTINGS_FILE = path.join(__dirname, '../settings.json');

/** Wasthra Ceylon, the supplier that runs this app (mirrors src/config/brand.ts). */
export const SUPPLIER_BRAND = {
  name: 'Wasthra Ceylon',
  legalName: 'Wasthra Ceylon (Pvt) Ltd',
  tagline: 'Bringing our tradition to you',
  owner: 'Thanuja Chandrasekara',
  address: 'Keliyawalana, Bandagiriya, Hambanthota',
  city: 'Hambanthota',
  phone: '0711009555 / 0701657032',
  email: 'info@wasthraceylon.com'
} as const;

export const defaultSettings = {
  companyName: SUPPLIER_BRAND.legalName,
  tagline: SUPPLIER_BRAND.tagline,
  phone: SUPPLIER_BRAND.phone,
  email: SUPPLIER_BRAND.email,
  address: SUPPLIER_BRAND.address,
  registrationNumber: '',
  invoiceFooterNote: 'Goods received in good & satisfactory condition. Thank you for your business!',
  defaultCurrency: 'LKR',
  defaultCreditLimit: 50000,
  lowStockThreshold: 10,
  maxCreditDays: 30,
  /** Selling method for users with no distributor, or a distributor with none set: ON_DELIVERY | PRE_ORDER. */
  defaultSalesMethod: 'ON_DELIVERY'
  // adminCreditPasscodeHash: scrypt hash of the credit-override PIN. There is no default PIN:
  // an admin must choose one at first-run setup.
};

let current: Record<string, any> | null = null;

/**
 * Loads settings into memory. Call once at startup, before serving requests.
 * `normalize` may rewrite them (e.g. hash a legacy plain-text PIN); a changed result is saved.
 */
export async function loadSettings(normalize: (s: Record<string, any>) => Record<string, any>): Promise<void> {
  let stored = await readStoredValue<Record<string, any>>(SETTINGS_KEY);
  let needsSave = false;

  if (!stored) {
    stored = readLegacySettingsFile();
    needsSave = true;
    console.log(stored
      ? '[Settings] Imported settings.json into the database.'
      : '[Settings] No saved settings yet; starting from defaults.');
  }

  const merged = { ...defaultSettings, ...(stored || {}) };
  const before = JSON.stringify(merged);
  const normalized = normalize({ ...merged });
  if (needsSave || JSON.stringify(normalized) !== before) {
    await writeStoredValue(SETTINGS_KEY, normalized);
  }
  current = normalized;
}

function readLegacySettingsFile(): Record<string, any> | null {
  try {
    if (fs.existsSync(LEGACY_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(LEGACY_SETTINGS_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error('[Settings] Could not read legacy settings.json:', err);
  }
  return null;
}

/**
 * Settings carried over from the M&S Enterprises copy of this app still name M&S.
 * Replace those company details with Wasthra Ceylon's; anything else is kept.
 */
export function rebrandLegacyCompanyDetails(settings: Record<string, any>): Record<string, any> {
  const name = String(settings.companyName || '').trim().toLowerCase();
  if (name !== 'm&s enterprises') return settings;
  return {
    ...settings,
    companyName: defaultSettings.companyName,
    tagline: defaultSettings.tagline,
    phone: defaultSettings.phone,
    email: defaultSettings.email,
    address: defaultSettings.address,
    invoiceFooterNote: defaultSettings.invoiceFooterNote
  };
}

/** Current settings (a copy; change them with saveSettings). */
export function getSettings(): Record<string, any> {
  if (!current) throw new Error('Settings have not been loaded yet');
  return { ...current };
}

/** Replaces all settings. Throws if the database write fails; memory then keeps the old values. */
export async function saveSettings(settings: Record<string, any>): Promise<void> {
  await writeStoredValue(SETTINGS_KEY, settings);
  current = { ...settings };
}
