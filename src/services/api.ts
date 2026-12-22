import axios from 'axios';
import {
  SetupState,
  AccountSecurityInfo,
  SecurityPolicy,
  ManagedLogin,
  Product,
  Customer,
  Order,
  DashboardStats,
  StockMovement,
  Route,
  Lorry,
  LorryLoading,
  SystemSettings,
  ProfitAndLossReport,
  Supplier,
  PurchaseOrder,
  Expense,
  ExpenseSummary,
  CustomerPayment,
  Recipe,
  ProductionRun,
  ManufacturingSummary,
  LorryPerformanceReport,
  RepPerformanceReport,
  User,
  RepTargetProgress,
  Employee,
  Attendance,
  RepAttendanceStatus,
  RepSalarySlipPreview,
  SalaryAdvance,
  Payroll,
  HrPayrollSummary,
  VehicleReturnsReport,
  ReturnableProduct,
  MapFleetData,
  LorryLocationHistory,
  CustomerVisit,
  RouteOptimizationResult,
  RouteStatusResult,
  GeofenceCheckinResult,
  BankAccount,
  BankTransaction,
  BankSummary,
  LorryStockTransfer,
  LorryStockTransferItem,
  PreOrder,
  PreOrderOverview,
  PreOrderSummary,
  StockAvailability,
  PaymentMethod,
  SalesMethod,
  PreOrderItem,
  Distributor,
  DistributorMetrics,
  DistributorInventoryItem,
  DistributorInventorySummary,
  DistributorPO,
  StockDispatch,
  DistributorComparisonItem,
  DistributorNetworkSummary
} from '../types';

import { Capacitor } from '@capacitor/core';

/** The live server (Railway). Phones can still switch to another server from the login screen. */
export const DEFAULT_MOBILE_SERVER_URL = 'https://wasthra.up.railway.app';

export function getCustomServerUrl(): string {
  if (typeof window === 'undefined') return '';
  return localStorage.getItem('ms_server_url') || '';
}

export function setCustomServerUrl(url: string): void {
  const clean = url.trim().replace(/\/+$/, '');
  localStorage.setItem('ms_server_url', clean);
  const base = clean ? `${clean}/api` : getCalculatedApiBaseUrl();
  api.defaults.baseURL = base;
}

export function getCalculatedApiBaseUrl(): string {
  const custom = getCustomServerUrl();
  if (custom) {
    return `${custom.replace(/\/+$/, '')}/api`;
  }

  const isNative = typeof window !== 'undefined' && Capacitor.isNativePlatform();
  if (isNative) {
    return `${DEFAULT_MOBILE_SERVER_URL}/api`;
  }

  const isDevVite = typeof window !== 'undefined' && (['5173', '5174', '5175', '3000'].includes(window.location.port) || Boolean(import.meta.env.DEV));
  const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
  const devHost = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : '127.0.0.1';
  return import.meta.env.VITE_API_URL || (isDevVite || isFileProtocol ? `http://${devHost}:4812/api` : '/api');
}

export async function testServerUrl(url: string): Promise<{ success: boolean; message: string }> {
  try {
    const clean = url.trim().replace(/\/+$/, '');
    const res = await axios.get(`${clean}/api/health`, { timeout: 4000 });
    if (res.status === 200) {
      return { success: true, message: 'Connected to the Wasthra Ceylon server (Status 200 OK)' };
    }
    return { success: false, message: `Server replied with status ${res.status}` };
  } catch (err: any) {
    return { success: false, message: (err && err.message) || 'Connection refused or timed out' };
  }
}

export const API_BASE_URL = getCalculatedApiBaseUrl();

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json'
  },
  timeout: 15000
});

export const AUTH_STORAGE_KEY = 'distributor_auth_user';
/** Last user who signed in online on this device (token included), kept after logout for offline entry. */
export const OFFLINE_USER_STORAGE_KEY = 'distributor_offline_user';
/** Fired on window when the server rejects the saved login, so the app can return to the login screen. */
export const AUTH_EXPIRED_EVENT = 'auth:expired';
/**
 * Fired on window (CustomEvent, detail = { changePassword, setPin }) when the server holds the user at
 * first-run setup, so the app can show the setup screen.
 */
export const AUTH_SETUP_REQUIRED_EVENT = 'auth:setup-required';
/**
 * Fired on window (CustomEvent, detail = the new session user) when the server issued a new
 * token for this user (password changed, signed out elsewhere, two-step sign-in turned on).
 */
export const AUTH_SESSION_UPDATED_EVENT = 'auth:session-updated';

export const setupIsPending = (setup?: SetupState | null) =>
  Boolean(setup?.changePassword || setup?.setPin || setup?.twoFactor);

/** Saves the signed-in session. The offline copy is kept only once setup is complete. */
export function saveAuthSession(user: User): void {
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(user));
  if (!setupIsPending(user.setup)) {
    localStorage.setItem(OFFLINE_USER_STORAGE_KEY, JSON.stringify(user));
  }
}

/** Saves a new session from the server and tells the app (which keeps the user in state). */
export function applySession(res: AuthSessionResponse): User {
  return announceSession(toSessionUser(res));
}

export function announceSession(user: User): User {
  saveAuthSession(user);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AUTH_SESSION_UPDATED_EVENT, { detail: user }));
  return user;
}

// Attach the login token. The server derives the user, role and branch scope from it.
api.interceptors.request.use((config) => {
  try {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(AUTH_STORAGE_KEY);
      const token = saved ? JSON.parse(saved)?.token : null;
      if (token) {
        config.headers['Authorization'] = `Bearer ${token}`;
      }
    }
  } catch {
    // ignore parse error in offline or initial load
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const isLoginCall = String(error?.config?.url || '').includes('/auth/login');
    if (error?.response?.status === 401 && !isLoginCall && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
    if (error?.response?.status === 403 && error.response.data?.code === 'SETUP_REQUIRED' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(AUTH_SETUP_REQUIRED_EVENT, { detail: error.response.data.setup }));
    }
    return Promise.reject(error);
  }
);

export const ProductService = {
  getAll: (lowStock?: boolean, search?: string) =>
    api.get<Product[]>('/products', { params: { lowStock, search } }).then(r => r.data),
  create: (data: Partial<Product>) =>
    api.post<Product>('/products', data).then(r => r.data),
  update: (id: string, data: Partial<Product>) =>
    api.put<Product>(`/products/${id}`, data).then(r => r.data),
  delete: (id: string) =>
    api.delete(`/products/${id}`).then(r => r.data),
  adjustStock: (id: string, payload: { quantity: number; type: string; isFreeIssue?: boolean; notes?: string; referenceId?: string }) =>
    api.post<Product>(`/products/${id}/stock-adjust`, payload).then(r => r.data),
  scanBarcode: (code: string, lorryId?: string) =>
    api.get<{ found: boolean; product: Product; lorryStock: number; lorryFreeStock: number }>(
      `/products/scan/${encodeURIComponent(code)}`,
      { params: { lorryId } }
    ).then(r => r.data),
  bulkImport: (payload: { products: any[]; stockMode: 'OVERWRITE' | 'INCREMENT' }) =>
    api.post<{ success: boolean; created: number; updated: number; message: string; errors?: string[] }>(
      '/products/bulk-import',
      payload
    ).then(r => r.data)
};

