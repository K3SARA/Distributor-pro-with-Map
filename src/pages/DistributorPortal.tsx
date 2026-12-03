import React, { useState, useEffect, useMemo } from 'react';
import {
  Package,
  ShoppingCart,
  Truck,
  Send,
  Plus,
  Search,
  RefreshCw,
  LogOut,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Building2,
  Users,
  Layers,
  DollarSign,
  ChevronRight,
  X,
  ArrowDownLeft,
  FileText
} from 'lucide-react';
import {
  DistributorService,
  ProductService,
  UserService
} from '../services/api';
import {
  User,
  DistributorInventoryItem,
  DistributorInventorySummary,
  DistributorPO,
  StockDispatch,
  Product
} from '../types';
import { useCurrency } from '../context/CurrencyContext';

interface DistributorPortalProps {
  user: User;
  onLogout: () => void;
}

export const DistributorPortal: React.FC<DistributorPortalProps> = ({ user, onLogout }) => {
  const { formatMoney } = useCurrency();
  const distributorId = user.distributorId || '';

  // Tab State
  const [activeTab, setActiveTab] = useState<'INVENTORY' | 'POS' | 'SHIPMENTS' | 'TEAM'>('INVENTORY');

  // Data States
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [inventoryItems, setInventoryItems] = useState<DistributorInventoryItem[]>([]);
  const [inventorySummary, setInventorySummary] = useState<DistributorInventorySummary>({
    totalSkus: 0,
    totalUnits: 0,
    totalValuation: 0,
    lowStockCount: 0
  });
  const [purchaseOrders, setPurchaseOrders] = useState<DistributorPO[]>([]);
  const [dispatches, setDispatches] = useState<StockDispatch[]>([]);
  const [teamMembers, setTeamMembers] = useState<User[]>([]);
  const [allProducts, setAllProducts] = useState<Product[]>([]);

  // Filters & Search
  const [searchQuery, setSearchQuery] = useState<string>('');

  // PO Creation Modal
  const [showPOModal, setShowPOModal] = useState<boolean>(false);
  const [poNotes, setPoNotes] = useState<string>('');
  const [poItems, setPoItems] = useState<Array<{ productId: string; quantity: number; unitPrice: number }>>([]);
  const [submittingPO, setSubmittingPO] = useState<boolean>(false);
  const [poProductSearch, setPoProductSearch] = useState<string>('');

  // Stock In Confirmation Modal
  const [selectedDispatch, setSelectedDispatch] = useState<StockDispatch | null>(null);
  const [receivingDispatch, setReceivingDispatch] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  const showToast = (text: string, type: 'success' | 'error' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 4000);
  };

  const loadData = async (isRefresh = false) => {
    if (!distributorId) return;
    try {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);

      const [invRes, poRes, dspRes, usersRes, prodRes] = await Promise.all([
        DistributorService.getInventory(distributorId),
        DistributorService.listPOs({ distributorId }),
        DistributorService.listDispatches({ distributorId }),
        UserService.getAll({ distributorId }),
        ProductService.getAll()
      ]);

      setInventoryItems(invRes.items || []);
      setInventorySummary(invRes.summary || { totalSkus: 0, totalUnits: 0, totalValuation: 0, lowStockCount: 0 });
      setPurchaseOrders(poRes || []);
      setDispatches(dspRes || []);
      setTeamMembers(usersRes || []);
      setAllProducts(prodRes || []);
    } catch (err: any) {
      console.error('[DistributorPortal] Load error:', err);
      showToast('Failed to load branch data: ' + (err.response?.data?.error || err.message), 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [distributorId]);

  // Handle PO Item Quantity Change
  const updatePOItemQuantity = (productId: string, quantity: number, unitPrice: number) => {
    if (quantity <= 0) {
      setPoItems(prev => prev.filter(it => it.productId !== productId));
    } else {
      setPoItems(prev => {
        const existing = prev.find(it => it.productId === productId);
        if (existing) {
          return prev.map(it => it.productId === productId ? { ...it, quantity } : it);
        } else {
          return [...prev, { productId, quantity, unitPrice }];
        }
      });
    }
  };

  // Submit PO to Supplier
  const handleCreatePO = async () => {
    if (poItems.length === 0) {
      showToast('Please add at least one product to the purchase order', 'error');
      return;
    }
    try {
      setSubmittingPO(true);
      const newPO = await DistributorService.createPO({
        distributorId,
        notes: poNotes,
        items: poItems
      });

      showToast(`Purchase order ${newPO.poNumber} sent to Supplier!`, 'success');
      setShowPOModal(false);
      setPoItems([]);
      setPoNotes('');
      await loadData(true);
    } catch (err: any) {
      showToast('Error creating PO: ' + (err.response?.data?.error || err.message), 'error');
    } finally {
      setSubmittingPO(false);
    }
  };

  // Confirm Receipt and Stock-In
  const handleReceiveStock = async (dispatchId: string) => {
    try {
      setReceivingDispatch(true);
      const res = await DistributorService.receiveStock(dispatchId);
      showToast(res.message || 'Stock successfully credited to your branch inventory!', 'success');
      setSelectedDispatch(null);
      await loadData(true);
    } catch (err: any) {
      showToast('Error receiving stock: ' + (err.response?.data?.error || err.message), 'error');
    } finally {
      setReceivingDispatch(false);
    }
  };

  // Filtered inventory list
  const filteredInventory = useMemo(() => {
    if (!searchQuery) return inventoryItems;
    const q = searchQuery.toLowerCase();
    return inventoryItems.filter(
      item => item.name.toLowerCase().includes(q) || item.sku.toLowerCase().includes(q) || item.category.toLowerCase().includes(q)
    );
  }, [inventoryItems, searchQuery]);

  // In-transit pending dispatches count
  const pendingDispatchesCount = dispatches.filter(d => d.status === 'PENDING').length;
  const pendingPOCount = purchaseOrders.filter(po => po.status === 'SUBMITTED').length;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] flex flex-col font-sans selection:bg-slate-200">
      {/* Toast Notification */}
      {toastMessage && (
        <div
          className={`fixed top-4 right-4 z-50 flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-lg border backdrop-blur-md transition-all text-sm font-medium ${
            toastMessage.type === 'success'
              ? 'bg-emerald-50/95 border-emerald-200 text-emerald-900'
              : 'bg-rose-50/95 border-rose-200 text-rose-900'
          }`}
        >
          {toastMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* Top Header */}
      <header className="sticky top-0 z-40 bg-white/80 backdrop-blur-md border-b border-slate-200/80 px-6 py-3.5 flex items-center justify-between">
        <div className="flex items-center gap-3.5">
          <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold text-sm shadow-sm tracking-tight">
            {user.distributor?.code || 'DIST'}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-slate-900">
                {user.distributor?.name || 'Distributor Branch Console'}
              </h1>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/60">
                Branch Active
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {user.distributor?.city || 'Local'} • Managed by {user.fullName}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={() => loadData(true)}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition-all disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Sync</span>
          </button>

          <button
            onClick={onLogout}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-100 bg-rose-50/50 text-xs font-medium text-rose-700 hover:bg-rose-100/80 transition-all"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Metrics Row */}
      <section className="px-6 pt-6 pb-2 max-w-7xl mx-auto w-full">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm">
            <div className="flex items-center justify-between text-slate-500 mb-1.5">
              <span className="text-xs font-medium uppercase tracking-wider">Branch Stock</span>
              <Package className="w-4 h-4 text-slate-400" />
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold text-slate-900 tracking-tight">
                {inventorySummary.totalUnits.toLocaleString()}
              </span>
              <span className="text-xs text-slate-500">units</span>
            </div>
            <p className="text-[11px] text-slate-500 mt-1">Across {inventorySummary.totalSkus} active SKUs</p>
          </div>

          <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm">
            <div className="flex items-center justify-between text-slate-500 mb-1.5">
              <span className="text-xs font-medium uppercase tracking-wider">Stock Value</span>
              <DollarSign className="w-4 h-4 text-slate-400" />
            </div>
            <div className="text-2xl font-bold text-slate-900 tracking-tight">
              {formatMoney(inventorySummary.totalValuation)}
            </div>
            <p className="text-[11px] text-slate-500 mt-1">Cost valuation in branch warehouse</p>
          </div>

          <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm">
            <div className="flex items-center justify-between text-slate-500 mb-1.5">
              <span className="text-xs font-medium uppercase tracking-wider">Incoming Shipments</span>
              <Truck className="w-4 h-4 text-blue-500" />
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold text-slate-900 tracking-tight">
                {pendingDispatchesCount}
              </span>
              <span className="text-xs text-blue-600 font-medium">In Transit</span>
            </div>
            <p className="text-[11px] text-slate-500 mt-1">
              {pendingDispatchesCount > 0 ? 'Ready for confirmation & stock-in' : 'No dispatches pending'}
            </p>
          </div>

          <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm">
            <div className="flex items-center justify-between text-slate-500 mb-1.5">
              <span className="text-xs font-medium uppercase tracking-wider">Purchase Orders</span>
              <ShoppingCart className="w-4 h-4 text-amber-500" />
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold text-slate-900 tracking-tight">
                {pendingPOCount}
              </span>
              <span className="text-xs text-amber-600 font-medium">Pending Review</span>
            </div>
            <p className="text-[11px] text-slate-500 mt-1">
              {purchaseOrders.length} total orders with Supplier
            </p>
          </div>
        </div>
      </section>

      {/* Main Tab Navigation & Actions */}
      <main className="px-6 py-4 max-w-7xl mx-auto w-full flex-1 flex flex-col">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 border-b border-slate-200 pb-3 mb-5">
          <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl w-fit">
            <button
              onClick={() => setActiveTab('INVENTORY')}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                activeTab === 'INVENTORY'
                  ? 'bg-white text-slate-900 shadow-sm font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Package className="w-3.5 h-3.5" />
              <span>Branch Inventory</span>
              <span className="ml-1 px-1.5 py-0.2 rounded-full text-[10px] bg-slate-200/70 text-slate-700">
                {inventoryItems.length}
              </span>
            </button>

            <button
              onClick={() => setActiveTab('POS')}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                activeTab === 'POS'
                  ? 'bg-white text-slate-900 shadow-sm font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ShoppingCart className="w-3.5 h-3.5" />
              <span>Purchase Orders</span>
              {pendingPOCount > 0 && (
                <span className="ml-1 px-1.5 py-0.2 rounded-full text-[10px] bg-amber-100 text-amber-800 font-bold">
                  {pendingPOCount}
                </span>
              )}
            </button>

            <button
              onClick={() => setActiveTab('SHIPMENTS')}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                activeTab === 'SHIPMENTS'
                  ? 'bg-white text-slate-900 shadow-sm font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Truck className="w-3.5 h-3.5" />
              <span>Inbound Dispatches</span>
              {pendingDispatchesCount > 0 && (
                <span className="ml-1 px-1.5 py-0.2 rounded-full text-[10px] bg-blue-100 text-blue-800 font-bold">
                  {pendingDispatchesCount}
                </span>
              )}
            </button>

            <button
              onClick={() => setActiveTab('TEAM')}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                activeTab === 'TEAM'
                  ? 'bg-white text-slate-900 shadow-sm font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Sales Reps</span>
              <span className="ml-1 px-1.5 py-0.2 rounded-full text-[10px] bg-slate-200/70 text-slate-700">
                {teamMembers.length}
              </span>
            </button>
          </div>

          {/* Action button */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setPoItems([]);
                setPoNotes('');
                setShowPOModal(true);
              }}
              className="flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold shadow hover:bg-slate-800 transition-all tracking-tight"
            >
              <Plus className="w-4 h-4" />
              <span>Send PO to Supplier</span>
            </button>
          </div>
        </div>

        {/* Tab 1: Branch Inventory */}
        {activeTab === 'INVENTORY' && (
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden flex flex-col flex-1">
            <div className="p-4 border-b border-slate-100 flex items-center justify-between gap-4">
              <div className="relative flex-1 max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Search products by SKU or name..."
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-4 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400"
                />
              </div>

              {inventorySummary.lowStockCount > 0 && (
                <div className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-50 border border-amber-200/60 text-amber-800 text-xs">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                  <span>{inventorySummary.lowStockCount} items low on branch stock</span>
                </div>
              )}
            </div>

            <div className="overflow-x-auto flex-1">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-semibold tracking-wider uppercase text-[11px]">
                    <th className="py-3 px-4">Product / SKU</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4 text-right">Branch Stock</th>
                    <th className="py-3 px-4 text-right">Cost Price</th>
                    <th className="py-3 px-4 text-right">Selling Price</th>
                    <th className="py-3 px-4 text-right">Total Value</th>
                    <th className="py-3 px-4 text-center">Stock Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {filteredInventory.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-slate-400">
                        {loading ? 'Loading branch stock...' : 'No products found matching your search.'}
                      </td>
                    </tr>
                  ) : (
                    filteredInventory.map(item => (
                      <tr key={item.id} className="hover:bg-slate-50/60 transition-colors">
                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900">{item.name}</div>
                          <div className="text-[11px] text-slate-400 font-mono">{item.sku}</div>
                        </td>
                        <td className="py-3 px-4 text-slate-500">{item.category}</td>
                        <td className="py-3 px-4 text-right font-bold text-slate-900">
                          {item.stockQuantity} <span className="font-normal text-slate-400 text-[10px]">{item.unit}</span>
                        </td>
                        <td className="py-3 px-4 text-right text-slate-500 font-mono">
                          {formatMoney(item.costPrice)}
                        </td>
                        <td className="py-3 px-4 text-right font-medium text-slate-900 font-mono">
                          {formatMoney(item.unitPrice)}
                        </td>
                        <td className="py-3 px-4 text-right font-bold text-slate-900 font-mono">
                          {formatMoney(item.stockQuantity * item.costPrice)}
                        </td>
                        <td className="py-3 px-4 text-center">
                          {item.stockQuantity <= 0 ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                              Out of Stock
                            </span>
                          ) : item.isLowStock ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                              Low Stock
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                              Healthy
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 2: Purchase Orders */}
        {activeTab === 'POS' && (
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden flex flex-col flex-1">
            <div className="p-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Purchase Orders to Supplier</h3>
                <p className="text-xs text-slate-500">Track and request stock directly from the principal warehouse</p>
              </div>
            </div>

            <div className="overflow-x-auto flex-1">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-semibold tracking-wider uppercase text-[11px]">
                    <th className="py-3 px-4">PO Number</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Items Summary</th>
                    <th className="py-3 px-4 text-right">Total Cost</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4">Fulfillment Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {purchaseOrders.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-slate-400">
                        No purchase orders sent yet. Click "Send PO to Supplier" to replenish inventory.
                      </td>
                    </tr>
                  ) : (
                    purchaseOrders.map(po => {
                      const totalUnits = po.items.reduce((acc, i) => acc + i.quantity, 0);
                      const isDispatched = po.status === 'DISPATCHED';
                      const isReceived = po.status === 'RECEIVED';
                      const isSubmitted = po.status === 'SUBMITTED';

                      return (
                        <tr key={po.id} className="hover:bg-slate-50/60 transition-colors">
                          <td className="py-3.5 px-4">
                            <span className="font-mono font-bold text-slate-900">{po.poNumber}</span>
                            {po.notes && <div className="text-[11px] text-slate-400 truncate max-w-xs">{po.notes}</div>}
                          </td>
                          <td className="py-3.5 px-4 text-slate-500 font-mono">
                            {new Date(po.createdAt).toLocaleDateString()}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="font-medium text-slate-800">{po.items.length} SKUs</span>
                            <span className="text-slate-400 text-[11px]"> ({totalUnits} total units)</span>
                            <div className="text-[11px] text-slate-400 truncate max-w-sm">
                              {po.items.map(i => `${i.product?.name || 'Item'} (${i.quantity})`).join(', ')}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 text-right font-bold text-slate-900 font-mono">
                            {formatMoney(po.totalAmount)}
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            {isReceived ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                Stock In Complete
                              </span>
                            ) : isDispatched ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 animate-pulse">
                                Dispatched (In Transit)
                              </span>
                            ) : isSubmitted ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                                Awaiting Supplier
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700">
                                {po.status}
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            {po.dispatches && po.dispatches.length > 0 ? (
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-[11px] text-slate-600">
                                  {po.dispatches[0].dispatchNumber}
                                </span>
                                {po.dispatches[0].status === 'PENDING' && (
                                  <button
                                    onClick={() => setSelectedDispatch(po.dispatches![0])}
                                    className="px-2 py-1 rounded bg-slate-900 text-white text-[11px] font-medium hover:bg-slate-800 transition-all shadow-sm"
                                  >
                                    Confirm Receipt
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span className="text-[11px] text-slate-400 italic">No dispatch issued yet</span>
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
        )}

        {/* Tab 3: Inbound Dispatches */}
        {activeTab === 'SHIPMENTS' && (
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden flex flex-col flex-1">
            <div className="p-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Inbound Stock Shipments</h3>
                <p className="text-xs text-slate-500">Receive goods dispatched from Supplier directly into your inventory</p>
              </div>
            </div>

            <div className="overflow-x-auto flex-1">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-semibold tracking-wider uppercase text-[11px]">
                    <th className="py-3 px-4">Dispatch Number</th>
                    <th className="py-3 px-4">Dispatched Date</th>
                    <th className="py-3 px-4">Linked PO</th>
                    <th className="py-3 px-4">Products Dispatched</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {dispatches.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-slate-400">
                        No dispatches found for this branch.
                      </td>
                    </tr>
                  ) : (
                    dispatches.map(dsp => {
                      const totalQty = dsp.items.reduce((acc, i) => acc + i.quantity, 0);
                      const isReceived = dsp.status === 'RECEIVED';

                      return (
                        <tr key={dsp.id} className="hover:bg-slate-50/60 transition-colors">
                          <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                            {dsp.dispatchNumber}
                          </td>
                          <td className="py-3.5 px-4 text-slate-500 font-mono">
                            {new Date(dsp.dispatchedAt).toLocaleDateString()}
                          </td>
                          <td className="py-3.5 px-4 font-mono text-slate-700">
                            {dsp.po?.poNumber || 'Direct Allocation'}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="font-semibold text-slate-900">{totalQty} units</span> across {dsp.items.length} SKUs
                            <div className="text-[11px] text-slate-400 truncate max-w-sm">
                              {dsp.items.map(i => `${i.product?.name || 'Item'} (${i.quantity})`).join(', ')}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            {isReceived ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                                Received
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 animate-pulse">
                                <Truck className="w-3 h-3 text-blue-600" />
                                In Transit
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            {isReceived ? (
                              <span className="text-[11px] text-slate-400">
                                Credited on {dsp.receivedAt ? new Date(dsp.receivedAt).toLocaleDateString() : ''}
                              </span>
                            ) : (
                              <button
                                onClick={() => setSelectedDispatch(dsp)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-medium text-xs hover:bg-emerald-700 shadow-sm transition-all"
                              >
                                <ArrowDownLeft className="w-3.5 h-3.5" />
                                <span>Confirm & Stock In</span>
                              </button>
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
        )}

        {/* Tab 4: Branch Sales Reps */}
        {activeTab === 'TEAM' && (
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden flex flex-col flex-1">
            <div className="p-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Branch Route Sales Reps</h3>
                <p className="text-xs text-slate-500">Sales representatives executing field billing against your branch stock</p>
              </div>
            </div>

            <div className="overflow-x-auto flex-1">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-semibold tracking-wider uppercase text-[11px]">
                    <th className="py-3 px-4">Representative</th>
                    <th className="py-3 px-4">Username</th>
                    <th className="py-3 px-4">Phone</th>
                    <th className="py-3 px-4">Assigned Vehicle</th>
                    <th className="py-3 px-4 text-right">Month Sales</th>
                    <th className="py-3 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {teamMembers.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-slate-400">
                        No sales reps assigned to this branch yet.
                      </td>
                    </tr>
                  ) : (
                    teamMembers.map(rep => (
                      <tr key={rep.id} className="hover:bg-slate-50/60 transition-colors">
                        <td className="py-3.5 px-4 font-semibold text-slate-900">
                          {rep.fullName}
                        </td>
                        <td className="py-3.5 px-4 font-mono text-slate-500">
                          @{rep.username}
                        </td>
                        <td className="py-3.5 px-4 text-slate-600">
                          {rep.phone || '—'}
                        </td>
                        <td className="py-3.5 px-4 font-medium text-slate-800">
                          {rep.lorry?.vehicleNumber ? (
                            <span className="font-mono bg-slate-100 px-2 py-0.5 rounded text-slate-700">
                              {rep.lorry.vehicleNumber}
                            </span>
                          ) : (
                            <span className="text-slate-400 italic">No lorry assigned</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-bold text-slate-900 font-mono">
                          {formatMoney(rep.actualSalesThisMonth || 0)}
                        </td>
                        <td className="py-3.5 px-4 text-center">
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Active
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* MODAL 1: Create Purchase Order to Supplier */}
      {showPOModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4 animate-in fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl flex flex-col max-h-[90vh] overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-slate-900 text-white rounded-xl">
                  <ShoppingCart className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">New Purchase Order to Supplier</h3>
                  <p className="text-xs text-slate-500">Request stock replenishment from Central Warehouse</p>
                </div>
              </div>
              <button
                onClick={() => setShowPOModal(false)}
                className="p-1 rounded-lg hover:bg-slate-200 text-slate-400 hover:text-slate-700 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 flex-1 overflow-y-auto space-y-4">
              {/* Product Search & Selection Table */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-xs font-semibold text-slate-700 uppercase tracking-wider">
                    Select Products & Quantities
                  </label>
                  <input
                    type="text"
                    placeholder="Filter products..."
                    value={poProductSearch}
                    onChange={e => setPoProductSearch(e.target.value)}
                    className="px-2.5 py-1 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none"
                  />
                </div>

                <div className="border border-slate-200 rounded-xl overflow-hidden max-h-64 overflow-y-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 text-slate-500 sticky top-0 border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Product</th>
                        <th className="py-2 px-3 text-right">Cost</th>
                        <th className="py-2 px-3 text-center">Order Qty</th>
                        <th className="py-2 px-3 text-right">Subtotal</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {allProducts
                        .filter(p => !p.isRawMaterial && (
                          !poProductSearch ||
                          p.name.toLowerCase().includes(poProductSearch.toLowerCase()) ||
                          p.sku.toLowerCase().includes(poProductSearch.toLowerCase())
                        ))
                        .map(prod => {
                          const existingItem = poItems.find(it => it.productId === prod.id);
                          const qty = existingItem?.quantity || 0;
                          const subtotal = qty * prod.costPrice;

                          return (
                            <tr key={prod.id} className="hover:bg-slate-50/50">
                              <td className="py-2 px-3">
                                <div className="font-medium text-slate-900">{prod.name}</div>
                                <div className="text-[10px] text-slate-400 font-mono">{prod.sku}</div>
                              </td>
                              <td className="py-2 px-3 text-right font-mono text-slate-600">
                                {formatMoney(prod.costPrice)}
                              </td>
                              <td className="py-2 px-3 text-center">
                                <div className="inline-flex items-center border border-slate-200 rounded-lg overflow-hidden bg-white">
                                  <button
                                    onClick={() => updatePOItemQuantity(prod.id, qty - 10, prod.costPrice)}
                                    className="px-2 py-1 text-slate-500 hover:bg-slate-100 text-xs font-bold"
                                  >
                                    -
                                  </button>
                                  <input
                                    type="number"
                                    min="0"
                                    value={qty === 0 ? '' : qty}
                                    placeholder="0"
                                    onChange={e => updatePOItemQuantity(prod.id, Number(e.target.value) || 0, prod.costPrice)}
                                    className="w-12 text-center text-xs font-bold text-slate-900 focus:outline-none"
                                  />
                                  <button
                                    onClick={() => updatePOItemQuantity(prod.id, qty + 10, prod.costPrice)}
                                    className="px-2 py-1 text-slate-500 hover:bg-slate-100 text-xs font-bold"
                                  >
                                    +
                                  </button>
                                </div>
                              </td>
                              <td className="py-2 px-3 text-right font-mono font-semibold text-slate-900">
                                {subtotal > 0 ? formatMoney(subtotal) : '—'}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Order Notes */}
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1">
                  PO Delivery Instructions / Notes
                </label>
                <textarea
                  rows={2}
                  value={poNotes}
                  onChange={e => setPoNotes(e.target.value)}
                  placeholder="e.g. Urgent stock replenishment for weekend delivery..."
                  className="w-full text-xs p-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-slate-400"
                />
              </div>

              {/* PO Total Card */}
              <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200/80 flex items-center justify-between">
                <div>
                  <span className="text-xs text-slate-500">Order Items:</span>
                  <span className="text-xs font-bold text-slate-900 ml-1.5">
                    {poItems.length} SKUs ({poItems.reduce((acc, i) => acc + i.quantity, 0)} units)
                  </span>
                </div>
                <div className="text-right">
                  <span className="text-xs text-slate-500 mr-2">Estimated PO Total:</span>
                  <span className="text-base font-bold text-slate-900 font-mono">
                    {formatMoney(poItems.reduce((acc, i) => acc + (i.quantity * i.unitPrice), 0))}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-100 bg-slate-50/50 flex items-center justify-end gap-2.5">
              <button
                onClick={() => setShowPOModal(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-medium text-slate-700 hover:bg-white transition-all"
              >
                Cancel
              </button>
              <button
                onClick={handleCreatePO}
                disabled={submittingPO || poItems.length === 0}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold shadow hover:bg-slate-800 disabled:opacity-50 transition-all tracking-tight"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{submittingPO ? 'Sending PO...' : 'Submit Purchase Order'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: Confirm Stock In / Receive Shipment */}
      {selectedDispatch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4 animate-in fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg flex flex-col overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-emerald-600 text-white rounded-xl">
                  <ArrowDownLeft className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Confirm Delivery & Stock In</h3>
                  <p className="text-xs text-slate-500 font-mono">{selectedDispatch.dispatchNumber}</p>
                </div>
              </div>
              <button
                onClick={() => setSelectedDispatch(null)}
                className="p-1 rounded-lg hover:bg-slate-200 text-slate-400 hover:text-slate-700 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="p-3 bg-emerald-50/60 border border-emerald-200/80 rounded-xl text-xs text-emerald-900">
                <p className="font-semibold mb-0.5">Automated Branch Inventory Credit</p>
                <p className="text-emerald-700">
                  By confirming receipt, all items listed below will be automatically added to your branch warehouse stock ledger.
                </p>
              </div>

              <div>
                <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
                  Shipment Cargo Contents
                </h4>
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Item / SKU</th>
                        <th className="py-2 px-3 text-right">Quantity</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {selectedDispatch.items.map(item => (
                        <tr key={item.id}>
                          <td className="py-2.5 px-3">
                            <span className="font-semibold text-slate-900">{item.product?.name || 'Product'}</span>
                            <span className="text-slate-400 font-mono ml-2">({item.product?.sku})</span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-bold text-slate-900 font-mono">
                            +{item.quantity} units
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {selectedDispatch.notes && (
                <div className="text-xs text-slate-500 bg-slate-50 p-3 rounded-xl border border-slate-200">
                  <span className="font-semibold text-slate-700">Supplier Note:</span> {selectedDispatch.notes}
                </div>
              )}
            </div>

            <div className="p-4 border-t border-slate-100 bg-slate-50/50 flex items-center justify-end gap-2.5">
              <button
                onClick={() => setSelectedDispatch(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-medium text-slate-700 hover:bg-white transition-all"
              >
                Cancel
              </button>
              <button
                onClick={() => handleReceiveStock(selectedDispatch.id)}
                disabled={receivingDispatch}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold shadow hover:bg-emerald-700 disabled:opacity-50 transition-all tracking-tight"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{receivingDispatch ? 'Crediting Stock...' : 'Confirm & Stock In'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

