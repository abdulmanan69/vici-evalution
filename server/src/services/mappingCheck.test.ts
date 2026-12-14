import { describe, expect, it } from 'vitest';
import { findMappingIssues, looksLikeSale, type StatusInfo } from './mappingCheck.js';

const info = (names: string[], saleFlag = false): StatusInfo => ({ names, saleFlag });

describe('looksLikeSale', () => {
  it('trusts the dialer sale flag', () => {
    expect(looksLikeSale(info(['Whatever'], true))).toBe(true);
  });
  it('reads post-dated and plain sale names', () => {
    expect(looksLikeSale(info(['post date']))).toBe(true);
    expect(looksLikeSale(info(['Post Dated Sale']))).toBe(true);
    expect(looksLikeSale(info(['Sale Made']))).toBe(true);
  });
  it('does not take a refusal or an unrelated status for a sale', () => {
    expect(looksLikeSale(info(['No Sale']))).toBe(false);
    expect(looksLikeSale(info(['Declined Sale']))).toBe(false);
    expect(looksLikeSale(info(['Call Back']))).toBe(false);
    expect(looksLikeSale(info(['Wholesale line']))).toBe(false);
    expect(looksLikeSale(info(['Customer Will Call Us']))).toBe(false);
  });
});

describe('findMappingIssues', () => {
  const statuses = new Map([
    ['d1', new Map([['PDS', info(['post date'])], ['SALE', info(['Sale Made'], true)], ['XFER', info(['Call Transferred'])], ['CB', info(['Call Back'])]])],
  ]);
  const dialerNames = new Map([['d1', 'Dialer One']]);
  const map = (code: string, meaning: string, active = true) => ({ dispositionCode: code, meaning, active, dialerServerId: null });

  it('reports a used sale status that has no mapping', () => {
    const issues = findMappingIssues({
      mappings: [map('XFER', 'transfer'), map('SALE', 'sale')],
      usage: [
        { dialerId: 'd1', status: 'PDS', calls: 21, lastSeen: null },
        { dialerId: 'd1', status: 'SALE', calls: 80, lastSeen: null },
        { dialerId: 'd1', status: 'CB', calls: 40, lastSeen: null },
      ],
      statuses,
      dialerNames,
      unreadable: [],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: 'sale_not_mapped', code: 'PDS', calls: 21, dialerName: 'Dialer One' });
  });

  it('is quiet once the status is mapped, whatever the meaning', () => {
    const issues = findMappingIssues({
      mappings: [map('XFER', 'transfer'), map('SALE', 'sale'), map('pds', 'other')],
      usage: [{ dialerId: 'd1', status: 'PDS', calls: 21, lastSeen: null }],
      statuses,
      dialerNames,
      unreadable: [],
    });
    expect(issues).toHaveLength(0);
  });

  it('reports a mapped transfer or sale code no dialer knows', () => {
    const issues = findMappingIssues({
      mappings: [map('XFER', 'transfer'), map('SALEE', 'sale'), map('NI', 'other'), map('OLD', 'sale', false)],
      usage: [],
      statuses,
      dialerNames,
      unreadable: [],
    });
    expect(issues.map((i) => `${i.kind}:${i.code}`)).toEqual(['unknown_code:SALEE']);
  });

  it('gives no unknown-code verdict while a dialer cannot be read', () => {
    const issues = findMappingIssues({
      mappings: [map('SALEE', 'sale')],
      usage: [],
      statuses,
      dialerNames,
      unreadable: ['Dialer Two'],
    });
    expect(issues).toHaveLength(0);
  });
});
