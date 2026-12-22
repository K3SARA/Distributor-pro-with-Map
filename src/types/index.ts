export interface Route {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  lorries?: Lorry[];
  _count?: {
    customers: number;
    orders: number;
  };
}

export interface Lorry {
  id: string;
  vehicleNumber: string;
  driverName: string;
  driverPhone?: string | null;
  routeId?: string | null;
  route?: Route | null;
  status: 'ACTIVE' | 'MAINTENANCE';
  currentLatitude?: number | null;
  currentLongitude?: number | null;
  heading?: number | null;
  speed?: number | null;
  lastLocationUpdate?: string | null;
  lorryStocks?: LorryStock[];
  loadings?: LorryLoading[];
}

export interface LorryStock {
  id: string;
  lorryId: string;
  productId: string;
  product: Product;
  quantity: number;
  freeQuantity?: number;
  updatedAt: string;
}

export interface LorryLoadingItem {
  id: string;
  loadingId: string;
  productId: string;
  product: Product;
  loadedQty: number;
  loadedFreeQty?: number;
  soldQty: number;
  freeQty: number;
  returnedQty: number;
  returnedFreeQty?: number;
  discrepancyQty: number;
}

export interface LorryLoading {
  id: string;
  loadingNumber: string;
  lorryId: string;
  lorry: Lorry;
  routeId?: string | null;
  date: string;
  status: 'LOADED' | 'IN_TRANSIT' | 'SETTLED';
  notes?: string | null;
  totalLoadedItems: number;
  totalSoldItems: number;
  totalFreeItems: number;
  totalReturnedItems: number;
  totalSalesAmount: number;
  cashCollected: number;
  creditGiven: number;
  settledAt?: string | null;
  items: LorryLoadingItem[];
  expenses?: Expense[];
  createdAt: string;
}

