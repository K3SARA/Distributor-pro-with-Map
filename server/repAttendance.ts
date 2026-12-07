import { prisma } from './prisma';

// ========================================================
// AUTOMATIC REP ATTENDANCE
// A sales rep's attendance comes only from the mobile app: check-in marks the day PRESENT,
// check-out records duty and overtime hours. HR cannot edit those days by hand (except to
// mark leave on a day the rep did not check in), and a working day with no check-in counts
// as absent. All other staff are marked by hand in HR as before.
// ========================================================

/** Hours in a normal shift; anything over this is overtime. */
export const SHIFT_HOURS = 8;

export const AUTO_ATTENDANCE_MESSAGE =
  "A rep's attendance comes from the mobile app check-in and check-out and can't be changed here. You can only mark leave on a day they did not check in.";

/** Of the given employees, the ones linked to a rep login: their attendance is automatic. */
export async function autoTrackedEmployeeIds(employees: { id: string; userId: string | null }[]): Promise<Set<string>> {
  const userIds = employees.map(e => e.userId).filter((id): id is string => Boolean(id));
  if (userIds.length === 0) return new Set();
  const reps = await prisma.user.findMany({
    where: { id: { in: userIds }, role: { in: ['REP', 'rep'] } },
    select: { id: true }
  });
  const repIds = new Set(reps.map(r => r.id));
  return new Set(employees.filter(e => e.userId && repIds.has(e.userId)).map(e => e.id));
}

/** Midnight (server time, Sri Lanka) at the start of the given day. */
export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/** "HH:MM" for a time. */
export function clockTime(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Duty and overtime hours between two "HH:MM" times on the same day (one decimal). */
export function dutyAndOvertime(checkIn: string, checkOut: string): { dutyHours: number; otHours: number } {
  const [inH, inM] = checkIn.split(':').map(Number);
  const [outH, outM] = checkOut.split(':').map(Number);
  const minutes = Math.max(0, (outH * 60 + (outM || 0)) - (inH * 60 + (inM || 0)));
  const dutyHours = Math.round((minutes / 60) * 10) / 10;
  const otHours = Math.max(0, Math.round((dutyHours - SHIFT_HOURS) * 10) / 10);
  return { dutyHours, otHours };
}

/**
 * Working days (Monday to Saturday) in [from, to], both counted by calendar day. Used to count
 * the days a rep should have checked in.
 */
export function workingDaysBetween(from: Date, to: Date): Date[] {
  const days: Date[] = [];
  const d = startOfDay(from);
  const end = startOfDay(to);
  while (d <= end) {
    if (d.getDay() !== 0) days.push(new Date(d));
    d.setDate(d.getDate() + 1);
  }
  return days;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/**
 * Days in a month a rep was expected to check in but did not, and has no leave or other record
 * for: from the later of the month start and their join date, up to yesterday or the month end.
 * Today is not counted: they may still check in.
 */
export function missedCheckInDays(
  attendances: { date: Date }[],
  monthStart: Date,
  monthEnd: Date,
  joinDate: Date | null
): number {
  const yesterday = startOfDay(new Date());
  yesterday.setDate(yesterday.getDate() - 1);
  const from = joinDate && joinDate > monthStart ? joinDate : monthStart;
  const to = monthEnd < yesterday ? monthEnd : yesterday;
  if (to < from) return 0;
  const recorded = new Set(attendances.map(a => dayKey(new Date(a.date))));
  return workingDaysBetween(from, to).filter(d => !recorded.has(dayKey(d))).length;
}
