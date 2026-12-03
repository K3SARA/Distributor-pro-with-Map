/**
 * Wasthra Ceylon brand: the supplier (principal) that runs this app.
 * Used for the app shell, login, and as the fallback on invoices, receipts and reports
 * when company settings have not loaded. Company details printed on documents come from
 * Settings (stored on the server), which start out with these values.
 *
 * Distributor branches will get their own names and logos later.
 */
export const BRAND = {
  /** Short name for headers, titles and the app icon label. */
  name: 'Wasthra Ceylon',
  /** Registered company name, as printed on invoices. */
  legalName: 'Wasthra Ceylon (Pvt) Ltd',
  tagline: 'Bringing our tradition to you',
  owner: 'Thanuja Chandrasekara',
  address: 'Keliyawalana, Bandagiriya, Hambanthota',
  phone: '0711009555 / 0701657032',
  email: 'info@wasthraceylon.com',
  /** Square emblem (gold knot on green): icons, sidebar, document headers. */
  emblem: '/wasthra-emblem.png',
  /** Full logo (lions, emblem, wordmark, tagline) on green: login screen. */
  logoFull: '/wasthra-logo-full.jpg'
} as const;