export interface ProductPriceTier {
  id?: string;
  productId?: string;
  minQty: number;
  unitPrice: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface Product {
  id: string;
  sku: string;
  barcode?: string | null;
  name: string;
  category: string;
  unit: string;
  unitPrice: number;
  costPrice: number;
  currentStock: number; // Main warehouse stock
  freeStock: number; // Warehouse promotional free issue stock (Cost = 0)
  damageStock?: number; // Damaged / expired returned stock
  minStockAlert: number;
  freeRatioBuy?: number;
  freeRatioGet?: number;
  isRawMaterial?: boolean;
  supplierId?: string | null;
  supplier?: Supplier | null;
  priceTiers?: ProductPriceTier[];
  createdAt: string;
  updatedAt: string;
  lorryStocks?: {
    quantity: number;
    freeQuantity?: number;
    lorry: Lorry;
  }[];
}

export interface Supplier {
  id: string;
  code: string;
  name: string;
  contactPerson?: string | null;
  phone: string;
  email?: string | null;
  address?: string | null;
  city: string;
  paymentTerms?: string | null;
  outstandingBalance: number;
  createdAt: string;
  updatedAt: string;
  products?: Product[];
  purchaseOrders?: PurchaseOrder[];
  _count?: {
    products: number;
    purchaseOrders: number;
  };
}

export interface PurchaseOrderItem {
  id: string;
  purchaseOrderId: string;
  productId: string;
  product: Product;
  quantity: number;
  freeQuantity?: number;
  costPrice: number;
  lineTotal: number;
}

export interface PurchaseOrder {
  id: string;
  orderNumber: string;
  supplierInvoiceNumber?: string | null;
  supplierId: string;
  supplier: Supplier;
  status: 'DRAFT' | 'ORDERED' | 'RECEIVED' | 'CANCELLED';
  paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID';
  paymentMethod: 'CASH' | 'BANK_TRANSFER' | 'CHEQUE';
  date: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  paidAmount: number;
  notes?: string | null;
  receivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  items: PurchaseOrderItem[];
}

export type CreditReliability = 'EXCELLENT' | 'GOOD' | 'MODERATE' | 'HIGH_RISK';

export interface CustomerAging {
  current: number;          // 0 - 15 days
  days16to30: number;       // 16 - 30 days
  days31to60: number;       // 31 - 60 days (Overdue)
  over60: number;           // > 60 days (Critical overdue)
  totalOverdue: number;     // sum of overdue balances (>30 days)
  oldestUnpaidDays: number; // Max days open of any unpaid bill
  unpaidBillsCount: number; // Count of pending bills
}

export interface CustomerCreditRisk {
  averageDaysToPay: number | null; // e.g. 14.2 days average turnaround
  reliability: CreditReliability;  // 'EXCELLENT' | 'GOOD' | 'MODERATE' | 'HIGH_RISK'
  reliabilityLabel: string;        // 'Prompt Payer', 'Good Standing', 'Moderate Risk', 'High Risk'
  aging: CustomerAging;
  isCreditBlocked: boolean;        // true if overdue > 30 days OR balance > creditLimit OR credit frozen
  isFrozen?: boolean;              // credit frozen (bounced cheque): cash only without the admin PIN
  blockReason?: string | null;     // Explanation for hard stop
  maxCreditDays: number;           // Configured threshold (e.g. 30 days)
}

export interface Customer {
  id: string;
  creditFrozen?: boolean;
  creditFrozenReason?: string | null;
  creditFrozenAt?: string | null;
  orderLinkToken?: string | null;
  orderLinkCreatedAt?: string | null;
  code: string;
  name: string;
  companyName?: string | null;
  phone: string;
  deliveryAddress: string;
  city: string;
  routeId?: string | null;
  route?: Route | null;
  pricingTier: 'STANDARD' | 'WHOLESALE' | 'VIP';
  discountPercentage: number;
  creditLimit: number;
  outstandingBalance: number;
  returnCreditBalance?: number;
  maxCreditInvoices?: number;
  latitude?: number | null;
  longitude?: number | null;
  creditRisk?: CustomerCreditRisk;
  createdAt: string;
  updatedAt: string;
  payments?: CustomerPayment[];
  _count?: {
    orders: number;
    payments?: number;
  };
}

export interface CustomerPayment {
  id: string;
  receiptNumber: string;
  customerId: string;
  customer?: Customer;
  amount: number;
  paymentMethod: 'CASH' | 'CHEQUE' | 'BANK_TRANSFER';
  chequeNumber?: string | null;
  bankName?: string | null;
  chequeDate?: string | null;
  chequeStatus?: 'PENDING' | 'DEPOSITED' | 'CLEARED' | 'BOUNCED' | null;
  depositDate?: string | null;
  clearedDate?: string | null;
  bouncedDate?: string | null;
  depositBank?: string | null;
  bounceReason?: string | null;
  reference?: string | null;
  notes?: string | null;
  collectedBy?: string | null;
  lorryId?: string | null;
  lorry?: Lorry | null;
  allocations?: BillPaymentAllocation[];
  createdAt: string;
  updatedAt: string;
}

export interface BillPaymentAllocation {
  id: string;
  paymentId: string;
  payment?: CustomerPayment;
  orderId: string;
  order?: Order;
  amount: number;
  notes?: string | null;
  createdAt: string;
}

export interface OrderItem {
  id: string;
  orderId: string;
  productId: string;
  product: Product;
  quantity: number;
  freeQuantity: number;
  unitPrice: number;
  discountPercent?: number;
  discountAmount?: number;
  lineTotal: number;
}

export interface OrderReturn {
  id: string;
  orderId: string;
  productId: string;
  product?: Product;
  quantity: number;
  unitPrice: number;
  total: number;
  returnType: 'DAMAGE' | 'RESALE';
  reason?: string | null;
  createdAt?: string;
}

export interface PreOrderItem {
  id: string;
  preOrderId: string;
  productId: string;
  product: Product;
  quantity: number;
  freeQuantity: number;
  unitPrice: number;
  lineTotal: number;
  loadedQty: number;
  loadedFreeQty: number;
  deliveredQty?: number | null;
  deliveredFreeQty?: number | null;
  returnDisposition?: 'WAREHOUSE' | 'LORRY' | null;
  createdAt: string;
}

/** WAITING (reserved) -> LOADED (on lorry) -> CONFIRMED (delivered, sale made) | REJECTED; or CANCELLED. */
export type PreOrderStatus = 'PENDING' | 'LOADED' | 'CONFIRMED' | 'REJECTED' | 'CANCELLED' | 'FULFILLED';
export type PaymentMethod = 'CASH' | 'CREDIT' | 'CHEQUE';
export type SalesMethod = 'ON_DELIVERY' | 'PRE_ORDER';

export interface PreOrder {
  id: string;
  preOrderNumber: string;
  mode: 'WISHLIST' | 'RESERVATION';
  customerId: string;
  customer: Customer;
  lorryId?: string | null;
  lorry?: Lorry | null;
  userId?: string | null;
  repName?: string | null;
  status: PreOrderStatus;
  source: 'REP' | 'OFFICE' | 'SHOP';
  paymentMethod?: PaymentMethod | null;
  notes?: string | null;
  orderId?: string | null;
  loadedAt?: string | null;
  confirmedAt?: string | null;
  rejectReason?: string | null;
  createdAt: string;
  updatedAt: string;
  items: PreOrderItem[];

