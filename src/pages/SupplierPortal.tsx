import React, { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { usePolling } from '../utils/usePolling';
import {
  Building2,
  Package,
  Truck,
  TrendingUp,
  AlertTriangle,
  RefreshCw,
  LogOut,
  Send,
  Plus,
  Compass,
  DollarSign,
  Layers,
  MapPin,
  Clock,
  Phone,
  Mail,
  CheckCircle2,
  Calendar,
  ChevronRight,
  Award,
  Trophy,
  ShoppingCart,
  Search,
  Filter,
  SlidersHorizontal,
  Pencil,
  X,
  Eye,
  EyeOff,
  KeyRound,
  Boxes,
  Factory,
  Cloud,
  History,
  ShieldCheck,
  CalendarCheck
} from 'lucide-react';
import { EnterpriseSupplierService, SupplierPortalDashboardData, ProductService, DistributorService, SalesMethodService } from '../services/api';
import { User, Supplier, Distributor, DistributorMetrics, DistributorPO, SalesMethod } from '../types';
import { SellingMethodToggle } from '../components/SellingMethodToggle';
import { useCurrency } from '../context/CurrencyContext';
import { DistributorPerformance } from './DistributorPerformance';
import { DistributorComparativeLeaderboard } from '../components/DistributorComparativeLeaderboard';
import { BranchStockBreakdownModal } from '../components/BranchStockBreakdownModal';
import { BRAND } from '../config/brand';
import { Inventory } from './Inventory';
import { Manufacturing } from './Manufacturing';
import { Suppliers } from './Suppliers';
import { BackupPanel } from '../components/BackupPanel';

// The map (Leaflet) is loaded only when the Live Fleet tab is opened.
const MapView = lazy(() => import('./MapView').then(m => ({ default: m.MapView })));
// Charts (recharts) load only when the Overview tab is shown.
const ChatAssistant = lazy(() => import('../components/ChatAssistant').then(m => ({ default: m.ChatAssistant })));
const NetworkAnalytics = lazy(() => import('../components/NetworkAnalytics').then(m => ({ default: m.NetworkAnalytics })));
const ActivityLog = lazy(() => import('./ActivityLog').then(m => ({ default: m.ActivityLog })));
const MonthClosePanel = lazy(() => import('../components/MonthClosePanel').then(m => ({ default: m.MonthClosePanel })));
const LoginsSecurityPanel = lazy(() => import('../components/LoginsSecurityPanel').then(m => ({ default: m.LoginsSecurityPanel })));
const AccountSecurityModal = lazy(() => import('../components/AccountSecurityModal').then(m => ({ default: m.AccountSecurityModal })));

interface SupplierPortalProps {
  user: User;
  onLogout: () => void;
}

export const SupplierPortal: React.FC<SupplierPortalProps> = ({ user, onLogout }) => {
  const { formatMoney } = useCurrency();
  const [data, setData] = useState<SupplierPortalDashboardData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<'OVERVIEW' | 'DISTRIBUTORS' | 'DISTRIBUTOR_POS' | 'FLEET' | 'PRODUCTS' | 'DISPATCHES' | 'PERFORMANCE' | 'WAREHOUSE' | 'MANUFACTURING' | 'SUPPLIERS' | 'BACKUP' | 'ACTIVITY' | 'SECURITY' | 'MONTHS'>('OVERVIEW');
  const [showAccountSecurity, setShowAccountSecurity] = useState(false);
  const [performanceSubView, setPerformanceSubView] = useState<'LEADERBOARD' | 'FLEET_ANALYTICS'>('LEADERBOARD');
  const [suppliersList, setSuppliersList] = useState<Supplier[]>([]);
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>(user.supplierId || '');

  // Multi-Tenant Distributors (Max 8 Capacity) & POs State
  const [distributors, setDistributors] = useState<Distributor[]>([]);
  const [methodSaving, setMethodSaving] = useState<string | null>(null);

  const handleSalesMethodChange = async (dist: Distributor, method: SalesMethod) => {
    setMethodSaving(dist.id);
    try {
      await SalesMethodService.setForDistributor(dist.id, method);
      setDistributors(prev => prev.map(d => (d.id === dist.id ? { ...d, salesMethod: method } : d)));
    } catch (err: any) {
      alert(err?.response?.data?.error || 'Could not change the selling method.');
    } finally {
      setMethodSaving(null);
    }
  };
  const [distributorMetrics, setDistributorMetrics] = useState<DistributorMetrics | null>(null);
  const [distributorPOs, setDistributorPOs] = useState<DistributorPO[]>([]);
  const [selectedStockDistributor, setSelectedStockDistributor] = useState<Distributor | null>(null);

  // PO Filtering State (Distributor Branch, Status, Search)
  const [poDistributorFilter, setPoDistributorFilter] = useState<string>('ALL');
  const [poStatusFilter, setPoStatusFilter] = useState<string>('ALL');
  const [poSearchQuery, setPoSearchQuery] = useState<string>('');

  const filteredDistributorPOs = useMemo(() => {
    return distributorPOs.filter(po => {
      // 1. Distributor Branch Filter
      if (poDistributorFilter !== 'ALL' && po.distributorId !== poDistributorFilter) {
        return false;
      }
      // 2. PO Status Filter
      if (poStatusFilter !== 'ALL' && po.status !== poStatusFilter) {
        return false;
      }
      // 3. Search Query
      if (poSearchQuery.trim()) {
        const q = poSearchQuery.toLowerCase().trim();
        const matchPoNumber = po.poNumber.toLowerCase().includes(q);
        const matchDistName = po.distributor?.name?.toLowerCase().includes(q) || po.distributor?.code?.toLowerCase().includes(q);
        const matchNotes = po.notes?.toLowerCase().includes(q);
        const matchItems = po.items?.some(it => it.product?.name?.toLowerCase().includes(q) || it.product?.sku?.toLowerCase().includes(q));
        if (!matchPoNumber && !matchDistName && !matchNotes && !matchItems) {
          return false;
        }
      }
      return true;
    });
  }, [distributorPOs, poDistributorFilter, poStatusFilter, poSearchQuery]);
  const [showAddDistributorModal, setShowAddDistributorModal] = useState<boolean>(false);
  const [submittingDistributor, setSubmittingDistributor] = useState<boolean>(false);
  const [newDistForm, setNewDistForm] = useState({
    name: '',
    contactPerson: '',
    phone: '',
    email: '',
    city: 'Colombo',
    address: '',
    adminUsername: '',
    adminPassword: ''
  });

  // Edit Distributor Modal State
  const [editingDistributor, setEditingDistributor] = useState<Distributor | null>(null);
  const [submittingEditDistributor, setSubmittingEditDistributor] = useState<boolean>(false);
  const [showEditPassword, setShowEditPassword] = useState<boolean>(false);
  const [editDistForm, setEditDistForm] = useState({
    name: '',
    contactPerson: '',
    phone: '',
    email: '',
    city: 'Colombo',
    address: '',
    isActive: true,
    adminUsername: '',
    adminPassword: ''
  });

  const handleOpenEditDistributor = (dist: Distributor) => {
    const branchAdmin = dist.users?.find(u => u.role === 'DISTRIBUTOR') || dist.users?.[0];
    setEditingDistributor(dist);
    setShowEditPassword(false);
    setEditDistForm({
      name: dist.name || '',
      contactPerson: dist.contactPerson || '',
      phone: dist.phone || '',
      email: dist.email || '',
      city: dist.city || 'Colombo',
      address: dist.address || '',
      isActive: dist.isActive ?? true,
      adminUsername: branchAdmin?.username || '',
      adminPassword: '' // passwords are never sent by the server; blank keeps the current one
    });
  };

  // PO Dispatch Modal State
  const [selectedPOForDispatch, setSelectedPOForDispatch] = useState<DistributorPO | null>(null);
  const [poDispatchNotes, setPoDispatchNotes] = useState<string>('');
  const [submittingPODispatch, setSubmittingPODispatch] = useState<boolean>(false);

  // Dispatch Stock Modal State
  const [showDispatchModal, setShowDispatchModal] = useState<boolean>(false);
  const [dispatchItems, setDispatchItems] = useState<Array<{ productId: string; quantity: number; freeQuantity: number; costPrice: number }>>([]);
  const [dispatchInvoiceNumber, setDispatchInvoiceNumber] = useState<string>('');
  const [dispatchNotes, setDispatchNotes] = useState<string>('');
  const [submittingDispatch, setSubmittingDispatch] = useState<boolean>(false);
  const [dispatchSuccessToast, setDispatchSuccessToast] = useState<string | null>(null);

  // Add Product to Supplier Catalog Modal State
  const [showAddProductModal, setShowAddProductModal] = useState<boolean>(false);
  const [newProdSku, setNewProdSku] = useState<string>('');
  const [newProdBarcode, setNewProdBarcode] = useState<string>('');
  const [newProdName, setNewProdName] = useState<string>('');
  const [newProdCategory, setNewProdCategory] = useState<string>('General');
  const [newProdUnit, setNewProdUnit] = useState<string>('Case');
  const [newProdWholesale, setNewProdWholesale] = useState<string>('');
  const [newProdRetail, setNewProdRetail] = useState<string>('');
  const [newProdMinStock, setNewProdMinStock] = useState<string>('10');
  const [submittingProduct, setSubmittingProduct] = useState<boolean>(false);

  const handleCreateProductSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data?.supplier?.id) return;
    if (!newProdName.trim() || !newProdSku.trim() || !newProdRetail) {
      alert('SKU, Name and Retail Selling Price are required.');
      return;
    }
    try {
      setSubmittingProduct(true);
      await ProductService.create({
        sku: newProdSku.trim().toUpperCase(),
        barcode: newProdBarcode.trim() || undefined,
        name: newProdName.trim(),
        category: newProdCategory.trim() || 'General',
        unit: newProdUnit.trim() || 'Unit',
        unitPrice: parseFloat(newProdRetail),
        costPrice: parseFloat(newProdWholesale || '0'),
        minStockAlert: parseInt(newProdMinStock || '10', 10),
        supplierId: data.supplier.id
      });
      setShowAddProductModal(false);
      const createdName = newProdName;
      setNewProdSku('');
      setNewProdBarcode('');
      setNewProdName('');
      setNewProdWholesale('');
      setNewProdRetail('');
      setDispatchSuccessToast(`Product "${createdName}" successfully added to ${data.supplier.name}!`);
      setTimeout(() => setDispatchSuccessToast(null), 5000);
      loadData(data.supplier.id);
    } catch (err: any) {
      alert(`Failed to add product: ${err.message || 'Unknown error'}`);
    } finally {
      setSubmittingProduct(false);
    }
  };

  const loadData = async (supId?: string) => {
    try {
      setLoading(true);
      const [dashData, supList, distRes, posRes] = await Promise.all([
        EnterpriseSupplierService.getDashboard(supId || selectedSupplierId || undefined),
        EnterpriseSupplierService.getSuppliers(),
        DistributorService.list().catch(() => ({ distributors: [], metrics: { totalDistributors: 0, activeCount: 0, maxCapacity: 8, remainingSlots: 8, isCapacityFull: false } })),
        DistributorService.listPOs().catch(() => [])
      ]);
      setData(dashData);
      setSuppliersList(supList);
      setDistributors(distRes.distributors || []);
      setDistributorMetrics(distRes.metrics || null);
      setDistributorPOs(posRes || []);

      if (!selectedSupplierId && dashData.supplier) {
        setSelectedSupplierId(dashData.supplier.id);
      }
    } catch (err) {
      console.error('[Supplier Portal] Failed to load data:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateDistributorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDistForm.name.trim() || !newDistForm.phone.trim()) {
      alert('Branch name and phone number are required.');
      return;
    }
    try {
      setSubmittingDistributor(true);
      const res = await DistributorService.create({
        name: newDistForm.name.trim(),
        contactPerson: newDistForm.contactPerson.trim() || undefined,
        phone: newDistForm.phone.trim(),
        email: newDistForm.email.trim() || undefined,
        city: newDistForm.city.trim() || 'Colombo',
        address: newDistForm.address.trim() || undefined,
        adminUsername: newDistForm.adminUsername.trim() || undefined,
        adminPassword: newDistForm.adminPassword.trim() || undefined
      });

      setShowAddDistributorModal(false);
      setNewDistForm({
        name: '',
        contactPerson: '',
        phone: '',
        email: '',
        city: 'Colombo',
        address: '',
        adminUsername: '',
        adminPassword: ''
      });
      setDispatchSuccessToast(`Distributor Branch "${res.distributor.name}" (${res.distributor.code}) created successfully!`);
      setTimeout(() => setDispatchSuccessToast(null), 5000);
      loadData();
    } catch (err: any) {
      alert(err.response?.data?.error || err.message || 'Failed to create distributor');
    } finally {
      setSubmittingDistributor(false);
    }
  };

  const handleUpdateDistributorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDistributor) return;
    try {
      setSubmittingEditDistributor(true);
      const res = await DistributorService.update(editingDistributor.id, {
        name: editDistForm.name.trim(),
        contactPerson: editDistForm.contactPerson.trim() || undefined,
        phone: editDistForm.phone.trim(),
        email: editDistForm.email.trim() || undefined,
        city: editDistForm.city.trim() || undefined,
        address: editDistForm.address.trim() || undefined,
        isActive: editDistForm.isActive,
        adminUsername: editDistForm.adminUsername.trim() || undefined,
        adminPassword: editDistForm.adminPassword.trim() || undefined
      });

      setEditingDistributor(null);
      setDispatchSuccessToast(`Distributor "${res.name}" (${editingDistributor.code}) updated successfully!`);
      setTimeout(() => setDispatchSuccessToast(null), 4000);
      loadData();
    } catch (err: any) {
      alert(err.response?.data?.error || err.message || 'Failed to update distributor branch');
    } finally {
      setSubmittingEditDistributor(false);
    }
  };

  const handleDispatchPOSubmit = async () => {
    if (!selectedPOForDispatch) return;
    try {
      setSubmittingPODispatch(true);
      const res = await DistributorService.dispatchStock(selectedPOForDispatch.id, {
        notes: poDispatchNotes.trim() || undefined,
        dispatchedById: user.id
      });
      setSelectedPOForDispatch(null);
      setPoDispatchNotes('');
      setDispatchSuccessToast(`Shipment ${res.dispatchNumber} dispatched to ${selectedPOForDispatch.distributor?.name}!`);
      setTimeout(() => setDispatchSuccessToast(null), 5000);
      loadData();
    } catch (err: any) {
      alert(err.response?.data?.error || err.message || 'Failed to dispatch purchase order');
    } finally {
      setSubmittingPODispatch(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedSupplierId]);

  usePolling(() => loadData(selectedSupplierId || undefined), 60000);

  const handleOpenDispatchModal = () => {
    if (data?.products && data.products.length > 0) {
      setDispatchItems([
        {
          productId: data.products[0].id,
          quantity: 50,
          freeQuantity: 0,
          costPrice: data.products[0].costPrice || data.products[0].unitPrice * 0.8
        }
      ]);
    }
    setDispatchInvoiceNumber(`INV-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}`);
    setDispatchNotes('');
    setShowDispatchModal(true);
  };

  const handleAddDispatchLine = () => {
    if (!data?.products || data.products.length === 0) return;
    setDispatchItems(prev => [
      ...prev,
      {
        productId: data.products[0].id,
        quantity: 20,
        freeQuantity: 0,
        costPrice: data.products[0].costPrice || 0
      }
    ]);
  };

  const handleRemoveDispatchLine = (idx: number) => {
    setDispatchItems(prev => prev.filter((_, i) => i !== idx));
  };

  const handleDispatchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data?.supplier?.id) return;
    if (dispatchItems.length === 0) {
      alert('Please add at least one product to dispatch.');
      return;
    }

    try {
      setSubmittingDispatch(true);
      await EnterpriseSupplierService.dispatchStock({
        supplierId: data.supplier.id,
        items: dispatchItems,
        supplierInvoiceNumber: dispatchInvoiceNumber,
        notes: dispatchNotes
      });
      setShowDispatchModal(false);
      setDispatchSuccessToast('Stock shipment successfully dispatched to Distributor Warehouse!');
      setTimeout(() => setDispatchSuccessToast(null), 5000);
      loadData(data.supplier.id);
    } catch (err: any) {
      alert(`Dispatch failed: ${err.message || 'Unknown error'}`);
    } finally {
      setSubmittingDispatch(false);
    }
  };

  return (
    <div className="min-h-screen w-screen bg-[#F8FAFC] text-slate-900 flex flex-col font-sans select-none overflow-x-hidden">
      {/* 1. TOP EXECUTIVE HEADER */}
      <header className="sticky top-0 z-30 bg-gradient-to-r from-[#0E5530] to-[#0A4225] text-white border-b-2 border-[#C59B27] px-4 sm:px-8 py-3 flex items-center justify-between shadow-md">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-2xl overflow-hidden border-2 border-[#C59B27]/60 bg-[#0A4225] shrink-0">
            <img src={BRAND.emblem} alt="" className="w-full h-full object-cover" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm sm:text-base font-bold text-white tracking-tight truncate">
                {data?.supplier?.name || BRAND.name}
              </h1>
            </div>
            <p className="text-xs text-[#F1DFA6] font-medium">
              Head office{data?.supplier?.city ? ` • ${data.supplier.city}` : ''}
            </p>
          </div>
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-2 sm:gap-3">
          {suppliersList.length > 1 && (
            <select
              value={selectedSupplierId}
              onChange={e => setSelectedSupplierId(e.target.value)}
              className="bg-white/10 border border-white/20 text-white text-xs rounded-xl px-2.5 py-1.5 focus:outline-none"
            >
              {suppliersList.map(s => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.code})
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={handleOpenDispatchModal}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#C59B27] hover:bg-[#A8811C] active:scale-95 text-[#062C18] text-sm font-bold transition shadow-xs cursor-pointer"
            title="Send stock to a branch"
          >
            <Send className="w-4 h-4" />
            <span className="hidden sm:inline">Send Stock</span>
          </button>

          <button
            type="button"
            onClick={() => loadData(selectedSupplierId || undefined)}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
            title="Refresh"
            aria-label="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <div className="h-4 w-px bg-white/20 mx-1 hidden sm:block" />

          <button
            type="button"
            onClick={() => setShowAccountSecurity(true)}
            className="flex items-center gap-2 px-2 py-1 rounded-xl hover:bg-white/10 transition cursor-pointer text-right"
            title="My sign-in & security"
          >
            <span className="hidden md:flex flex-col">
              <span className="text-sm font-bold text-white">{user.fullName}</span>
              <span className="text-xs text-[#F1DFA6]">Head office · Security</span>
            </span>
            <ShieldCheck className="w-4 h-4 text-[#F1DFA6] md:hidden" />
          </button>

          <button
            type="button"
            onClick={onLogout}
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-white/10 hover:bg-rose-600 text-white transition cursor-pointer text-sm font-semibold"
            title="Sign out"
          >
            <LogOut className="w-4 h-4" />
            <span className="hidden sm:inline">Sign out</span>
          </button>
        </div>
      </header>

      {/* SUCCESS TOAST */}
      {dispatchSuccessToast && (
        <div className="fixed top-16 right-4 z-50 bg-emerald-600 text-white px-4 py-2.5 rounded-2xl shadow-xl flex items-center gap-2 text-xs font-bold animate-in slide-in-from-top-2">
          <CheckCircle2 className="w-4 h-4" />
          <span>{dispatchSuccessToast}</span>
        </div>
      )}

      {/* 2. TAB NAVIGATION BAR */}
      {(() => {
        const pendingPOs = distributorPOs.filter(p => p.status === 'SUBMITTED').length;
        const groups: { title: string; tabs: { id: typeof activeTab; label: string; Icon: React.ComponentType<{ className?: string }>; count?: string | number; alert?: number }[] }[] = [
          {
            title: 'Branches',
            tabs: [
              { id: 'OVERVIEW', label: 'Overview', Icon: TrendingUp },
              { id: 'DISTRIBUTORS', label: 'Branches', Icon: Building2, count: `${distributors.length}/8` },
              { id: 'DISTRIBUTOR_POS', label: 'Branch Orders', Icon: ShoppingCart, alert: pendingPOs },
              { id: 'PERFORMANCE', label: 'Performance', Icon: Award },
              { id: 'FLEET', label: 'Live Fleet', Icon: Compass, count: data?.lorries?.length || 0 }
            ]
          },
          {
            title: 'Head office',
            tabs: [
              { id: 'PRODUCTS', label: 'Catalog', Icon: Package, count: data?.products?.length || 0 },
              { id: 'DISPATCHES', label: 'Sent Stock', Icon: Layers },
              { id: 'WAREHOUSE', label: 'Warehouse', Icon: Boxes },
              { id: 'MANUFACTURING', label: 'Manufacturing', Icon: Factory },
              { id: 'SUPPLIERS', label: 'Suppliers & Goods In', Icon: Truck },
              { id: 'BACKUP', label: 'Backup', Icon: Cloud },
              { id: 'MONTHS', label: 'Close months', Icon: CalendarCheck },
              { id: 'ACTIVITY', label: 'Activity', Icon: History },
              { id: 'SECURITY', label: 'Logins & security', Icon: ShieldCheck }
            ]
          }
        ];
        return (
          <nav className="bg-white border-b border-slate-200">
            <div className="px-4 sm:px-8 flex flex-col 2xl:flex-row 2xl:items-stretch 2xl:gap-6">
              {groups.map((group, gi) => (
                <div key={group.title} className={`flex items-stretch gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${gi > 0 ? 'border-t border-slate-100 2xl:border-t-0 2xl:pl-6 2xl:border-l 2xl:border-slate-200' : ''}`}>
                  <span className="self-center w-24 shrink-0 2xl:w-auto mr-2 text-xs font-bold text-slate-400 whitespace-nowrap">
                    {group.title}
                  </span>
                  {group.tabs.map(({ id, label, Icon, count, alert }) => {
                    const active = activeTab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setActiveTab(id)}
                        className={`relative flex items-center gap-2 px-3 py-3.5 text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                          active ? 'text-[#0E5530]' : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-[#0E5530]' : 'text-slate-400'}`} />
                        <span>{label}</span>
                        {count !== undefined && (
                          <span className={`px-1.5 py-0.5 rounded-md text-xs font-bold leading-none ${active ? 'bg-[#EAF4EE] text-[#0E5530]' : 'bg-slate-100 text-slate-600'}`}>
                            {count}
                          </span>
                        )}
                        {!!alert && (
                          <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-xs font-bold leading-[18px] text-center">
                            {alert}
                          </span>
                        )}
                        <span className={`absolute left-2 right-2 bottom-0 h-0.5 rounded-full transition-colors ${active ? 'bg-[#0E5530]' : 'bg-transparent'}`} />
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </nav>
        );
      })()}

      {/* 3. MAIN PORTAL BODY */}
      <main className="flex-1 p-4 sm:p-8 max-w-7xl mx-auto w-full space-y-6">
        {/* ======================================================== */}
        {/* TAB 1: EXECUTIVE OVERVIEW */}
        {/* ======================================================== */}
        {activeTab === 'OVERVIEW' && (
          <div className="space-y-6">
            {/* Top 4 Key Performance Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {/* Today's Sales */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Today's Sales</span>
                  <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
                    <TrendingUp className="w-4 h-4" />
                  </div>
                </div>
                <div className="mt-2">
                  <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
                    {formatMoney(data?.stats?.todaySales || 0)}
                  </span>
                  <p className="text-xs text-slate-500 mt-1">Sold by all branches today</p>
                </div>
              </div>

              {/* Month to Date Sales */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Month-to-Date</span>
                  <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                    <Calendar className="w-4 h-4" />
                  </div>
                </div>
                <div className="mt-2">
                  <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
                    {formatMoney(data?.stats?.monthSales || 0)}
                  </span>
                  <p className="text-xs text-slate-500 mt-1">Total revenue this month</p>
                </div>
              </div>

              {/* Warehouse + Floating Stock */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Stock (warehouse + lorries)</span>
                  <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center">
                    <Package className="w-4 h-4" />
                  </div>
                </div>
                <div className="mt-2">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
                      {(data?.stats?.totalWarehouseStock || 0) + (data?.stats?.totalFloatingStock || 0)}
                    </span>
                    <span className="text-xs font-bold text-slate-500">Units</span>
                  </div>
                  <p className="text-xs text-slate-500 mt-1">
                    {data?.stats?.totalWarehouseStock || 0} in Warehouse &bull; {data?.stats?.totalFloatingStock || 0} in Lorries
                  </p>
                </div>
              </div>

              {/* Outstanding Balance Owed */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Branches owe</span>
                  <div className="w-8 h-8 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center">
                    <DollarSign className="w-4 h-4" />
                  </div>
                </div>
                <div className="mt-2">
                  <span className="text-xl sm:text-2xl font-black text-amber-600 font-mono">
                    {formatMoney(data?.stats?.outstandingBalance || 0)}
                  </span>
                  <p className="text-xs text-slate-500 mt-1">
                    Terms: {data?.supplier?.paymentTerms || 'NET 30'}
                  </p>
                </div>
              </div>
            </div>

            {/* Split Grid: Connected Agency Status & Top Selling Leaderboard */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Connected Distributor Agency Card */}
              <div className="p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs space-y-4">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center">
                      <Building2 className="w-4 h-4" />
                    </div>
                    <div>
                      <h2 className="text-sm font-bold text-slate-900">Your network</h2>
                      <p className="text-xs text-slate-500">Branches, lorries and products</p>
                    </div>
                  </div>
                </div>

                <div className="space-y-3 text-xs">
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <span className="text-slate-500 font-medium block text-xs">Branches</span>
                      <span className="font-bold text-slate-900 text-lg">{distributors.length}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 font-medium block text-xs">Lorries</span>
                      <span className="font-bold text-slate-900 text-lg">{data?.lorries?.length || 0}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 font-medium block text-xs">Products</span>
                      <span className="font-bold text-slate-900 text-lg">{data?.products?.length || 0}</span>
                    </div>
                  </div>
                </div>

                <div className="pt-2">
                  <button
                    type="button"
                    onClick={handleOpenDispatchModal}
                    className="w-full py-2.5 px-4 rounded-xl bg-[#0E5530] hover:bg-[#0A4225] active:scale-98 text-white font-bold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <Send className="w-4 h-4" />
                    <span>Send stock to a branch</span>
                  </button>
                </div>
              </div>

              {/* Top Selling Supplier Products */}
              <div className="lg:col-span-2 p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs space-y-4">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <div>
                    <h2 className="text-xs font-bold text-slate-900">Best-selling products</h2>
                    <p className="text-xs text-slate-500">By sales across all branches</p>
                  </div>
                  <span className="text-xs font-bold text-blue-600 cursor-pointer" onClick={() => setActiveTab('PRODUCTS')}>
                    View All &rarr;
                  </span>
                </div>

                {data?.topSelling && data.topSelling.length > 0 ? (
                  <div className="space-y-3">
                    {data.topSelling.map((item, idx) => (
                      <div key={idx} className="p-3 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <span className="w-6 h-6 rounded-lg bg-blue-100 text-blue-700 font-black text-xs flex items-center justify-center">
                            #{idx + 1}
                          </span>
                          <div>
                            <span className="text-xs font-bold text-slate-900 block">{item.name}</span>
                            <span className="text-xs text-slate-500 font-mono">SKU: {item.sku} &bull; {item.unitsSold} units delivered</span>
                          </div>
                        </div>
                        <div className="text-right">
                          <span className="text-xs font-black text-slate-900 font-mono block">{formatMoney(item.totalRevenue)}</span>
                          <span className="text-xs text-emerald-600 font-bold">Revenue</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="py-8 text-center text-slate-400 text-xs">
                    No sales recorded for this supplier's products yet.
                  </div>
                )}
              </div>
            </div>

            <Suspense fallback={<div className="h-40 rounded-2xl bg-slate-100 animate-pulse" />}>
              <NetworkAnalytics />
            </Suspense>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB 2: LIVE FLEET RADAR */}
        {/* ======================================================== */}
        {activeTab === 'FLEET' && (
          <div className="space-y-6">
            <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Distributor Lorries Live GPS Radar</h2>
                <p className="text-xs text-slate-500">Real-time GPS positions of lorries carrying your brand's stock</p>
              </div>
              <span className="px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>{data?.lorries?.length || 0} Lorries Active</span>
              </span>
            </div>

            <div className="h-[600px] rounded-2xl overflow-hidden border border-slate-200/90 shadow-xs flex flex-col">
              <Suspense fallback={<div className="flex-1 flex items-center justify-center bg-slate-100 text-xs font-semibold text-slate-500">Loading map…</div>}>
                <MapView isVisible={activeTab === 'FLEET'} />
              </Suspense>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {data?.lorries && data.lorries.length > 0 ? (
                data.lorries.map(lorry => (
                  <div key={lorry.id} className="p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs hover:border-blue-400 transition space-y-3.5">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
                          <Truck className="w-5 h-5" />
                        </div>
                        <div>
                          <span className="text-xs font-bold text-slate-900 block">{lorry.vehicleNumber}</span>
                          <span className="text-xs text-slate-500 font-medium">{lorry.routeName}</span>
                        </div>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-xs font-bold border ${
                        lorry.currentLatitude ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}>
                        {lorry.currentLatitude ? 'LIVE GPS' : 'STATIONARY'}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs bg-slate-50 p-2.5 rounded-xl border border-slate-200/60">
                      <div>
                        <span className="text-xs text-slate-400 block">Driver / Rep</span>
                        <span className="font-semibold text-slate-800">{lorry.driverName}</span>
                      </div>
                      <div>
                        <span className="text-xs text-slate-400 block">Your Stock Loaded</span>
                        <span className="font-bold text-blue-700">{lorry.supplierUnitsOnBoard} units</span>
                      </div>
                    </div>

                    {lorry.currentLatitude && lorry.currentLongitude ? (
                      <div className="text-xs text-slate-600 flex items-center justify-between">
                        <div className="flex items-center gap-1 font-mono text-xs">
                          <MapPin className="w-3.5 h-3.5 text-rose-500" />
                          <span>{lorry.currentLatitude.toFixed(4)}, {lorry.currentLongitude.toFixed(4)}</span>
                        </div>
                        <a
                          href={`https://www.google.com/maps?q=${lorry.currentLatitude},${lorry.currentLongitude}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-blue-600 hover:underline font-bold text-xs"
                        >
                          View Map &rarr;
                        </a>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-400 italic">No GPS coordinates broadcasted yet</p>
                    )}
                  </div>
                ))
              ) : (
                <div className="col-span-3 py-12 text-center text-slate-400 text-xs">
                  No delivery lorries found.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB 3: PRODUCT CATALOG & STOCK */}
        {/* ======================================================== */}
        {activeTab === 'PRODUCTS' && (
          <div className="space-y-6">
            <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Supplier Master Catalog & Stock Levels</h2>
                <p className="text-xs text-slate-500">Products in the {BRAND.name} catalogue</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddProductModal(true)}
                  className="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white font-bold text-xs flex items-center gap-1.5 hover:bg-slate-800 transition cursor-pointer shadow-2xs"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Product to Brand</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenDispatchModal}
                  className="px-3.5 py-1.5 rounded-xl bg-blue-600 text-white font-bold text-xs flex items-center gap-1.5 hover:bg-blue-500 transition cursor-pointer shadow-2xs"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Dispatch Stock</span>
                </button>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold text-xs">
                      <th className="py-3 px-4">SKU / Product</th>
                      <th className="py-3 px-4">Category</th>
                      <th className="py-3 px-4 text-right">Wholesale Cost</th>
                      <th className="py-3 px-4 text-right">Retail Price</th>
                      <th className="py-3 px-4 text-center">Warehouse Stock</th>
                      <th className="py-3 px-4 text-center">Lorry Stock</th>
                      <th className="py-3 px-4 text-center">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data?.products && data.products.length > 0 ? (
                      data.products.map(p => (
                        <tr key={p.id} className="hover:bg-slate-50/80 transition">
                          <td className="py-3 px-4">
                            <span className="font-bold text-slate-900 block">{p.name}</span>
                            <span className="text-xs text-slate-400 font-mono">SKU: {p.sku}</span>
                          </td>
                          <td className="py-3 px-4 text-slate-600">{p.category}</td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-slate-700">{formatMoney(p.costPrice)}</td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-slate-900">{formatMoney(p.unitPrice)}</td>
                          <td className="py-3 px-4 text-center">
                            <span className={`font-mono font-black ${p.currentStock <= p.minStockAlert ? 'text-rose-600' : 'text-slate-800'}`}>
                              {p.currentStock}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center font-mono font-bold text-blue-700">
                            {data?.lorries?.reduce((acc, l) => acc + (l.supplierUnitsOnBoard || 0), 0) || 0}
                          </td>
                          <td className="py-3 px-4 text-center">
                            {p.currentStock <= p.minStockAlert ? (
                              <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-50 text-rose-700 border border-rose-200">
                                Low Stock ({p.currentStock})
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                Healthy
                              </span>
                            )}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-slate-400 text-xs">
                          No products found for this supplier.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB 4: SUPPLY DISPATCHES */}
        {/* ======================================================== */}
        {activeTab === 'DISPATCHES' && (
          <div className="space-y-6">
            <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Supply Shipments & Dispatches (GRN)</h2>
                <p className="text-xs text-slate-500">History of goods delivered to the {BRAND.name} central warehouse</p>
              </div>
              <button
                type="button"
                onClick={handleOpenDispatchModal}
                className="px-3.5 py-1.5 rounded-xl bg-blue-600 text-white font-bold text-xs flex items-center gap-1.5 hover:bg-blue-500 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Stock Dispatch</span>
              </button>
            </div>

            <div className="space-y-3">
              {data?.recentDispatches && data.recentDispatches.length > 0 ? (
                data.recentDispatches.map(po => (
                  <div key={po.id} className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs space-y-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-xs font-bold text-slate-900 font-mono">{po.orderNumber}</span>
                        <p className="text-xs text-slate-500">
                          Invoice: {po.supplierInvoiceNumber || 'N/A'} &bull; {new Date(po.date).toLocaleDateString()}
                        </p>
                      </div>
                      <div className="text-right">
                        <span className="text-sm font-black text-slate-900 font-mono block">{formatMoney(po.totalAmount)}</span>
                        <span className={`px-2 py-0.5 rounded-full text-xs font-bold border ${
                          po.status === 'RECEIVED' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-amber-50 text-amber-700 border-amber-200'
                        }`}>
                          {po.status}
                        </span>
                      </div>
                    </div>

                    <div className="border-t border-slate-100 pt-2 text-xs space-y-1">
                      {po.items && po.items.map((item: any, i: number) => (
                        <div key={i} className="flex justify-between text-slate-600 text-xs">
                          <span>{item.product?.name || item.productId}</span>
                          <span className="font-mono">{item.quantity} units &bull; {formatMoney(item.lineTotal)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))
              ) : (
                <div className="py-12 text-center text-slate-400 text-xs">
                  No dispatch records found.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB: 8-TIER DISTRIBUTOR CAPACITY & ROSTER */}
        {/* ======================================================== */}
        {activeTab === 'DISTRIBUTORS' && (
          <div className="space-y-6 animate-in fade-in">
            {/* Capacity Status Banner */}
            <div className="p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold text-slate-900 tracking-tight">Authorized Distributor Network</h2>
                  <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border ${
                    distributors.length >= 8 ? 'bg-amber-50 text-amber-800 border-amber-200' : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  }`}>
                    {distributors.length} of 8 Slots Occupied
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  Each distributor operates with dedicated login credentials, isolated branch inventory, and direct PO pipeline.
                </p>
                {/* 8-dot capacity visual indicator */}
                <div className="flex items-center gap-1.5 pt-2">
                  {[...Array(8)].map((_, i) => (
                    <div
                      key={i}
                      className={`h-2 rounded-full transition-all ${
                        i < distributors.length
                          ? 'w-6 bg-slate-900'
                          : 'w-6 bg-slate-200 border border-slate-300'
                      }`}
                      title={i < distributors.length ? `Distributor Slot ${i + 1}: Occupied` : `Distributor Slot ${i + 1}: Available`}
                    />
                  ))}
                  <span className="text-xs font-mono text-slate-400 ml-2">
                    {Math.max(0, 8 - distributors.length)} slot(s) remaining
                  </span>
                </div>
              </div>

              <button
                type="button"
                disabled={distributors.length >= 8}
                onClick={() => setShowAddDistributorModal(true)}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shadow-md transition disabled:opacity-40 disabled:cursor-not-allowed shrink-0 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Add Distributor Branch</span>
              </button>
            </div>

            {/* 8-Slot Grid Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              {/* Active Distributors */}
              {distributors.map(dist => (
                <div
                  key={dist.id}
                  className="p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs hover:border-slate-300 transition-all flex flex-col justify-between space-y-4"
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-black px-2 py-0.5 rounded-lg bg-slate-100 text-slate-900 border border-slate-200">
                        {dist.code}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${
                          dist.isActive !== false
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            : 'bg-slate-100 text-slate-600 border border-slate-200'
                        }`}>
                          <CheckCircle2 className={`w-3 h-3 ${dist.isActive !== false ? 'text-emerald-600' : 'text-slate-400'}`} />
                          {dist.isActive !== false ? 'Active Branch' : 'Paused'}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleOpenEditDistributor(dist)}
                          className="p-1 rounded-lg text-slate-400 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer"
                          title="Edit Branch Profile"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div>
                      <h3 className="text-sm font-bold text-slate-900 leading-snug">{dist.name}</h3>
                      <p className="text-xs text-slate-500 mt-0.5">{dist.city || 'Colombo'} • {dist.contactPerson || 'Branch Manager'}</p>
                    </div>

                    <div className="pt-2 border-t border-slate-100 grid grid-cols-2 gap-2 text-xs">
                      <div
                        onClick={() => setSelectedStockDistributor(dist)}
                        className="p-2 bg-slate-50 rounded-xl hover:bg-blue-50/70 border border-transparent hover:border-blue-200 transition-all cursor-pointer group"
                        title="Click to view itemized product stock breakdown"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-slate-400 group-hover:text-blue-600 font-medium block transition-colors">Branch Stock</span>
                          <span className="text-xs text-blue-500 opacity-0 group-hover:opacity-100 font-bold transition-opacity">View →</span>
                        </div>
                        <span className="text-sm font-bold text-slate-900 group-hover:text-blue-700 font-mono transition-colors">
                          {dist.totalStockUnits || 0} <span className="text-xs font-normal text-slate-500">units</span>
                        </span>
                      </div>
                      <div className="p-2 bg-slate-50 rounded-xl">
                        <span className="text-xs text-slate-400 font-medium block">Sales Reps</span>
                        <span className="text-sm font-bold text-slate-900 font-mono">
                          {dist.userCount || 0} <span className="text-xs font-normal text-slate-500">active</span>
                        </span>
                      </div>
                    </div>

                    <div className="text-xs text-slate-500 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <Phone className="w-3 h-3 text-slate-400" />
                        <span>{dist.phone}</span>
                      </div>
                      {dist.email && (
                        <div className="flex items-center gap-1.5 truncate">
                          <Mail className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="truncate">{dist.email}</span>
                        </div>
                      )}
                      {(() => {
                        const branchLogin = dist.users?.find(u => u.role === 'DISTRIBUTOR') || dist.users?.[0];
                        return branchLogin ? (
                          <div className="flex items-center gap-1.5 text-slate-500">
                            <KeyRound className="w-3 h-3 text-slate-400 shrink-0" />
                            <span className="font-mono text-xs text-slate-600 truncate">@{branchLogin.username}</span>
                          </div>
                        ) : null;
                      })()}
                    </div>
                  </div>

                  <SellingMethodToggle
                    value={dist.salesMethod || 'ON_DELIVERY'}
                    busy={methodSaving === dist.id}
                    onChange={m => handleSalesMethodChange(dist, m)}
                  />

                  <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
                    <span className="text-slate-400 text-xs">
                      {dist.pendingPOCount || 0} POs filed
                    </span>
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => handleOpenEditDistributor(dist)}
                        className="text-slate-600 hover:text-slate-900 font-semibold text-xs hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3 text-slate-400" />
                        <span>Edit</span>
                      </button>
                      <span className="text-slate-200">•</span>
                      <button
                        type="button"
                        onClick={() => {
                          setPoDistributorFilter(dist.id);
                          setActiveTab('DISTRIBUTOR_POS');
                        }}
                        className="text-blue-600 font-bold text-xs hover:underline flex items-center gap-0.5 cursor-pointer"
                      >
                        <span>View POs</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}

              {/* Vacant Slots (Up to 8) */}
              {[...Array(Math.max(0, 8 - distributors.length))].map((_, i) => (
                <div
                  key={`empty-${i}`}
                  onClick={() => setShowAddDistributorModal(true)}
                  className="p-5 rounded-2xl border-2 border-dashed border-slate-200 hover:border-slate-300 hover:bg-slate-50/50 transition-all flex flex-col items-center justify-center text-center space-y-2.5 cursor-pointer min-h-[220px]"
                >
                  <div className="w-10 h-10 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-400">
                    <Plus className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="text-xs font-bold text-slate-700 block">
                      Distributor Slot #{distributors.length + i + 1} Available
                    </span>
                    <span className="text-xs text-slate-400 block mt-0.5">
                      Click to onboard branch
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB: INCOMING DISTRIBUTOR PURCHASE ORDERS (POS) */}
        {/* ======================================================== */}
        {activeTab === 'DISTRIBUTOR_POS' && (
          <div className="space-y-4 animate-in fade-in">
            {/* Header & Controls Card */}
            <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <ShoppingCart className="w-4 h-4 text-blue-600" />
                    <span>Distributor Purchase Orders (POs)</span>
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">Orders submitted by distributor branches requesting product fulfillment</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="px-2.5 py-1 rounded-xl bg-slate-100 font-mono text-xs font-bold text-slate-700">
                    {filteredDistributorPOs.length === distributorPOs.length
                      ? `${distributorPOs.length} Total POs`
                      : `Showing ${filteredDistributorPOs.length} of ${distributorPOs.length} POs`}
                  </span>
                  {(poDistributorFilter !== 'ALL' || poStatusFilter !== 'ALL' || poSearchQuery.trim() !== '') && (
                    <button
                      type="button"
                      onClick={() => {
                        setPoDistributorFilter('ALL');
                        setPoStatusFilter('ALL');
                        setPoSearchQuery('');
                      }}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Reset Filters</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Distributor Branch Quick Filter Pills */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-bold text-slate-500">
                  <span className="flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-slate-400" />
                    Filter by Distributor Branch
                  </span>
                  {poDistributorFilter !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => setPoDistributorFilter('ALL')}
                      className="text-blue-600 hover:underline capitalize text-xs font-semibold cursor-pointer"
                    >
                      Show All Branches
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-thin">
                  <button
                    type="button"
                    onClick={() => setPoDistributorFilter('ALL')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition shrink-0 cursor-pointer flex items-center gap-1.5 ${
                      poDistributorFilter === 'ALL'
                        ? 'bg-slate-900 text-white shadow-xs'
                        : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700'
                    }`}
                  >
                    <span>All Branches</span>
                    <span className={`px-1.5 py-0.2 rounded-full text-xs font-mono ${
                      poDistributorFilter === 'ALL' ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-800'
                    }`}>
                      {distributorPOs.length}
                    </span>
                  </button>

                  {distributors.map(dist => {
                    const branchPOCount = distributorPOs.filter(p => p.distributorId === dist.id).length;
                    const isSelected = poDistributorFilter === dist.id;

                    return (
                      <button
                        key={dist.id}
                        type="button"
                        onClick={() => setPoDistributorFilter(dist.id)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition shrink-0 cursor-pointer flex items-center gap-1.5 ${
                          isSelected
                            ? 'bg-blue-600 text-white shadow-xs ring-2 ring-blue-600/20'
                            : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700'
                        }`}
                      >
                        <span className="font-mono text-xs opacity-80">{dist.code}</span>
                        <span>{dist.name}</span>
                        <span className={`px-1.5 py-0.2 rounded-full text-xs font-mono ${
                          isSelected ? 'bg-white/25 text-white' : 'bg-slate-200 text-slate-800'
                        }`}>
                          {branchPOCount}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Secondary Filters Bar: Status Dropdown & Search Query */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-1 border-t border-slate-100">
                {/* Search Input */}
                <div className="sm:col-span-7 relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={poSearchQuery}
                    onChange={e => setPoSearchQuery(e.target.value)}
                    placeholder="Search PO #, branch name, notes, or products..."
                    className="w-full pl-9 pr-8 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 placeholder:text-[#94a3b8] focus:outline-none focus:border-blue-500 focus:bg-white transition"
                  />
                  {poSearchQuery && (
                    <button
                      type="button"
                      onClick={() => setPoSearchQuery('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* Status Filter */}
                <div className="sm:col-span-5 flex items-center gap-2">
                  <div className="relative w-full">
                    <Filter className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <select
                      value={poStatusFilter}
                      onChange={e => setPoStatusFilter(e.target.value)}
                      className="w-full pl-8 pr-7 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-none focus:border-blue-500 focus:bg-white transition appearance-none cursor-pointer"
                    >
                      <option value="ALL">All Statuses ({distributorPOs.length})</option>
                      <option value="SUBMITTED">
                        Awaiting Fulfillment ({distributorPOs.filter(p => p.status === 'SUBMITTED').length})
                      </option>
                      <option value="DISPATCHED">
                        Dispatched (In Transit) ({distributorPOs.filter(p => p.status === 'DISPATCHED').length})
                      </option>
                      <option value="RECEIVED">
                        Received by Branch ({distributorPOs.filter(p => p.status === 'RECEIVED').length})
                      </option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            {/* POs Table */}
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-bold text-xs">
                      <th className="py-3 px-4">PO Number</th>
                      <th className="py-3 px-4">Distributor Branch</th>
                      <th className="py-3 px-4">Date</th>
                      <th className="py-3 px-4">Requested Items</th>
                      <th className="py-3 px-4 text-right">PO Total Value</th>
                      <th className="py-3 px-4 text-center">Status</th>
                      <th className="py-3 px-4 text-right">Fulfillment Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-700">
                    {filteredDistributorPOs.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-12 text-center">
                          <div className="max-w-xs mx-auto space-y-2">
                            <ShoppingCart className="w-8 h-8 text-slate-300 mx-auto" />
                            <p className="text-xs font-bold text-slate-600">
                              {distributorPOs.length === 0
                                ? 'No purchase orders received from branches yet.'
                                : 'No purchase orders match your filter criteria.'}
                            </p>
                            {distributorPOs.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setPoDistributorFilter('ALL');
                                  setPoStatusFilter('ALL');
                                  setPoSearchQuery('');
                                }}
                                className="text-xs text-blue-600 hover:underline font-semibold cursor-pointer"
                              >
                                Clear all filters
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      filteredDistributorPOs.map(po => {
                        const totalUnits = po.items.reduce((acc, i) => acc + i.quantity, 0);
                        const isSubmitted = po.status === 'SUBMITTED';
                        const isDispatched = po.status === 'DISPATCHED';
                        const isReceived = po.status === 'RECEIVED';

                        return (
                          <tr key={po.id} className="hover:bg-slate-50/60 transition-colors">
                            <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                              {po.poNumber}
                              {po.notes && <div className="text-xs text-slate-400 truncate max-w-xs">{po.notes}</div>}
                            </td>
                            <td className="py-3.5 px-4">
                              <span className="font-bold text-slate-900">{po.distributor?.name || 'Branch'}</span>
                              <span className="font-mono text-slate-400 ml-1.5 text-xs">({po.distributor?.code})</span>
                              <div className="text-xs text-slate-400">{po.distributor?.city}</div>
                            </td>
                            <td className="py-3.5 px-4 text-slate-500 font-mono">
                              {new Date(po.createdAt).toLocaleDateString()}
                            </td>
                            <td className="py-3.5 px-4">
                              <span className="font-semibold text-slate-900">{totalUnits} units</span> ({po.items.length} SKUs)
                              <div className="text-xs text-slate-400 truncate max-w-sm">
                                {po.items.map(it => `${it.product?.name || 'Item'} (${it.quantity})`).join(', ')}
                              </div>
                            </td>
                            <td className="py-3.5 px-4 text-right font-black text-slate-900 font-mono">
                              {formatMoney(po.totalAmount)}
                            </td>
                            <td className="py-3.5 px-4 text-center">
                              {isReceived ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                  Received by Branch
                                </span>
                              ) : isDispatched ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                                  Dispatched (In Transit)
                                </span>
                              ) : isSubmitted ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-amber-50 text-amber-700 border border-amber-200 animate-pulse">
                                  Awaiting Fulfillment
                                </span>
                              ) : (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-slate-100 text-slate-700">
                                  {po.status}
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 text-right">
                              {isSubmitted ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedPOForDispatch(po);
                                    setPoDispatchNotes(`Fulfilling ${po.poNumber}`);
                                  }}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-sm transition cursor-pointer"
                                >
                                  <Send className="w-3.5 h-3.5" />
                                  <span>Fulfill & Dispatch</span>
                                </button>
                              ) : isDispatched ? (
                                <span className="text-xs text-blue-600 font-medium">In Transit to Branch</span>
                              ) : (
                                <span className="text-xs text-slate-400">Fulfilled</span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* TAB 5: DISTRIBUTOR PERFORMANCE ANALYTICS & LEADERBOARD */}
        {/* ======================================================== */}
        {activeTab === 'PERFORMANCE' && (
          <div className="space-y-6 animate-in fade-in">
            {/* Minimal Sub-View Selector */}
            <div className="flex items-center justify-between bg-white border border-slate-200/90 p-2 rounded-2xl shadow-xs">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setPerformanceSubView('LEADERBOARD')}
                  className={`flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                    performanceSubView === 'LEADERBOARD'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <Trophy className="w-3.5 h-3.5" />
                  <span>Branch Ranking & Comparison</span>
                </button>

                <button
                  type="button"
                  onClick={() => setPerformanceSubView('FLEET_ANALYTICS')}
                  className={`flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                    performanceSubView === 'FLEET_ANALYTICS'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <TrendingUp className="w-3.5 h-3.5" />
                  <span>Territory & Fleet Deep-Dive</span>
                </button>
              </div>

              <div className="hidden sm:flex items-center gap-1.5 text-xs text-slate-500 font-medium px-2">
                <Building2 className="w-3.5 h-3.5 text-slate-400" />
                <span>8-Distributor Multi-Tenant Network</span>
              </div>
            </div>

            {/* View 1: Ultra-Clean Comparative Leaderboard */}
            {performanceSubView === 'LEADERBOARD' && (
              <DistributorComparativeLeaderboard
                onViewDistributorPOs={(distId) => {
                  setPoDistributorFilter(distId);
                  setActiveTab('DISTRIBUTOR_POS');
                }}
                onEditDistributor={(distId) => {
                  const dist = distributors.find(d => d.id === distId);
                  if (dist) handleOpenEditDistributor(dist);
                }}
              />
            )}

            {/* View 2: Territory & Fleet Analytics Deep-Dive */}
            {performanceSubView === 'FLEET_ANALYTICS' && (
              <DistributorPerformance />
            )}
          </div>
        )}
        {/* Head office work: catalog and warehouse, manufacturing, outside suppliers, backups */}
        {activeTab === 'WAREHOUSE' && <Inventory currentUser={user} />}
        {activeTab === 'MANUFACTURING' && <Manufacturing />}
        {activeTab === 'SUPPLIERS' && <Suppliers />}
        {activeTab === 'BACKUP' && <BackupPanel onChanged={() => loadData()} />}
        {activeTab === 'ACTIVITY' && (
          <Suspense fallback={<div className="text-sm text-slate-500">Loading…</div>}>
            <ActivityLog branches={distributors.map(d => ({ id: d.id, name: d.name }))} />
          </Suspense>
        )}
        {activeTab === 'MONTHS' && (
          <Suspense fallback={<div className="text-sm text-slate-500">Loading…</div>}>
            <MonthClosePanel />
          </Suspense>
        )}
        {activeTab === 'SECURITY' && (
          <Suspense fallback={<div className="text-sm text-slate-500">Loading…</div>}>
            <LoginsSecurityPanel canEditPolicy />
          </Suspense>
        )}
        {showAccountSecurity && (
          <Suspense fallback={null}>
            <AccountSecurityModal onClose={() => setShowAccountSecurity(false)} />
          </Suspense>
        )}
      </main>

      {/* 4. DISPATCH STOCK MODAL */}
      {showDispatchModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-lg shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center">
                  <Send className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Dispatch Stock to Distributor</h3>
                  <p className="text-xs text-slate-500">Adds stock directly to the {BRAND.name} central warehouse</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowDispatchModal(false)}
                className="w-8 h-8 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center text-xs font-bold hover:bg-slate-300 cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleDispatchSubmit} className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Supplier Bill / Invoice #</label>
                  <input
                    type="text"
                    value={dispatchInvoiceNumber}
                    onChange={e => setDispatchInvoiceNumber(e.target.value)}
                    required
                    placeholder="e.g. INV-9821"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs font-mono font-bold focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Distributor Agency</label>
                  <input
                    type="text"
                    value={`${BRAND.name} Central Warehouse`}
                    disabled
                    className="w-full px-3 py-2 rounded-xl bg-slate-100 border border-slate-200 text-xs font-semibold text-slate-600"
                  />
                </div>
              </div>

              {/* Items List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-800">Shipment Items</span>
                  <button
                    type="button"
                    onClick={handleAddDispatchLine}
                    className="text-xs font-bold text-blue-600 hover:underline"
                  >
                    + Add Product Line
                  </button>
                </div>

                {dispatchItems.map((item, idx) => (
                  <div key={idx} className="p-3 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-12 gap-2 items-center text-xs">
                    <div className="col-span-6">
                      <label className="text-xs text-slate-500 block">Product</label>
                      <select
                        value={item.productId}
                        onChange={e => {
                          const pId = e.target.value;
                          const selectedP = data?.products.find(p => p.id === pId);
                          setDispatchItems(prev => prev.map((it, i) => i === idx ? {
                            ...it,
                            productId: pId,
                            costPrice: selectedP?.costPrice || it.costPrice
                          } : it));
                        }}
                        className="w-full bg-white border border-slate-200 rounded-lg p-1.5 text-xs font-semibold"
                      >
                        {data?.products.map(p => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="col-span-3">
                      <label className="text-xs text-slate-500 block">Quantity</label>
                      <input
                        type="number"
                        min="1"
                        value={item.quantity}
                        onChange={e => {
                          const val = Number(e.target.value) || 0;
                          setDispatchItems(prev => prev.map((it, i) => i === idx ? { ...it, quantity: val } : it));
                        }}
                        className="w-full bg-white border border-slate-200 rounded-lg p-1.5 text-xs font-bold font-mono"
                      />
                    </div>

                    <div className="col-span-2">
                      <label className="text-xs text-slate-500 block">Cost</label>
                      <input
                        type="number"
                        min="0"
                        value={item.costPrice}
                        onChange={e => {
                          const val = Number(e.target.value) || 0;
                          setDispatchItems(prev => prev.map((it, i) => i === idx ? { ...it, costPrice: val } : it));
                        }}
                        className="w-full bg-white border border-slate-200 rounded-lg p-1.5 text-xs font-bold font-mono"
                      />
                    </div>

                    <div className="col-span-1 text-center pt-3">
                      {dispatchItems.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveDispatchLine(idx)}
                          className="text-rose-500 hover:text-rose-700 font-bold"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600 block mb-1">Dispatch Notes / Shipping Info</label>
                <textarea
                  value={dispatchNotes}
                  onChange={e => setDispatchNotes(e.target.value)}
                  rows={2}
                  placeholder="e.g. Sent via Lorry #42. Driver handed over to warehouse."
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:outline-none"
                />
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={submittingDispatch}
                  className="w-full py-3 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-sm shadow-md transition disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                >
                  {submittingDispatch ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Dispatching Stock to Distributor...</span>
                    </>
                  ) : (
                    <span>Confirm Dispatch & Stock In</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. ADD NEW PRODUCT TO BRAND MODAL */}
      {showAddProductModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center">
                  <Package className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Add Product to Brand</h3>
                  <p className="text-xs text-slate-500">{data?.supplier?.name || 'Supplier Master Catalog'}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddProductModal(false)}
                className="w-8 h-8 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center text-xs font-bold hover:bg-slate-300 cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateProductSubmit} className="p-5 space-y-3.5 overflow-y-auto text-xs">
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">SKU / Code *</label>
                  <input
                    type="text"
                    required
                    value={newProdSku}
                    onChange={e => setNewProdSku(e.target.value.toUpperCase())}
                    placeholder="e.g. BEV-010"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-mono font-bold focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Barcode (EAN-13)</label>
                  <input
                    type="text"
                    value={newProdBarcode}
                    onChange={e => setNewProdBarcode(e.target.value)}
                    placeholder="e.g. 4792019901"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-mono focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600 block mb-1">Product Name *</label>
                <input
                  type="text"
                  required
                  value={newProdName}
                  onChange={e => setNewProdName(e.target.value)}
                  placeholder="e.g. Ceylon Earl Grey Tea 500g"
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-semibold focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Category</label>
                  <input
                    type="text"
                    value={newProdCategory}
                    onChange={e => setNewProdCategory(e.target.value)}
                    placeholder="e.g. Tea / Beverages"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Unit Type</label>
                  <select
                    value={newProdUnit}
                    onChange={e => setNewProdUnit(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  >
                    <option value="Case">Case</option>
                    <option value="Box">Box</option>
                    <option value="Pack">Pack</option>
                    <option value="Bottle">Bottle</option>
                    <option value="Unit">Unit / Piece</option>
                    <option value="Kg">Kg</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Wholesale Supply Cost (Rs.)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={newProdWholesale}
                    onChange={e => setNewProdWholesale(e.target.value)}
                    placeholder="Price charged to agency"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-mono font-bold focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Retail Selling Price (Rs.) *</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    required
                    value={newProdRetail}
                    onChange={e => setNewProdRetail(e.target.value)}
                    placeholder="Price charged to shops"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-mono font-bold text-blue-700 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600 block mb-1">Low Stock Warning Alert Threshold</label>
                <input
                  type="number"
                  min="1"
                  value={newProdMinStock}
                  onChange={e => setNewProdMinStock(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 font-mono focus:outline-none"
                />
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={submittingProduct}
                  className="w-full py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-sm shadow-md transition disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                >
                  {submittingProduct ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Saving Product to Brand...</span>
                    </>
                  ) : (
                    <span>Add SKU to Brand Catalog</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* 5. ADD DISTRIBUTOR BRANCH MODAL (MAX 8 ENFORCED) */}
      {showAddDistributorModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-lg shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center">
                  <Building2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Onboard Distributor Branch</h3>
                  <p className="text-xs text-slate-500 font-medium">
                    Branch {distributors.length + 1} of 8 Authorized Slots
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddDistributorModal(false)}
                className="w-8 h-8 rounded-full bg-slate-200/60 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateDistributorSubmit} className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Branch Name <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={newDistForm.name}
                    onChange={e => setNewDistForm(prev => ({ ...prev, name: e.target.value }))}
                    placeholder="e.g. Kandy Central Distribution"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 font-medium"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Branch Manager / Contact
                  </label>
                  <input
                    type="text"
                    value={newDistForm.contactPerson}
                    onChange={e => setNewDistForm(prev => ({ ...prev, contactPerson: e.target.value }))}
                    placeholder="e.g. Sunimal Weerasinghe"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Contact Phone <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="tel"
                    required
                    value={newDistForm.phone}
                    onChange={e => setNewDistForm(prev => ({ ...prev, phone: e.target.value }))}
                    placeholder="+94 77 123 4567"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none font-mono"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">City / Region</label>
                  <input
                    type="text"
                    value={newDistForm.city}
                    onChange={e => setNewDistForm(prev => ({ ...prev, city: e.target.value }))}
                    placeholder="e.g. Kandy"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">Email</label>
                  <input
                    type="email"
                    value={newDistForm.email}
                    onChange={e => setNewDistForm(prev => ({ ...prev, email: e.target.value }))}
                    placeholder="kandy@distributor.lk"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  />
                </div>

                <div className="col-span-2">
                  <label className="text-xs font-bold text-slate-700 block mb-1">Warehouse Address</label>
                  <input
                    type="text"
                    value={newDistForm.address}
                    onChange={e => setNewDistForm(prev => ({ ...prev, address: e.target.value }))}
                    placeholder="e.g. 45, Temple Road, Kandy"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                  />
                </div>
              </div>

              {/* Dedicated Branch Admin Login Setup */}
              <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-200 space-y-3">
                <span className="text-xs font-bold text-slate-800 block">
                  Branch Portal Login Credentials
                </span>
                <p className="text-xs text-slate-500">
                  This user will log in via the single portal URL to manage this branch's inventory and purchase orders.
                </p>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-slate-600 block mb-1">Username</label>
                    <input
                      type="text"
                      value={newDistForm.adminUsername}
                      onChange={e => setNewDistForm(prev => ({ ...prev, adminUsername: e.target.value }))}
                      placeholder="e.g. dist_kandy"
                      className="w-full px-3 py-1.5 rounded-lg bg-white border border-slate-200 font-mono text-xs focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-slate-600 block mb-1">Password</label>
                    <input
                      type="password"
                      value={newDistForm.adminPassword}
                      onChange={e => setNewDistForm(prev => ({ ...prev, adminPassword: e.target.value }))}
                      placeholder="••••••••"
                      className="w-full px-3 py-1.5 rounded-lg bg-white border border-slate-200 font-mono text-xs focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={submittingDistributor}
                  className="w-full py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                >
                  {submittingDistributor ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Provisioning Branch...</span>
                    </>
                  ) : (
                    <span>Create & Activate Distributor Branch</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5.1 EDIT DISTRIBUTOR BRANCH MODAL (ULTRA NEAT & CLEAN) */}
      {editingDistributor && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-md shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[90vh] animate-in fade-in zoom-in-95 duration-150">
            {/* Header */}
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-slate-900 text-white flex items-center justify-center font-mono font-black text-xs shadow-xs">
                  {editingDistributor.code}
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Edit Branch Profile</h3>
                  <p className="text-xs text-slate-500 font-medium">
                    Update contact, location, and branch status
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingDistributor(null)}
                className="w-8 h-8 rounded-full bg-slate-200/60 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Form */}
            <form onSubmit={handleUpdateDistributorSubmit} className="p-5 overflow-y-auto space-y-3.5 text-xs">
              <div>
                <label className="text-xs font-bold text-slate-700 block mb-1">
                  Branch Name <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={editDistForm.name}
                  onChange={e => setEditDistForm(prev => ({ ...prev, name: e.target.value }))}
                  placeholder="e.g. Colombo Central Distribution"
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 font-medium text-slate-900 transition"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Branch Manager / Contact
                  </label>
                  <input
                    type="text"
                    value={editDistForm.contactPerson}
                    onChange={e => setEditDistForm(prev => ({ ...prev, contactPerson: e.target.value }))}
                    placeholder="e.g. Sunil Weerasinghe"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 text-slate-900 transition"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Contact Phone <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="tel"
                    required
                    value={editDistForm.phone}
                    onChange={e => setEditDistForm(prev => ({ ...prev, phone: e.target.value }))}
                    placeholder="+94 77 555 1234"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 font-mono text-slate-900 transition"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    City / Region
                  </label>
                  <input
                    type="text"
                    value={editDistForm.city}
                    onChange={e => setEditDistForm(prev => ({ ...prev, city: e.target.value }))}
                    placeholder="e.g. Colombo"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 text-slate-900 transition"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Email
                  </label>
                  <input
                    type="email"
                    value={editDistForm.email}
                    onChange={e => setEditDistForm(prev => ({ ...prev, email: e.target.value }))}
                    placeholder="colombo@distributor.lk"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 text-slate-900 transition"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-700 block mb-1">
                  Warehouse Address
                </label>
                <input
                  type="text"
                  value={editDistForm.address}
                  onChange={e => setEditDistForm(prev => ({ ...prev, address: e.target.value }))}
                  placeholder="e.g. 88, High Level Road, Nugegoda"
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 text-slate-900 transition"
                />
              </div>

              {/* Branch Portal Login Credentials */}
              <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-2.5">
                <div className="flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-slate-500" />
                  <span className="text-xs font-bold text-slate-800">
                    Branch Portal Credentials
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-xs font-semibold text-slate-600 block mb-1">
                      Username
                    </label>
                    <input
                      type="text"
                      value={editDistForm.adminUsername}
                      onChange={e => setEditDistForm(prev => ({ ...prev, adminUsername: e.target.value }))}
                      placeholder="e.g. distributor1"
                      className="w-full px-3 py-1.5 rounded-xl bg-white border border-slate-200 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 transition"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-slate-600 block mb-1">
                      Password
                    </label>
                    <div className="relative">
                      <input
                        type={showEditPassword ? 'text' : 'password'}
                        value={editDistForm.adminPassword}
                        onChange={e => setEditDistForm(prev => ({ ...prev, adminPassword: e.target.value }))}
                        placeholder="Leave blank to keep current"
                        className="w-full pl-3 pr-8 py-1.5 rounded-xl bg-white border border-slate-200 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 transition"
                      />
                      <button
                        type="button"
                        onClick={() => setShowEditPassword(prev => !prev)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer p-0.5 transition"
                        title={showEditPassword ? 'Hide password' : 'Show password'}
                      >
                        {showEditPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Status Switch */}
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-200/80 flex items-center justify-between">
                <div>
                  <span className="text-xs font-bold text-slate-800 block">Branch Operating Status</span>
                  <span className="text-xs text-slate-500 block">Enable or pause branch operations</span>
                </div>
                <label className="relative inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editDistForm.isActive}
                    onChange={e => setEditDistForm(prev => ({ ...prev, isActive: e.target.checked }))}
                    className="sr-only peer"
                  />
                  <div className="w-10 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                </label>
              </div>

              {/* Actions */}
              <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingDistributor(null)}
                  className="px-4 py-2 rounded-xl text-slate-600 hover:bg-slate-100 font-bold transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingEditDistributor}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold transition shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {submittingEditDistributor ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>Save Changes</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 6. DISPATCH PO MODAL */}
      {selectedPOForDispatch && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-lg shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center">
                  <Send className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Fulfill & Dispatch Stock</h3>
                  <p className="text-xs text-slate-500 font-mono">
                    {selectedPOForDispatch.poNumber} • {selectedPOForDispatch.distributor?.name}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPOForDispatch(null)}
                className="w-8 h-8 rounded-full bg-slate-200/60 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs overflow-y-auto">
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <p className="text-slate-600">
                  Confirming this dispatch will deduct quantities from Central Warehouse stock, mark the PO as <span className="font-bold text-slate-900">DISPATCHED</span>, and generate an in-transit delivery note for <span className="font-bold text-slate-900">{selectedPOForDispatch.distributor?.name}</span>.
                </p>
              </div>

              <div>
                <h4 className="font-bold text-slate-700 text-xs mb-2">
                  Items to Dispatch
                </h4>
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Product</th>
                        <th className="py-2 px-3 text-right">Quantity</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {selectedPOForDispatch.items.map(it => (
                        <tr key={it.id}>
                          <td className="py-2 px-3">
                            <span className="font-semibold text-slate-900">{it.product?.name || 'Product'}</span>
                            <span className="font-mono text-slate-400 ml-2 text-xs">({it.product?.sku})</span>
                          </td>
                          <td className="py-2 px-3 text-right font-bold font-mono text-slate-900">
                            {it.quantity} units
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-700 block mb-1">
                  Dispatch Cargo Notes / Tracking Slip
                </label>
                <textarea
                  rows={2}
                  value={poDispatchNotes}
                  onChange={e => setPoDispatchNotes(e.target.value)}
                  placeholder="e.g. Dispatched via Logistics Truck WP-LH-4412..."
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 focus:outline-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedPOForDispatch(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 text-slate-600 font-medium hover:bg-slate-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleDispatchPOSubmit}
                  disabled={submittingPODispatch}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold shadow-md transition disabled:opacity-50 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{submittingPODispatch ? 'Dispatching...' : 'Confirm & Dispatch Shipment'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* 7. ITEMIZED BRANCH STOCK BREAKDOWN POPUP */}
      {selectedStockDistributor && (
        <BranchStockBreakdownModal
          distributor={selectedStockDistributor}
          onClose={() => setSelectedStockDistributor(null)}
        />
      )}

      <Suspense fallback={null}>
        <ChatAssistant headOffice />
      </Suspense>
    </div>
  );
};

