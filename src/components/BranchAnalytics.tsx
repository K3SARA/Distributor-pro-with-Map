import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, LabelList
} from 'recharts';
import { BarChart3, Table2 } from 'lucide-react';
import { BranchAnalyticsService, BranchAnalyticsData, BranchUnitStats } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import {
  SERIES, NEUTRAL, BLUE, INK, compact, axisProps, NameTick, legendText, Card, Empty, tipStyle,
  SwatchLegend, PeriodSwitch, StatTiles, HBars, barsHeightFor
} from './analytics/chartKit';

/** Compares this distributor's own lorries/reps (and the counter) and routes. */
export const BranchAnalytics: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [days, setDays] = useState<number>(30);
  const [data, setData] = useState<BranchAnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await BranchAnalyticsService.get(days));
    } catch (e: any) {
      setError(e?.response?.data?.error || e?.message || 'Could not load analytics');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => { load(); }, [load]);

  const units = data?.units || [];
  const routes = data?.routes || [];

  // Colour follows the lorry (its place in the lorry list); the counter is neutral grey.
  const colorOf = useMemo(() => {
    const m: Record<string, string> = {};
    let i = 0;
    units.forEach(u => { m[u.id] = u.kind === 'COUNTER' ? NEUTRAL : SERIES[i++ % SERIES.length]; });
    return m;
  }, [units]);

  const totals = useMemo(() => units.reduce((t, u) => ({
    sales: t.sales + u.sales, bills: t.bills + u.bills, collections: t.collections + u.collections, expenses: t.expenses + u.expenses
  }), { sales: 0, bills: 0, collections: 0, expenses: 0 }), [units]);
  const owed = useMemo(() => routes.reduce((a, r) => a + r.outstanding, 0), [routes]);

  const hasSales = totals.sales > 0;
  const bySales = useMemo(() => [...units].sort((a, b) => b.sales - a.sales), [units]);
  const lorriesOnly = useMemo(() => units.filter(u => u.kind === 'LORRY'), [units]);
  const unitBars = (rows: BranchUnitStats[], pick: (u: BranchUnitStats) => number, tip?: (u: BranchUnitStats) => string) =>
    [...rows].sort((a, b) => pick(b) - pick(a)).map(u => ({ key: u.id, name: u.name, value: pick(u), color: colorOf[u.id], tip: tip?.(u) }));

  const unitsHeight = barsHeightFor(units.length);
  const lorriesHeight = barsHeightFor(lorriesOnly.length);
  const routesHeight = barsHeightFor(routes.length);
  const withTarget = lorriesOnly.filter(u => u.targetPct !== null);

  const trendLabel = (iso: string) => {
    const dt = new Date(iso + 'T00:00:00');
    const s = dt.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return data?.bucket === 'week' ? `Wk of ${s}` : s;
  };
  const moneyTip = (v: any) => formatMoney(Number(v));
  const legendItems = units.map(u => ({ key: u.id, name: u.name, color: colorOf[u.id] }));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-blue-600" /> Lorry and route comparison
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {data ? `${new Date(data.from).toLocaleDateString()} – ${new Date(data.to).toLocaleDateString()}` : 'How each lorry, rep and route is doing'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <PeriodSwitch value={days} onChange={setDays} />
          <button
            type="button"
            onClick={() => setShowTable(s => !s)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition ${showTable ? 'bg-blue-50 border-blue-200 text-blue-700' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}
          >
            <Table2 className="w-3.5 h-3.5" /> Table
          </button>
        </div>
      </div>

      {error && <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>}
      {loading && !data && <div className="h-40 rounded-2xl bg-slate-100 animate-pulse" />}

      {data && (
        <>
          <StatTiles tiles={[
            { k: 'Sales', v: formatMoney(totals.sales), s: `${totals.bills} bills` },
            { k: 'Collected from shops', v: formatMoney(totals.collections), s: 'Payments on old bills' },
            { k: 'Owed by shops now', v: formatMoney(owed), s: `${routes.reduce((a, r) => a + r.customers, 0)} shops` },
            { k: 'Expenses', v: formatMoney(totals.expenses), s: totals.sales > 0 ? `${Math.round((totals.expenses / totals.sales) * 100)}% of sales` : 'In this period' }
          ]} />

          {showTable && (
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-500">
                  <tr>
                    {['Lorry / rep', 'Sales', 'Bills', 'Avg bill', 'Cash', 'Cheque', 'Credit', 'Collected', 'Returns', 'Expenses', 'Month target', 'Stock on lorry'].map(h => (
                      <th key={h} className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700 tabular-nums">
                  {bySales.map(u => (
                    <tr key={u.id}>
                      <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">
                        <span className="inline-block w-2 h-2 rounded-sm mr-2" style={{ background: colorOf[u.id] }} />{u.name}
                      </td>
                      <td className="px-3 py-2">{formatMoney(u.sales)}</td>
                      <td className="px-3 py-2">{u.bills}</td>
                      <td className="px-3 py-2">{formatMoney(u.avgBill)}</td>
                      <td className="px-3 py-2">{formatMoney(u.cashSales)}</td>
                      <td className="px-3 py-2">{formatMoney(u.chequeSales)}</td>
                      <td className="px-3 py-2">{formatMoney(u.creditSales)}</td>
                      <td className="px-3 py-2">{formatMoney(u.collections)}</td>
                      <td className="px-3 py-2">{u.returnRate}%</td>
                      <td className="px-3 py-2">{formatMoney(u.expenses)}</td>
                      <td className="px-3 py-2">{u.targetPct !== null ? `${u.targetPct}%` : '—'}</td>
                      <td className="px-3 py-2">{u.kind === 'LORRY' ? `${u.stockUnits} units` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <table className="w-full text-xs border-t border-slate-200">
                <thead className="bg-slate-50 text-slate-500">
                  <tr>
                    {['Route', 'Sales', 'Shops', 'Shops buying', 'Owed now', 'Credit used'].map(h => (
                      <th key={h} className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700 tabular-nums">
                  {routes.map(r => (
                    <tr key={r.id}>
                      <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">{r.name}</td>
                      <td className="px-3 py-2">{formatMoney(r.sales)}</td>
                      <td className="px-3 py-2">{r.customers}</td>
                      <td className="px-3 py-2">{r.activeCustomers} ({r.coverage}%)</td>
                      <td className="px-3 py-2">{formatMoney(r.outstanding)}</td>
                      <td className="px-3 py-2">{r.creditLimit > 0 ? `${Math.round((r.outstanding / r.creditLimit) * 100)}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* 1. Sales over time per lorry */}
            <Card wide title="Sales over time" note={`${data.bucket === 'week' ? 'Weekly' : 'Daily'} sales for each lorry. Hover to compare a ${data.bucket}.`} height={300}>
              {hasSales ? (
                <div className="h-full flex flex-col gap-3">
                  <SwatchLegend items={legendItems} />
                  <div className="flex-1 min-h-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={data.trend} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                        <CartesianGrid stroke={INK.grid} vertical={false} />
                        <XAxis dataKey="date" tickFormatter={trendLabel} {...axisProps} minTickGap={24} />
                        <YAxis tickFormatter={compact} {...axisProps} axisLine={false} width={48} />
                        <Tooltip contentStyle={tipStyle} labelFormatter={(l) => trendLabel(String(l))} formatter={moneyTip} />
                        {units.map(u => (
                          <Line key={u.id} type="linear" dataKey={u.id} name={u.name} stroke={colorOf[u.id]} strokeWidth={2}
                            dot={false} activeDot={{ r: 5, stroke: '#fff', strokeWidth: 2 }} />
                        ))}
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              ) : <Empty />}
            </Card>

            {/* 2. Ranking */}
            <Card height={unitsHeight} title="Who sells the most" note="Total sales by lorry and rep, highest first.">
              {hasSales ? (
                <HBars rows={unitBars(units, u => u.sales, u => `${formatMoney(u.sales)} · ${u.bills} bills`)} label={compact} tipLabel="Sales" />
              ) : <Empty />}
            </Card>

            {/* 3. Target */}
            <Card height={barsHeightFor(withTarget.length)} title="Monthly target reached" note="This month's sales as a share of each rep's monthly target. The dashed line is 100%.">
              {withTarget.length > 0 ? (
                <HBars
                  rows={unitBars(withTarget, u => u.targetPct || 0, u => `${formatMoney(u.monthSales)} of ${formatMoney(u.monthlyTarget)}`)}
                  label={(v) => `${Math.round(v)}%`}
                  tipLabel="This month"
                  max={Math.max(100, ...withTarget.map(u => u.targetPct || 0))}
                  target={100}
                  track
                />
              ) : <Empty text="No monthly targets set for reps." />}
            </Card>

            {/* 4. Payment mix */}
            <Card height={unitsHeight + 40} title="How shops pay" note="Share of each lorry's sales paid in cash, by cheque, or left on credit.">
              {hasSales ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={bySales.map(u => {
                      const t = u.cashSales + u.chequeSales + u.creditSales;
                      const pct = (v: number) => (t > 0 ? Math.round((v / t) * 1000) / 10 : 0);
                      return { name: u.name, Cash: pct(u.cashSales), Cheque: pct(u.chequeSales), Credit: pct(u.creditSales) };
                    })}
                    layout="vertical" margin={{ top: 0, right: 12, left: 0, bottom: 0 }} barCategoryGap={6}
                  >
                    <XAxis type="number" domain={[0, 100]} tickFormatter={(v) => `${v}%`} {...axisProps} />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip contentStyle={tipStyle} cursor={{ fill: '#f1f5f9' }} formatter={(v: any) => `${v}%`} />
                    <Legend iconType="square" iconSize={10} wrapperStyle={{ fontSize: 12 }} formatter={legendText} />
                    <Bar dataKey="Cash" stackId="p" fill={BLUE.dark} stroke="#fff" strokeWidth={1} maxBarSize={22} />
                    <Bar dataKey="Cheque" stackId="p" fill={BLUE.mid} stroke="#fff" strokeWidth={1} maxBarSize={22} />
                    <Bar dataKey="Credit" stackId="p" fill={BLUE.light} stroke="#fff" strokeWidth={1} radius={[0, 4, 4, 0]} maxBarSize={22} />
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty />}
            </Card>

            {/* 5. Credit given vs collected */}
            <Card height={Math.max(170, units.length * 56 + 50)} title="Credit given vs money collected" note="Credit sales each lorry made beside the payments it collected from shops.">
              {hasSales || totals.collections > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={bySales.map(u => ({ name: u.name, 'Credit given': u.creditSales, Collected: u.collections }))}
                    layout="vertical" margin={{ top: 0, right: 16, left: 0, bottom: 0 }} barGap={2} barCategoryGap={10}
                  >
                    <CartesianGrid stroke={INK.grid} horizontal={false} />
                    <XAxis type="number" tickFormatter={compact} {...axisProps} />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip contentStyle={tipStyle} cursor={{ fill: '#f1f5f9' }} formatter={moneyTip} />
                    <Legend iconType="square" iconSize={10} wrapperStyle={{ fontSize: 12 }} formatter={legendText} />
                    <Bar dataKey="Credit given" fill={BLUE.light} radius={[0, 4, 4, 0]} maxBarSize={16} />
                    <Bar dataKey="Collected" fill={BLUE.dark} radius={[0, 4, 4, 0]} maxBarSize={16} />
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty />}
            </Card>

            {/* 6. Owed by route */}
            <Card height={routesHeight} title="Money owed by route" note="What shops on each route owe today. Hover for how much of their credit limit is used.">
              {owed > 0 ? (
                <HBars
                  rows={[...routes].sort((a, b) => b.outstanding - a.outstanding).map(r => ({
                    key: r.id, name: r.name, value: r.outstanding, color: BLUE.single,
                    tip: `${formatMoney(r.outstanding)}${r.creditLimit > 0 ? ` (${Math.round((r.outstanding / r.creditLimit) * 100)}% of limit)` : ''}`
                  }))}
                  label={compact}
                  tipLabel="Owed"
                />
              ) : <Empty text="No shop owes money right now." />}
            </Card>

            {/* 7. Shops buying by route */}
            <Card height={routesHeight} title="Shops buying, by route" note="Share of each route's shops that bought at least once in the period.">
              {routes.some(r => r.customers > 0) ? (
                <HBars
                  rows={[...routes].sort((a, b) => b.coverage - a.coverage).map(r => ({
                    key: r.id, name: r.name, value: r.coverage, color: BLUE.single, tip: `${r.coverage}% · ${r.activeCustomers} of ${r.customers} shops`
                  }))}
                  label={(v) => `${v}%`}
                  tipLabel="Buying"
                  max={100}
                  track
                />
              ) : <Empty text="No shops yet." />}
            </Card>

            {/* 8. Returns */}
            <Card height={unitsHeight} title="Returns" note="Returned goods as a share of each lorry's sales. Lower is better.">
              {hasSales ? (
                <HBars rows={unitBars(units, u => u.returnRate, u => `${u.returnRate}% · ${formatMoney(u.returns)}`)} label={(v) => `${v}%`} tipLabel="Returns" />
              ) : <Empty />}
            </Card>

            {/* 9. Expenses */}
            <Card height={unitsHeight} title="Expenses" note="Fuel, allowances and other costs for each lorry. Hover for the share of its sales.">
              {totals.expenses > 0 ? (
                <HBars rows={unitBars(units, u => u.expenses, u => `${formatMoney(u.expenses)} · ${u.expenseRate}% of sales`)} label={compact} tipLabel="Expenses" />
              ) : <Empty text="No expenses in this period." />}
            </Card>

            {/* 10. Stock on lorries vs warehouse */}
            <Card height={barsHeightFor(lorriesOnly.length + 1)} title="Stock right now" note="Value of stock on each lorry and in your warehouse, at selling price. Hover for units.">
              {data.warehouse.value > 0 || lorriesOnly.some(u => u.stockValue > 0) ? (
                <HBars
                  rows={[
                    { key: 'WAREHOUSE', name: 'Warehouse', value: data.warehouse.value, color: NEUTRAL, tip: `${formatMoney(data.warehouse.value)} · ${data.warehouse.units} units` },
                    ...unitBars(lorriesOnly, u => u.stockValue, u => `${formatMoney(u.stockValue)} · ${u.stockUnits} units`)
                  ]}
                  label={compact}
                  tipLabel="Stock"
                />
              ) : <Empty text="No stock recorded." />}
            </Card>

            {/* 11. Best sellers split by lorry */}
            <Card title="Best-selling products" note="Top products by sales value, split by the lorry that sold them." height={Math.max(unitsHeight + 30, data.topProducts.length * 40 + 70)}>
              {data.topProducts.length > 0 ? (
                <div className="h-full flex flex-col gap-3">
                  <SwatchLegend items={legendItems} />
                  <div className="flex-1 min-h-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={data.topProducts.map(p => ({ name: p.name, total: p.total, ...p.byUnit }))}
                        layout="vertical" margin={{ top: 0, right: 64, left: 0, bottom: 0 }} barCategoryGap={8}
                      >
                        <XAxis type="number" hide />
                        <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                        <Tooltip contentStyle={tipStyle} cursor={{ fill: '#f1f5f9' }} formatter={moneyTip} />
                        {units.map((u, i) => (
                          <Bar key={u.id} dataKey={u.id} name={u.name} stackId="t" fill={colorOf[u.id]} stroke="#fff" strokeWidth={1} maxBarSize={22}
                            radius={i === units.length - 1 ? [0, 4, 4, 0] : 0}>
                            {i === units.length - 1 && (
                              <LabelList dataKey="total" position="right" formatter={(v: any) => compact(Number(v))} style={{ fill: INK.secondary, fontSize: 11 }} />
                            )}
                          </Bar>
                        ))}
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              ) : <Empty />}
            </Card>
          </div>
        </>
      )}
    </div>
  );
};
