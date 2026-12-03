import React, { useState, useEffect, useMemo } from 'react';
import {
  Trophy,
  Award,
  Building2,
  Package,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShoppingCart,
  Search,
  ChevronRight,
  TrendingUp,
  Sparkles,
  Users,
  MapPin,
  Pencil,
  ArrowUpDown
} from 'lucide-react';
import { DistributorService } from '../services/api';
import { DistributorComparisonItem, DistributorNetworkSummary } from '../types';
import { useCurrency } from '../context/CurrencyContext';
import { BranchStockBreakdownModal } from './BranchStockBreakdownModal';

interface DistributorComparativeLeaderboardProps {
  onViewDistributorPOs?: (distributorId: string) => void;
  onEditDistributor?: (distributorId: string) => void;
}

type SortField = 'rank' | 'poValue' | 'sales' | 'stock' | 'fulfillment';

export const DistributorComparativeLeaderboard: React.FC<DistributorComparativeLeaderboardProps> = ({
  onViewDistributorPOs,
  onEditDistributor
}) => {
  const { formatMoney } = useCurrency();
  const [distributors, setDistributors] = useState<DistributorComparisonItem[]>([]);
  const [summary, setSummary] = useState<DistributorNetworkSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<SortField>('rank');
  const [sortAsc, setSortAsc] = useState<boolean>(false);
  const [selectedStockDistributor, setSelectedStockDistributor] = useState<DistributorComparisonItem | null>(null);

  const loadData = async (isManual = false) => {
    try {
      if (isManual) setRefreshing(true);
      else setLoading(true);

      const res = await DistributorService.getComparison();
      setDistributors(res.distributors || []);
      setSummary(res.summary || null);
    } catch (err) {
      console.error('[DistributorComparativeLeaderboard] Error loading metrics:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  // Filter & Sort
  const filteredAndSortedDistributors = useMemo(() => {
    let list = distributors.filter(d => {
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase().trim();
      return (
        d.name.toLowerCase().includes(q) ||
        d.code.toLowerCase().includes(q) ||
        (d.city && d.city.toLowerCase().includes(q)) ||
        (d.contactPerson && d.contactPerson.toLowerCase().includes(q))
      );
    });

    list.sort((a, b) => {
      let valA = 0;
      let valB = 0;

      switch (sortBy) {
        case 'rank':
          valA = a.rank;
          valB = b.rank;
          return sortAsc ? valA - valB : valA - valB; // Rank 1 is always best
        case 'poValue':
          valA = a.totalPOValue;
          valB = b.totalPOValue;
          break;
        case 'sales':
          valA = a.totalSales;
          valB = b.totalSales;
          break;
        case 'stock':
          valA = a.totalStockUnits;
          valB = b.totalStockUnits;
          break;
        case 'fulfillment':
          valA = a.fulfillmentRate;
          valB = b.fulfillmentRate;
          break;
      }

      if (sortAsc) return valA - valB;
      return valB - valA;
    });

    return list;
  }, [distributors, searchQuery, sortBy, sortAsc]);

  const handleSort = (field: SortField) => {
    if (sortBy === field) {
      setSortAsc(!sortAsc);
    } else {
      setSortBy(field);
      setSortAsc(false);
    }
  };

  if (loading && !summary) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-slate-500 space-y-3">
        <RefreshCw className="w-8 h-8 animate-spin text-blue-600" />
        <p className="text-xs font-bold text-slate-700 tracking-wide uppercase">
          Calculating Distributor Comparative Metrics...
        </p>
      </div>
    );
  }

  const topPerformer = summary?.topPerformer;

  return (
    <div className="space-y-6">
      {/* 1. Header Toolbar */}
      <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Trophy className="w-4 h-4 text-amber-500" />
            <span>Distributor Performance & Ranking Leaderboard</span>
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Cross-branch benchmarking across all 8 licensed distribution territories
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-slate-100 font-mono text-xs font-bold text-slate-700">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            {distributors.length} / 8 Branches Active
          </span>
          <button
            type="button"
            onClick={() => loadData(true)}
            className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition cursor-pointer"
            title="Refresh Performance Data"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 2. Top 4 Executive KPI Cards (Ultra-Clean Apple Aesthetic) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Top Performer Card */}
        <div className="p-4 rounded-2xl bg-gradient-to-br from-amber-500/10 via-amber-500/5 to-white border border-amber-200/70 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-amber-800 uppercase tracking-wider flex items-center gap-1">
              <Sparkles className="w-3.5 h-3.5 text-amber-600" />
              #1 Ranked Branch
            </span>
            <span className="w-6 h-6 rounded-full bg-amber-500 text-white font-black text-xs flex items-center justify-center shadow-xs">
              1
            </span>
          </div>
          <div className="mt-3">
            <h3 className="text-base font-black text-slate-900 leading-snug">
              {topPerformer ? topPerformer.name : 'No Active Branch'}
            </h3>
            <p className="text-[11px] text-slate-500 font-mono mt-0.5">
              {topPerformer ? `${topPerformer.code} • ${topPerformer.city || 'Territory'}` : 'Awaiting Data'}
            </p>
          </div>
          <div className="mt-3 pt-2.5 border-t border-amber-200/60 flex items-center justify-between text-xs">
            <span className="text-slate-500">PO Orders</span>
            <span className="font-bold text-slate-900 font-mono">
              {formatMoney(topPerformer?.totalPOValue || 0)}
            </span>
          </div>
        </div>

        {/* Network Inward PO Volume */}
        <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Total Branch POs</span>
            <div className="w-7 h-7 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
              <ShoppingCart className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="mt-2">
            <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
              {formatMoney(summary?.networkTotalPOValue || 0)}
            </span>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Across all distributor purchase orders
            </p>
          </div>
          <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">Active Branches</span>
            <span className="font-bold text-blue-700 font-mono">
              {summary?.activeDistributors || 0} branches
            </span>
          </div>
        </div>

        {/* Total Stock in Field */}
        <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Network Warehouse Stock</span>
            <div className="w-7 h-7 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <Package className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="mt-2">
            <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
              {summary?.networkTotalStockUnits || 0}
              <span className="text-xs font-normal text-slate-500 ml-1.5">units</span>
            </span>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Held in regional distributor hubs
            </p>
          </div>
          <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">Holding Valuation</span>
            <span className="font-bold text-emerald-700 font-mono">
              {formatMoney(summary?.networkTotalStockValuation || 0)}
            </span>
          </div>
        </div>

        {/* Retail Outlets & Sales Reps */}
        <div className="p-4 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Distributor Fleet Force</span>
            <div className="w-7 h-7 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center">
              <Users className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="mt-2">
            <span className="text-xl sm:text-2xl font-black text-slate-900 font-mono">
              {distributors.reduce((acc, d) => acc + d.activeRepsCount, 0)}
              <span className="text-xs font-normal text-slate-500 ml-1.5">sales reps</span>
            </span>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Serving {distributors.reduce((acc, d) => acc + d.totalCustomersCount, 0)} registered outlets
            </p>
          </div>
          <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">Retail Revenue</span>
            <span className="font-bold text-purple-700 font-mono">
              {formatMoney(summary?.networkTotalSales || 0)}
            </span>
          </div>
        </div>
      </div>

      {/* 3. Search & Sort Bar */}
      <div className="p-3.5 rounded-2xl bg-white border border-slate-200/90 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Search branch name, code, manager, city..."
            className="w-full pl-9 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:bg-white transition"
          />
        </div>

        {/* Quick Sorting Pills */}
        <div className="flex items-center gap-1.5 overflow-x-auto text-[11px] font-semibold text-slate-600">
          <span className="text-slate-400 uppercase tracking-wider text-[10px] mr-1">Sort By:</span>
          <button
            type="button"
            onClick={() => handleSort('rank')}
            className={`px-2.5 py-1 rounded-lg transition cursor-pointer flex items-center gap-1 ${
              sortBy === 'rank' ? 'bg-slate-900 text-white font-bold' : 'bg-slate-100 hover:bg-slate-200'
            }`}
          >
            <span>Rank</span>
          </button>
          <button
            type="button"
            onClick={() => handleSort('poValue')}
            className={`px-2.5 py-1 rounded-lg transition cursor-pointer flex items-center gap-1 ${
              sortBy === 'poValue' ? 'bg-slate-900 text-white font-bold' : 'bg-slate-100 hover:bg-slate-200'
            }`}
          >
            <span>PO Volume</span>
          </button>
          <button
            type="button"
            onClick={() => handleSort('stock')}
            className={`px-2.5 py-1 rounded-lg transition cursor-pointer flex items-center gap-1 ${
              sortBy === 'stock' ? 'bg-slate-900 text-white font-bold' : 'bg-slate-100 hover:bg-slate-200'
            }`}
          >
            <span>Branch Stock</span>
          </button>
          <button
            type="button"
            onClick={() => handleSort('fulfillment')}
            className={`px-2.5 py-1 rounded-lg transition cursor-pointer flex items-center gap-1 ${
              sortBy === 'fulfillment' ? 'bg-slate-900 text-white font-bold' : 'bg-slate-100 hover:bg-slate-200'
            }`}
          >
            <span>Fulfillment</span>
          </button>
        </div>
      </div>

      {/* 4. Comparative Leaderboard Table */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 font-bold uppercase text-[10px] tracking-wider">
                <th className="py-3 px-4 w-14 text-center">Rank</th>
                <th className="py-3 px-4">Distributor Branch</th>
                <th className="py-3 px-4 text-right">PO Order Volume</th>
                <th className="py-3 px-4 text-center">Fulfillment Rate</th>
                <th className="py-3 px-4 text-right">Warehouse Stock</th>
                <th className="py-3 px-4 text-right">Retail Sales</th>
                <th className="py-3 px-4 text-center">Fleet Force</th>
                <th className="py-3 px-4 text-center">Status</th>
                <th className="py-3 px-4 text-right">Quick Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {filteredAndSortedDistributors.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-400">
                    No distributor records found.
                  </td>
                </tr>
              ) : (
                filteredAndSortedDistributors.map(dist => {
                  const isFirst = dist.rank === 1;
                  const isSecond = dist.rank === 2;
                  const isThird = dist.rank === 3;

                  return (
                    <tr
                      key={dist.id}
                      className={`hover:bg-slate-50/70 transition-colors ${
                        isFirst ? 'bg-amber-50/30' : ''
                      }`}
                    >
                      {/* Rank Column */}
                      <td className="py-3.5 px-4 text-center">
                        {isFirst ? (
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-500 text-white font-black text-xs shadow-xs">
                            1
                          </span>
                        ) : isSecond ? (
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-300 text-slate-800 font-black text-xs">
                            2
                          </span>
                        ) : isThird ? (
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-700/60 text-white font-black text-xs">
                            3
                          </span>
                        ) : (
                          <span className="font-mono text-slate-400 font-bold text-xs">
                            #{dist.rank}
                          </span>
                        )}
                      </td>

                      {/* Distributor Branch */}
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] font-black px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-200">
                            {dist.code}
                          </span>
                          <span className="font-bold text-slate-900">{dist.name}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {dist.city || 'Colombo'} • {dist.contactPerson || 'Branch Manager'}
                        </div>
                      </td>

                      {/* PO Volume */}
                      <td className="py-3.5 px-4 text-right">
                        <span className="font-black text-slate-900 font-mono block">
                          {formatMoney(dist.totalPOValue)}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {dist.totalPOsCount} POs filed
                        </span>
                      </td>

                      {/* Fulfillment Rate */}
                      <td className="py-3.5 px-4 text-center">
                        <div className="inline-flex flex-col items-center">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              dist.fulfillmentRate === 100
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : dist.fulfillmentRate >= 50
                                ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                : 'bg-amber-50 text-amber-700 border border-amber-200'
                            }`}
                          >
                            {dist.fulfillmentRate}% Fulfilled
                          </span>
                          <span className="text-[10px] text-slate-400 mt-0.5 font-mono">
                            {dist.fulfilledPOsCount} / {dist.totalPOsCount} orders
                          </span>
                        </div>
                      </td>

                      {/* Warehouse Stock */}
                      <td className="py-3.5 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => setSelectedStockDistributor(dist)}
                          className="group inline-flex flex-col items-end p-1.5 -mr-1.5 rounded-xl hover:bg-blue-50/70 border border-transparent hover:border-blue-200 transition-all cursor-pointer text-right"
                          title="Click to view itemized product stock breakdown"
                        >
                          <span className="font-bold text-slate-900 font-mono block group-hover:text-blue-700 transition-colors">
                            {dist.totalStockUnits} <span className="text-[10px] font-normal text-slate-500">units</span>
                          </span>
                          <span className="text-[10px] text-slate-400 font-mono group-hover:text-blue-600 transition-colors">
                            {formatMoney(dist.stockValuation)}
                          </span>
                        </button>
                      </td>

                      {/* Retail Sales */}
                      <td className="py-3.5 px-4 text-right">
                        <span className="font-bold text-slate-900 font-mono block">
                          {formatMoney(dist.totalSales)}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {dist.totalOrdersCount} customer bills
                        </span>
                      </td>

                      {/* Fleet Force */}
                      <td className="py-3.5 px-4 text-center">
                        <span className="font-semibold text-slate-800 text-xs block">
                          {dist.activeRepsCount} reps
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {dist.totalCustomersCount} outlets
                        </span>
                      </td>

                      {/* Performance Badge */}
                      <td className="py-3.5 px-4 text-center">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                          {dist.performanceBadge}
                        </span>
                      </td>

                      {/* Actions */}
                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-2">
                          {onEditDistributor && (
                            <button
                              type="button"
                              onClick={() => onEditDistributor(dist.id)}
                              className="p-1 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-100 transition cursor-pointer"
                              title="Edit Distributor Details"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {onViewDistributorPOs && (
                            <button
                              type="button"
                              onClick={() => onViewDistributorPOs(dist.id)}
                              className="text-blue-600 hover:underline font-bold text-xs flex items-center gap-0.5 cursor-pointer"
                            >
                              <span>POs</span>
                              <ChevronRight className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Itemized Branch Stock Breakdown Modal */}
      {selectedStockDistributor && (
        <BranchStockBreakdownModal
          distributor={selectedStockDistributor}
          onClose={() => setSelectedStockDistributor(null)}
        />
      )}
    </div>
  );
};

