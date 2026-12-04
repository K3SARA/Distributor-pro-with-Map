import React from 'react';
import { Minus, Plus } from 'lucide-react';

/** − N + control. Tap the number to type. Never goes below 0 or above max. */
export const QtyStepper: React.FC<{ value: number; max: number; onChange: (v: number) => void; small?: boolean }> = ({ value, max, onChange, small }) => {
  const set = (v: number) => onChange(Math.max(0, Math.min(max, Number.isFinite(v) ? Math.floor(v) : 0)));
  const size = small ? 'w-7 h-7' : 'w-9 h-9';
  return (
    <div className="inline-flex items-center rounded-2xl bg-slate-100 p-0.5">
      <button type="button" onClick={() => set(value - 1)} disabled={value <= 0}
        className={`${size} rounded-xl flex items-center justify-center text-slate-600 active:scale-90 disabled:opacity-30`} aria-label="Less">
        <Minus className="w-4 h-4" />
      </button>
      <input
        type="number" inputMode="numeric" value={value}
        onChange={e => set(parseInt(e.target.value, 10))}
        onFocus={e => e.target.select()}
        className={`${small ? 'w-9 text-sm' : 'w-11 text-base'} bg-transparent text-center font-bold text-slate-900 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`}
      />
      <button type="button" onClick={() => set(value + 1)} disabled={value >= max}
        className={`${size} rounded-xl flex items-center justify-center text-[#0E5530] active:scale-90 disabled:opacity-30`} aria-label="More">
        <Plus className="w-4 h-4" />
      </button>
    </div>
  );
};
