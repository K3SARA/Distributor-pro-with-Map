import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  TrendingUp, Trophy, Landmark, ChevronDown, ChevronRight, Plus, Pencil, Trash2, X, RefreshCw,
  Snowflake, Info
} from 'lucide-react';
import {
  ProfitControlService, RouteProfitData, RouteProfitRow, IncentiveScheme, IncentiveSchemeInput,
  RepIncentiveBoardRow, CashControlData, ProductService, UserService, IncentiveTier
} from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { StatTiles, SERIES, NEUTRAL } from '../components/analytics/chartKit';
import { IncentiveProgressCard, unitWord } from '../components/IncentiveTracker';

type Tab = 'routes' | 'incentives' | 'cash';

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
const fmtDate = (s: string | null | undefined) => (s ? new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const pctText = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n.toFixed(1)}%`);

interface Preset { id: string; label: string; range: () => { from: string; to: string } }
const ROUTE_PRESETS: Preset[] = [
  { id: 'month', label: 'This month', range: () => { const n = new Date(); return { from: iso(new Date(n.getFullYear(), n.getMonth(), 1)), to: iso(n) }; } },
  { id: 'last-month', label: 'Last month', range: () => { const n = new Date(); return { from: iso(new Date(n.getFullYear(), n.getMonth() - 1, 1)), to: iso(new Date(n.getFullYear(), n.getMonth(), 0)) }; } },
  { id: '30', label: 'Last 30 days', range: () => ({ from: iso(daysAgo(29)), to: iso(new Date()) }) },
  { id: '90', label: 'Last 90 days', range: () => ({ from: iso(daysAgo(89)), to: iso(new Date()) }) }
];
const CASH_PRESETS: Preset[] = [
  { id: '7', label: 'Last 7 days', range: () => ({ from: iso(daysAgo(6)), to: iso(new Date()) }) },
  { id: '14', label: 'Last 14 days', range: () => ({ from: iso(daysAgo(13)), to: iso(new Date()) }) },
  { id: '30', label: 'Last 30 days', range: () => ({ from: iso(daysAgo(29)), to: iso(new Date()) }) }
];

const PresetSwitch: React.FC<{ presets: Preset[]; value: string; onChange: (id: string) => void }> = ({ presets, value, onChange }) => (
  <div className="inline-flex rounded-xl bg-slate-100 p-1 shrink-0 whitespace-nowrap overflow-x-auto max-w-full">
    {presets.map(p => (
      <button key={p.id} type="button" onClick={() => onChange(p.id)}
        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${value === p.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'}`}>
        {p.label}
      </button>
    ))}
  </div>
);

const Panel: React.FC<{ title: string; note?: string; right?: React.ReactNode; children: React.ReactNode }> = ({ title, note, right, children }) => (
  <section className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5">
    <div className="flex items-start justify-between gap-3 mb-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">{title}</h3>
        {note && <p className="text-xs text-slate-500 mt-0.5">{note}</p>}
      </div>
      {right}
    </div>
    {children}
  </section>
);

const Loading: React.FC = () => (
  <div className="py-16 flex items-center justify-center text-sm text-slate-400"><RefreshCw className="w-4 h-4 animate-spin mr-2" />Loading…</div>
);
const ErrorBox: React.FC<{ text: string }> = ({ text }) => (
  <div className="px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">{text}</div>
);

// =====================================================================================
// ROUTE PROFITABILITY
// =====================================================================================

// Where each rupee of sales goes. Colours keep one meaning across the page.
const COST_PARTS: { key: keyof RouteProfitRow; name: string; color: string }[] = [
  { key: 'cogs', name: 'Cost of goods', color: NEUTRAL },
  { key: 'fuelVehicle', name: 'Fuel & vehicle', color: SERIES[1] },
  { key: 'otherRouteCosts', name: 'Other route costs', color: SERIES[3] },
  { key: 'damageWriteOff', name: 'Damage write-off', color: SERIES[7] },
  { key: 'commission', name: 'Rep commission', color: SERIES[6] },
  { key: 'netProfit', name: 'Net profit', color: SERIES[2] }
];