export const RouteService = {
  getAll: () =>
    api.get<Route[]>('/routes').then(r => r.data),
  create: (data: { code: string; name: string; description?: string }) =>
    api.post<Route>('/routes', data).then(r => r.data),
  getOptimizedRoute: (
    routeId: string,
    params?: { lorryId?: string; currentLatitude?: number; currentLongitude?: number }
  ) =>
    api.get<RouteOptimizationResult>(`/routes/${routeId}/optimized`, { params }).then(r => r.data),
  geofenceCheckin: (payload: {
    customerId: string;
    lorryId?: string;
    currentLatitude?: number;
    currentLongitude?: number;
    userId?: string;
    notes?: string;
    forceManual?: boolean;
  }) =>
    api.post<GeofenceCheckinResult>('/routes/geofence-checkin', payload).then(r => r.data)
};

export const LorryService = {
  getAll: () =>
    api.get<Lorry[]>('/lorries').then(r => r.data),
  getById: (id: string) =>
    api.get<Lorry>(`/lorries/${id}`).then(r => r.data),
  create: (data: { vehicleNumber: string; driverName: string; driverPhone?: string; routeId?: string; status?: string }) =>
    api.post<Lorry>('/lorries', data).then(r => r.data),
  update: (id: string, data: Partial<Lorry>) =>
    api.put<Lorry>(`/lorries/${id}`, data).then(r => r.data),
  loadMorningStock: (id: string, payload: { items: { productId: string; quantity: number; freeQuantity?: number }[]; notes?: string }) =>
    api.post<LorryLoading>(`/lorries/${id}/load`, payload).then(r => r.data),
  unloadMorningStock: (id: string, payload: { items: { productId: string; quantity: number; freeQuantity?: number }[]; notes?: string }) =>
    api.post<{ success: boolean; totalUnloadedItems: number; message: string }>(`/lorries/${id}/unload`, payload).then(r => r.data),
  getCurrentLoading: (id: string) =>
    api.get<LorryLoading | null>(`/lorries/${id}/current-loading`).then(r => r.data),
  enterDriverBill: (id: string, payload: {
    paperBillNumber?: string;
    customerId: string;
    items: { productId: string; quantity: number; freeQuantity?: number; unitPrice?: number; discountPercent?: number; discountAmount?: number }[];
    returnItems?: { productId: string; quantity: number; unitPrice?: number; returnType: 'DAMAGE' | 'RESALE'; reason?: string }[];
    paymentMethod: 'CASH' | 'CREDIT' | 'CHEQUE';
    cashReceived: number;
    discountAmount?: number;
    discountPercentage?: number;
    appliedCreditAmount?: number;
    isExchangeOrder?: boolean;
    notes?: string;
    chequeNumber?: string;
    bankName?: string;
    chequeDate?: string;
    settlePreviousBills?: { orderId: string; amount: number; paymentMethod?: string }[];
    latitude?: number;
    longitude?: number;
    adminOverridePasscode?: string;
  }) => api.post<Order>(`/lorries/${id}/bills`, payload).then(r => r.data),
  settleLorry: (id: string, payload: {
    loadingId: string;
    returns: { productId: string; returnedQty: number; returnedFreeQty?: number }[];
    cashHandover: number;
    notes?: string;
  }) => api.post<LorryLoading>(`/lorries/${id}/settle`, payload).then(r => r.data),
  updateLocation: (id: string, payload: {
    latitude: number;
    longitude: number;
    speed?: number | null;
    heading?: number | null;
    battery?: number | null;
    userId?: string;
  }) => api.post(`/lorries/${id}/location`, payload).then(r => r.data),
  getTrail: (id: string, date?: string) =>
    api.get<LorryLocationHistory[]>(`/lorries/${id}/trail`, { params: { date } }).then(r => r.data),
  getRouteStatus: (id: string) =>
    api.get<RouteStatusResult>(`/lorries/${id}/route-status`).then(r => r.data)
};

export const MapService = {
  getFleetData: (routeId?: string) =>
    api.get<MapFleetData>('/map/fleet', { params: { routeId } }).then(r => r.data),
  updateDriverLocation: (lorryId: string, payload: {
    latitude: number;
    longitude: number;
    speed?: number | null;
    heading?: number | null;
    battery?: number | null;
    userId?: string;
  }) => api.post(`/lorries/${lorryId}/location`, payload).then(r => r.data),
  getDriverTrail: (lorryId: string, date?: string) =>
    api.get<LorryLocationHistory[]>(`/lorries/${lorryId}/trail`, { params: { date } }).then(r => r.data)
};

export const CustomerService = {
  getAll: (search?: string, routeId?: string) =>
    api.get<Customer[]>('/customers', { params: { search, routeId } }).then(r => r.data),
  getById: (id: string) =>
    api.get<Customer>(`/customers/${id}`).then(r => r.data),
  create: (data: Partial<Customer>) =>
    api.post<Customer>('/customers', data).then(r => r.data),
  update: (id: string, data: Partial<Customer>) =>
    api.put<Customer>(`/customers/${id}`, data).then(r => r.data),
  verifyCreditOverride: (id: string, passcode: string) =>
    api.post<{ authorized: boolean; authorizedBy: string; name: string }>(`/customers/${id}/verify-credit-override`, { passcode }).then(r => r.data),
  getOrderHistory: (id: string) =>
    api.get<Order[]>(`/customers/${id}/orders`).then(r => r.data),
  getUnpaidBills: (id: string) =>
    api.get<Order[]>(`/customers/${id}/unpaid-bills`).then(r => r.data),
  getReturnableProducts: (id: string) =>
    api.get<ReturnableProduct[]>(`/customers/${id}/returnable-products`).then(r => r.data),
  recordPayment: (id: string, payload: {
    amount: number;
    paymentMethod?: 'CASH' | 'CHEQUE' | 'BANK_TRANSFER';
    chequeNumber?: string;
    bankName?: string;
    chequeDate?: string;
    reference?: string;
    notes?: string;
    collectedBy?: string;
    lorryId?: string;
    allocations?: { orderId: string; amount: number }[];
  }) => api.post<{ message: string; payment: CustomerPayment; customer: Customer }>(`/customers/${id}/payments`, payload).then(r => r.data),
  getPayments: (id: string) =>
    api.get<CustomerPayment[]>(`/customers/${id}/payments`).then(r => r.data),
  deletePayment: (paymentId: string) =>
    api.delete<{ message: string }>(`/customer-payments/${paymentId}`).then(r => r.data)
};

export const OrderService = {
  getAll: (
    status?: string,
    lorryId?: string,
    routeId?: string,
    limit?: number,
    from?: string,
    to?: string
  ) =>
    api
      .get<Order[]>('/orders', { params: { status, lorryId, routeId, limit, from, to } })
      .then(r => r.data),
  getById: (id: string) =>
    api.get<Order>(`/orders/${id}`).then(r => r.data),
  create: (payload: {
    customerId?: string;
    walkInName?: string;
    walkInPhone?: string;
    paperBillNumber?: string;
    items: { productId: string; quantity: number; freeQuantity?: number; unitPrice?: number; discountPercent?: number; discountAmount?: number }[];
    returnItems?: { productId: string; quantity: number; unitPrice?: number; returnType: 'DAMAGE' | 'RESALE'; reason?: string }[];
    paymentStatus?: string;
    paymentMethod?: string;
    cashReceived?: number;
    discountAmount?: number;
    discountPercentage?: number;
    appliedCreditAmount?: number;
    isExchangeOrder?: boolean;
    notes?: string;
    chequeNumber?: string;
    bankName?: string;
    chequeDate?: string;
    lorryId?: string;
    settlePreviousBills?: { orderId: string; amount: number; paymentMethod?: string }[];
    adminOverridePasscode?: string;
  }) => api.post<Order>('/orders', payload).then(r => r.data),
  /** Cancels a bill (office only, needs the admin PIN). */
  cancel: (id: string, payload: { adminPasscode: string; reason?: string }) =>
    api.patch<Order>(`/orders/${id}/status`, { status: 'CANCELLED', ...payload }).then(r => r.data)
};

