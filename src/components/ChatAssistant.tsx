import React, { useEffect, useRef, useState } from 'react';
import { Bot, Send, X, Loader2, RotateCcw } from 'lucide-react';
import { askAssistant } from '../services/api';

const OFFICE_SUGGESTIONS = [
  'How much did we sell today?',
  'Which shops owe the most?',
  'Which rep is behind their monthly target?',
  'Which products are running low?',
  'Pending cheques'
];
const HEAD_OFFICE_SUGGESTIONS = [
  'Which distributor sold the most this month?',
  'Branch purchase orders waiting',
  'Best-selling products this month',
  'Which products are running low?'
];

interface Turn { role: 'user' | 'assistant'; content: string; suggestions?: string[] }

/** Renders an answer: paragraphs and "- " bullet lists. */
const AnswerText: React.FC<{ text: string }> = ({ text }) => {
  const blocks: React.ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length) {
      blocks.push(<ul key={`u${blocks.length}`} className="list-disc pl-5 space-y-0.5">{bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>);
      bullets = [];
    }
  };
  text.split('\n').forEach(line => {
    const t = line.trim();
    if (/^-\s+/.test(t)) bullets.push(t.replace(/^-\s+/, ''));
    else {
      flush();
      if (t) blocks.push(<p key={`p${blocks.length}`}>{t}</p>);
    }
  });
  flush();
  return <div className="space-y-2">{blocks}</div>;
};

const Chip: React.FC<{ label: string; onClick: () => void; disabled?: boolean }> = ({ label, onClick, disabled }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="text-left px-3 py-1.5 rounded-xl border border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50/50 disabled:opacity-50 transition text-[12.5px]"
  >
    {label}
  </button>
);

/** Other parts of the app (the phone bottom bar) open the assistant with this event. */
export const OPEN_ASSISTANT_EVENT = 'open-assistant';

export const ChatAssistant: React.FC<{ headOffice?: boolean; hideButtonOnPhone?: boolean }> = ({ headOffice, hideButtonOnPhone }) => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_ASSISTANT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ASSISTANT_EVENT, onOpen);
  }, []);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [turns, busy, open]);
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  const ask = async (question: string) => {
    const q = question.trim();
    if (!q || busy) return;
    setTurns(t => [...t, { role: 'user', content: q }]);
    setInput('');
    setError(null);
    setBusy(true);
    try {
      const reply = await askAssistant(q);
      setTurns(t => [...t, { role: 'assistant', content: reply.text, suggestions: reply.suggestions }]);
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not answer that right now. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setTurns([]);
    setError(null);
    setInput('');
  };

  const suggestions = headOffice ? HEAD_OFFICE_SUGGESTIONS : OFFICE_SUGGESTIONS;
  const lastIndex = turns.length - 1;

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={`fixed right-4 bottom-20 lg:bottom-6 z-[1200] ${hideButtonOnPhone ? 'hidden md:flex' : 'flex'} items-center gap-2 pl-3.5 pr-4 py-3 rounded-full bg-slate-900 text-white shadow-xl hover:bg-slate-800 transition`}
          title="Ask a question about your sales, shops or stock"
        >
          <Bot className="w-5 h-5" />
          <span className="text-sm font-semibold">Ask</span>
        </button>
      )}

      {open && (
        <div className="fixed z-[1200] inset-x-2 bottom-2 top-16 sm:inset-auto sm:right-4 sm:bottom-6 sm:w-[400px] sm:h-[600px] flex flex-col bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center"><Bot className="w-4 h-4" /></div>
              <div>
                <p className="text-sm font-bold text-slate-900 leading-tight">Data assistant</p>
                <p className="text-xs text-slate-500 leading-tight">Instant answers from your live data</p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              {turns.length > 0 && (
                <button type="button" onClick={reset} className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" title="New chat">
                  <RotateCcw className="w-4 h-4" />
                </button>
              )}
              <button type="button" onClick={() => setOpen(false)} className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" title="Close">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 text-sm">
            {turns.length === 0 && (
              <div className="space-y-3">
                <p className="text-slate-600">
                  Ask about sales, shops, stock, lorries, cheques, expenses, targets or staff. Add a time like "today", "last week" or "last 30 days". Type "help" to see everything I can answer.
                </p>
                <div className="flex flex-col gap-2">
                  {suggestions.map(s => <Chip key={s} label={s} onClick={() => ask(s)} disabled={busy} />)}
                </div>
              </div>
            )}

            {turns.map((t, i) => (
              <div key={i} className={t.role === 'user' ? 'flex justify-end' : 'flex flex-col items-start gap-2'}>
                <div className={t.role === 'user'
                  ? 'max-w-[85%] px-3.5 py-2 rounded-2xl rounded-br-md bg-blue-600 text-white whitespace-pre-wrap'
                  : 'max-w-[92%] px-3.5 py-2.5 rounded-2xl rounded-bl-md bg-slate-100 text-slate-800 leading-relaxed'}>
                  {t.role === 'user' ? t.content : <AnswerText text={t.content} />}
                </div>
                {t.role === 'assistant' && i === lastIndex && t.suggestions?.length ? (
                  <div className="flex flex-wrap gap-1.5 max-w-[92%]">
                    {t.suggestions.map(s => <Chip key={s} label={s} onClick={() => ask(s)} disabled={busy} />)}
                  </div>
                ) : null}
              </div>
            ))}

            {busy && (
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Looking it up…</span>
              </div>
            )}
            {error && <div className="px-3 py-2 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>}
            <div ref={endRef} />
          </div>

          <form
            onSubmit={e => { e.preventDefault(); ask(input); }}
            className="border-t border-slate-100 p-3 flex items-end gap-2"
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(input); } }}
              rows={1}
              placeholder="Ask about your data…"
              className="flex-1 resize-none max-h-28 px-3 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-blue-400"
            />
            <button
              type="submit"
              disabled={busy || !input.trim()}
              className="p-2.5 rounded-xl bg-blue-600 text-white disabled:bg-slate-200 disabled:text-slate-400 transition"
              title="Send"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
};
