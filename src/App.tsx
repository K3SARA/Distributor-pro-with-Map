import React, { useEffect, useState } from 'react';
import {
  Menu,
  LayoutDashboard,
  Truck,
  Receipt,
  RotateCcw,
  MapPin
} from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { Dashboard } from './pages/Dashboard';
import { MapView } from './pages/MapView';
import { Inventory } from './pages/Inventory';
import { LorryLoading } from './pages/LorryLoading';
import { BillEntry } from './pages/BillEntry';
import { RepBilling } from './pages/RepBilling';
import { LorrySettlement } from './pages/LorrySettlement';
import { Customers } from './pages/Customers';
import { Reports } from './pages/Reports';
import { ProfitAndLoss } from './pages/ProfitAndLoss';
import { DistributorPerformance } from './pages/DistributorPerformance';
import { Suppliers } from './pages/Suppliers';
import { Expenses } from './pages/Expenses';
import { Settings } from './pages/Settings';
import { Cheques } from './pages/Cheques';
import { Manufacturing } from './pages/Manufacturing';
import { HrPayroll } from './pages/HrPayroll';
import { Login } from './pages/Login';
import { RepMobilePortal } from './pages/RepMobilePortal';
import { SupplierPortal } from './pages/SupplierPortal';
import { DistributorPortal } from './pages/DistributorPortal';
import { BankController } from './pages/BankController';
import { PreOrders } from './pages/PreOrders';
import { InvoiceModal } from './components/InvoiceModal';
import { CurrencyProvider, useCurrency, CURRENCIES } from './context/CurrencyContext';
import { Order, User } from './types';
import {
  AUTH_STORAGE_KEY,
  OFFLINE_USER_STORAGE_KEY,
  AUTH_EXPIRED_EVENT,
  AUTH_SETUP_REQUIRED_EVENT,
  saveAuthSession
} from './services/api';
import { FirstRunSetup } from './pages/FirstRunSetup';
import { BRAND } from './config/brand';