export interface ChequeStats {
  totalCount: number;
  totalAmount: number;
  pendingCount: number;
  pendingAmount: number;
  maturedCount: number;
  maturedAmount: number;
  depositedCount: number;
  depositedAmount: number;
  clearedCount: number;
  clearedAmount: number;
  bouncedCount: number;
  bouncedAmount: number;
}

export const ChequeService = {
  getAll: (params?: { status?: string; search?: string }) =>
    api.get<CustomerPayment[]>('/cheques', { params }).then(r => r.data),
  getStats: () =>
    api.get<ChequeStats>('/cheques/stats').then(r => r.data),
  updateStatus: (id: string, payload: {
    status: 'PENDING' | 'DEPOSITED' | 'CLEARED' | 'BOUNCED';
    depositBank?: string;
    depositDate?: string;
    clearedDate?: string;
    bounceReason?: string;
    notes?: string;
  }) => api.put<CustomerPayment>(`/cheques/${id}/status`, payload).then(r => r.data),
  update: (id: string, payload: {
    chequeNumber?: string;
    bankName?: string;
    chequeDate?: string;
    notes?: string;
    depositBank?: string;
  }) => api.put<CustomerPayment>(`/cheques/${id}`, payload).then(r => r.data)
};

export const ReportService = {
  getDashboardStats: (from?: string, to?: string) =>
    api.get<DashboardStats>('/reports/dashboard-stats', { params: { from, to } }).then(r => r.data),
  getLorryPerformance: (from?: string, to?: string) =>
    api.get<LorryPerformanceReport>('/reports/lorry-performance', { params: { from, to } }).then(r => r.data),
  getRepPerformance: (from?: string, to?: string) =>
    api.get<RepPerformanceReport>('/reports/rep-performance', { params: { from, to } }).then(r => r.data),
  getRouteSales: (from?: string, to?: string) =>
    api.get<any[]>('/reports/route-sales', { params: { from, to } }).then(r => r.data),
  getSalesSummary: (from?: string, to?: string, lorryId?: string, routeId?: string) =>
    api.get<any>('/reports/sales-summary', { params: { from, to, lorryId, routeId } }).then(r => r.data),
  getStockMovements: (type?: string, limit?: number, from?: string, to?: string) =>
    api.get<StockMovement[]>('/reports/stock-movements', { params: { type, limit, from, to } }).then(r => r.data),
  getCustomerBalances: () =>
    api.get<any>('/reports/customer-balances').then(r => r.data),
  getProfitAndLoss: (from?: string, to?: string) =>
    api.get<ProfitAndLossReport>('/reports/profit-and-loss', { params: { from, to } }).then(r => r.data),
  getVehicleReturns: (from?: string, to?: string, lorryId?: string) =>
    api.get<VehicleReturnsReport>('/reports/vehicle-returns', { params: { from, to, lorryId } }).then(r => r.data)
};

export const SettingsService = {
  get: () =>
    api.get<SystemSettings>('/settings').then(r => r.data),
  update: (data: Partial<SystemSettings>) =>
    api.put<SystemSettings>('/settings', data).then(r => r.data)
};

export const SupplierService = {
  getAll: (search?: string) =>
    api.get<Supplier[]>('/suppliers', { params: { search } }).then(r => r.data),
  getById: (id: string) =>
    api.get<Supplier>(`/suppliers/${id}`).then(r => r.data),
  create: (data: Partial<Supplier>) =>
    api.post<Supplier>('/suppliers', data).then(r => r.data),
  update: (id: string, data: Partial<Supplier>) =>
    api.put<Supplier>(`/suppliers/${id}`, data).then(r => r.data),
  delete: (id: string) =>
    api.delete(`/suppliers/${id}`).then(r => r.data),
  recordPayment: (id: string, payload: { amount: number; paymentMethod?: string; notes?: string }) =>
    api.post<{ message: string; supplier: Supplier }>(`/suppliers/${id}/payments`, payload).then(r => r.data)
};

export const PurchaseOrderService = {
  getAll: (params?: { supplierId?: string; from?: string; to?: string }) =>
    api.get<PurchaseOrder[]>('/purchase-orders', { params }).then(r => r.data),
  create: (payload: {
    supplierId: string;
    supplierInvoiceNumber?: string;
    date?: string;
    paymentStatus?: string;
    paymentMethod?: string;
    paidAmount?: number;
    notes?: string;
    items: { productId: string; quantity: number; costPrice: number }[];
  }) => api.post<PurchaseOrder>('/purchase-orders', payload).then(r => r.data)
};

export const ExpenseService = {
  getAll: (params?: {
    from?: string;
    to?: string;
    category?: string;
    lorryId?: string;
    paymentMethod?: string;
    search?: string;
  }) => api.get<Expense[]>('/expenses', { params }).then(r => r.data),
  getSummary: (from?: string, to?: string) =>
    api.get<ExpenseSummary>('/expenses/summary', { params: { from, to } }).then(r => r.data),
  getById: (id: string) =>
    api.get<Expense>(`/expenses/${id}`).then(r => r.data),
  create: (data: {
    category: string;
    title: string;
    amount: number;
    date?: string;
    paymentMethod?: string;
    referenceNumber?: string;
    paidTo?: string;
    notes?: string;
    lorryId?: string;
    loadingId?: string;
  }) => api.post<Expense>('/expenses', data).then(r => r.data),
  update: (id: string, data: Partial<Expense>) =>
    api.put<Expense>(`/expenses/${id}`, data).then(r => r.data),
  delete: (id: string) =>
    api.delete<{ success: boolean; message: string }>(`/expenses/${id}`).then(r => r.data)
};

export const ManufacturingService = {
  getRecipes: (search?: string) =>
    api.get<Recipe[]>('/manufacturing/recipes', { params: { search } }).then(r => r.data),
  getRecipeById: (id: string) =>
    api.get<Recipe>(`/manufacturing/recipes/${id}`).then(r => r.data),
  createRecipe: (data: {
    name: string;
    productId: string;
    outputYield?: number;
    estimatedOverheadCost?: number;
    notes?: string;
    items: { componentProductId: string; quantity: number; notes?: string }[];
  }) => api.post<Recipe>('/manufacturing/recipes', data).then(r => r.data),
  updateRecipe: (id: string, data: Partial<{
    name: string;
    productId: string;
    outputYield: number;
    estimatedOverheadCost: number;
    notes: string;
    items: { componentProductId: string; quantity: number; notes?: string }[];
  }>) => api.put<Recipe>(`/manufacturing/recipes/${id}`, data).then(r => r.data),
  deleteRecipe: (id: string) =>
    api.delete<{ success: boolean; message: string }>(`/manufacturing/recipes/${id}`).then(r => r.data),

  getProductionRuns: (params?: { recipeId?: string; status?: string; from?: string; to?: string }) =>
    api.get<ProductionRun[]>('/manufacturing/production-runs', { params }).then(r => r.data),
  getProductionRunById: (id: string) =>
    api.get<ProductionRun>(`/manufacturing/production-runs/${id}`).then(r => r.data),
  createProductionRun: (data: {
    recipeId: string;
    targetQuantity: number;
    actualQuantity?: number;
    overheadCost?: number;
    producedBy?: string;
    notes?: string;
    completeImmediately?: boolean;
  }) => api.post<ProductionRun>('/manufacturing/production-runs', data).then(r => r.data),
  completeProductionRun: (id: string, data?: { actualQuantity?: number; overheadCost?: number; notes?: string }) =>
    api.post<ProductionRun>(`/manufacturing/production-runs/${id}/complete`, data || {}).then(r => r.data),
  cancelProductionRun: (id: string) =>
    api.post<ProductionRun>(`/manufacturing/production-runs/${id}/cancel`).then(r => r.data),
  getSummary: () =>
    api.get<ManufacturingSummary>('/manufacturing/summary').then(r => r.data)
};

