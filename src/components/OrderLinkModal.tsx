import React, { useEffect, useState } from 'react';
import { X, Link2, Copy, Check, RefreshCw, Loader2, MessageCircle, PowerOff, ExternalLink } from 'lucide-react';
import { OrderLinkService } from '../services/api';
import { Customer } from '../types';

/** Sri Lankan number to the international form wa.me needs: 0771234567 -> 94771234567. */
export function whatsappNumber(phone?: string | null): string | null {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) {
    // A local number is 0 + 9 digits; anything else starting with 0 is a typo.
    if (d.length !== 10) return null;
    d = '94' + d.slice(1);
  } else if (d.length === 9) d = '94' + d;
  return d.length >= 10 && d.length <= 15 ? d : null;
}

const errorText = (e: any) => e?.response?.data?.error || e?.message || 'Something went wrong.';

/**
 * The shop's private order link: the shop opens it on its phone (no app, no login), reorders its
 * usual items and the order arrives as a waiting pre-order on the lorry for its route.
 */
export const OrderLinkModal: React.FC<{
  customer: Customer;
  onClose: () => void;
  onChanged?: (token: string | null) => void;
  /** false for reps: they can make and send a link, but replacing or turning it off is the office's job. */
  canManage?: boolean;
}> = ({ customer, onClose, onChanged, canManage = true }) => {
  const [token, setToken] = useState<string | null>(customer.orderLinkToken || null);
  const [busy, setBusy] = useState<'make' | 'new' | 'off' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState<'new' | 'off' | null>(null);

  const url = token ? OrderLinkService.url(token) : '';
  const wa = whatsappNumber(customer.phone);
  const message =
    `Hello ${customer.name}! You can now order from us on your phone, no app needed.\n` +
    `Open this link, pick your usual items and send the order. It comes on our lorry:\n${url}\n` +
    `Keep this link private: anyone with it can order for your shop.`;

  const run = async (kind: 'make' | 'new' | 'off') => {
    setBusy(kind);
    setError(null);
    setConfirm(null);
    try {
      if (kind === 'off') {
        await OrderLinkService.disable(customer.id);
        setToken(null);
        onChanged?.(null);
      } else {
        const t = await OrderLinkService.get(customer.id, kind === 'new');
        setToken(t);
        onChanged?.(t);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const t = document.createElement('textarea');
      t.value = url; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const sendWhatsApp = () => {
    const text = encodeURIComponent(message);
    window.open(wa ? `https://wa.me/${wa}?text=${text}` : `https://wa.me/?text=${text}`, '_blank', 'noopener');
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-end sm:items-center justify-center p-0 sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3">
          <div>
            <p className="text-lg font-bold text-slate-900 flex items-center gap-2"><Link2 className="w-5 h-5 text-emerald-700" /> Order link</p>
            <p className="text-sm text-slate-500 mt-0.5">{customer.name}</p>
          </div>
          <button onClick={onClose} className="p-2 -m-2 rounded-xl text-slate-400 hover:text-slate-700" aria-label="Close"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-5 pb-5 space-y-4">
          <p className="text-sm text-slate-600 leading-relaxed">
            The shop opens this link on its phone, no app and no login, and reorders its usual items.
            Each order arrives in <b>Pre-Orders</b> with its stock kept aside, on the lorry for the shop's route.
          </p>

          {!token ? (
            <button
              onClick={() => run('make')}
              disabled={!!busy}
              className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm disabled:opacity-50"
            >
              {busy === 'make' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />} Make order link
            </button>
          ) : (
            <>
              <div className="flex items-center gap-2 p-2 pl-3 rounded-2xl border border-slate-200 bg-slate-50">
                <span className="flex-1 min-w-0 truncate text-xs font-mono text-slate-700" title={url}>{url}</span>
                <button onClick={copy} className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100">
                  {copied ? <><Check className="w-3.5 h-3.5 text-emerald-600" /> Copied</> : <><Copy className="w-3.5 h-3.5" /> Copy</>}
                </button>
              </div>

              <button
                onClick={sendWhatsApp}
                className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl bg-[#1f9d55] hover:bg-[#188a49] text-white font-bold text-sm"
              >
                <MessageCircle className="w-4 h-4" /> Send on WhatsApp{wa ? ` to ${customer.phone}` : ''}
              </button>
              {!wa && <p className="text-xs text-amber-700 -mt-2">This shop has no valid phone number, so WhatsApp will ask you to pick the chat.</p>}

              <a href={url} target="_blank" rel="noopener noreferrer" className="flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800">
                <ExternalLink className="w-3.5 h-3.5" /> Open the shop's page
              </a>

              {!canManage ? (
                <p className="border-t border-slate-100 pt-3 text-[11px] text-slate-400">
                  Anyone with the link can order for this shop. If it reaches the wrong person, ask the office to make a new link.
                </p>
              ) : (
              <div className="border-t border-slate-100 pt-3">
                {confirm ? (
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-slate-600">
                      {confirm === 'new' ? 'The old link stops working. Send the new one to the shop.' : 'The shop can no longer order with this link.'}
                    </p>
                    <div className="flex gap-2 shrink-0">
                      <button onClick={() => setConfirm(null)} className="px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100">Keep</button>
                      <button onClick={() => run(confirm)} disabled={!!busy} className="px-3 py-1.5 rounded-xl text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50">
                        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : confirm === 'new' ? 'Make new link' : 'Turn off'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between">
                    <button onClick={() => setConfirm('new')} className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800">
                      <RefreshCw className="w-3.5 h-3.5" /> New link
                    </button>
                    <button onClick={() => setConfirm('off')} className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-600 hover:text-rose-700">
                      <PowerOff className="w-3.5 h-3.5" /> Turn off
                    </button>
                  </div>
                )}
                <p className="text-[11px] text-slate-400 mt-2">Anyone with the link can order for this shop. If it reaches the wrong person, make a new link.</p>
              </div>
              )}
            </>
          )}

          {error && <p className="text-sm text-rose-600">{error}</p>}
        </div>
      </div>
    </div>
  );
};
