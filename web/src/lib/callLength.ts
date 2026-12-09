/**
 * Call-length filter for the queue pages. The filter lives in the URL
 * (?len=le7&leg=closer, or ?len=custom&lenMin=270&lenMax=600) so it survives
 * opening a call and coming back, and a filtered list can be shared.
 * Bounds are seconds and inclusive: from <= length <= to.
 */
export type LengthLeg = 'closer' | 'fronter';
export type LengthPreset = 'any' | 'le7' | 'gt7' | 'custom';

export interface LengthFilter {
  preset: LengthPreset;
  leg: LengthLeg;
  minSec?: number;
  maxSec?: number;
}

/** "7 min or less" includes a call of exactly 7:00. */
export const SEVEN_MIN = 7 * 60;
const MAX_MINUTES = 24 * 60;

/** Transfers reviews the fronter, Unclosed and Closed review the closer. */
export function defaultLeg(status: string): LengthLeg {
  return status === 'transfer' ? 'fronter' : 'closer';
}

function readSec(v: string | null): number | undefined {
  if (v == null || !/^\d{1,6}$/.test(v)) return undefined;
  return Number(v);
}

export function readLengthFilter(params: URLSearchParams, status: string): LengthFilter {
  const legParam = params.get('leg');
  const leg: LengthLeg = legParam === 'closer' || legParam === 'fronter' ? legParam : defaultLeg(status);
  const len = params.get('len');
  if (len === 'le7' || len === 'gt7') return { preset: len, leg };
  if (len === 'custom') {
    const minSec = readSec(params.get('lenMin'));
    const maxSec = readSec(params.get('lenMax'));
    if (minSec != null || maxSec != null) return { preset: 'custom', leg, minSec, maxSec };
  }
  return { preset: 'any', leg };
}

/** A copy of `params` with the filter written in; other filters are kept. */
export function writeLengthFilter(params: URLSearchParams, filter: LengthFilter, status: string): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const k of ['len', 'lenMin', 'lenMax', 'leg']) next.delete(k);
  if (filter.preset !== 'any') next.set('len', filter.preset);
  if (filter.preset === 'custom') {
    if (filter.minSec != null) next.set('lenMin', String(filter.minSec));
    if (filter.maxSec != null) next.set('lenMax', String(filter.maxSec));
  }
  if (filter.leg !== defaultLeg(status)) next.set('leg', filter.leg);
  return next;
}

/** The bounds sent to the API; empty when the filter is off. */
export function lengthBounds(filter: LengthFilter): { minSec?: number; maxSec?: number } {
  switch (filter.preset) {
    case 'le7':
      return { maxSec: SEVEN_MIN };
    case 'gt7':
      return { minSec: SEVEN_MIN + 1 };
    case 'custom':
      return { minSec: filter.minSec, maxSec: filter.maxSec };
    default:
      return {};
  }
}

export function isLengthActive(filter: LengthFilter): boolean {
  const b = lengthBounds(filter);
  return b.minSec != null || b.maxSec != null;
}

/**
 * Minutes typed by a reviewer: "5", "4.5", "4,5" or "4:30" (also "5 min").
 * Returns seconds, undefined for an empty box, or null when it can't be read.
 */
export function parseMinutes(text: string): number | undefined | null {
  const t = text.trim().toLowerCase().replace(/\s*(m|min|mins|minutes?)$/, '');
  if (t === '') return undefined;
  let sec: number;
  const clock = /^(\d{1,4}):([0-5]?\d)$/.exec(t);
  if (clock) {
    sec = Number(clock[1]) * 60 + Number(clock[2]);
  } else if (/^\d{1,4}(?:[.,]\d{1,2})?$/.test(t)) {
    sec = Math.round(Number(t.replace(',', '.')) * 60);
  } else {
    return null;
  }
  return sec > MAX_MINUTES * 60 ? null : sec;
}

/** Seconds as the reviewer would type them back: 300 -> "5", 270 -> "4:30". */
export function toMinutesInput(sec: number | undefined): string {
  if (sec == null) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? String(m) : `${m}:${String(s).padStart(2, '0')}`;
}

function minutesLabel(sec: number): string {
  return `${toMinutesInput(sec)} min`;
}

/** "7 min or less", "between 4:30 and 10 min", "at least 5 min" */
export function describeLength(filter: LengthFilter): string {
  switch (filter.preset) {
    case 'le7':
      return '7 min or less';
    case 'gt7':
      return 'over 7 min';
    case 'custom': {
      const { minSec, maxSec } = filter;
      if (minSec != null && maxSec != null) {
        return minSec === maxSec ? `exactly ${minutesLabel(minSec)}` : `between ${toMinutesInput(minSec)} and ${minutesLabel(maxSec)}`;
      }
      if (minSec != null) return `at least ${minutesLabel(minSec)}`;
      if (maxSec != null) return `${minutesLabel(maxSec)} or less`;
      return 'any length';
    }
    default:
      return 'any length';
  }
}