export interface AuthSessionResponse {
  user: User;
  token: string;
  setup: SetupState;
}

/** Turns a login / first-run response into the user object kept in localStorage. */
export function toSessionUser(res: AuthSessionResponse): User {
  return { ...res.user, token: res.token, setup: res.setup };
}

/** Password was right; the account uses two-step sign-in, so a code is needed next. */
export interface TwoFactorChallenge {
  twoFactorRequired: true;
  challenge: string;
}

export const isTwoFactorChallenge = (r: AuthSessionResponse | TwoFactorChallenge): r is TwoFactorChallenge =>
  (r as TwoFactorChallenge).twoFactorRequired === true;

export interface TwoFactorStart {
  secret: string;
  otpauthUrl: string;
  qr: string; // image (data: URL)
}

export const AccountService = {
  getSecurity: () => api.get<AccountSecurityInfo>('/account/security').then(r => r.data),
  startTwoFactor: () => api.post<TwoFactorStart>('/account/2fa/start').then(r => r.data),
  confirmTwoFactor: (code: string) =>
    api.post<AuthSessionResponse & { backupCodes: string[] }>('/account/2fa/confirm', { code }).then(r => r.data),
  disableTwoFactor: (currentPassword: string, code: string) =>
    api.post<AuthSessionResponse>('/account/2fa/disable', { currentPassword, code }).then(r => r.data),
  renewBackupCodes: (code: string) =>
    api.post<{ backupCodes: string[] }>('/account/recovery-codes', { code }).then(r => r.data),
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post<AuthSessionResponse>('/account/password', { currentPassword, newPassword }).then(r => r.data),
  signOutEverywhere: () => api.post<AuthSessionResponse>('/account/sign-out-everywhere').then(r => r.data)
};

export const SecurityService = {
  getLogins: () => api.get<{ policy: SecurityPolicy; logins: ManagedLogin[] }>('/security/logins').then(r => r.data),
  resetPassword: (id: string) =>
    api.post<{ temporaryPassword: string; username: string }>(`/security/logins/${id}/reset-password`).then(r => r.data),
  resetTwoFactor: (id: string) => api.post(`/security/logins/${id}/reset-2fa`).then(r => r.data),
  signOut: (id: string) => api.post(`/security/logins/${id}/sign-out`).then(r => r.data),
  savePolicy: (policy: SecurityPolicy) => api.put<SecurityPolicy>('/security/policy', policy).then(r => r.data)
};

export const AuthService = {
  login: (credentials: { username: string; password: string }) =>
    api.post<AuthSessionResponse | TwoFactorChallenge>('/auth/login', credentials).then(r => r.data),
  /** Step two of sign-in: the code from the authenticator app, or a backup code. */
  loginTwoFactor: (challenge: string, code: string) =>
    api.post<AuthSessionResponse>('/auth/login/2fa', { challenge, code }).then(r => r.data),
  /** First-run setup: replace a default password and/or set the admin credit-override PIN. */
  completeFirstRun: (data: { currentPassword?: string; newPassword?: string; newPin?: string }) =>
    api.post<AuthSessionResponse>('/auth/first-run', data).then(r => r.data),
  getUsers: () =>
    api.get<User[]>('/users').then(r => r.data),
  createUser: (data: {
    username: string;
    password: string;
    fullName: string;
    role?: 'ADMIN' | 'REP';
    phone?: string;
    lorryId?: string;
    monthlyTarget?: number;
    dailyTarget?: number;
    targetNewClients?: number;
  }) => api.post<User>('/users', data).then(r => r.data),
  updateUser: (id: string, data: Partial<User> & { password?: string }) =>
    api.put<User>(`/users/${id}`, data).then(r => r.data),
  deleteUser: (id: string) =>
    api.delete<{ success: boolean }>(`/users/${id}`).then(r => r.data),
  getMyTargets: (params: { userId?: string; lorryId?: string }) =>
    api.get<RepTargetProgress>('/reps/my-targets', { params }).then(r => r.data)
};

export const UserService = {
  getAll: (params?: { distributorId?: string }) =>
    api.get<User[]>('/users', { params }).then(r => r.data),
  create: (data: any) => api.post<User>('/users', data).then(r => r.data),
  update: (id: string, data: any) => api.put<User>(`/users/${id}`, data).then(r => r.data),
  delete: (id: string) => api.delete<{ success: boolean }>(`/users/${id}`).then(r => r.data)
};