export const AppContent: React.FC = () => {
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = localStorage.getItem(AUTH_STORAGE_KEY);
      const user: User | null = saved ? JSON.parse(saved) : null;
      // Sessions saved before token login was introduced must sign in again.
      return user?.token ? user : null;
    } catch {
      return null;
    }
  });

  const [currentTab, setCurrentTab] = useState<string>('dashboard');
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState<boolean>(false);
  const [activeInvoiceOrder, setActiveInvoiceOrder] = useState<Order | null>(null);
  const { currency } = useCurrency();

  const handleLogout = () => {
    localStorage.removeItem(AUTH_STORAGE_KEY);
    setCurrentUser(null);
  };

  // The server rejected the saved token (expired, password changed, or account deactivated):
  // drop it everywhere, including the offline copy, and return to the login screen.
  useEffect(() => {
    const onExpired = () => {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      localStorage.removeItem(OFFLINE_USER_STORAGE_KEY);
      setCurrentUser(null);
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  // The server is holding this session at first-run setup (e.g. another admin's PIN was reset):
  // record the pending steps so the setup screen is shown.
  useEffect(() => {
    const onSetupRequired = (e: Event) => {
      const setup = (e as CustomEvent).detail;
      if (!setup) return;
      setCurrentUser(prev => {
        if (!prev) return prev;
        const next = { ...prev, setup };
        saveAuthSession(next);
        return next;
      });
    };
    window.addEventListener(AUTH_SETUP_REQUIRED_EVENT, onSetupRequired);
    return () => window.removeEventListener(AUTH_SETUP_REQUIRED_EVENT, onSetupRequired);
  }, []);

  // 1. Unauthenticated: Render dedicated Login Page
  if (!currentUser) {
    return <Login onLoginSuccess={setCurrentUser} />;
  }

  // 1b. Signed in with a default password, or an admin with no credit-override PIN yet
  if (currentUser.setup?.changePassword || currentUser.setup?.setPin) {
    return <FirstRunSetup user={currentUser} onComplete={setCurrentUser} onLogout={handleLogout} />;
  }

  // 2. Enterprise Supplier Portal (Tier 1 Principal Brand)
  if (currentUser.role === 'SUPPLIER') {
    return <SupplierPortal user={currentUser} onLogout={handleLogout} />;
  }

  // 3. Route Sales Rep: Render dedicated Mobile Rep Portal (Separate from desktop)
  if (currentUser.role === 'REP') {
    return <RepMobilePortal user={currentUser} onLogout={handleLogout} />;
  }

  // 4. Agency ERP Shell (Admin & Distributor Branches with Tenant Scoping)

  const bottomNavItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'fleet-map', label: 'Map', icon: MapPin },
    { id: 'lorry-loading', label: 'Load', icon: Truck },
    { id: 'bill-entry', label: 'Bills', icon: Receipt },
    { id: 'menu', label: 'Menu', icon: Menu }
  ];

  const handleBottomNavClick = (id: string) => {
    if (id === 'menu') {
      setIsMobileDrawerOpen(true);
    } else {
      setCurrentTab(id);
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#F1F3F6] text-[#1D1D1F]">
      {/* Sidebar Navigation (Desktop persistent, Mobile drawer) */}
      <Sidebar
        currentTab={currentTab}
        onTabChange={setCurrentTab}
        isOpen={isMobileDrawerOpen}
        onClose={() => setIsMobileDrawerOpen(false)}
        currentUser={currentUser}
        onLogout={handleLogout}
      />

      {/* Main Work Area */}
      <main className="flex-1 h-screen overflow-hidden flex flex-col min-w-0">
        {/* Mobile Top App Bar (visible on md:hidden) */}
        <header className="md:hidden bg-white/95 backdrop-blur-md border-b border-slate-200/80 px-4 py-3 flex items-center justify-between shrink-0 z-20">
          <div className="flex items-center gap-2.5">
            <button
              onClick={() => setIsMobileDrawerOpen(true)}
              className="p-2 -ml-1 text-slate-700 hover:text-slate-900 rounded-xl hover:bg-slate-100 transition"
              aria-label="Open Navigation Menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl overflow-hidden border border-[#C59B27]/50 flex items-center justify-center shrink-0 shadow-2xs bg-[#0A4225]">
                <img src={BRAND.emblem} alt={BRAND.name} className="w-full h-full object-cover" />
              </div>
              <span className="font-bold text-slate-900 text-base tracking-tight">
                {BRAND.name}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-emerald-50 text-[#0E5530] border border-emerald-200/60 font-mono">
              {CURRENCIES[currency]?.symbol || 'Rs.'}
            </span>
            <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" title="Fleet Active" />
          </div>
        </header>

        {/* Dynamic Page Views with bottom padding for mobile bar */}
        <div className={`flex-1 ${currentTab === 'fleet-map' ? 'h-full overflow-hidden flex flex-col' : 'overflow-y-auto'} pb-16 md:pb-0`}>
          {currentTab === 'dashboard' && (
            <Dashboard
              onNavigateToLoading={() => setCurrentTab('lorry-loading')}
              onNavigateToBillEntry={() => setCurrentTab('bill-entry')}
              onNavigateToSettlement={() => setCurrentTab('lorry-settlement')}
              onNavigateToInventory={() => setCurrentTab('inventory')}
              onNavigateToExpenses={() => setCurrentTab('expenses')}
              onNavigateToPreOrders={() => setCurrentTab('pre-orders')}
              onViewInvoice={(order) => setActiveInvoiceOrder(order)}
            />
          )}

          <div className={currentTab === 'fleet-map' ? 'h-full w-full flex-1 flex flex-col min-h-0' : 'hidden'}>
            <MapView
              isVisible={currentTab === 'fleet-map'}
              onNavigateToBillEntry={() => {
                setCurrentTab('bill-entry');
              }}
              onNavigateToLorry={() => {
                setCurrentTab('lorry-loading');
              }}
            />
          </div>

          {currentTab === 'inventory' && (
            <Inventory 
              onNavigateToSuppliers={() => setCurrentTab('supplier-pos')} 
              currentUser={currentUser} 
            />
          )}

          {currentTab === 'supplier-pos' && (
            <DistributorPortal user={currentUser} onLogout={handleLogout} />
          )}

          {currentTab === 'suppliers' && <Suppliers />}

          {currentTab === 'manufacturing' && <Manufacturing />}

          {currentTab === 'lorry-loading' && <LorryLoading />}

          {currentTab === 'bill-entry' && (
            <BillEntry onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {currentTab === 'pre-orders' && <PreOrders />}

          {currentTab === 'rep-billing' && (
            <RepBilling
              user={currentUser}
              onViewInvoice={(order) => setActiveInvoiceOrder(order)}
              onExitToMenu={() => setCurrentTab('dashboard')}
            />
          )}

          {currentTab === 'lorry-settlement' && <LorrySettlement />}

          {currentTab === 'customers' && (
            <Customers onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {currentTab === 'hr-payroll' && <HrPayroll />}

          {currentTab === 'cheques' && (
            <Cheques onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {currentTab === 'reports' && <Reports />}

          {currentTab === 'expenses' && <Expenses />}

          {currentTab === 'pnl' && <ProfitAndLoss />}

          {currentTab === 'distributor-performance' && <DistributorPerformance />}

          {currentTab === 'settings' && <Settings />}

          {currentTab === 'bank-controller' && <BankController />}
        </div>

        {/* Mobile Bottom Navigation Bar (md:hidden) */}
        <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200/80 px-2 py-1.5 flex items-center justify-around z-30 shadow-lg">
          {bottomNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = currentTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleBottomNavClick(item.id)}
                className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-all duration-150 min-w-[56px] ${
                  isActive
                    ? 'text-[#0E5530] font-bold'
                    : 'text-slate-500 hover:text-slate-900 font-medium'
                }`}
              >
                <Icon className={`w-5 h-5 ${isActive ? 'stroke-[2.5]' : 'stroke-[1.8]'}`} />
                <span className="text-[11px] font-semibold mt-0.5 tracking-tight">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </main>

      {/* Delivery Note & Invoice Preview Modal */}
      <InvoiceModal
        order={activeInvoiceOrder}
        onClose={() => setActiveInvoiceOrder(null)}
      />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <CurrencyProvider>
      <AppContent />
    </CurrencyProvider>
  );
};

export default App;
