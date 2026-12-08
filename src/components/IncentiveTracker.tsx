import React, { useCallback, useEffect, useState } from 'react';
import { Trophy, ChevronDown, ChevronUp } from 'lucide-react';
import { IncentiveProgress, ProfitControlService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { usePolling } from '../utils/usePolling';

const PERIOD_WORD: Record<string, { adj: string; now: string }> = {
  DAILY: { adj: 'daily', now: 'today' },
  WEEKLY: { adj: 'weekly', now: 'this week' },
  MONTHLY: { adj: 'monthly', now: 'this month' }
};

/** "Case" → "cases", "Kg" → "kg". */
export const unitWord = (unit: string | undefined, n: number) => {
  const u = (unit || 'unit').toLowerCase();
  if (n === 1 || /s$/.test(u) || ['kg', 'g', 'l', 'ml'].includes(u)) return u;
  return `${u}s`;
};

const fmtNum = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 2 }));

/** The one-line nudge: what is still needed for the next reward. */
export function incentiveMessage(p: IncentiveProgress, money: (n: number) => string) {
  const w = PERIOD_WORD[p.period] || PERIOD_WORD.DAILY;
  if (!p.next) return `Top tier reached: ${money(p.earned)} ${w.adj} bonus earned ${w.now}.`;
  const r = p.next.remaining;
  const what = p.metric === 'UNITS'
    ? `Sell ${fmtNum(r)} more ${unitWord(p.product?.unit, r)} of ${p.product?.name || 'the product'}`
    : p.metric === 'SALES_VALUE'
      ? `Sell ${money(r)} more`
      : `Make ${fmtNum(r)} more bill${r === 1 ? '' : 's'}`;
  return `${what} to unlock ${p.earned > 0 ? 'the next ' : 'your '}${money(p.next.reward)} ${w.adj} bonus.`;
}

export const metricValue = (p: Pick<IncentiveProgress, 'metric' | 'product'>, n: number, money: (n: number) => string) =>
  p.metric === 'SALES_VALUE' ? money(n) : p.metric === 'BILLS' ? `${fmtNum(n)} bill${n === 1 ? '' : 's'}` : `${fmtNum(n)} ${unitWord(p.product?.unit, n)}`;

/** Progress bar with a marker per tier. */
export const IncentiveProgressCard: React.FC<{ p: IncentiveProgress; compact?: boolean }> = ({ p, compact }) => {
  const { formatMoney } = useCurrency();
  const top = p.tiers[p.tiers.length - 1]?.target || 1;
  const pct = Math.min(100, (p.achieved / top) * 100);
  const done = !p.next;
  return (
    <div className={`rounded-2xl border ${done ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200 bg-white'} ${compact ? 'p-3' : 'p-4'}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13px] font-bold text-slate-900 truncate">{p.name}</p>
          <p className="text-[11px] text-slate-500">
            {metricValue(p, p.achieved, formatMoney)} {PERIOD_WORD[p.period]?.now || ''}
          </p>
        </div>
        <span className={`shrink-0 px-2 py-0.5 rounded-lg text-[11px] font-bold tabular-nums ${p.earned > 0 ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-500'}`}>
          {p.earned > 0 ? `Earned ${formatMoney(p.earned)}` : 'Not yet earned'}
        </span>
      </div>

      <div className="relative mt-3 mb-5">
        <div className="h-2.5 rounded-full bg-slate-100 overflow-hidden">
          <div className={`h-full rounded-full transition-all duration-500 ${done ? 'bg-emerald-500' : 'bg-blue-600'}`} style={{ width: `${pct}%` }} />
        </div>
        {p.tiers.map(t => {
          const left = Math.min(100, (t.target / top) * 100);
          const reached = p.achieved >= t.target;
          // Keep labels at the ends inside the card.
          const align = left > 80 ? '-translate-x-full items-end' : left < 20 ? 'items-start' : '-translate-x-1/2 items-center';
          return (
            <div key={t.target} className={`absolute top-0 flex flex-col ${align}`} style={{ left: `${left}%` }}>
              <span className={`w-2.5 h-2.5 rounded-full border-2 ${reached ? 'bg-emerald-500 border-white' : 'bg-white border-slate-300'}`} />
              <span className={`mt-0.5 text-[9.5px] font-semibold whitespace-nowrap ${reached ? 'text-emerald-700' : 'text-slate-400'}`}>
                {fmtNum(t.target)} · {formatMoney(t.reward).replace(/\.00$/, '')}
              </span>
            </div>
          );
        })}
      </div>

      <p className={`text-[12px] font-semibold ${done ? 'text-emerald-700' : 'text-blue-700'}`}>{incentiveMessage(p, formatMoney)}</p>
    </div>
  );
};

/**
 * Rep phone: live incentive progress. Refreshes every minute while visible and whenever `refreshKey`
 * changes (after each bill).
 */
export const IncentiveTracker: React.FC<{ refreshKey?: unknown }> = ({ refreshKey }) => {
  const { formatMoney } = useCurrency();
  const [schemes, setSchemes] = useState<IncentiveProgress[]>([]);
  const [earned, setEarned] = useState(0);
  const [open, setOpen] = useState(true);

  const load = useCallback(async () => {
    try {
      const d = await ProfitControlService.myProgress();
      setSchemes(d.schemes);
      setEarned(d.earned);
    } catch { /* keep what we have; the card hides when empty */ }
  }, []);

  useEffect(() => { load(); }, [load, refreshKey]);
  usePolling(load, 60_000);

  if (!schemes.length) return null;
  const nextUp = schemes.find(s => s.next);

  return (
    <div className="bg-white border border-amber-200 rounded-2xl shadow-2xs overflow-hidden">
      <button type="button" onClick={() => setOpen(o => !o)} className="w-full flex items-center justify-between gap-2 px-3 py-2.5 bg-gradient-to-r from-amber-50 to-orange-50">
        <span className="flex items-center gap-2 min-w-0">
          <span className="w-7 h-7 rounded-lg bg-amber-500 text-white flex items-center justify-center shrink-0"><Trophy className="w-3.5 h-3.5" /></span>
          <span className="text-left min-w-0">
            <span className="block text-[11px] font-bold text-slate-900">My incentives</span>
            <span className="block text-[10.5px] text-slate-600 truncate">
              {open || !nextUp ? `${formatMoney(earned)} earned so far` : incentiveMessage(nextUp, formatMoney)}
            </span>
          </span>
        </span>
        {open ? <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" /> : <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />}
      </button>
      {open && (
        <div className="p-2.5 space-y-2">
          {schemes.map(s => <IncentiveProgressCard key={s.schemeId} p={s} compact />)}
        </div>
      )}
    </div>
  );
};