  // Totals added by the server
  itemCount: number;
  totalUnits: number;
  subtotal: number;
  discountPercentage: number;
  estimatedTotal: number;
}

export interface StockAvailability {
  productId: string;
  left: number;
  freeLeft: number;
  reserved: number;
  reservedFree: number;
}

export interface StockShortfall {
  productId: string;
  name: string;
  unit: string;
  requested: number;
  requestedFree: number;
  available: number;
  availableFree: number;
}

export interface PreOrderLorryOverview {
  lorryId: string | null;
  vehicleNumber: string;
  driverName?: string | null;
  waitingBills: number;
  waitingUnits: number;
  waitingValue: number;
  loadedBills: number;
  loadedValue: number;
}

export interface PreOrderOverview {
  waiting: number;
  toLoadLorries: number;
  toConfirm: number;
  lorries: PreOrderLorryOverview[];
}

export interface PreOrderSummaryItem {
  productId: string;
  name: string;
  sku: string;
  unit: string;
  quantity: number;
  freeQuantity: number;
  bills: number;
  value: number;
  inStock: number;
  freeInStock: number;
  short: number;
  shortFree: number;
}

export interface PreOrderSummary {
  lorryId: string;
  vehicleNumber: string | null;
  driverName: string | null;
  bills: number;
  preOrderIds: string[];
  units: number;
  value: number;
  items: PreOrderSummaryItem[];
}

export interface ReturnableProduct {
  productId: string;
  product: Product;
  latestUnitPrice: number;
  totalPurchasedQty: number;
  totalReturnedQty: number;
  maxReturnableQty: number;
  bills: {
    orderId: string;
    orderNumber: string;
    paperBillNumber?: string | null;
    date: string;
    quantity: number;
    freeQuantity: number;
    unitPrice: number;
  }[];
}

export interface Order {
  id: string;
  orderNumber: string;
  paperBillNumber?: string | null;
  customerId: string;
  customer: Customer;
  lorryId?: string | null;
  lorry?: Lorry | null;
  routeId?: string | null;
  route?: Route | null;
  status: 'PENDING' | 'DISPATCHED' | 'DELIVERED' | 'CANCELLED';
  paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  paymentMethod: 'CASH' | 'CREDIT' | 'CHEQUE';
  chequeNumber?: string | null;
  bankName?: string | null;
  chequeDate?: string | null;
  subtotal: number;
  discountPercentage?: number;
  discountAmount: number;
  taxAmount: number;
  returnAmount?: number;
  appliedCreditAmount?: number;
  isExchangeOrder?: boolean;
  netTotal: number;
  cashReceived: number;
  paidAmount?: number;
  balanceAmount?: number;
  daysOpen?: number;
  allocations?: BillPaymentAllocation[];
  notes?: string | null;
  dispatchedAt?: string | null;
  deliveredAt?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  createdAt: string;
  updatedAt: string;
  items: OrderItem[];
  returns?: OrderReturn[];
}

export interface StockMovement {
  id: string;
  productId: string;
  product: Product;
  type: 'INBOUND' | 'LORRY_LOAD' | 'LORRY_RETURN' | 'OUTBOUND' | 'ADJUSTMENT' | 'RETURN' | 'DAMAGE_RETURN';
  quantity: number;
  isFreeIssue?: boolean;
  referenceId?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface FleetLorryStatus {
  id: string;
  vehicleNumber: string;
  driverName: string;
  routeName: string;
  status: 'READY_TO_LOAD' | 'ACTIVE' | 'SETTLED';
  floatingStockUnits: number;
  todaySales: number;
  todayCash: number;
  todayExpenses?: number;
}

export interface DashboardStats {
  revenueToday: number;
  cashToday: number;
  creditToday: number;
  chequesToday?: number;
  ordersTodayCount: number;
  lowStockCount: number;
  totalOutstanding: number;
  expensesToday: number;
  netProfitToday: number;
  creditCollectionsToday?: number;
  fleetStatus: FleetLorryStatus[];
  repLiveStatus?: RepLiveStatus[];
  recentOrders: Order[];
  lowStockItems: Product[];
}

export interface RepLiveStatus {
  id: string;
  fullName: string;
  phone?: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  vehicleNumber?: string | null;
  driverName?: string | null;
  routeName?: string | null;
  todaySales: number;
  todayCash: number;
  todayCredit: number;
  todayCheque?: number;
  todayBillsCount: number;
  dailyTarget: number;
  dailyAchievementPercentage: number;
  monthlyTarget: number;
  monthToDateSales: number;
  monthlyAchievementPercentage: number;
}

export interface SystemSettings {
  /** How reps without a distributor setting sell. */
  defaultSalesMethod?: SalesMethod;
  companyName: string;
  tagline: string;
  phone: string;
  email: string;
  address: string;
  registrationNumber: string;
  invoiceFooterNote: string;
  defaultCurrency: string;
  defaultCreditLimit: number;
  lowStockThreshold: number;
  /** Write-only: send a new PIN to change it. The server never returns the PIN. */
  adminCreditPasscode?: string;
  /** Whether an admin credit-override PIN has been set. */
  adminCreditPasscodeSet?: boolean;
  maxCreditDays?: number;
}

/** First-run steps the signed-in user must finish before using the app. */
export interface SetupState {
  /** Must replace a default password. */
  changePassword: boolean;
  /** Must choose the admin credit-override PIN (admins only). */
  setPin: boolean;
  /** Must turn on two-step sign-in with an authenticator app (missing in sessions saved before it existed). */
  twoFactor?: boolean;
}

export interface AccountSecurityInfo {
  username: string;
  role: string;
  twoFactorEnabled: boolean;
  twoFactorEnabledAt: string | null;
  twoFactorRequired: boolean;
  backupCodesLeft: number;
  lastLoginAt: string | null;
  sessionDays: number;
  recentSignIns: { id: string; createdAt: string; action: string; ip: string | null; changes: string | null }[];
}

export interface SecurityPolicy {
  requireTwoFactorForOffices: boolean;
}

export interface ManagedLogin {
  id: string;
  username: string;
  fullName: string;
  role: 'ADMIN' | 'REP' | 'SUPPLIER' | 'DISTRIBUTOR';
  status: string;
  distributorId: string | null;
  distributor: { code: string; name: string } | null;
  lastLoginAt: string | null;
  mustChangePassword: boolean;
  twoFactorEnabled: boolean;
  twoFactorRequired: boolean;
  isMe: boolean;
}

export type ExpenseCategory =
  | 'FUEL'
  | 'VEHICLE_MAINTENANCE'
  | 'DRIVER_ALLOWANCE'
  | 'RENT'
  | 'UTILITIES'
  | 'SALARIES'
  | 'PACKAGING'
  | 'PETTY_CASH'
  | 'OTHER';

export interface Expense {
  id: string;
  expenseNumber: string;
  category: ExpenseCategory;
  title: string;
  amount: number;
  date: string;
  paymentMethod: 'CASH' | 'BANK_TRANSFER' | 'CHEQUE';
  referenceNumber?: string | null;
  paidTo?: string | null;
  notes?: string | null;
  lorryId?: string | null;
  lorry?: Lorry | null;
  loadingId?: string | null;
  loading?: LorryLoading | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseSummary {
  totalAmount: number;
  totalCount: number;
  fleetExpenses: number;
  overheadExpenses: number;
  byCategory: Array<{
    category: ExpenseCategory;
    amount: number;
    count: number;
  }>;
  byLorry: Array<{
    lorryId: string;
    vehicleNumber: string;
    driverName: string;
    amount: number;
    count: number;
  }>;
  byPaymentMethod: Array<{
    paymentMethod: string;
    amount: number;
  }>;
}

export interface ProfitAndLossReport {
  period: {
    from: string;
    to: string;
  };
  summary: {
    grossRevenue: number;
    discounts: number;
    netRevenue: number;
    cogs: number;
    freeIssueCost: number;
    totalCostOfSales: number;
    grossProfit: number;
    grossProfitMargin: number;
    markupPercentage: number;
    totalUnitsSold: number;
    totalFreeUnits: number;
    totalOrdersCount: number;
    cashCollected: number;
    chequesCollected?: number;
    creditReceivables: number;
    totalExpenses: number;
    netOperatingProfit: number;
    netProfitMargin: number;
    fleetExpenses: number;
    overheadExpenses: number;
  };
  expensesByCategory: Array<{
    category: ExpenseCategory;
    amount: number;
    count: number;
  }>;
  channelBreakdown: Array<{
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
    expenses?: number;
    netProfit?: number;
  }>;
  productBreakdown: Array<{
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
  }>;
  dailyBreakdown: Array<{
    date: string;
    revenue: number;
    cost: number;
    profit: number;
    margin: number;
    expenses?: number;
  }>;
}

export interface RecipeItem {
  id: string;
  recipeId: string;
  componentProductId: string;
  componentProduct?: Product;
  quantity: number;
  notes?: string | null;
}

export interface Recipe {
  id: string;
  code: string;
  name: string;
  productId: string;
  product?: Product;
  outputYield: number;
  estimatedOverheadCost: number;
  notes?: string | null;
  items: RecipeItem[];
  productionRuns?: ProductionRun[];
  createdAt: string;
  updatedAt: string;
}

export interface ProductionRunItem {
  id: string;
  productionRunId: string;
  productId: string;
  product?: Product;
  plannedQuantity: number;
  actualQuantity: number;
  unitCost: number;
  lineCost: number;
}

export interface ProductionRun {
  id: string;
  batchNumber: string;
  recipeId: string;
  recipe?: Recipe;
  targetQuantity: number;
  actualQuantity: number;
  status: 'DRAFT' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  totalRawMaterialCost: number;
  overheadCost: number;
  totalProductionCost: number;
  unitCost: number;
  producedBy?: string | null;
  notes?: string | null;
  startDate: string;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  items?: ProductionRunItem[];
}
export interface ManufacturingSummary {
  totalBatchesCount: number;
  totalUnitsManufactured: number;
  totalProductionCost: number;
  activeRecipesCount: number;
}

export interface LorryWiseSummary {
  lorryId: string;
  vehicleNumber: string;
  driverName: string;
  routeName?: string | null;
  routeCode?: string | null;
  loadingsCount: number;
  ordersCount: number;
  totalAllSales: number;
  totalCashSales: number;
  totalCreditSale: number;
  cashRatio: number;
  totalSoldItems: number;
}

export interface LorryPerformanceReport {
  summary: {
    totalAllSales: number;
    totalCashSales: number;
    totalCreditSale: number;
    totalLoadedItems: number;
    totalSoldItems: number;
    totalFreeItems: number;
    totalReturnedItems: number;
    activeLorriesCount: number;
    totalLoadingsCount: number;
  };
  lorrySummaries: LorryWiseSummary[];
  loadings: (LorryLoading & {
    totalAllSales: number;
    totalCashSales: number;
    totalCreditSale: number;
  })[];
}

export interface VehicleReturnItemDetail {
  id: string;
  orderId: string;
  orderNumber: string;
  paperBillNumber?: string | null;
  date: string;
  customerId: string;
  customerName: string;
  lorryId?: string | null;
  vehicleNumber?: string | null;
  driverName?: string | null;
  routeName?: string | null;
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  total: number;
  returnType: 'DAMAGE' | 'RESALE';
  reason?: string | null;
}

export interface VehicleReturnSummary {
  lorryId: string | null;
  vehicleNumber: string;
  driverName: string;
  routeName?: string | null;
  routeCode?: string | null;
  damageCount: number;
  damageValue: number;
  resaleCount: number;
  resaleValue: number;
  totalReturnsCount: number;
  totalReturnsValue: number;
  eveningUnsoldReturnsCount: number;
  billsWithReturnsCount: number;
  items: VehicleReturnItemDetail[];
}

export interface VehicleReturnsReport {
  summary: {
    totalReturnValue: number;
    totalDamageValue: number;
    totalDamageUnits: number;
    totalResaleValue: number;
    totalResaleUnits: number;
    totalEveningUnsoldUnits: number;
    totalVehiclesWithReturns: number;
    totalBillsWithReturns: number;
  };
  vehicles: VehicleReturnSummary[];
  recentReturnItems: VehicleReturnItemDetail[];
}

export interface User {
  id: string;
  username: string;
  password?: string;
  /** Login token, present only on the signed-in user saved in localStorage. */
  token?: string;
  /** First-run steps still pending for the signed-in user (from login). */
  setup?: SetupState;
  fullName: string;
  role: 'ADMIN' | 'REP' | 'SUPPLIER' | 'DISTRIBUTOR';
  phone?: string | null;
  lorryId?: string | null;
  supplierId?: string | null;
  distributorId?: string | null;
  distributor?: {
    id: string;
    code: string;
    name: string;
    phone?: string | null;
    city?: string;
  } | null;
  supplier?: {
    id: string;
    code: string;
    name: string;
    phone?: string | null;
    email?: string | null;
    outstandingBalance?: number;
  } | null;
  lorry?: {
    id: string;
    vehicleNumber: string;
    driverName: string;
    routeId?: string | null;
    route?: Route | null;
    routeName?: string | null;
    routeCode?: string | null;
  } | null;
  status: 'ACTIVE' | 'INACTIVE';
  monthlyTarget?: number;
  dailyTarget?: number;
  targetNewClients?: number;
  actualSalesThisMonth?: number;
  achievementPercentage?: number;
}

export interface RepTargetProgress {
  dailyTarget: number;
  monthlyTarget: number;
  targetNewClients: number;
  achievedToday: number;
  achievedMonth: number;
  todayBillsCount: number;
  monthBillsCount: number;
  dailyPercentage: number;
  monthlyPercentage: number;
  dailyRemaining: number;
  monthlyRemaining: number;
  repName?: string;
  lorryVehicle?: string | null;
  routeName?: string | null;
}

export interface RepWiseSummary {
  repId: string;
  fullName: string;
  username: string;
  phone?: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  lorryId?: string | null;
  vehicleNumber?: string | null;
  driverName?: string | null;
  routeName?: string | null;
  routeCode?: string | null;
  dailyTarget: number;
  monthlyTarget: number;
  targetNewClients: number;
  periodSales: number;
  periodCash: number;
  periodCredit: number;
  cashRatio: number;
  ordersCount: number;
  dailyAchievementPercentage: number;
  monthToDateSales: number;
  monthlyAchievementPercentage: number;
  newClientsCount: number;
  statusBadge: 'MET_TARGET' | 'ON_TRACK' | 'IN_PROGRESS';
}

export interface RepOrderLog {
  orderId: string;
  orderNumber: string;
  paperBillNumber?: string | null;
  customerId: string;
  customerName: string;
  customerCode: string;
  repId?: string | null;
  repName: string;
  lorryId?: string | null;
  vehicleNumber?: string | null;
  routeName?: string | null;
  netTotal: number;
  cashReceived: number;
  paidAmount: number;
  balanceAmount: number;
  paymentMethod: string;
  paymentStatus: string;
  chequeNumber?: string | null;
  bankName?: string | null;
  createdAt: string;
}

export interface RepPerformanceReport {
  summary: {
    totalRepSales: number;
    totalRepCash: number;
    totalRepCredit: number;
    totalRepBills: number;
    totalDailyTarget: number;
    totalMonthlyTarget: number;
    avgDailyAchievement: number;
    avgMonthlyAchievement: number;
    activeRepsCount: number;
  };
  repSummaries: RepWiseSummary[];
  repOrders: RepOrderLog[];
}

// --------------------------------------------------------
// 10. HR & PAYROLL MANAGEMENT INTERFACES
// --------------------------------------------------------
export type EmployeeDepartment = 'SALES_FLEET' | 'WAREHOUSE' | 'MANUFACTURING' | 'ADMIN';
export type EmploymentType = 'FULL_TIME' | 'DAILY_WAGE' | 'CONTRACT';
export type AttendanceStatus = 'PRESENT' | 'HALF_DAY' | 'ABSENT' | 'LEAVE';

export interface Employee {
  id: string;
  employeeNumber: string;
  fullName: string;
  callingName?: string | null;
  nicNumber?: string | null;
  phone: string;
  address?: string | null;
  designation: string;
  department: EmployeeDepartment;
  employmentType: EmploymentType;
  joinDate: string;
  status: 'ACTIVE' | 'INACTIVE' | 'TERMINATED';
  basicSalary: number;
  dailyRate: number;
  otHourlyRate: number;
  allowances: number;
  commissionRate: number;
  bankName?: string | null;
  branchName?: string | null;
  accountNumber?: string | null;
  epfNumber?: string | null;
  userId?: string | null;
  lorryId?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  attendances?: Attendance[];
  salaryAdvances?: SalaryAdvance[];
  payrolls?: Payroll[];
}

export interface Attendance {
  id: string;
  employeeId: string;
  employee?: Employee;
  date: string;
  status: AttendanceStatus;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  checkInLatitude?: number | null;
  checkInLongitude?: number | null;
  checkOutLatitude?: number | null;
  checkOutLongitude?: number | null;
  dutyHours?: number;
  otHours: number;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RepAttendanceStatus {
  employee: Employee;
  attendance: Attendance | null;
  isCheckedIn: boolean;
  checkInTime: string | null;
  isCheckedOut: boolean;
  checkOutTime: string | null;
  dutyHours: number;
  otHours: number;
  status: AttendanceStatus;
}

export interface RepSalarySlipPreview {
  employee: Employee;
  period: { month: number; year: number };
  attendanceMetrics: {
    workedDays: number;
    presentDays: number;
    halfDays: number;
    absentDays: number;
    leaveDays: number;
    totalDutyHours: number;
    totalOtHours: number;
    records: Attendance[];
  };
  earnings: {
    basicSalary: number;
    otAmount: number;
    otRate: number;
    allowances: number;
    monthlySalesTotal: number;
    commissionRate: number;
    salesCommission: number;
    performanceBonus: number;
    grossEarnings: number;
  };
  deductions: {
    advancesDeducted: number;
    pendingAdvances: SalaryAdvance[];
    epfDeduction: number;
    employerEpf: number;
    employerEtf: number;
    otherDeductions: number;
    totalDeductions: number;
  };
  netPayable: number;
  isFinalized: boolean;
  payrollRecord?: Payroll | null;
}

export interface SalaryAdvance {
  id: string;
  advanceNumber: string;
  employeeId: string;
  employee?: Employee;
  amount: number;
  date: string;
  reason?: string | null;
  paymentMethod: string;
  status: 'PENDING' | 'DEDUCTED' | 'CANCELLED';
  payrollId?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Payroll {
  id: string;
  payslipNumber: string;
  employeeId: string;
  employee?: Employee;
  month: number;
  year: number;
  workedDays: number;
  absentDays: number;
  leaveDays: number;
  otHours: number;
  basicSalary: number;
  otAmount: number;
  allowances: number;
  salesCommission: number;
  performanceBonus: number;
  grossEarnings: number;
  advancesDeducted: number;
  epfDeduction: number;
  employerEpf: number;
  employerEtf: number;
  otherDeductions: number;
  totalDeductions: number;
  netPayable: number;
  paymentStatus: 'DRAFT' | 'APPROVED' | 'PAID';
  paymentMethod: string;
  paidAt?: string | null;
  expenseId?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  salaryAdvances?: SalaryAdvance[];
}

export interface HrPayrollSummary {
  totalEmployees: number;
  activeEmployees: number;
  todayPresentCount: number;
  todayAbsentCount: number;
  pendingAdvancesTotal: number;
  currentMonthPayrollTotal: number;
  departmentCounts: Record<string, number>;
}

// --------------------------------------------------------
// MAP & FLEET GEOLOCATION TRACKING TYPES
// --------------------------------------------------------
export interface LorryLocationHistory {
  id: string;
  lorryId: string;
  userId?: string | null;
  latitude: number;
  longitude: number;
  speed?: number | null;
  heading?: number | null;
  battery?: number | null;
  recordedAt: string;
}

export interface MapFleetLorry extends Lorry {
  route?: Route | null;
  isOnline: boolean;
  minutesSinceLastPing?: number | null;
  currentLoading?: LorryLoading | null;
  todaySales?: number;
  todayBillsCount?: number;
}

export interface MapFleetCustomer extends Customer {
  route?: Route | null;
  lastOrderDate?: string | null;
  totalOrdersCount?: number;
}

export interface MapFleetData {
  lorries: MapFleetLorry[];
  customers: MapFleetCustomer[];
  routes: Route[];
  stats: {
    totalActiveLorries: number;
    onlineLorriesCount: number;
    totalPinnedCustomers: number;
    unpinnedCustomersCount: number;
    todayTotalSales: number;
  };
}

// --------------------------------------------------------
// SMART ROUTE & GPS INTELLIGENCE TYPES
// --------------------------------------------------------
export interface CustomerVisit {
  id: string;
  customerId: string;
  customer?: Customer;
  lorryId: string;
  lorry?: Lorry;
  userId?: string | null;
  date: string;
  checkInTime: string;
  checkOutTime?: string | null;
  durationMinutes?: number | null;
  distanceMeters?: number | null;
  status: 'VERIFIED' | 'MANUAL' | 'SKIPPED';
  orderId?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OptimizedStop {
  sequence: number;
  customer: Customer;
  distanceFromPrevKm: number;
  estimatedDriveTimeMinutes: number;
  status: 'VISITED' | 'NEXT' | 'PENDING' | 'SKIPPED';
  isWithinGeofence: boolean;
  distanceFromCurrentKm: number;
  todayVisit?: CustomerVisit | null;
  todayOrderTotal?: number;
}

export interface RouteOptimizationResult {
  routeId: string;
  routeCode: string;
  routeName: string;
  totalDistanceKm: number;
  totalEstimatedTimeMinutes: number;
  unoptimizedDistanceKm: number;
  savedDistanceKm: number;
  savedPercentage: number;
  stops: OptimizedStop[];
  nextStop: OptimizedStop | null;
  visitedCount: number;
  totalCount: number;
}

export interface RouteStatusItem {
  id: string;
  name: string;
  companyName?: string | null;
  phone: string;
  deliveryAddress: string;
  city: string;
  latitude?: number | null;
  longitude?: number | null;
  outstandingBalance: number;
  isVisited: boolean;
  visitTime?: string | null;
  durationMinutes?: number | null;
  visitStatus: 'VERIFIED' | 'MANUAL' | 'SKIPPED' | 'PENDING';
  orderPlaced: boolean;
  orderTotal: number;
}

export interface RouteStatusResult {
  lorryId: string;
  vehicleNumber?: string;
  driverName?: string;
  route?: Route | null;
  totalCustomers: number;
  visitedCount: number;
  unvisitedCount: number;
  isComplete: boolean;
  visitedCustomers: RouteStatusItem[];
  unvisitedCustomers: RouteStatusItem[];
}

export interface GeofenceCheckinResult {
  success: boolean;
  verified: boolean;
  distanceMeters: number | null;
  message?: string;
  visit?: CustomerVisit;
}

// --------------------------------------------------------
// BANK MANAGEMENT
// --------------------------------------------------------

export type BankAccountType = 'CURRENT' | 'SAVINGS' | 'CASH';
export type BankTransactionType = 'DEPOSIT' | 'WITHDRAWAL' | 'TRANSFER_IN' | 'TRANSFER_OUT';
export type BankTransactionCategory =
  | 'CASH_DEPOSIT'
  | 'CUSTOMER_PAYMENT'
  | 'LOAN_RECEIVED'
  | 'SUPPLIER_PAYMENT'
  | 'SALARY'
  | 'EXPENSE'
  | 'LOAN_REPAYMENT'
  | 'CHEQUE_DEPOSIT'
  | 'TRANSFER'
  | 'OTHER';

export interface BankAccount {
  id: string;
  name: string;
  bankName: string;
  accountNumber: string;
  accountType: BankAccountType;
  balance: number;
  color: string;
  isActive: boolean;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  _count?: { transactions: number };
}

export interface BankTransaction {
  id: string;
  accountId: string;
  account?: { name: string; bankName: string; color: string };
  type: BankTransactionType;
  amount: number;
  balanceAfter: number;
  category: BankTransactionCategory;
  description: string;
  reference?: string | null;
  transactedAt: string;
  transferToAccountId?: string | null;
  relatedOrderId?: string | null;
  relatedSupplierId?: string | null;
  relatedEmployeeId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BankSummary {
  totalBalance: number;
  accountCount: number;
  monthIn: number;
  monthOut: number;
  recentTransactions: BankTransaction[];
}

// --------------------------------------------------------
// LORRY-TO-LORRY STOCK TRANSFERS & MUTUAL EXCHANGES
// --------------------------------------------------------
export interface LorryStockTransferItem {
  id: string;
  transferId: string;
  productId: string;
  product?: Product;
  direction: 'FORWARD' | 'REVERSE';
  quantity: number;
  freeQuantity: number;
}

export interface LorryStockTransfer {
  id: string;
  transferNumber: string;
  fromLorryId: string;
  toLorryId: string;
  fromLorry?: { id: string; vehicleNumber: string; driverName: string };
  toLorry?: { id: string; vehicleNumber: string; driverName: string };
  notes?: string | null;
  transferredAt: string;
  createdAt: string;
  items: LorryStockTransferItem[];
}

// --------------------------------------------------------
// 12. 3-TIER HIERARCHY (SUPPLIER -> 8 DISTRIBUTORS -> REPS)
// --------------------------------------------------------
export interface Distributor {
  id: string;
  code: string;
  name: string;
  contactPerson?: string | null;
  phone: string;
  email?: string | null;
  address?: string | null;
  city: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  totalStockUnits?: number;
  userCount?: number;
  pendingPOCount?: number;
  users?: User[];
  /** ON_DELIVERY or PRE_ORDER; null follows the system default. */
  salesMethod?: SalesMethod | null;
}

export interface DistributorMetrics {
  totalDistributors: number;
  activeCount: number;
  maxCapacity: number;
  remainingSlots: number;
  isCapacityFull: boolean;
}

export interface DistributorInventoryItem {
  id: string;
  distributorId: string;
  productId: string;
  sku: string;
  name: string;
  category: string;
  unit: string;
  unitPrice: number;
  costPrice: number;
  stockQuantity: number;
  minStockAlert: number;
  isLowStock: boolean;
  updatedAt: string;
}

export interface DistributorInventorySummary {
  totalSkus: number;
  totalUnits: number;
  totalValuation: number;
  lowStockCount: number;
}

export interface DistributorPOItem {
  id: string;
  poId: string;
  productId: string;
  product?: Product;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

export interface DistributorPO {
  id: string;
  poNumber: string;
  distributorId: string;
  distributor?: Distributor;
  status: 'SUBMITTED' | 'APPROVED' | 'DISPATCHED' | 'RECEIVED' | 'REJECTED' | 'CANCELLED';
  totalAmount: number;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  items: DistributorPOItem[];
  dispatches?: StockDispatch[];
}

export interface StockDispatchItem {
  id: string;
  dispatchId: string;
  productId: string;
  product?: Product;
  quantity: number;
}

export interface StockDispatch {
  id: string;
  dispatchNumber: string;
  poId?: string | null;
  po?: { id: string; poNumber: string; totalAmount: number; createdAt: string } | null;
  distributorId: string;
  distributor?: Distributor;
  dispatchedById?: string | null;
  status: 'PENDING' | 'RECEIVED';
  notes?: string | null;
  dispatchedAt: string;
  receivedAt?: string | null;
  items: StockDispatchItem[];
}

export interface DistributorComparisonItem {
  id: string;
  code: string;
  name: string;
  contactPerson?: string | null;
  phone: string;
  email?: string | null;
  city?: string | null;
  address?: string | null;
  isActive: boolean;
  totalSales: number;
  totalOrdersCount: number;
  cashCollected: number;
  totalPOValue: number;
  totalPOsCount: number;
  fulfilledPOsCount: number;
  fulfillmentRate: number;
  totalStockUnits: number;
  stockValuation: number;
  activeRepsCount: number;
  totalCustomersCount: number;
  totalDispatchedUnits: number;
  rank: number;
  performanceBadge: string;
}

export interface DistributorNetworkSummary {
  totalDistributors: number;
  activeDistributors: number;
  networkTotalSales: number;
  networkTotalPOValue: number;
  networkTotalStockUnits: number;
  networkTotalStockValuation: number;
  topPerformer?: DistributorComparisonItem | null;
}




