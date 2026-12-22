import React, { lazy, Suspense, useState } from 'react';
import {
  LayoutDashboard,
  Boxes,
  Truck,
  Receipt,
  RotateCcw,
  Users,
  BarChart3,
  ShieldCheck,
  Database,
  Coins,
  Settings as SettingsIcon,
  TrendingUp,
  TrendingDown,
  CreditCard,
  Briefcase,
  Award,
  PieChart,
  LogOut,
  MapPin,
  Landmark,
  Clock,
  ShoppingCart,
  History,
  CalendarCheck,
  X
} from 'lucide-react';
import { User } from '../types';
import { BRAND } from '../config/brand';

const AccountSecurityModal = lazy(() => import('./AccountSecurityModal').then(m => ({ default: m.AccountSecurityModal })));

interface SidebarProps {
  currentTab: string;
  onTabChange: (tab: string) => void;
  isOpen?: boolean;
  onClose?: () => void;
  currentUser?: User | null;
  onLogout?: () => void;
}

interface SidebarSection {
  title: string;
  items: {
    id: string;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string;
    badgeTone?: 'step' | 'inward' | 'pnl' | 'expense';
  }[];
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onTabChange,
  isOpen = false,
  onClose,
  currentUser,
  onLogout
}) => {
  const [showAccountSecurity, setShowAccountSecurity] = useState(false);
  const sections: SidebarSection[] = [
    {
      title: 'Overview',
      items: [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'fleet-map', label: 'Live Fleet Map', icon: MapPin, badge: 'Live', badgeTone: 'inward' }
      ]
    },
    {
      title: 'Daily work',
      items: [
        { id: 'inventory', label: 'Branch Stock', icon: Boxes, badge: 'Step 1', badgeTone: 'step' },
        { id: 'supplier-pos', label: 'Order Stock', icon: ShoppingCart },
        { id: 'lorry-loading', label: 'Morning Lorry Load', icon: Truck, badge: 'Step 2', badgeTone: 'step' },
        { id: 'bill-entry', label: 'Office Bill Entry', icon: Receipt, badge: 'Step 3', badgeTone: 'step' },
        { id: 'pre-orders', label: 'Pre-Orders', icon: Clock },
        { id: 'lorry-settlement', label: 'Day Settlement', icon: RotateCcw, badge: 'Step 4', badgeTone: 'step' }
      ]
    },
    {
      title: 'Money & reports',
      items: [
        { id: 'customers', label: 'Clients & Accounts', icon: Users },
        { id: 'hr-payroll', label: 'Staff & Payroll', icon: Briefcase },
        { id: 'cheques', label: 'Cheques', icon: CreditCard },
        { id: 'bank-controller', label: 'Bank Accounts', icon: Landmark },
        { id: 'expenses', label: 'Expenses', icon: TrendingDown },
        { id: 'pnl', label: 'Profit & Loss', icon: TrendingUp },
        { id: 'profit-control', label: 'Profit by Route & Rep', icon: PieChart },
        { id: 'distributor-performance', label: 'Branch Performance', icon: Award },
        { id: 'reports', label: 'Reports', icon: BarChart3 },
        // Who changed what: branch admins only.
        ...(currentUser?.role === 'ADMIN'
          ? [
              { id: 'close-month', label: 'Close a month', icon: CalendarCheck },
              { id: 'activity', label: 'Activity history', icon: History },
              { id: 'logins-security', label: 'Logins & security', icon: ShieldCheck }
            ]
          : []),
        { id: 'settings', label: 'Settings', icon: SettingsIcon }
      ]
    }
  ];

  const handleItemClick = (id: string) => {
    onTabChange(id);
    if (onClose) {
      onClose();
    }
  };

  const getBadgeClass = (isActive: boolean, tone?: 'step' | 'inward' | 'pnl' | 'expense') => {
    if (isActive) {
      return 'bg-white/20 text-white border border-white/30 backdrop-blur-xs';
    }
    switch (tone) {
      case 'inward':
        return 'bg-emerald-50 text-emerald-700 border border-emerald-200/70';
      case 'pnl':
        return 'bg-indigo-50 text-indigo-700 border border-indigo-200/70';
      case 'expense':
        return 'bg-rose-50 text-rose-700 border border-rose-200/70';
      case 'step':
      default:
        return 'bg-slate-100 text-slate-600 border border-slate-200/70';
    }
  };

  const sidebarContent = (
    <div className="flex flex-col justify-between h-full select-none bg-white">
      {/* Top Header & Navigation */}
      <div className="flex-1 overflow-y-auto">
        {/* App Title & Header */}
        <div className="p-5 pb-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl overflow-hidden border-2 border-[#C59B27]/50 shadow-sm shadow-[#0E5530]/20 flex items-center justify-center shrink-0 bg-[#0A4225]">
              <img
                src={BRAND.emblem}
                alt={BRAND.name}
                className="w-full h-full object-cover"
              />
            </div>
            <div>
              <h1 className="font-extrabold text-slate-900 text-[15px] tracking-tight leading-snug">
                {BRAND.name}
              </h1>
              <span className="text-xs font-semibold text-amber-700/90 block -mt-0.5">
                Distributor Console
              </span>
            </div>
          </div>

          {/* Close button for mobile drawer */}
          {onClose && (
            <button
              onClick={onClose}
              className="p-2 text-slate-500 hover:text-slate-700 rounded-xl hover:bg-slate-100 md:hidden transition-colors"
              aria-label="Close Navigation"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Distributor Branch Identification Card */}
        {currentUser?.distributor && (
          <div className="mx-4 mt-3 p-3 rounded-2xl bg-[#0A4225] text-white shadow-sm flex items-center justify-between">
            <div className="space-y-0.5 min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-emerald-300 font-semibold">Your branch</span>
              </div>
              <h4 className="text-sm font-bold text-white truncate max-w-[190px]">
                {currentUser.distributor.name}
              </h4>
              <p className="text-xs text-slate-300 truncate">{currentUser.distributor.city}</p>
            </div>

          </div>
        )}

        {/* Sectioned Navigation list */}
        <nav className="px-3 py-3 space-y-4">
          {sections.map((section, sIdx) => (
            <div key={section.title} className={sIdx > 0 ? 'pt-1' : ''}>
              <div className="px-3 pb-1.5 text-xs font-bold text-slate-500">
                {section.title}
              </div>
              <div className="space-y-1">
                {section.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = currentTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => handleItemClick(item.id)}
                      className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm transition-all duration-150 text-left group ${isActive
                          ? 'bg-gradient-to-r from-[#0E5530] to-[#0A4225] text-white shadow-sm shadow-[#0E5530]/25 font-semibold border-l-[3.5px] border-[#C59B27]'
                          : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100/80 font-medium'
                        }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 pr-2">
                        <Icon
                          className={`w-[18px] h-[18px] shrink-0 transition-colors ${isActive ? 'text-white' : 'text-slate-500 group-hover:text-slate-700'
                            }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </div>
                      {item.badge && (
                        <span
                          className={`md:hidden xl:inline text-xs font-semibold px-2 py-0.5 rounded-md shrink-0 whitespace-nowrap transition-colors ${getBadgeClass(
                            isActive,
                            item.badgeTone
                          )}`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </div>

      {/* Signed-in user */}
      <div className="p-4 border-t border-slate-100 bg-white shrink-0">
        {/* Admin User Profile & Logout */}
        {onLogout && (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowAccountSecurity(true)}
              className="flex items-center gap-2 min-w-0 text-left rounded-lg -m-1 p-1 hover:bg-slate-50 transition"
              title="My sign-in & security"
            >
              <div className="w-8 h-8 rounded-lg bg-[#0E5530] text-white flex items-center justify-center font-bold text-sm shrink-0 shadow-xs">
                {(currentUser?.fullName || currentUser?.username || 'A').trim().charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-800 truncate">
                  {currentUser?.fullName || 'Administrator'}
                </p>
                <p className="text-xs text-slate-500 font-medium truncate">
                  {currentUser?.role === 'ADMIN' ? 'Branch admin' : 'Branch office'} · Security
                </p>
              </div>
            </button>
            <button
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm font-semibold text-slate-600 hover:text-red-600 hover:bg-red-50 transition shrink-0"
              title="Sign out"
            >
              <LogOut className="w-4 h-4" />
              <span className="md:hidden xl:inline">Sign out</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {showAccountSecurity && (
        <Suspense fallback={null}>
          <AccountSecurityModal onClose={() => setShowAccountSecurity(false)} />
        </Suspense>
      )}
      {/* Desktop Persistent Sidebar (md and up) - Increased width from w-64 (256px) to w-[295px] */}
      <aside className="hidden md:flex w-[232px] xl:w-[272px] bg-white border-r border-slate-200/80 flex-col h-screen shrink-0 shadow-2xs">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer (under md) */}
      {isOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          {/* Dimmed Backdrop */}
          <div
            onClick={onClose}
            className="fixed inset-0 bg-black/50 backdrop-blur-xs transition-opacity"
            aria-hidden="true"
          />

          {/* Drawer Slide-in Panel */}
          <div className="relative w-[305px] max-w-[85vw] bg-white h-full shadow-2xl z-10 flex flex-col animate-slideIn">
            {sidebarContent}
          </div>
        </div>
      )}
    </>
  );
};
