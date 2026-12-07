import React, { useEffect, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, RefreshCw, Smartphone, X } from 'lucide-react';
import { HrService } from '../services/api';
import type { Employee } from '../types';

interface CalendarDay {
  date: string;
  weekday: number;
  state: string;
  recorded: boolean;
  checkInTime: string | null;
  checkOutTime: string | null;
  dutyHours: number;
  otHours: number;
  notes: string | null;
}

interface CalendarData {
  autoTracked: boolean;
  month: number;
  year: number;
  days: CalendarDay[];
  totals: { present: number; halfDay: number; absent: number; leave: number; unmarked: number; dutyHours: number; otHours: number };
}

const STATES: Record<string, { label: string; cell: string; badge: string }> = {
  PRESENT: { label: 'Present', cell: 'bg-emerald-50 border-emerald-200', badge: 'bg-emerald-600 text-white' },
  HALF_DAY: { label: 'Half day', cell: 'bg-amber-50 border-amber-200', badge: 'bg-amber-500 text-white' },
  ABSENT: { label: 'Absent', cell: 'bg-rose-50 border-rose-200', badge: 'bg-rose-600 text-white' },
  LEAVE: { label: 'Leave', cell: 'bg-indigo-50 border-indigo-200', badge: 'bg-indigo-600 text-white' },
  AWAITING: { label: 'Not checked in yet', cell: 'bg-white border-amber-300 border-dashed', badge: 'bg-amber-100 text-amber-800' },
  UNMARKED: { label: 'Not marked', cell: 'bg-white border-slate-200 border-dashed', badge: 'bg-slate-100 text-slate-500' },
  DAY_OFF: { label: 'Sunday', cell: 'bg-slate-50 border-slate-100', badge: 'bg-slate-100 text-slate-400' },
  BEFORE_JOIN: { label: 'Before joining', cell: 'bg-slate-50 border-slate-100', badge: '' },
  FUTURE: { label: '', cell: 'bg-white border-slate-100', badge: '' }
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

interface Props {
  employee: Employee;
  onClose: () => void;
}

/** A month of one staff member's attendance as a large calendar. */
const AttendanceCalendarModal: React.FC<Props> = ({ employee, onClose }) => {
  const now = new Date();
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [data, setData] = useState<CalendarData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    HrService.getAttendanceCalendar(employee.id, { month, year })
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError(e?.response?.data?.error || 'Could not load attendance.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [employee.id, month, year]);

  const shiftMonth = (delta: number) => {
    const d = new Date(year, month - 1 + delta, 1);
    setMonth(d.getMonth() + 1);
    setYear(d.getFullYear());
  };
  const isCurrentMonth = month === now.getMonth() + 1 && year === now.getFullYear();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const leadingBlanks = data?.days[0]?.weekday ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-2 sm:p-4" onClick={onClose}>
      <div
        className="bg-white rounded-3xl shadow-2xl w-full max-w-5xl max-h-[95vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sticky top-0 z-10 bg-white border-b border-slate-100 px-5 py-4 flex flex-wrap items-center justify-between gap-3 rounded-t-3xl">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-[#0E5530] text-[#C59B27] flex items-center justify-center shrink-0">
              <CalendarDays className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-slate-900 text-base truncate">{employee.fullName}</h2>
              <p className="text-[11px] text-slate-500 truncate">
                {employee.employeeNumber} &bull; {employee.designation}
                {data?.autoTracked && (
                  <span className="inline-flex items-center gap-1 ml-2 text-emerald-700 font-semibold">
                    <Smartphone className="w-3 h-3" /> From app check-ins
                  </span>
                )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => shiftMonth(-1)} className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 cursor-pointer" title="Previous month">
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="font-bold text-slate-900 text-sm w-36 text-center">{MONTHS[month - 1]} {year}</span>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              disabled={isCurrentMonth}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 cursor-pointer disabled:opacity-40 disabled:cursor-default"
              title="Next month"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button type="button" onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100 text-slate-500 cursor-pointer ml-1" title="Close">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-4 sm:p-5 space-y-4">
          {/* Month totals */}
          {data && (
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center">
              {[
                { label: 'Present', value: data.totals.present + (data.totals.halfDay ? ` + ${data.totals.halfDay}½` : ''), cls: 'text-emerald-700' },
                { label: 'Absent', value: data.totals.absent, cls: 'text-rose-600' },
                { label: 'Leave', value: data.totals.leave, cls: 'text-indigo-600' },
                { label: data.autoTracked ? 'Duty hours' : 'Not marked', value: data.autoTracked ? data.totals.dutyHours : data.totals.unmarked, cls: 'text-slate-800' },
                { label: 'OT hours', value: data.totals.otHours, cls: 'text-[#0E5530]' },
                { label: 'Days in month', value: data.days.length, cls: 'text-slate-500' }
              ].map((t) => (
                <div key={t.label} className="bg-slate-50 border border-slate-200/80 rounded-2xl py-2.5">
                  <div className={`text-xl font-bold ${t.cls}`}>{t.value}</div>
                  <div className="text-[10.5px] text-slate-500 font-medium">{t.label}</div>
                </div>
              ))}
            </div>
          )}

          {loading ? (
            <div className="py-24 text-center text-slate-400">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2" />
              <p className="text-xs">Loading attendance…</p>
            </div>
          ) : error ? (
            <div className="py-16 text-center text-rose-600 text-sm">{error}</div>
          ) : data ? (
            <>
              {/* Calendar grid */}
              <div className="grid grid-cols-7 gap-1.5 sm:gap-2">
                {WEEKDAYS.map((w, i) => (
                  <div key={w} className={`text-center text-[11px] font-bold uppercase tracking-wider py-1 ${i === 0 ? 'text-rose-400' : 'text-slate-400'}`}>
                    {w}
                  </div>
                ))}
                {Array.from({ length: leadingBlanks }).map((_, i) => <div key={`b${i}`} />)}
                {data.days.map((d) => {
                  const st = STATES[d.state] || STATES.UNMARKED;
                  const dayNum = Number(d.date.slice(8));
                  const isToday = d.date === todayKey;
                  return (
                    <div
                      key={d.date}
                      title={[st.label, d.checkInTime && `In ${d.checkInTime}`, d.checkOutTime && `Out ${d.checkOutTime}`, d.notes].filter(Boolean).join(' • ')}
                      className={`min-h-[78px] sm:min-h-[96px] rounded-2xl border p-1.5 sm:p-2 flex flex-col gap-1 ${st.cell} ${isToday ? 'ring-2 ring-[#C59B27]' : ''}`}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span className={`text-sm sm:text-base font-bold ${d.state === 'FUTURE' || d.state === 'BEFORE_JOIN' ? 'text-slate-300' : 'text-slate-800'}`}>
                          {dayNum}
                        </span>
                        {isToday && <span className="text-[9px] font-bold text-[#C59B27] uppercase">Today</span>}
                      </div>
                      {st.badge && st.label && (
                        <span className={`self-start px-1.5 py-0.5 rounded-md text-[9.5px] sm:text-[10.5px] font-bold leading-tight ${st.badge}`}>
                          {st.label}
                        </span>
                      )}
                      {(d.checkInTime || d.checkOutTime) && (
                        <div className="text-[10px] sm:text-[11px] font-mono text-slate-700 leading-tight">
                          {d.checkInTime || '--:--'}–{d.checkOutTime || <span className="text-amber-600">on</span>}
                        </div>
                      )}
                      {(d.dutyHours > 0 || d.otHours > 0) && (
                        <div className="text-[10px] text-slate-500 leading-tight">
                          {d.dutyHours > 0 && `${d.dutyHours.toFixed(1)}h`}
                          {d.otHours > 0 && <span className="text-[#0E5530] font-bold"> +{d.otHours}h OT</span>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Legend */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-500 pt-1">
                {['PRESENT', 'HALF_DAY', 'ABSENT', 'LEAVE', data.autoTracked ? 'AWAITING' : 'UNMARKED', 'DAY_OFF'].map((k) => (
                  <span key={k} className="inline-flex items-center gap-1.5">
                    <span className={`w-3 h-3 rounded border ${STATES[k].cell}`} />
                    {STATES[k].label}
                  </span>
                ))}
                {data.autoTracked && (
                  <span className="text-slate-400">A working day with no check-in counts as absent.</span>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default AttendanceCalendarModal;