const RouteProfitTab: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [preset, setPreset] = useState('month');
  const [data, setData] = useState<RouteProfitData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openRow, setOpenRow] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    const { from, to } = ROUTE_PRESETS.find(p => p.id === preset)!.range();
    ProfitControlService.routes(from, to)
      .then(d => { if (live) setData(d); })
      .catch(e => { if (live) setError(e?.response?.data?.error || 'Could not load route profitability.'); });
    return () => { live = false; };
  }, [preset]);

  const maxAbsProfit = useMemo(() => Math.max(1, ...(data?.routes || []).map(r => Math.abs(r.netProfit))), [data]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PresetSwitch presets={ROUTE_PRESETS} value={preset} onChange={setPreset} />
        {data && <p className="text-xs text-slate-500">{fmtDate(data.from)} – {fmtDate(data.to)}</p>}
      </div>
      {error && <ErrorBox text={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <StatTiles tiles={[
            { k: 'Net sales', v: formatMoney(data.totals.netSales), s: `${data.totals.bills} bills, after resaleable returns` },
            { k: 'Gross margin', v: formatMoney(data.totals.grossMargin), s: `${pctText(data.grossMarginPct)} of net sales` },
            { k: 'Cost to serve', v: formatMoney(data.totals.costToServe), s: 'Fuel, vehicle, route costs, commission' },
            { k: 'Net route profit', v: formatMoney(data.totals.netProfit), s: `${pctText(data.netMarginPct)} of net sales, after write-offs` }
          ]} />

          {data.routes.length === 0 ? (
            <Panel title="Routes"><p className="text-sm text-slate-500 py-8 text-center">No sales or route costs in this period.</p></Panel>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <Panel title="Net profit by route" note="What each route leaves after goods, running costs, write-offs and commission.">
                <div className="space-y-2.5">
                  {data.routes.map(r => {
                    // Bars use at most 36% of the width each side, leaving room for the value.
                    const w = (Math.abs(r.netProfit) / maxAbsProfit) * 36;
                    return (
                      <div key={r.id} className="grid grid-cols-[120px_1fr] sm:grid-cols-[150px_1fr] items-center gap-3">
                        <span className="text-xs text-slate-700 truncate" title={r.name}>{r.name}</span>
                        <div className="relative h-6">
                          <div className="absolute inset-y-0 left-1/2 w-px bg-slate-300" />
                          <div className="absolute inset-y-1 rounded" style={{ background: r.netProfit >= 0 ? SERIES[2] : SERIES[7], width: `${w}%`, left: r.netProfit >= 0 ? '50%' : `${50 - w}%` }} />
                          <span className={`absolute top-1/2 -translate-y-1/2 text-[11px] font-semibold tabular-nums text-slate-800 whitespace-nowrap ${r.netProfit >= 0 ? '' : 'text-right'}`}
                            style={r.netProfit >= 0 ? { left: `calc(50% + ${w}% + 6px)` } : { right: `calc(50% + ${w}% + 6px)` }}>
                            {formatMoney(r.netProfit)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="flex justify-between text-[10.5px] text-slate-400 mt-3 px-1"><span>Loss</span><span>Profit</span></div>
              </Panel>

              <Panel title="Where each rupee of sales goes" note="Share of each route's net sales. A route with a loss shows its costs over 100%.">
                <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600 mb-4">
                  {COST_PARTS.map(c => (
                    <span key={c.key} className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: c.color }} />{c.name}</span>
                  ))}
                </div>
                <div className="space-y-2.5">
                  {data.routes.filter(r => r.netSales > 0).map(r => {
                    const parts = COST_PARTS.map(c => ({ ...c, value: Math.max(0, Number(r[c.key]) || 0) }));
                    const total = parts.reduce((a, p) => a + p.value, 0) || 1;
                    return (
                      <div key={r.id} className="grid grid-cols-[120px_1fr] sm:grid-cols-[150px_1fr] items-center gap-3">
                        <span className="text-xs text-slate-700 truncate" title={r.name}>{r.name}</span>
                        <div className="flex h-5 rounded-md overflow-hidden bg-slate-100 gap-px">
                          {parts.filter(p => p.value > 0).map(p => (
                            <div key={p.key} style={{ width: `${(p.value / total) * 100}%`, background: p.color }}
                              title={`${p.name}: ${formatMoney(p.value)} (${((p.value / r.netSales) * 100).toFixed(1)}% of net sales)`} />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Panel>
            </div>
          )}

          {data.routes.length > 0 && (
            <Panel title="Route profit and loss" note="Tap a route to see the margin on each product.">
              <div className="overflow-x-auto -mx-5">
                <table className="w-full text-xs min-w-[980px]">
                  <thead>
                    <tr className="text-left text-[10.5px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
                      <th className="py-2 pl-5 pr-2 font-semibold">Route</th>
                      <th className="py-2 px-2 font-semibold text-right">Bills</th>
                      <th className="py-2 px-2 font-semibold text-right">Net sales</th>
                      <th className="py-2 px-2 font-semibold text-right">Gross margin</th>
                      <th className="py-2 px-2 font-semibold text-right">Fuel &amp; vehicle</th>
                      <th className="py-2 px-2 font-semibold text-right">Other costs</th>
                      <th className="py-2 px-2 font-semibold text-right">Damage write-off</th>
                      <th className="py-2 px-2 font-semibold text-right">Commission</th>
                      <th className="py-2 px-2 font-semibold text-right">Net profit</th>
                      <th className="py-2 pl-2 pr-5 font-semibold text-right">Cost / bill</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.routes.map(r => (
                      <React.Fragment key={r.id}>
                        <tr className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer" onClick={() => setOpenRow(openRow === r.id ? null : r.id)}>
                          <td className="py-2.5 pl-5 pr-2 font-semibold text-slate-900">
                            <span className="inline-flex items-center gap-1.5">
                              {openRow === r.id ? <ChevronDown className="w-3.5 h-3.5 text-slate-400" /> : <ChevronRight className="w-3.5 h-3.5 text-slate-400" />}
                              {r.name}
                            </span>
                            <span className="block pl-5 text-[10.5px] font-normal text-slate-400">{r.shops} shops</span>
                          </td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{r.bills}</td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.netSales)}</td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.grossMargin)}<span className="block text-[10.5px] text-slate-400">{pctText(r.grossMarginPct)}</span></td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.fuelVehicle)}</td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.otherRouteCosts)}</td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.damageWriteOff)}</td>
                          <td className="py-2.5 px-2 text-right tabular-nums">{formatMoney(r.commission)}</td>
                          <td className={`py-2.5 px-2 text-right tabular-nums font-bold ${r.netProfit < 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                            {formatMoney(r.netProfit)}<span className="block text-[10.5px] font-normal text-slate-400">{pctText(r.netMarginPct)}</span>
                          </td>
                          <td className="py-2.5 pl-2 pr-5 text-right tabular-nums">{r.costToServePerBill === null ? '—' : formatMoney(r.costToServePerBill)}</td>
                        </tr>
                        {openRow === r.id && (
                          <tr className="bg-slate-50/70 border-b border-slate-100">
                            <td colSpan={10} className="px-5 py-3">
                              {r.products.length === 0 ? <p className="text-slate-500">No products sold on this route in the period.</p> : (
                                <table className="w-full text-[11.5px]">
                                  <thead>
                                    <tr className="text-left text-[10px] uppercase tracking-wide text-slate-400">
                                      <th className="py-1 pr-2 font-semibold">Product</th>
                                      <th className="py-1 px-2 font-semibold text-right">Sold</th>
                                      <th className="py-1 px-2 font-semibold text-right">Free issue</th>
                                      <th className="py-1 px-2 font-semibold text-right">Sales</th>
                                      <th className="py-1 px-2 font-semibold text-right">Cost</th>
                                      <th className="py-1 px-2 font-semibold text-right">Margin</th>
                                      <th className="py-1 pl-2 font-semibold text-right">Margin %</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {r.products.map(p => (
                                      <tr key={p.productId} className="border-t border-slate-200/70">
                                        <td className="py-1.5 pr-2 text-slate-800">{p.name}</td>
                                        <td className="py-1.5 px-2 text-right tabular-nums">{p.units} {unitWord(p.unit, p.units)}</td>
                                        <td className="py-1.5 px-2 text-right tabular-nums">{p.freeUnits || '—'}</td>
                                        <td className="py-1.5 px-2 text-right tabular-nums">{formatMoney(p.sales)}</td>
                                        <td className="py-1.5 px-2 text-right tabular-nums">{formatMoney(p.cost)}</td>
                                        <td className={`py-1.5 px-2 text-right tabular-nums font-semibold ${p.margin < 0 ? 'text-red-600' : 'text-slate-900'}`}>{formatMoney(p.margin)}</td>
                                        <td className="py-1.5 pl-2 text-right tabular-nums">{pctText(p.marginPct)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}

          <div className="flex gap-2 text-[11.5px] text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <Info className="w-4 h-4 shrink-0 text-slate-400 mt-0.5" />
            <p>
              Gross margin is sales after bill discounts and resaleable returns, minus the cost price of goods sold and free issues.
              Fuel and vehicle costs are lorry expenses: those entered on a loading sheet go to that sheet's route; the rest are shared over
              the routes the lorry sold on, by sales. Damage write-off is the credit given for damaged or expired returns. Commission uses each
              employee's commission rate from HR, the same way payroll does.
              {data.unallocatedLorryCosts > 0 && ` ${formatMoney(data.unallocatedLorryCosts)} of lorry costs could not be placed on a route (lorry with no sales and no route).`}
            </p>
          </div>
        </>
      )}
    </div>
  );
};

// =====================================================================================
// REP INCENTIVES
// =====================================================================================

const PERIOD_LABEL: Record<string, string> = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly' };
const METRIC_LABEL: Record<string, string> = { UNITS: 'Units of a product', SALES_VALUE: 'Sales value', BILLS: 'Number of bills' };

const emptyForm = (): IncentiveSchemeInput => ({ name: '', period: 'DAILY', metric: 'UNITS', productId: null, tiers: [{ target: 0, reward: 0 }], userId: null, active: true, startsAt: null, endsAt: null, notes: null });

const SchemeForm: React.FC<{
  initial: IncentiveScheme | null;
  products: { id: string; name: string; unit: string }[];
  reps: { id: string; fullName: string }[];
  onClose: () => void;
  onSaved: () => void;
}> = ({ initial, products, reps, onClose, onSaved }) => {
  const { formatMoney } = useCurrency();
  const [f, setF] = useState<IncentiveSchemeInput>(() => initial ? {
    name: initial.name, period: initial.period, metric: initial.metric, productId: initial.productId, tiers: initial.tiers.length ? initial.tiers : [{ target: 0, reward: 0 }],
    userId: initial.userId, active: initial.active, startsAt: initial.startsAt?.slice(0, 10) || null, endsAt: initial.endsAt?.slice(0, 10) || null, notes: initial.notes
  } : emptyForm());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof IncentiveSchemeInput>(k: K, v: IncentiveSchemeInput[K]) => setF(x => ({ ...x, [k]: v }));
  const setTier = (i: number, k: keyof IncentiveTier, v: string) => setF(x => ({ ...x, tiers: x.tiers.map((t, j) => (j === i ? { ...t, [k]: parseFloat(v) || 0 } : t)) }));

  const product = products.find(p => p.id === f.productId);
  const periodNow = f.period === 'DAILY' ? 'in a day' : f.period === 'WEEKLY' ? 'in a week' : 'in a month';
  const preview = [...f.tiers].filter(t => t.target > 0).sort((a, b) => a.target - b.target).map(t =>
    f.metric === 'UNITS' ? `Sell ${t.target} ${unitWord(product?.unit, t.target)} of ${product?.name || '…'} ${periodNow} → ${formatMoney(t.reward)}`
      : f.metric === 'SALES_VALUE' ? `Sell ${formatMoney(t.target)} ${periodNow} → ${formatMoney(t.reward)}`
        : `Make ${t.target} bills ${periodNow} → ${formatMoney(t.reward)}`);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = { ...f, tiers: f.tiers.filter(t => t.target > 0) };
      if (initial) await ProfitControlService.updateScheme(initial.id, body);
      else await ProfitControlService.createScheme(body);
      onSaved();
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not save the scheme.');
    } finally {
      setSaving(false);
    }
  };

  const input = 'w-full px-3 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-blue-400 bg-white';
  const label = 'block text-[11px] font-semibold text-slate-600 mb-1';

  return (
    <div className="fixed inset-0 z-[1300] bg-slate-900/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl shadow-2xl max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-100">
          <p className="text-sm font-bold text-slate-900">{initial ? 'Edit incentive scheme' : 'New incentive scheme'}</p>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100"><X className="w-4 h-4" /></button>
        </div>
        <div className="p-5 space-y-4 overflow-y-auto">
          <div>
            <label className={label}>Name</label>
            <input className={input} value={f.name} onChange={e => set('name', e.target.value)} placeholder="e.g. Daily Coca Cola push" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>Counted per</label>
              <select className={input} value={f.period} onChange={e => set('period', e.target.value as any)}>
                <option value="DAILY">Day</option><option value="WEEKLY">Week (Mon–Sun)</option><option value="MONTHLY">Month</option>
              </select>
            </div>
            <div>
              <label className={label}>What is counted</label>
              <select className={input} value={f.metric} onChange={e => set('metric', e.target.value as any)}>
                <option value="UNITS">Units of a product</option><option value="SALES_VALUE">Sales value</option><option value="BILLS">Number of bills</option>
              </select>
            </div>
          </div>
          {f.metric === 'UNITS' && (
            <div>
              <label className={label}>Product</label>
              <select className={input} value={f.productId || ''} onChange={e => set('productId', e.target.value || null)}>
                <option value="">Choose a product…</option>
                {products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
              </select>
            </div>
          )}
          <div>
            <label className={label}>Reps</label>
            <select className={input} value={f.userId || ''} onChange={e => set('userId', e.target.value || null)}>
              <option value="">Every rep</option>
              {reps.map(r => <option key={r.id} value={r.id}>{r.fullName} only</option>)}
            </select>
          </div>

          <div>
            <label className={label}>Tiers: reach the target to earn the reward (the highest tier reached is paid)</label>
            <div className="space-y-2">
              {f.tiers.map((t, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center">
                  <input className={input} type="number" min={0} inputMode="decimal" value={t.target || ''} onChange={e => setTier(i, 'target', e.target.value)}
                    placeholder={f.metric === 'SALES_VALUE' ? 'Sales target (Rs.)' : f.metric === 'BILLS' ? 'Bills' : `${product ? unitWord(product.unit, 2) : 'Units'}`} />
                  <input className={input} type="number" min={0} inputMode="decimal" value={t.reward || ''} onChange={e => setTier(i, 'reward', e.target.value)} placeholder="Reward (Rs.)" />
                  <button type="button" disabled={f.tiers.length === 1} onClick={() => set('tiers', f.tiers.filter((_, j) => j !== i))}
                    className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-30"><Trash2 className="w-4 h-4" /></button>
                </div>
              ))}
            </div>
            <button type="button" onClick={() => set('tiers', [...f.tiers, { target: 0, reward: 0 }])} className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-blue-700">
              <Plus className="w-3.5 h-3.5" /> Add tier
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div><label className={label}>Starts (optional)</label><input type="date" className={input} value={f.startsAt || ''} onChange={e => set('startsAt', e.target.value || null)} /></div>
            <div><label className={label}>Ends (optional)</label><input type="date" className={input} value={f.endsAt || ''} onChange={e => set('endsAt', e.target.value || null)} /></div>
          </div>
          <div>
            <label className={label}>Note for reps (optional)</label>
            <input className={input} value={f.notes || ''} onChange={e => set('notes', e.target.value)} placeholder="e.g. Paid with the monthly salary" />
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={f.active !== false} onChange={e => set('active', e.target.checked)} className="rounded" /> Active (shown on reps' phones)
          </label>

          {preview.length > 0 && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900 space-y-0.5">
              <p className="font-semibold">Reps will see:</p>
              {preview.map(p => <p key={p}>{p}</p>)}
            </div>
          )}
          {error && <ErrorBox text={error} />}
        </div>
        <div className="flex justify-end gap-2 px-5 py-3.5 border-t border-slate-100">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button type="button" onClick={save} disabled={saving} className="px-4 py-2 rounded-xl text-sm font-semibold bg-blue-600 text-white disabled:opacity-60">
            {saving ? 'Saving…' : 'Save scheme'}
          </button>
        </div>
      </div>
    </div>
  );
};

const IncentivesTab: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [schemes, setSchemes] = useState<IncentiveScheme[] | null>(null);
  const [board, setBoard] = useState<RepIncentiveBoardRow[]>([]);
  const [products, setProducts] = useState<{ id: string; name: string; unit: string }[]>([]);
  const [reps, setReps] = useState<{ id: string; fullName: string }[]>([]);
  const [editing, setEditing] = useState<IncentiveScheme | null | 'new'>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, b] = await Promise.all([ProfitControlService.schemes(), ProfitControlService.board()]);
      setSchemes(s);
      setBoard(b);
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not load incentives.');
    }
  }, []);

  useEffect(() => {
    load();
    ProductService.getAll().then(p => setProducts(p.filter((x: any) => !x.isRawMaterial).map(x => ({ id: x.id, name: x.name, unit: (x as any).unit || 'Unit' })))).catch(() => {});
    UserService.getAll().then(u => setReps(u.filter(x => x.role === 'REP').map(x => ({ id: x.id, fullName: x.fullName })))).catch(() => {});
  }, [load]);

  const remove = async (s: IncentiveScheme) => {
    if (!window.confirm(`Delete the scheme "${s.name}"? Reps stop seeing it, and earnings already shown in payroll stay as they are.`)) return;
    try { await ProfitControlService.deleteScheme(s.id); load(); } catch (e: any) { setError(e?.response?.data?.error || 'Could not delete the scheme.'); }
  };
  const toggle = async (s: IncentiveScheme) => {
    try { await ProfitControlService.updateScheme(s.id, { active: !s.active }); load(); } catch (e: any) { setError(e?.response?.data?.error || 'Could not change the scheme.'); }
  };

  const describe = (s: IncentiveScheme) => {
    const per = s.period === 'DAILY' ? 'a day' : s.period === 'WEEKLY' ? 'a week' : 'a month';
    return s.tiers.map(t => (s.metric === 'UNITS' ? `${t.target} ${unitWord(s.product?.unit, t.target)}` : s.metric === 'SALES_VALUE' ? formatMoney(t.target) : `${t.target} bills`) + ` → ${formatMoney(t.reward)}`).join(' · ') + ` (${per})`;
  };

  return (
    <div className="space-y-5">
      {error && <ErrorBox text={error} />}
      <Panel
        title="Incentive schemes"
        note="Set what reps must sell to earn a bonus. Reps see their live progress on the billing screen of their phone."
        right={<button type="button" onClick={() => setEditing('new')} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-blue-600 text-white text-xs font-semibold shrink-0"><Plus className="w-3.5 h-3.5" />New scheme</button>}
      >
        {!schemes ? <Loading /> : schemes.length === 0 ? (
          <p className="text-sm text-slate-500 py-6 text-center">No schemes yet. Example: sell 40 cases of a product in a day to earn Rs. 2,500.</p>
        ) : (
          <ul className="divide-y divide-slate-100 -mx-5">
            {schemes.map(s => (
              <li key={s.id} className="px-5 py-3 flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-slate-900 flex items-center gap-2 flex-wrap">
                    {s.name}
                    <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold ${s.active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{s.active ? 'Active' : 'Paused'}</span>
                    <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-600">{PERIOD_LABEL[s.period]} · {s.metric === 'UNITS' ? s.product?.name : METRIC_LABEL[s.metric]}</span>
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">{describe(s)}</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    {s.repName ? `${s.repName} only` : 'Every rep'}
                    {(s.startsAt || s.endsAt) && ` · ${s.startsAt ? fmtDate(s.startsAt) : '…'} – ${s.endsAt ? fmtDate(s.endsAt) : '…'}`}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" onClick={() => toggle(s)} className="px-2 py-1.5 rounded-lg text-[11px] font-semibold text-slate-600 hover:bg-slate-100">{s.active ? 'Pause' : 'Resume'}</button>
                  <button type="button" onClick={() => setEditing(s)} className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" title="Edit"><Pencil className="w-4 h-4" /></button>
                  <button type="button" onClick={() => remove(s)} className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50" title="Delete"><Trash2 className="w-4 h-4" /></button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Live progress" note="Today, this week or this month, depending on each scheme. Refresh to update." right={<button type="button" onClick={load} className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" title="Refresh"><RefreshCw className="w-4 h-4" /></button>}>
        {board.length === 0 ? <p className="text-sm text-slate-500 py-6 text-center">No active scheme applies to any rep right now.</p> : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {board.map(r => (
              <div key={r.repId} className="rounded-2xl border border-slate-200 p-3 space-y-2 bg-slate-50/50">
                <div className="flex items-center justify-between px-1">
                  <p className="text-sm font-bold text-slate-900">{r.repName}{r.vehicle && <span className="font-normal text-slate-400"> · {r.vehicle}</span>}</p>
                  <span className="text-xs font-semibold text-emerald-700">{formatMoney(r.earned)} earned</span>
                </div>
                {r.schemes.map(s => <IncentiveProgressCard key={s.schemeId} p={s} compact />)}
              </div>
            ))}
          </div>
        )}
      </Panel>

      {editing && (
        <SchemeForm initial={editing === 'new' ? null : editing} products={products} reps={reps} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
    </div>
  );
};

// =====================================================================================
// CHEQUES AND CASH
// =====================================================================================

const BUCKETS: { id: keyof CashControlData['pdc']['buckets']; label: string; tone: string }[] = [
  { id: 'OVERDUE', label: 'Date passed, not deposited', tone: 'text-red-700' },
  { id: 'THIS_WEEK', label: 'Due within 7 days', tone: 'text-amber-700' },
  { id: 'NEXT_30', label: 'Due in 8–30 days', tone: 'text-slate-900' },
  { id: 'LATER', label: 'Due later', tone: 'text-slate-900' }
];

const CashTab: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [preset, setPreset] = useState('14');
  const [data, setData] = useState<CashControlData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openDay, setOpenDay] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    const { from, to } = CASH_PRESETS.find(p => p.id === preset)!.range();
    try { setData(await ProfitControlService.cashControl(from, to)); } catch (e: any) { setError(e?.response?.data?.error || 'Could not load cheques and cash.'); }
  }, [preset]);
  useEffect(() => { load(); }, [load]);

  const setFreeze = async (shopId: string, frozen: boolean, name: string) => {
    if (!frozen && !window.confirm(`Lift the credit freeze on ${name}? They will be able to buy on credit and pay by cheque again.`)) return;
    setBusy(shopId);
    try { await ProfitControlService.setCreditFreeze(shopId, frozen, frozen ? 'Bounced cheque' : undefined); await load(); }
    catch (e: any) { setError(e?.response?.data?.error || 'Could not change the freeze.'); }
    finally { setBusy(null); }
  };

  return (
    <div className="space-y-5">
      {error && <ErrorBox text={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <Panel title="Post-dated cheques in hand" note={`${data.pdc.cheques.length} cheques worth ${formatMoney(data.pdc.total)} not yet deposited, by cheque date.`}>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              {BUCKETS.map(b => (
                <div key={b.id} className="rounded-xl border border-slate-200 p-3">
                  <p className="text-[11px] font-semibold text-slate-500">{b.label}</p>
                  <p className={`text-lg font-bold tabular-nums mt-0.5 ${data.pdc.buckets[b.id].count ? b.tone : 'text-slate-300'}`}>{formatMoney(data.pdc.buckets[b.id].amount)}</p>
                  <p className="text-[11px] text-slate-400">{data.pdc.buckets[b.id].count} cheque{data.pdc.buckets[b.id].count === 1 ? '' : 's'}</p>
                </div>
              ))}
            </div>
            {data.pdc.cheques.length > 0 && (
              <div className="overflow-x-auto -mx-5">
                <table className="w-full text-xs min-w-[640px]">
                  <thead>
                    <tr className="text-left text-[10.5px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
                      <th className="py-2 pl-5 pr-2 font-semibold">Cheque date</th><th className="py-2 px-2 font-semibold">Shop</th>
                      <th className="py-2 px-2 font-semibold">Bank / number</th><th className="py-2 px-2 font-semibold">Received</th><th className="py-2 pl-2 pr-5 font-semibold text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.pdc.cheques.slice(0, 40).map(c => (
                      <tr key={c.id} className="border-b border-slate-100">
                        <td className="py-2 pl-5 pr-2">
                          {fmtDate(c.chequeDate)}
                          <span className={`block text-[10.5px] ${c.bucket === 'OVERDUE' ? 'text-red-600 font-semibold' : c.bucket === 'THIS_WEEK' ? 'text-amber-700' : 'text-slate-400'}`}>
                            {c.daysToDate === null ? 'No date' : c.daysToDate < 0 ? `${-c.daysToDate}d ago, deposit now` : c.daysToDate === 0 ? 'Today' : `in ${c.daysToDate}d`}
                          </span>
                        </td>
                        <td className="py-2 px-2 font-semibold text-slate-800">{c.shop}</td>
                        <td className="py-2 px-2 text-slate-600">{c.bankName || '—'} #{c.chequeNumber || '?'}</td>
                        <td className="py-2 px-2 text-slate-500">{fmtDate(c.receivedAt)}</td>
                        <td className="py-2 pl-2 pr-5 text-right tabular-nums font-semibold">{formatMoney(c.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.pdc.cheques.length > 40 && <p className="px-5 pt-2 text-[11px] text-slate-400">Showing the first 40. See Cheque Management for all.</p>}
              </div>
            )}
          </Panel>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Panel title="Bounced cheques" note={`${data.bounced.length} bounced, ${formatMoney(data.bouncedTotal)} back on shop balances. A bounce freezes the shop's credit automatically.`}>
              {data.bounced.length === 0 ? <p className="text-sm text-slate-500 py-4 text-center">No bounced cheques.</p> : (
                <ul className="divide-y divide-slate-100 -mx-5">
                  {data.bounced.map(b => (
                    <li key={b.id} className="px-5 py-2.5 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-slate-900 truncate">{b.shop}</p>
                        <p className="text-[11px] text-slate-500">{b.bankName || 'Bank ?'} #{b.chequeNumber || '?'} · bounced {fmtDate(b.bouncedDate)}</p>
                        {b.reason && <p className="text-[11px] text-slate-400 truncate">{b.reason}</p>}
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-[13px] font-bold text-red-600 tabular-nums">{formatMoney(b.amount)}</p>
                        {b.shopFrozen ? (
                          <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-sky-700"><Snowflake className="w-3 h-3" />Credit frozen</span>
                        ) : b.shopId && (
                          <button type="button" disabled={busy === b.shopId} onClick={() => setFreeze(b.shopId!, true, b.shop)} className="text-[10.5px] font-semibold text-blue-700 hover:underline disabled:opacity-50">Freeze credit</button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <Panel title="Shops with frozen credit" note="Cash only. Credit or cheque sales need the admin PIN until the freeze is lifted.">
              {data.frozen.length === 0 ? <p className="text-sm text-slate-500 py-4 text-center">No shop is frozen.</p> : (
                <ul className="divide-y divide-slate-100 -mx-5">
                  {data.frozen.map(f => (
                    <li key={f.id} className="px-5 py-2.5 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-slate-900 truncate flex items-center gap-1.5"><Snowflake className="w-3.5 h-3.5 text-sky-600 shrink-0" />{f.name}</p>
                        <p className="text-[11px] text-slate-500 truncate">{f.reason || 'Frozen by the office'}</p>
                        <p className="text-[11px] text-slate-400">{[f.route, f.phone, f.since && `since ${fmtDate(f.since)}`].filter(Boolean).join(' · ')}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-[12px] font-semibold tabular-nums text-slate-800">Owes {formatMoney(f.balance)}</p>
                        <button type="button" disabled={busy === f.id} onClick={() => setFreeze(f.id, false, f.name)} className="mt-0.5 px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 disabled:opacity-50">Lift freeze</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>

          <Panel
            title="Cash reconciliation"
            note="Cash handed over by drivers at day settlement, plus cash taken at the office, against cash deposits recorded in the Bank Controller (category Cash Deposit)."
            right={<PresetSwitch presets={CASH_PRESETS} value={preset} onChange={setPreset} />}
          >
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold text-slate-500">Drivers handed over</p>
                <p className="text-lg font-bold tabular-nums">{formatMoney(data.reconTotals.driverCash)}</p>
                <p className={`text-[11px] ${data.reconTotals.driverShortage < -0.5 ? 'text-red-600 font-semibold' : 'text-slate-400'}`}>
                  {data.reconTotals.driverShortage < -0.5 ? `${formatMoney(-data.reconTotals.driverShortage)} short of the bills` : data.reconTotals.driverShortage > 0.5 ? `${formatMoney(data.reconTotals.driverShortage)} over the bills` : 'Matches the bills'}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold text-slate-500">Office cash</p>
                <p className="text-lg font-bold tabular-nums">{formatMoney(data.reconTotals.officeCash)}</p>
                <p className="text-[11px] text-slate-400">Counter sales and payments at the office</p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold text-slate-500">Banked</p>
                <p className="text-lg font-bold tabular-nums">{formatMoney(data.reconTotals.banked)}</p>
                <p className="text-[11px] text-slate-400">Cash deposits in the period</p>
              </div>
              <div className={`rounded-xl border p-3 ${data.reconTotals.notBanked > 0.5 ? 'border-amber-300 bg-amber-50' : 'border-slate-200'}`}>
                <p className="text-[11px] font-semibold text-slate-500">Cash not yet banked</p>
                <p className={`text-lg font-bold tabular-nums ${data.reconTotals.notBanked > 0.5 ? 'text-amber-800' : data.reconTotals.notBanked < -0.5 ? 'text-red-600' : ''}`}>{formatMoney(data.reconTotals.notBanked)}</p>
                <p className="text-[11px] text-slate-400">{data.reconTotals.notBanked < -0.5 ? 'More banked than collected: check entries' : `Includes ${formatMoney(data.reconTotals.opening)} from before ${fmtDate(data.from)}`}</p>
              </div>
            </div>

            <div className="overflow-x-auto -mx-5">
              <table className="w-full text-xs min-w-[760px]">
                <thead>
                  <tr className="text-left text-[10.5px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
                    <th className="py-2 pl-5 pr-2 font-semibold">Day</th>
                    <th className="py-2 px-2 font-semibold text-right">Bills say</th>
                    <th className="py-2 px-2 font-semibold text-right">Drivers handed over</th>
                    <th className="py-2 px-2 font-semibold text-right">Short / over</th>
                    <th className="py-2 px-2 font-semibold text-right">Office cash</th>
                    <th className="py-2 px-2 font-semibold text-right">Banked</th>
                    <th className="py-2 pl-2 pr-5 font-semibold text-right">Not banked (running)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recon.map(d => {
                    const quiet = !d.expected && !d.driverCash && !d.officeCash && !d.banked;
                    const hasDetail = d.lorries.length > 0 || d.deposits.length > 0;
                    return (
                      <React.Fragment key={d.date}>
                        <tr className={`border-b border-slate-100 ${quiet ? 'text-slate-300' : ''} ${hasDetail ? 'cursor-pointer hover:bg-slate-50' : ''}`} onClick={() => hasDetail && setOpenDay(openDay === d.date ? null : d.date)}>
                          <td className="py-2 pl-5 pr-2 font-semibold">
                            <span className="inline-flex items-center gap-1">
                              {hasDetail ? (openDay === d.date ? <ChevronDown className="w-3.5 h-3.5 text-slate-400" /> : <ChevronRight className="w-3.5 h-3.5 text-slate-400" />) : <span className="w-3.5" />}
                              {new Date(d.date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}
                            </span>
                          </td>
                          <td className="py-2 px-2 text-right tabular-nums">{formatMoney(d.expected)}</td>
                          <td className="py-2 px-2 text-right tabular-nums">{formatMoney(d.driverCash)}</td>
                          <td className={`py-2 px-2 text-right tabular-nums font-semibold ${d.driverShortage < -0.5 ? 'text-red-600' : d.driverShortage > 0.5 ? 'text-emerald-700' : ''}`}>
                            {Math.abs(d.driverShortage) < 0.5 ? '—' : formatMoney(d.driverShortage)}
                          </td>
                          <td className="py-2 px-2 text-right tabular-nums">{formatMoney(d.officeCash)}</td>
                          <td className="py-2 px-2 text-right tabular-nums">{formatMoney(d.banked)}</td>
                          <td className={`py-2 pl-2 pr-5 text-right tabular-nums font-semibold ${d.notBankedRunning > 0.5 ? 'text-amber-700' : d.notBankedRunning < -0.5 ? 'text-red-600' : ''}`}>{formatMoney(d.notBankedRunning)}</td>
                        </tr>
                        {openDay === d.date && (
                          <tr className="bg-slate-50/70 border-b border-slate-100">
                            <td colSpan={7} className="px-5 py-2.5 text-[11.5px] space-y-1">
                              {d.lorries.map(l => (
                                <p key={l.loadingNumber} className="flex flex-wrap gap-x-3">
                                  <span className="font-semibold text-slate-800">{l.vehicle} ({l.driver})</span>
                                  <span>bills {formatMoney(l.expected)}</span><span>handed over {formatMoney(l.handedOver)}</span>
                                  <span className={l.shortage < -0.5 ? 'text-red-600 font-semibold' : l.shortage > 0.5 ? 'text-emerald-700' : 'text-slate-400'}>
                                    {Math.abs(l.shortage) < 0.5 ? 'exact' : l.shortage < 0 ? `short ${formatMoney(-l.shortage)}` : `over ${formatMoney(l.shortage)}`}
                                  </span>
                                  <span className="text-slate-400">{l.loadingNumber}</span>
                                </p>
                              ))}
                              {d.deposits.map((dp, i) => (
                                <p key={i} className="text-slate-600"><Landmark className="w-3 h-3 inline mr-1 text-slate-400" />Deposited {formatMoney(dp.amount)} to {dp.account}{dp.reference ? ` (slip ${dp.reference})` : ''}</p>
                              ))}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-slate-400 mt-3">"Bills say" is the cash on the lorry's bills less route expenses paid from it. The running total starts with the cash not banked before the first day shown.</p>
          </Panel>
        </>
      )}
    </div>
  );
};

// =====================================================================================
// PAGE
// =====================================================================================

const TABS: { id: Tab; label: string; icon: React.ElementType }[] = [
  { id: 'routes', label: 'Route profitability', icon: TrendingUp },
  { id: 'incentives', label: 'Rep incentives', icon: Trophy },
  { id: 'cash', label: 'Cheques & cash', icon: Landmark }
];

export const ProfitControl: React.FC = () => {
  const [tab, setTab] = useState<Tab>('routes');
  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
      <div className="border-b border-slate-200/80 pb-4">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#1D1D1F]">Profit &amp; Control</h1>
        <p className="text-slate-500 text-xs sm:text-sm mt-1">Margin and cost to serve per route, rep incentives, and cheque and cash control.</p>
        <div className="flex gap-1 mt-4 -mb-[17px] overflow-x-auto">
          {TABS.map(t => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-semibold border-b-2 whitespace-nowrap transition ${tab === t.id ? 'border-blue-600 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
              <t.icon className="w-4 h-4" />{t.label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'routes' && <RouteProfitTab />}
      {tab === 'incentives' && <IncentivesTab />}
      {tab === 'cash' && <CashTab />}
    </div>
  );
};

