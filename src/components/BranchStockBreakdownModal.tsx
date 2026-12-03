import React, { useState, useEffect, useMemo } from 'react';
import {
  Package,
  X,
  Search,
  RefreshCw,
  Building2,
  AlertTriangle,
  CheckCircle2,
  Tag
} from 'lucide-react';
import { DistributorService } from '../services/api';
import { DistributorInventoryItem, DistributorInventorySummary } from '../types';
import { useCurrency } from '../context/CurrencyContext';

interface BranchStockBreakdownModalProps {
  distributor: {
    id: string;
    code: string;
    name: string;
    city?: string | null;
  } | null;
  onClose: () => void;
}

export const BranchStockBreakdownModal: React.FC<BranchStockBreakdownModalProps> = ({
  distributor,
  onClose
}) => {
  const { formatMoney } = useCurrency();
  const [items, setItems] = useState<DistributorInventoryItem[]>([]);
  const [summary, setSummary] = useState<DistributorInventorySummary | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');

  useEffect(() => {
    if (!distributor) return;

    let isMounted = true;
    setLoading(true);

    DistributorService.getInventory(distributor.id)
      .then(res => {
        if (isMounted) {
          setItems(res.items || []);
          setSummary(res.summary || null);
        }
      })
      .catch(err => {
        console.error('[BranchStockBreakdownModal] Error loading inventory:', err);
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [distributor]);

  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return items;
    const q = searchQuery.toLowerCase().trim();
    return items.filter(
      it =>
        it.name.toLowerCase().includes(q) ||
        it.sku.toLowerCase().includes(q) ||
        it.category.toLowerCase().includes(q)
    );
  }, [items, searchQuery]);

  if (!distributor) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-lg bg-white rounded-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[85vh] animate-in zoom-in-95 duration-150">
        {/* 1. Modal Header */}
        <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-blue-50 text-blue-700 border border-blue-200 flex items-center justify-center font-mono font-black text-xs shadow-xs">
              {distributor.code}
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 leading-snug">
                {distributor.name}
              </h3>
              <p className="text-[11px] text-slate-500 font-medium">
                {distributor.city ? `${distributor.city} • ` : ''}Warehouse Stock Breakdown
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-200/70 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer transition"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 2. Quick Summary Strip */}
        <div className="px-5 py-3 bg-white border-b border-slate-100 grid grid-cols-3 gap-2 text-center text-xs">
          <div className="p-2 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[10px] text-slate-400 font-semibold block uppercase">Total Units</span>
            <span className="text-sm font-black text-slate-900 font-mono">
              {summary ? summary.totalUnits : 0} <span className="text-[10px] font-normal text-slate-500">units</span>
            </span>
          </div>

          <div className="p-2 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[10px] text-slate-400 font-semibold block uppercase">Stock Valuation</span>
            <span className="text-sm font-black text-blue-700 font-mono">
              {formatMoney(summary ? summary.totalValuation : 0)}
            </span>
          </div>

          <div className="p-2 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[10px] text-slate-400 font-semibold block uppercase">Active SKUs</span>
            <span className="text-sm font-black text-slate-900 font-mono">
              {items.filter(i => i.stockQuantity > 0).length} / {items.length}
            </span>
          </div>
        </div>

        {/* 3. Search Bar (if items > 3) */}
        {items.length > 3 && (
          <div className="px-5 pt-3 pb-1">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Filter by product name, SKU, or category..."
                className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:bg-white transition"
              />
            </div>
          </div>
        )}

        {/* 4. Product Items List */}
        <div className="p-5 overflow-y-auto space-y-2.5 flex-1 divide-y divide-slate-50">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center text-slate-400 space-y-2">
              <RefreshCw className="w-6 h-6 animate-spin text-blue-600" />
              <span className="text-xs font-semibold">Retrieving branch inventory...</span>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="py-12 text-center text-slate-400 space-y-1">
              <Package className="w-8 h-8 mx-auto text-slate-300" />
              <p className="text-xs font-bold text-slate-600">No products found</p>
              <p className="text-[11px] text-slate-400">
                {items.length === 0
                  ? 'This distributor warehouse currently has no assigned products.'
                  : 'No products match your search query.'}
              </p>
            </div>
          ) : (
            filteredItems.map(item => {
              const inStock = item.stockQuantity > 0;
              const isLow = inStock && item.stockQuantity <= item.minStockAlert;

              return (
                <div
                  key={item.id}
                  className="pt-2.5 first:pt-0 flex items-center justify-between gap-3 hover:bg-slate-50/60 p-2 rounded-xl transition-colors"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0 mt-0.5">
                      <Package className="w-4 h-4 text-slate-500" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold text-xs text-slate-900 truncate">
                          {item.name}
                        </span>
                        <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 font-semibold border border-slate-200">
                          {item.sku}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-2">
                        <span>{item.category}</span>
                        <span>•</span>
                        <span>{formatMoney(item.unitPrice)} / {item.unit}</span>
                      </div>
                    </div>
                  </div>

                  {/* Quantity & Status Badge */}
                  <div className="text-right shrink-0">
                    <span className="font-mono font-black text-sm text-slate-900 block">
                      {item.stockQuantity} <span className="text-[10px] font-normal text-slate-500">{item.unit || 'units'}</span>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.2 rounded-full text-[10px] font-bold mt-0.5 ${
                        !inStock
                          ? 'bg-rose-50 text-rose-700 border border-rose-200'
                          : isLow
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      }`}
                    >
                      {inStock ? (
                        <>
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span>In Stock</span>
                        </>
                      ) : (
                        <>
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          <span>Out of Stock</span>
                        </>
                      )}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 5. Modal Footer */}
        <div className="p-3.5 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between text-xs">
          <span className="text-[11px] text-slate-400 font-mono">
            Synced with {distributor.code} ledger
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold transition shadow-xs cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

