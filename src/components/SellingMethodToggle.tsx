import React from 'react';
import { Loader2 } from 'lucide-react';
import { SalesMethod } from '../types';

const OPTIONS: { id: SalesMethod; label: string }[] = [
  { id: 'ON_DELIVERY', label: 'On delivery' },
  { id: 'PRE_ORDER', label: 'Pre-order' }
];

/** ( On delivery ) ( Pre-order ): how reps sell. */
export const SellingMethodToggle: React.FC<{
  value: SalesMethod;
  onChange: (method: SalesMethod) => void;
  busy?: boolean;
  label?: string;
}> = ({ value, onChange, busy, label = 'Selling method' }) => (
  <div className="flex items-center justify-between gap-3">
    <span className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
      {label}
      {busy && <Loader2 className="w-3 h-3 animate-spin" />}
    </span>
    <div className="inline-flex p-0.5 rounded-full bg-slate-100">
      {OPTIONS.map(o => (
        <button
          key={o.id}
          type="button"
          disabled={busy}
          onClick={() => o.id !== value && onChange(o.id)}
          className={`px-3 py-1 rounded-full text-[11px] font-bold transition-colors ${
            value === o.id ? 'bg-[#0E5530] text-white' : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  </div>
);
