import React from 'react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, Cell, LabelList, ReferenceLine } from 'recharts';

/* Shared look for the comparison charts (head office and distributor dashboards).
 * Colour rules:
 * - Each compared item (distributor, lorry) keeps ONE colour in every chart, fixed by its list order, never by rank.
 * - Parts of a whole (cash / cheque / credit) and paired money (credit vs collected) use one blue ramp.
 * - A single-series chart (e.g. routes) uses one blue; the axis names the items.
 * - Text is always grey/black ink, never the series colour. */
export const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
export const NEUTRAL = '#9ca3af'; // "Counter", "Warehouse", "Other"
export const BLUE = { dark: '#1757ac', mid: '#338ced', light: '#84b9f3', single: '#257de0' };
export const INK = { primary: '#191919', secondary: '#666666', grid: '#e5e7eb' };
export const PERIODS = [7, 30, 90] as const;

export const compact = (n: number) => {
  const a = Math.abs(n);
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(a >= 10_000_000 ? 0 : 1)}M`;
  if (a >= 1_000) return `${(n / 1_000).toFixed(a >= 100_000 ? 0 : 1)}K`;
  return `${Math.round(n)}`;
};

export const axisProps = {
  tick: { fill: INK.secondary, fontSize: 11 },
  axisLine: { stroke: INK.grid },
  tickLine: false
} as const;

export const tipStyle = { borderRadius: 12, border: '1px solid #e2e8f0', fontSize: 12, boxShadow: '0 8px 24px rgba(15,23,42,0.08)' };

/** One-line names on a side axis; the full name shows on hover. */
export const NameTick: React.FC<any> = ({ x, y, payload }) => {
  const full = String(payload?.value ?? '');
  const short = full.length > 18 ? full.slice(0, 17) + '…' : full;
  return (
    <text x={x} y={y} dy={4} textAnchor="end" fill={INK.secondary} fontSize={11}>
      <title>{full}</title>
      {short}
    </text>
  );
};

/** Legend text stays in ink; only the swatch carries the colour. */
export const legendText = (value: string) => <span style={{ color: INK.secondary }}>{value}</span>;

export const Card: React.FC<{ title: string; note: string; wide?: boolean; children: React.ReactNode; height?: number }> = ({ title, note, wide, children, height = 260 }) => (
  <section className={`bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 ${wide ? 'lg:col-span-2' : ''}`}>
    <h3 className="text-sm font-bold text-slate-900">{title}</h3>
    <p className="text-xs text-slate-500 mt-0.5 mb-4">{note}</p>
    <div style={{ height }}>{children}</div>
  </section>
);

export const Empty: React.FC<{ text?: string }> = ({ text = 'No sales in this period yet.' }) => (
  <div className="h-full flex items-center justify-center text-xs text-slate-400 bg-slate-50 rounded-xl">{text}</div>
);

export const SwatchLegend: React.FC<{ items: { key: string; name: string; color: string }[] }> = ({ items }) => (
  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600">
    {items.map(i => (
      <span key={i.key} className="inline-flex items-center gap-1.5">
        <span className="w-2.5 h-2.5 rounded-sm" style={{ background: i.color }} />
        {i.name}
      </span>
    ))}
  </div>
);

export const PeriodSwitch: React.FC<{ value: number; onChange: (d: number) => void }> = ({ value, onChange }) => (
  <div className="inline-flex rounded-xl bg-slate-100 p-1">
    {PERIODS.map(p => (
      <button
        key={p}
        type="button"
        onClick={() => onChange(p)}
        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${value === p ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'}`}
      >
        {p} days
      </button>
    ))}
  </div>
);

export const StatTiles: React.FC<{ tiles: { k: string; v: string; s: string }[] }> = ({ tiles }) => (
  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
    {tiles.map(t => (
      <div key={t.k} className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-4">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t.k}</p>
        <p className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{t.v}</p>
        <p className="text-[11px] text-slate-400 mt-0.5">{t.s}</p>
      </div>
    ))}
  </div>
);

export const barsHeightFor = (count: number) => Math.max(150, count * 44 + 30);

export interface HBarRow { key: string; name: string; value: number; color: string; tip?: string }

/** Ranked horizontal bars, one per item, value at the bar end, a custom line in the hover tip. */
export const HBars: React.FC<{
  rows: HBarRow[];
  label: (v: number) => string;
  tipLabel: string;
  max?: number;
  track?: boolean;
  target?: number;
}> = ({ rows, label, tipLabel, max, track, target }) => (
  <ResponsiveContainer width="100%" height="100%">
    <BarChart data={rows} layout="vertical" margin={{ top: 0, right: 64, left: 0, bottom: 0 }} barCategoryGap={6}>
      <XAxis type="number" hide domain={max !== undefined ? [0, max] : [0, 'auto']} />
      <YAxis type="category" dataKey="name" {...axisProps} tick={<NameTick />} axisLine={false} width={120} />
      <Tooltip
        contentStyle={tipStyle}
        cursor={{ fill: '#f1f5f9' }}
        formatter={(v: any, _n: any, item: any) => [item?.payload?.tip || label(Number(v)), tipLabel]}
      />
      {target !== undefined && <ReferenceLine x={target} stroke={INK.secondary} strokeDasharray="3 3" />}
      <Bar dataKey="value" radius={[0, 4, 4, 0]} maxBarSize={22} background={track ? { fill: '#f1f5f9', radius: 4 } : undefined}>
        {rows.map(r => <Cell key={r.key} fill={r.color} />)}
        <LabelList dataKey="value" position="right" formatter={(v: any) => label(Number(v))} style={{ fill: INK.secondary, fontSize: 11 }} />
      </Bar>
    </BarChart>
  </ResponsiveContainer>
);
