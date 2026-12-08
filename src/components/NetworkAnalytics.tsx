import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, Cell, LabelList
} from 'recharts';
import { BarChart3, Table2 } from 'lucide-react';
import { EnterpriseSupplierService, NetworkAnalyticsData, NetworkDistributorStats } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { SERIES, BLUE, INK, PERIODS, compact, axisProps, NameTick, legendText, Card, Empty, tipStyle } from './analytics/chartKit';


export const NetworkAnalytics: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [days, setDays] = useState<number>(30);
  const [data, setData] = useState<NetworkAnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await EnterpriseSupplierService.getAnalytics(days));
    } catch (e: any) {
      setError(e?.response?.data?.error || e?.message || 'Could not load analytics');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => { load(); }, [load]);

  const dists = data?.distributors || [];
  // Colour follows the distributor (its position in code order), never its rank in a chart.
  const colorOf = useMemo(() => {
    const m: Record<string, string> = {};
    dists.forEach((d, i) => { m[d.id] = SERIES[i % SERIES.length]; });
    return m;
  }, [dists]);
  const label = (d: NetworkDistributorStats) => d.name;

  const totals = useMemo(() => dists.reduce((t, d) => ({
    sales: t.sales + d.sales, bills: t.bills + d.bills, collections: t.collections + d.collections,
    outstanding: t.outstanding + d.outstanding, stockValue: t.stockValue + d.stockValue
  }), { sales: 0, bills: 0, collections: 0, outstanding: 0, stockValue: 0 }), [dists]);

  const bySales = useMemo(() => [...dists].sort((a, b) => b.sales - a.sales), [dists]);
  const hasSales = totals.sales > 0;
  const barsHeight = Math.max(150, dists.length * 44 + 30);

  const paymentMix = useMemo(() => bySales.map(d => {
    const t = d.cashSales + d.chequeSales + d.creditSales;
    const pct = (v: number) => (t > 0 ? Math.round((v / t) * 1000) / 10 : 0);
    return { name: label(d), Cash: pct(d.cashSales), Cheque: pct(d.chequeSales), Credit: pct(d.creditSales), raw: d };
  }), [bySales]);

  const trendLabel = (iso: string) => {
    const dt = new Date(iso + 'T00:00:00');
    const s = dt.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return data?.bucket === 'week' ? `Wk of ${s}` : s;
  };

  const moneyTip = (v: any) => formatMoney(Number(v));

  const legendFor = (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600">
      {dists.map(d => (
        <span key={d.id} className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: colorOf[d.id] }} />
          {d.name}
        </span>
      ))}
    </div>
  );

  return (
    <div className="space-y-5">
      {/* Heading + one row of filters */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-blue-600" /> Distributor comparison
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {data ? `${new Date(data.from).toLocaleDateString()} – ${new Date(data.to).toLocaleDateString()}` : 'Sales, money and stock across every distributor'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-xl bg-slate-100 p-1">
            {PERIODS.map(p => (
              <button
                key={p}
                type="button"
                onClick={() => setDays(p)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${days === p ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'}`}
              >
                {p} days
              </button>
            ))}
          </div>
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
          {/* Headline numbers */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { k: 'Network sales', v: formatMoney(totals.sales), s: `${totals.bills} bills` },
              { k: 'Collected from shops', v: formatMoney(totals.collections), s: 'Payments on old bills' },
              { k: 'Owed by shops now', v: formatMoney(totals.outstanding), s: 'All distributors' },
              { k: 'Branch stock value', v: formatMoney(totals.stockValue), s: 'At selling price' }
            ].map(t => (
              <div key={t.k} className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-4">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t.k}</p>
                <p className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{t.v}</p>
                <p className="text-[11px] text-slate-400 mt-0.5">{t.s}</p>
              </div>
            ))}
          </div>

          {showTable && (
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-500">
                  <tr>
                    {['Distributor', 'Sales', 'Bills', 'Avg bill', 'Cash', 'Cheque', 'Credit', 'Collected', 'Owed now', 'Credit used', 'Returns', 'Shops buying', 'Reps', 'Stock value'].map(h => (
                      <th key={h} className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700 tabular-nums">
                  {bySales.map(d => (
                    <tr key={d.id}>
                      <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">
                        <span className="inline-block w-2 h-2 rounded-sm mr-2" style={{ background: colorOf[d.id] }} />{d.name}
                      </td>
                      <td className="px-3 py-2">{formatMoney(d.sales)}</td>
                      <td className="px-3 py-2">{d.bills}</td>
                      <td className="px-3 py-2">{formatMoney(d.avgBill)}</td>
                      <td className="px-3 py-2">{formatMoney(d.cashSales)}</td>
                      <td className="px-3 py-2">{formatMoney(d.chequeSales)}</td>
                      <td className="px-3 py-2">{formatMoney(d.creditSales)}</td>
                      <td className="px-3 py-2">{formatMoney(d.collections)}</td>
                      <td className="px-3 py-2">{formatMoney(d.outstanding)}</td>
                      <td className="px-3 py-2">{d.creditLimit > 0 ? `${Math.round((d.outstanding / d.creditLimit) * 100)}%` : '—'}</td>
                      <td className="px-3 py-2">{d.returnRate}%</td>
                      <td className="px-3 py-2">{d.activeCustomers} / {d.customers}</td>
                      <td className="px-3 py-2">{d.reps}</td>
                      <td className="px-3 py-2">{formatMoney(d.stockValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* 1. Trend over time */}
            <Card wide title="Sales over time" note={`${data.bucket === 'week' ? 'Weekly' : 'Daily'} sales for each distributor. Hover to compare a ${data.bucket}.`} height={300}>
              {hasSales ? (
                <div className="h-full flex flex-col gap-3">
                  {legendFor}
                  <div className="flex-1 min-h-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={data.trend} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                        <CartesianGrid stroke={INK.grid} vertical={false} />
                        <XAxis dataKey="date" tickFormatter={trendLabel} {...axisProps} minTickGap={24} />
                        <YAxis tickFormatter={compact} {...axisProps} axisLine={false} width={48} />
                        <Tooltip contentStyle={tipStyle} labelFormatter={(l) => trendLabel(String(l))} formatter={moneyTip} />
                        {dists.map(d => (
                          <Line key={d.id} type="linear" dataKey={d.id} name={d.name} stroke={colorOf[d.id]} strokeWidth={2}
                            dot={false} activeDot={{ r: 5, stroke: '#fff', strokeWidth: 2 }} />
                        ))}
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              ) : <Empty />}
            </Card>

            {/* 2. Ranking */}
            <Card height={barsHeight} title="Who sells the most" note="Total sales in the period, highest first.">
              {hasSales ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={bySales} layout="vertical" margin={{ top: 0, right: 64, left: 0, bottom: 0 }} barCategoryGap={6}>
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip contentStyle={tipStyle} cursor={{ fill: '#f1f5f9' }} formatter={moneyTip} />
                    <Bar dataKey="sales" name="Sales" radius={[0, 4, 4, 0]} maxBarSize={22}>
                      {bySales.map(d => <Cell key={d.id} fill={colorOf[d.id]} />)}
                      <LabelList dataKey="sales" position="right" formatter={(v: any) => compact(Number(v))} style={{ fill: INK.secondary, fontSize: 11 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty />}
            </Card>

            {/* 3. Payment mix */}
            <Card height={barsHeight + 40} title="How shops pay" note="Share of each distributor's sales paid in cash, by cheque, or left on credit.">
              {hasSales ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={paymentMix} layout="vertical" margin={{ top: 0, right: 12, left: 0, bottom: 0 }} barCategoryGap={6}>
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

            {/* 4. Credit given vs collected */}
            <Card height={Math.max(170, dists.length * 56 + 50)} title="Credit given vs money collected" note="Credit sales made in the period beside payments received from shops.">
              {hasSales || totals.collections > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={bySales.map(d => ({ name: label(d), 'Credit given': d.creditSales, Collected: d.collections }))} layout="vertical" margin={{ top: 0, right: 16, left: 0, bottom: 0 }} barGap={2} barCategoryGap={10}>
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

            {/* 5. Credit used */}
            <Card height={barsHeight} title="Money owed by shops" note="What shops owe each distributor today. Hover for how much of their credit limit is used.">
              {totals.outstanding > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={[...dists].sort((a, b) => b.outstanding - a.outstanding)} layout="vertical" margin={{ top: 0, right: 64, left: 0, bottom: 0 }} barCategoryGap={6}>
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip
                      contentStyle={tipStyle}
                      cursor={{ fill: '#f1f5f9' }}
                      formatter={(v: any, _n: any, item: any) => {
                        const d = item?.payload as NetworkDistributorStats;
                        const used = d?.creditLimit > 0 ? ` (${Math.round((d.outstanding / d.creditLimit) * 100)}% of limit)` : '';
                        return [`${formatMoney(Number(v))}${used}`, 'Owed'];
                      }}
                    />
                    <Bar dataKey="outstanding" radius={[0, 4, 4, 0]} maxBarSize={22}>
                      {[...dists].sort((a, b) => b.outstanding - a.outstanding).map(d => <Cell key={d.id} fill={colorOf[d.id]} />)}
                      <LabelList dataKey="outstanding" position="right" formatter={(v: any) => compact(Number(v))} style={{ fill: INK.secondary, fontSize: 11 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty text="No shop owes money right now." />}
            </Card>

            {/* 6. Stock */}
            <Card height={barsHeight} title="Stock held at each branch" note="Value of branch stock at selling price. Hover for units.">
              {totals.stockValue > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={[...dists].sort((a, b) => b.stockValue - a.stockValue)} layout="vertical" margin={{ top: 0, right: 64, left: 0, bottom: 0 }} barCategoryGap={6}>
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip
                      contentStyle={tipStyle}
                      cursor={{ fill: '#f1f5f9' }}
                      formatter={(v: any, _n: any, item: any) => [`${formatMoney(Number(v))} · ${item?.payload?.stockUnits ?? 0} units`, 'Stock']}
                    />
                    <Bar dataKey="stockValue" radius={[0, 4, 4, 0]} maxBarSize={22}>
                      {[...dists].sort((a, b) => b.stockValue - a.stockValue).map(d => <Cell key={d.id} fill={colorOf[d.id]} />)}
                      <LabelList dataKey="stockValue" position="right" formatter={(v: any) => compact(Number(v))} style={{ fill: INK.secondary, fontSize: 11 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty text="No branch stock recorded." />}
            </Card>

            {/* 7. Reach */}
            <Card height={barsHeight} title="Shops buying" note="Share of each distributor's shops that bought at least once in the period.">
              {dists.some(d => d.customers > 0) ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={[...dists].sort((a, b) => b.coverage - a.coverage)} layout="vertical" margin={{ top: 0, right: 48, left: 0, bottom: 0 }} barCategoryGap={6}>
                    <XAxis type="number" domain={[0, 100]} hide />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip
                      contentStyle={tipStyle}
                      cursor={{ fill: '#f1f5f9' }}
                      formatter={(v: any, _n: any, item: any) => [`${v}% · ${item?.payload?.activeCustomers} of ${item?.payload?.customers} shops`, 'Buying']}
                    />
                    <Bar dataKey="coverage" radius={[0, 4, 4, 0]} maxBarSize={22} background={{ fill: '#f1f5f9', radius: 4 }}>
                      {[...dists].sort((a, b) => b.coverage - a.coverage).map(d => <Cell key={d.id} fill={colorOf[d.id]} />)}
                      <LabelList dataKey="coverage" position="right" formatter={(v: any) => `${v}%`} style={{ fill: INK.secondary, fontSize: 11 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty text="No shops yet." />}
            </Card>

            {/* 8. Returns */}
            <Card height={barsHeight} title="Returns" note="Returned goods as a share of each distributor's sales. Lower is better.">
              {hasSales ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={[...dists].sort((a, b) => b.returnRate - a.returnRate)} layout="vertical" margin={{ top: 0, right: 48, left: 0, bottom: 0 }} barCategoryGap={6}>
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                    <Tooltip
                      contentStyle={tipStyle}
                      cursor={{ fill: '#f1f5f9' }}
                      formatter={(v: any, _n: any, item: any) => [`${v}% · ${formatMoney(item?.payload?.returns)}`, 'Returns']}
                    />
                    <Bar dataKey="returnRate" radius={[0, 4, 4, 0]} maxBarSize={22}>
                      {[...dists].sort((a, b) => b.returnRate - a.returnRate).map(d => <Cell key={d.id} fill={colorOf[d.id]} />)}
                      <LabelList dataKey="returnRate" position="right" formatter={(v: any) => `${v}%`} style={{ fill: INK.secondary, fontSize: 11 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              ) : <Empty />}
            </Card>

            {/* 9. Top products split by distributor */}
            <Card title="Best-selling products" note="Top products by sales value, split by the distributor that sold them." height={Math.max(barsHeight + 30, data.topProducts.length * 40 + 70)}>
              {data.topProducts.length > 0 ? (
                <div className="h-full flex flex-col gap-3">
                  {legendFor}
                  <div className="flex-1 min-h-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={data.topProducts.map(p => ({ name: p.name, total: p.total, ...p.byDist }))}
                        layout="vertical"
                        margin={{ top: 0, right: 64, left: 0, bottom: 0 }}
                        barCategoryGap={8}
                      >
                        <XAxis type="number" hide />
                        <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
                        <Tooltip contentStyle={tipStyle} cursor={{ fill: '#f1f5f9' }} formatter={moneyTip} />
                        {dists.map((d, i) => (
                          <Bar key={d.id} dataKey={d.id} name={d.name} stackId="t" fill={colorOf[d.id]} stroke="#fff" strokeWidth={1} maxBarSize={22}
                            radius={i === dists.length - 1 ? [0, 4, 4, 0] : 0}>
                            {i === dists.length - 1 && (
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