export const BackupService = {
  exportData: () =>
    api.get('/backup/export').then(response => {
      const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const dateStr = new Date().toISOString().slice(0, 10);
      a.download = `distributor_pro_backup_${dateStr}.json`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
      return response.data;
    }),
  /** Branch office: downloads its own branch's records as a JSON file. */
  exportBranchData: () =>
    api.get('/branch-data/backup', { timeout: 120000 }).then(response => {
      const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const code = String(response.data?.branch?.code || 'branch').replace(/[^A-Za-z0-9_-]/g, '');
      a.download = `wasthra_${code}_backup_${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
      return response.data as { counts: Record<string, number>; branch: { name?: string; code?: string } };
    }),
  /** Branch office: puts its branch back to one of its own backup files (replaces current data). */
  restoreBranchData: (payload: { file: unknown; confirm: string; password: string }) =>
    api.post<{ success: boolean; restored: Record<string, number>; needPassword: string[]; skippedLogins: string[]; exportedAt: string | null }>(
      '/branch-data/restore', payload, { timeout: 200000 }
    ).then(r => r.data),
  importData: (payload: any) =>
    api.post<{ success: boolean; message: string; importedCounts: Record<string, number> }>('/backup/import', payload).then(r => r.data),
  /** Head office: how many records each wipe choice would remove (one branch, or every branch). */
  wipePreview: (distributorId: string | 'ALL') =>
    api.get<WipePreview>('/database/wipe-preview', { params: { distributorId } }).then(r => r.data),
  /** Head office: removes the ticked data. confirm must be the word DELETE. */
  wipe: (payload: { parts: WipePart[]; distributorId: string | 'ALL'; confirm: string }) =>
    api.post<{ success: boolean; parts: WipePart[]; removed: Record<string, number> }>('/database/wipe', payload, { timeout: 130000 }).then(r => r.data),
  /** Branch office: the same counts for its own branch. */
  branchWipePreview: () => api.get<WipePreview>('/branch-data/wipe-preview').then(r => r.data),
  /** Branch office: removes the ticked data of its own branch. Needs DELETE and the user's password. */
  branchWipe: (payload: { parts: WipePart[]; confirm: string; password: string }) =>
    api.post<{ success: boolean; parts: WipePart[]; removed: Record<string, number> }>('/branch-data/wipe', payload, { timeout: 130000 }).then(r => r.data)
};

export type WipePart = 'CUSTOMERS' | 'STOCK' | 'REPS' | 'LORRIES' | 'SALES' | 'ALL';
export interface WipePreview {
  SALES: { bills: number; payments: number; preOrders: number; loadings: number };
  CUSTOMERS: { customers: number };
  STOCK: { branchStockRows: number; lorryStockRows: number; movements: number };
  REPS: { reps: number };
  LORRIES: { lorries: number };
  ALL: { routes: number; expenses: number; employees: number; bankAccounts: number; products: number };
}

export const HrService = {
  // Employees
  getEmployees: (params?: { department?: string; status?: string; search?: string }) =>
    api.get<Employee[]>('/hr/employees', { params }).then(r => r.data),
  syncStaff: () =>
    api.post<{ success: boolean; message: string; totalEmployees: number }>('/hr/employees/sync').then(r => r.data),
  getEmployeeById: (id: string) =>
    api.get<Employee>(`/hr/employees/${id}`).then(r => r.data),
  createEmployee: (data: Partial<Employee>) =>
    api.post<Employee>('/hr/employees', data).then(r => r.data),
  updateEmployee: (id: string, data: Partial<Employee>) =>
    api.put<Employee>(`/hr/employees/${id}`, data).then(r => r.data),
  deleteEmployee: (id: string) =>
    api.delete<{ success: boolean; message: string }>(`/hr/employees/${id}`).then(r => r.data),

  // Attendance
  getAttendance: (params?: { date?: string; startDate?: string; endDate?: string; employeeId?: string; department?: string }) =>
    api.get<{ date: string; attendances: any[]; summary: any } | Attendance[]>('/hr/attendance', { params }).then(r => r.data),
  saveAttendance: (data: { employeeId: string; date: string; status: string; checkInTime?: string; checkOutTime?: string; otHours?: number; notes?: string }) =>
    api.post<Attendance>('/hr/attendance', data).then(r => r.data),
  bulkAttendance: (data: { records: Array<{ employeeId: string; status: string; otHours?: number; notes?: string }>; date: string }) =>
    api.post<{ success?: boolean; count: number; automatic?: number; message?: string }>('/hr/attendance/bulk', data).then(r => r.data),

  // Salary Advances
  getAdvances: (params?: { employeeId?: string; status?: string; month?: number; year?: number }) =>
    api.get<SalaryAdvance[]>('/hr/advances', { params }).then(r => r.data),
  createAdvance: (data: { employeeId: string; amount: number; date: string; reason?: string; paymentMethod?: string; notes?: string }) =>
    api.post<SalaryAdvance>('/hr/advances', data).then(r => r.data),
  deleteAdvance: (id: string) =>
    api.delete<{ success: boolean; message: string }>(`/hr/advances/${id}`).then(r => r.data),

  // Payroll
  getPayrolls: (params?: { employeeId?: string; month?: number; year?: number; paymentStatus?: string }) =>
    api.get<Payroll[]>('/hr/payroll', { params }).then(r => r.data),
  getAttendanceCalendar: (employeeId: string, params: { month: number; year: number }) =>
    api.get<any>(`/hr/attendance/calendar/${employeeId}`, { params }).then(r => r.data),
  getPayrollPreview: (employeeId: string, params: { month: number; year: number; customCommission?: number; customBonus?: number; customOtherDeductions?: number }) =>
    api.get<any>(`/hr/payroll/preview/${employeeId}`, { params }).then(r => r.data),
  generatePayroll: (data: {
    employeeId: string;
    month: number;
    year: number;
    workedDays?: number;
    absentDays?: number;
    leaveDays?: number;
    otHours?: number;
    basicSalary?: number;
    otAmount?: number;
    allowances?: number;
    salesCommission?: number;
    performanceBonus?: number;
    advancesDeducted?: number;
    epfDeduction?: number;
    employerEpf?: number;
    employerEtf?: number;
    otherDeductions?: number;
    paymentMethod?: string;
    autoPayNow?: boolean;
    notes?: string;
  }) => api.post<Payroll>('/hr/payroll/generate', data).then(r => r.data),
  getPayrollById: (id: string) =>
    api.get<Payroll>(`/hr/payroll/${id}`).then(r => r.data),
  updatePayrollStatus: (id: string, data: { paymentStatus: 'APPROVED' | 'PAID'; paymentMethod?: string; paidAt?: string }) =>
    api.put<Payroll>(`/hr/payroll/${id}/status`, data).then(r => r.data),
  deletePayroll: (id: string) =>
    api.delete<{ success: boolean; message: string }>(`/hr/payroll/${id}`).then(r => r.data),

  // Summary
  getSummary: () =>
    api.get<HrPayrollSummary>('/hr/summary').then(r => r.data)
};



// ========================================================
// ENTERPRISE SUPPLIER PORTAL (TIER 1)
// ========================================================

export interface SupplierPortalDashboardData {
  supplier: {
    id: string;
    code: string;
    name: string;
    contactPerson?: string | null;
    phone?: string | null;
    email?: string | null;
    city?: string | null;
    paymentTerms?: string | null;
    outstandingBalance: number;
  } | null;
  stats: {
    totalProducts: number;
    totalWarehouseStock: number;
    totalFloatingStock: number;
    lowStockCount: number;
    todaySales: number;
    monthSales: number;
    allTimeSales: number;
    outstandingBalance: number;
  };
  products: Array<{
    id: string;
    sku: string;
    name: string;
    category: string;
    unit: string;
    unitPrice: number;
    costPrice: number;
    currentStock: number;
    freeStock: number;
    damageStock: number;
    minStockAlert: number;
    freeRatioBuy?: number;
    freeRatioGet?: number;
  }>;
  lorries: Array<{
    id: string;
    vehicleNumber: string;
    driverName: string;
    driverPhone?: string | null;
    routeName: string;
    routeCode: string;
    currentLatitude?: number | null;
    currentLongitude?: number | null;
    speed?: number | null;
    heading?: number | null;
    lastLocationUpdate?: string | null;
    supplierUnitsOnBoard: number;
  }>;
  recentDispatches: any[];
  topSelling: Array<{
    name: string;
    sku: string;
    unitsSold: number;
    totalRevenue: number;
  }>;
}

export const EnterpriseSupplierService = {
  getDashboard: (supplierId?: string) =>
    api.get<SupplierPortalDashboardData>('/supplier-portal/dashboard', { params: { supplierId } }).then(r => r.data),
  dispatchStock: (payload: {
    supplierId: string;
    items: Array<{ productId: string; quantity: number; freeQuantity?: number; costPrice: number }>;
    notes?: string;
    supplierInvoiceNumber?: string;
  }) =>
    api.post<any>('/supplier-portal/dispatch', payload).then(r => r.data),
  getSuppliers: () =>
    api.get<Supplier[]>('/supplier-portal/suppliers').then(r => r.data),
  getAnalytics: (days: number) =>
    api.get<NetworkAnalyticsData>('/supplier-portal/analytics', { params: { days } }).then(r => r.data),
};

export interface AssistantReply { text: string; suggestions?: string[] }

/** Asks the built-in data assistant one question; it answers from the live data, within the user's scope. */
export const askAssistant = (question: string) =>
  api.post<AssistantReply>('/assistant/ask', { question }).then(r => r.data);

export interface BranchUnitStats {
  id: string;
  kind: 'LORRY' | 'COUNTER';
  name: string;
  vehicleNumber: string;
  repName: string;
  sales: number;
  bills: number;
  avgBill: number;
  cashSales: number;
  creditSales: number;
  chequeSales: number;
  collections: number;
  returns: number;
  returnRate: number;
  expenses: number;
  expenseRate: number;
  stockUnits: number;
  stockValue: number;
  monthSales: number;
  monthlyTarget: number;
  targetPct: number | null;
}

export interface BranchRouteStats {
  id: string;
  name: string;
  sales: number;
  outstanding: number;
  creditLimit: number;
  customers: number;
  activeCustomers: number;
  coverage: number;
}

export interface BranchAnalyticsData {
  from: string;
  to: string;
  days: number;
  bucket: 'day' | 'week';
  monthStart: string;
  units: BranchUnitStats[];
  routes: BranchRouteStats[];
  trend: Array<Record<string, number | string>>;
  topProducts: Array<{ name: string; total: number; units: number; byUnit: Record<string, number> }>;
  warehouse: { units: number; value: number };
}

export interface LowStockAlert { id: string; name: string; sku: string; stock: number; minimum: number }
export interface DueCustomerAlert {
  id: string;
  name: string;
  phone: string | null;
  route: string | null;
  balance: number;
  creditLimit: number;
  overLimit: boolean;
  unpaidBills: number;
  oldestDays: number;
  daysLeft: number;
  status: 'OVERDUE' | 'DUE_SOON' | 'OVER_LIMIT';
}
export interface ShopOrderAlert { id: string; number: string; at: string; shop: string; route: string | null; units: number; total: number; needsLorry: boolean }
export interface NotificationsData { creditDays: number; lowStock: LowStockAlert[]; dueCustomers: DueCustomerAlert[]; shopOrders?: ShopOrderAlert[] }

export const NotificationService = {
  get: () => api.get<NotificationsData>('/notifications').then(r => r.data)
};

export const BranchAnalyticsService = {
  get: (days: number) => api.get<BranchAnalyticsData>('/reports/branch-analytics', { params: { days } }).then(r => r.data)
};

export interface NetworkDistributorStats {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  sales: number;
  bills: number;
  avgBill: number;
  cashSales: number;
  creditSales: number;
  chequeSales: number;
  collections: number;
  returns: number;
  returnRate: number;
  outstanding: number;
  creditLimit: number;
  customers: number;
  activeCustomers: number;
  coverage: number;
  reps: number;
  stockUnits: number;
  stockValue: number;
}

export interface NetworkAnalyticsData {
  from: string;
  to: string;
  days: number;
  bucket: 'day' | 'week';
  distributors: NetworkDistributorStats[];
  /** One row per day or week: { date, [distributorId]: sales } */
  trend: Array<Record<string, number | string>>;
  topProducts: Array<{ name: string; total: number; units: number; byDist: Record<string, number> }>;
}

export interface DistributorPerformanceData {
  timeframe: string;
  dateRange: { from: string; to: string };
  summary: {
    totalRevenue: number;
    grossRevenue: number;
    discounts: number;
    returnsValue: number;
    returnRate: number;
    totalOrders: number;
    averageOrderValue: number;
    cashSales: number;
    creditSales: number;
    chequeSales: number;
    cashCollectionRate: number;
    totalOutstandingCredit: number;
    totalCreditLimit: number;
    totalCustomers: number;
    activeCustomers: number;
    coverageRate: number;
    monthlyTarget: number;
    achievementPercentage: number;
    activeRoutesCount: number;
    activeLorriesCount: number;
    activeRepsCount: number;
    totalVisits: number;
    verifiedVisits: number;
    strikeRate: number;
  };
  timeSeries: Array<{
    date: string;
    label: string;
    sales: number;
    ordersCount: number;
    cash: number;
    credit: number;
  }>;
  routes: Array<{
    id: string;
    code: string;
    name: string;
    sales: number;
    ordersCount: number;
    target: number;
    achievementPct: number;
    activeOutlets: number;
    totalOutlets: number;
    coveragePct: number;
    outstandingCredit: number;
    returnsValue: number;
    returnRate: number;
    lorryNumber?: string;
    repName?: string;
    status: 'TOP_PERFORMER' | 'ON_TRACK' | 'NEEDS_ATTENTION';
  }>;
  reps: Array<{
    id: string;
    fullName: string;
    phone?: string | null;
    lorryNumber: string;
    routeName: string;
    monthlyTarget: number;
    achievedSales: number;
    achievementPct: number;
    ordersCount: number;
    averageBillValue: number;
    cashCollected: number;
    creditIssued: number;
    strikeRate: number;
    rank: number;
  }>;
  creditAging: {
    totalOutstanding: number;
    current: { count: number; amount: number; label: string };
    days16to30: { count: number; amount: number; label: string };
    days31to60: { count: number; amount: number; label: string };
    over60: { count: number; amount: number; label: string };
    topDebtors: Array<{
      id: string;
      code: string;
      name: string;
      phone: string;
      routeName: string;
      balance: number;
      creditLimit: number;
      ratio: number;
    }>;
  };
  products: {
    topProducts: Array<{
      id: string;
      sku: string;
      name: string;
      category: string;
      unitsSold: number;
      revenue: number;
      percentage: number;
    }>;
    categoryBreakdown: Array<{
      category: string;
      revenue: number;
      units: number;
      percentage: number;
    }>;
  };
}

export const DistributorPerformanceService = {
  getPerformance: (params?: { timeframe?: string; from?: string; to?: string; routeId?: string }) =>
    api.get<DistributorPerformanceData>('/analytics/distributor-performance', { params }).then(r => r.data),
};

// Bank service append - copy this to api.ts end
export const BankService = {
  getAccounts: () => api.get<BankAccount[]>('/bank/accounts').then(r => r.data),
  createAccount: (data: Partial<BankAccount>) => api.post<BankAccount>('/bank/accounts', data).then(r => r.data),
  updateAccount: (id: string, data: Partial<BankAccount>) => api.put<BankAccount>(`/bank/accounts/${id}`, data).then(r => r.data),
  deleteAccount: (id: string) => api.delete(`/bank/accounts/${id}`).then(r => r.data),
  getTransactions: (params?: { accountId?: string; from?: string; to?: string; type?: string; category?: string }) =>
    api.get<BankTransaction[]>('/bank/transactions', { params }).then(r => r.data),
  addTransaction: (data: Partial<BankTransaction> & { accountId: string; type: string; amount: number; description: string }) =>
    api.post<BankTransaction>('/bank/transactions', data).then(r => r.data),
  deleteTransaction: (id: string) => api.delete(`/bank/transactions/${id}`).then(r => r.data),
  getSummary: () => api.get<BankSummary>('/bank/summary').then(r => r.data),
};

export const LorryTransferService = {
  getTransfers: (params?: { lorryId?: string; limit?: number }) =>
    api.get<LorryStockTransfer[]>('/lorries/transfers', { params }).then(r => r.data),
  transferStock: (payload: {
    fromLorryId: string;
    toLorryId: string;
    items: { productId: string; quantity: number; freeQuantity?: number }[];
    exchangeItems?: { productId: string; quantity: number; freeQuantity?: number }[];
    notes?: string;
  }) => api.post<{ success: boolean; transferNumber: string }>('/lorries/transfer-stock', payload).then(r => r.data)
};

export const PreOrderService = {
  /** Pre-orders, newest first. Reps get only their own. */
  getAll: (params?: { status?: string; lorryId?: string; date?: string; search?: string; legacy?: '1' }) =>
    api.get<PreOrder[]>('/pre-orders', { params }).then(r => r.data),
  /** Stock left for pre-orders per product (warehouse stock minus waiting pre-orders). */
  availability: () => api.get<StockAvailability[]>('/products/availability').then(r => r.data),
  create: (payload: {
    customerId: string;
    lorryId?: string;
    paymentMethod: PaymentMethod;
    notes?: string;
    items: { productId: string; quantity: number; freeQuantity: number; unitPrice: number }[];
  }) => api.post<PreOrder>('/pre-orders', payload).then(r => r.data),
  cancel: (id: string, reason?: string) =>
    api.patch<PreOrder>(`/pre-orders/${id}/cancel`, { reason }).then(r => r.data),
  overview: () => api.get<PreOrderOverview>('/pre-orders/overview').then(r => r.data),
  summary: (lorryId: string) =>
    api.get<PreOrderSummary>('/pre-orders/summary', { params: { lorryId } }).then(r => r.data),
  load: (lorryId: string, preOrderIds?: string[]) =>
    api.post<{ bills: number; units: number; loading: { loadingNumber: string } }>('/pre-orders/load', { lorryId, preOrderIds }).then(r => r.data),
  loaded: (lorryId: string) =>
    api.get<{ preOrders: PreOrder[]; onLorry: Record<string, { quantity: number; freeQuantity: number }> }>('/pre-orders/loaded', { params: { lorryId } }).then(r => r.data),
  confirm: (id: string, payload: {
    lines: { productId: string; deliveredQty: number; deliveredFreeQty: number }[];
    paymentMethod: PaymentMethod;
    returnTo: 'WAREHOUSE' | 'LORRY';
    chequeNumber?: string;
    bankName?: string;
    adminOverridePasscode?: string;
  }) => api.post<{ preOrder: PreOrder; order: Order; alreadyConfirmed: boolean }>(`/pre-orders/${id}/confirm`, payload).then(r => r.data),
  reject: (id: string, payload: { returnTo: 'WAREHOUSE' | 'LORRY'; reason?: string }) =>
    api.post<PreOrder>(`/pre-orders/${id}/reject`, payload).then(r => r.data),
  /** Office: put a waiting pre-order on a lorry (null takes it off). */
  setLorry: (id: string, lorryId: string | null) =>
    api.patch<PreOrder>(`/pre-orders/${id}`, { lorryId }).then(r => r.data),
};

/** A shop's private ordering link (/o/<token>), opened on the shop's phone without logging in. */
export const OrderLinkService = {
  /** Returns the shop's link, making one if it has none. regenerate: replace it (the old one stops working). */
  get: (customerId: string, regenerate = false) =>
    api.post<{ token: string }>(`/customers/${customerId}/order-link`, { regenerate }).then(r => r.data.token),
  disable: (customerId: string) => api.delete(`/customers/${customerId}/order-link`).then(() => undefined),
  /** Full address of the link on the server this app talks to. */
  url: (token: string) => {
    const base = String(api.defaults.baseURL || '/api');
    const origin = /^https?:\/\//i.test(base) ? base.replace(/\/api\/?$/, '') : window.location.origin;
    return `${origin.replace(/\/+$/, '')}/o/${token}`;
  }
};

export const SalesMethodService = {
  /** The selling method that applies to the signed-in user. */
  get: () => api.get<{ method: SalesMethod }>('/sales-method').then(r => r.data.method),
  /** Sets a distributor's method; null follows the system default. */
  setForDistributor: (distributorId: string, salesMethod: SalesMethod | null) =>
    api.patch(`/distributors/${distributorId}/sales-method`, { salesMethod }).then(r => r.data),
};

export const RepAttendanceService = {
  getTodayStatus: (params?: { userId?: string; lorryId?: string }) =>
    api.get<RepAttendanceStatus>('/rep/attendance/today', { params }).then(r => r.data),
  checkIn: (payload: { userId?: string; lorryId?: string; latitude?: number; longitude?: number; notes?: string }) =>
    api.post<{ success: boolean; message: string; attendance: Attendance }>('/rep/attendance/check-in', payload).then(r => r.data),
  checkOut: (payload: { userId?: string; lorryId?: string; latitude?: number; longitude?: number; notes?: string }) =>
    api.post<{ success: boolean; message: string; attendance: Attendance; dutyHours: number; otHours: number }>('/rep/attendance/check-out', payload).then(r => r.data),
  getCurrentSalarySlip: (params?: { userId?: string; lorryId?: string; month?: number; year?: number }) =>
    api.get<RepSalarySlipPreview>('/rep/salary-slip/current', { params }).then(r => r.data),
};

export const DistributorService = {
  list: () =>
    api.get<{ distributors: Distributor[]; metrics: DistributorMetrics }>('/distributors').then(r => r.data),
  getComparison: () =>
    api.get<{
      distributors: DistributorComparisonItem[];
      summary: DistributorNetworkSummary;
    }>('/distributors/comparison').then(r => r.data),
  create: (data: {
    name: string;
    contactPerson?: string;
    phone: string;
    email?: string;
    address?: string;
    city?: string;
    adminUsername?: string;
    adminPassword?: string;
  }) => api.post<{ distributor: Distributor; adminUser?: User }>('/distributors', data).then(r => r.data),
  update: (id: string, data: Partial<Distributor> & { adminUsername?: string; adminPassword?: string }) =>
    api.put<Distributor>(`/distributors/${id}`, data).then(r => r.data),
  getInventory: (distributorId: string, search?: string) =>
    api.get<{ items: DistributorInventoryItem[]; summary: DistributorInventorySummary }>('/distributor/inventory', {
      params: { distributorId, search }
    }).then(r => r.data),
  createPO: (data: {
    distributorId: string;
    notes?: string;
    items: { productId: string; quantity: number; unitPrice: number }[];
  }) => api.post<DistributorPO>('/distributor/pos', data).then(r => r.data),
  listPOs: (params?: { distributorId?: string; status?: string }) =>
    api.get<DistributorPO[]>('/distributor/pos', { params }).then(r => r.data),
  updatePOStatus: (id: string, status: string) =>
    api.put<DistributorPO>(`/distributor/pos/${id}/status`, { status }).then(r => r.data),
  dispatchStock: (poId: string, data: { notes?: string; items?: { productId: string; quantity: number }[]; dispatchedById?: string }) =>
    api.post<StockDispatch>(`/supplier/pos/${poId}/dispatch`, data).then(r => r.data),
  listDispatches: (params?: { distributorId?: string; status?: string }) =>
    api.get<StockDispatch[]>('/distributor/dispatches', { params }).then(r => r.data),
  receiveStock: (dispatchId: string) =>
    api.post<{ success: boolean; message: string; dispatch: StockDispatch }>(`/distributor/dispatches/${dispatchId}/receive`).then(r => r.data)
};


// ---------- Profit & Control ----------

export interface RouteProductMargin { productId: string; name: string; unit: string; units: number; freeUnits: number; sales: number; cost: number; margin: number; marginPct: number | null }
export interface RouteProfitRow {
  id: string;
  name: string;
  code: string | null;
  bills: number;
  shops: number;
  sales: number;
  resaleReturns: number;
  netSales: number;
  cogs: number;
  grossMargin: number;
  grossMarginPct: number | null;
  fuelVehicle: number;
  otherRouteCosts: number;
  damageWriteOff: number;
  commission: number;
  netProfit: number;
  netMarginPct: number | null;
  costToServe: number;
  costToServePerBill: number | null;
  products: RouteProductMargin[];
}
export interface RouteProfitData {
  from: string;
  to: string;
  routes: RouteProfitRow[];
  totals: { bills: number; sales: number; resaleReturns: number; netSales: number; cogs: number; grossMargin: number; fuelVehicle: number; otherRouteCosts: number; damageWriteOff: number; commission: number; netProfit: number; costToServe: number };
  grossMarginPct: number | null;
  netMarginPct: number | null;
  unallocatedLorryCosts: number;
}

export type IncentivePeriod = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type IncentiveMetric = 'UNITS' | 'SALES_VALUE' | 'BILLS';
export interface IncentiveTier { target: number; reward: number }
export interface IncentiveScheme {
  id: string;
  name: string;
  period: IncentivePeriod;
  metric: IncentiveMetric;
  productId: string | null;
  product: { name: string; unit: string; sku: string } | null;
  tiers: IncentiveTier[];
  userId: string | null;
  repName: string | null;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  notes: string | null;
}
export interface IncentiveSchemeInput {
  name: string;
  period: IncentivePeriod;
  metric: IncentiveMetric;
  productId?: string | null;
  tiers: IncentiveTier[];
  userId?: string | null;
  active?: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  notes?: string | null;
}
export interface IncentiveProgress {
  schemeId: string;
  name: string;
  period: IncentivePeriod;
  metric: IncentiveMetric;
  product: { name: string; unit: string; sku: string } | null;
  periodFrom: string;
  periodTo: string;
  achieved: number;
  tiers: IncentiveTier[];
  earned: number;
  next: { target: number; reward: number; remaining: number } | null;
  notes: string | null;
}
export interface RepIncentiveBoardRow { repId: string; repName: string; vehicle: string | null; earned: number; schemes: IncentiveProgress[] }

export interface PdcCheque { id: string; amount: number; chequeNumber: string | null; bankName: string | null; chequeDate: string | null; receivedAt: string; shop: string; shopId: string | null; bucket: 'OVERDUE' | 'THIS_WEEK' | 'NEXT_30' | 'LATER' | 'NO_DATE'; daysToDate: number | null }
export interface CashReconDay {
  date: string;
  lorries: { loadingNumber: string; vehicle: string; driver: string; expected: number; handedOver: number; shortage: number }[];
  expected: number;
  driverCash: number;
  driverShortage: number;
  officeCash: number;
  cashIn: number;
  banked: number;
  deposits: { amount: number; account: string; reference: string | null }[];
  notBankedRunning: number;
}
export interface CashControlData {
  from: string;
  to: string;
  pdc: { buckets: Record<PdcCheque['bucket'], { count: number; amount: number }>; total: number; cheques: PdcCheque[] };
  bounced: { id: string; amount: number; chequeNumber: string | null; bankName: string | null; chequeDate: string | null; bouncedDate: string | null; reason: string | null; shop: string; shopId: string | null; shopFrozen: boolean }[];
  bouncedTotal: number;
  frozen: { id: string; name: string; phone: string | null; route: string | null; balance: number; reason: string | null; since: string | null }[];
  recon: CashReconDay[];
  reconTotals: { expected: number; driverCash: number; driverShortage: number; officeCash: number; cashIn: number; banked: number; opening: number; notBanked: number };
}

export const ProfitControlService = {
  routes: (from: string, to: string) => api.get<RouteProfitData>('/profit/routes', { params: { from, to } }).then(r => r.data),
  schemes: () => api.get<IncentiveScheme[]>('/incentives').then(r => r.data),
  createScheme: (data: IncentiveSchemeInput) => api.post('/incentives', data).then(r => r.data),
  updateScheme: (id: string, data: Partial<IncentiveSchemeInput>) => api.put(`/incentives/${id}`, data).then(r => r.data),
  deleteScheme: (id: string) => api.delete(`/incentives/${id}`).then(r => r.data),
  board: () => api.get<RepIncentiveBoardRow[]>('/incentives/progress').then(r => r.data),
  myProgress: () => api.get<{ earned: number; schemes: IncentiveProgress[] }>('/incentives/my-progress').then(r => r.data),
  cashControl: (from: string, to: string) => api.get<CashControlData>('/cash-control', { params: { from, to } }).then(r => r.data),
  setCreditFreeze: (customerId: string, frozen: boolean, reason?: string) => api.post(`/customers/${customerId}/credit-freeze`, { frozen, reason }).then(r => r.data)
};

// ---- Activity history (audit trail)
export interface AuditEntry {
  id: string;
  createdAt: string;
  distributorId: string | null;
  userId: string | null;
  userName: string | null;
  role: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  label: string | null;
  changes: any;
  requestId: string | null;
  route: string | null;
  ip: string | null;
}

export interface AuditFilters {
  from?: string;
  to?: string;
  userId?: string;
  area?: string;
  kind?: string;
  q?: string;
  branch?: string;
}

export const AuditService = {
  list: (filters: AuditFilters, page = 1) =>
    api.get<{ total: number; page: number; pageSize: number; entries: AuditEntry[]; users: { id: string; name: string }[]; areas: { id: string; label: string }[] }>(
      '/audit', { params: { ...filters, page } }
    ).then(r => r.data),
  recordHistory: (entity: string, id: string) =>
    api.get<AuditEntry[]>(`/audit/record/${encodeURIComponent(entity)}/${encodeURIComponent(id)}`).then(r => r.data),
  exportCsv: (filters: AuditFilters) =>
    api.get('/audit/export', { params: filters, responseType: 'blob' }).then(r => {
      const url = window.URL.createObjectURL(r.data as Blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `activity-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    })
};

// ---------- Closing a month (server/monthClose.ts)

export interface BooksScope {
  id: string; // a branch id, or "HQ" for head office's own books
  name: string;
  closedThrough: string | null; // "2026-11"
}

export interface BooksStatus {
  canReopen: boolean;
  latestClosable: string;
  currentMonth: string;
  scopes: BooksScope[];
}

export interface MonthSummary {
  scope: { id: string; name: string };
  month: string;
  label: string;
  bills: { count: number; total: number };
  payments: { count: number; total: number };
  expenses: { count: number; total: number };
  warnings: string[];
  blocking: boolean;
}

export const BooksService = {
  getStatus: () => api.get<BooksStatus>('/books/status').then(r => r.data),
  getSummary: (scope: string, month: string) =>
    api.get<MonthSummary>('/books/summary', { params: { scope, month } }).then(r => r.data),
  close: (scope: string, month: string) =>
    api.post<{ scope: string; closedThrough: string }>('/books/close', { scope, month }).then(r => r.data),
  reopen: (scope: string, month: string, reason: string) =>
    api.post<{ scope: string; closedThrough: string }>('/books/reopen', { scope, month, reason }).then(r => r.data)
};
