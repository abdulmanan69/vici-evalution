import { describe, expect, it } from 'vitest';
import { assignNotes, extractCustomerPhone, phoneKey, type SupportCallRef } from './support.js';

describe('phoneKey', () => {
  it('keeps the last ten digits', () => {
    expect(phoneKey('+1 (866) 213-0927')).toBe('8662130927');
    expect(phoneKey('18662130927')).toBe('8662130927');
  });
  it('is null for short or missing numbers', () => {
    expect(phoneKey('12345')).toBeNull();
    expect(phoneKey(null)).toBeNull();
  });
});

describe('extractCustomerPhone', () => {
  it('reads a number in the usual ways agents type it', () => {
    expect(extractCustomerPhone('cx 2543856654 asked about monthly amount')).toBe('2543856654');
    expect(extractCustomerPhone('Customer: (254) 385-6654 - billing date')).toBe('2543856654');
    expect(extractCustomerPhone('ph 254.385.6654')).toBe('2543856654');
    expect(extractCustomerPhone('+1 254 385 6654 John')).toBe('2543856654');
    expect(extractCustomerPhone('12543856654')).toBe('2543856654');
  });
  it('skips the line’s own numbers', () => {
    expect(extractCustomerPhone('from 866-213-0927, customer 254-385-6654', ['8662130927'])).toBe('2543856654');
    expect(extractCustomerPhone('8662130927', ['18662130927'])).toBeNull();
  });
  it('ignores longer digit runs and impossible numbers', () => {
    expect(extractCustomerPhone('policy 123456789012345')).toBeNull();
    expect(extractCustomerPhone('card 4111111111111111 exp 12/28')).toBeNull();
    expect(extractCustomerPhone('ref 0123456789')).toBeNull();
    expect(extractCustomerPhone('amount 49.99 on the 15th')).toBeNull();
  });
  it('is null without a note', () => {
    expect(extractCustomerPhone(null)).toBeNull();
    expect(extractCustomerPhone('')).toBeNull();
  });
});

describe('assignNotes', () => {
  const t0 = Date.parse('2026-12-14T12:00:00Z');
  const min = 60_000;
  const calls: SupportCallRef[] = [
    { transferId: 'a', uniqueId: '100.1', leadId: 8129546, startMs: t0, endMs: t0 + 7 * min },
    { transferId: 'b', uniqueId: '100.2', leadId: 8129546, startMs: t0 + 20 * min, endMs: t0 + 28 * min },
    { transferId: 'c', uniqueId: '100.3', leadId: 555, startMs: t0 + 5 * min, endMs: t0 + 6 * min },
  ];
  it('uses the call the note names', () => {
    const out = assignNotes(calls, [{ leadId: 8129546, viciId: '100.1', atMs: t0 + 27 * min, text: 'cx 2543856654' }]);
    expect(out.get('a')).toBe('cx 2543856654');
    expect(out.has('b')).toBe(false);
  });
  it('falls back to the latest call on the lead that had started', () => {
    const out = assignNotes(calls, [
      { leadId: 8129546, viciId: null, atMs: t0 + 8 * min, text: 'first caller' },
      { leadId: 8129546, viciId: '999.9', atMs: t0 + 25 * min, text: 'second caller' },
    ]);
    expect(out.get('a')).toBe('first caller');
    expect(out.get('b')).toBe('second caller');
  });
  it('never gives one caller’s note to another lead or a much later time', () => {
    const out = assignNotes(calls, [
      { leadId: 777, viciId: null, atMs: t0 + min, text: 'other lead' },
      { leadId: 555, viciId: null, atMs: t0 + 3 * 60 * min, text: 'hours later' },
    ]);
    expect(out.size).toBe(0);
  });
  it('joins several notes of a call in time order, once each', () => {
    const out = assignNotes(calls, [
      { leadId: 555, viciId: '100.3', atMs: t0 + 7 * min, text: 'wants new draft date' },
      { leadId: 555, viciId: '100.3', atMs: t0 + 6 * min, text: 'cx 2543856654' },
      { leadId: 555, viciId: '100.3', atMs: t0 + 6 * min, text: 'cx 2543856654' },
      { leadId: 555, viciId: '100.3', atMs: t0 + 6 * min, text: '   ' },
    ]);
    expect(out.get('c')).toBe('cx 2543856654\nwants new draft date');
  });
});
