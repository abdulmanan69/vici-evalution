import { describe, expect, it } from 'vitest';
import { toLiveAgent } from './liveAgents.js';

const base = {
  user: '1001',
  campaign_id: 'SOLAR',
  lead_id: 0,
  calls_today: 12,
  db_now: '2026-12-19 10:00:00',
  last_update_time: '2026-12-19 09:59:59',
  last_state_change: '2026-12-19 09:58:00',
};

describe('toLiveAgent', () => {
  it('reads an agent on a call with the customer number and time on call', () => {
    const a = toLiveAgent({ ...base, status: 'INCALL', lead_id: 55, lead_phone: '3125550100', comments: 'AUTO' });
    expect(a).toMatchObject({ state: 'on_call', stateSec: 120, leadId: 55, phone: '3125550100', callType: 'AUTO', stale: false });
  });

  it('shows a waiting agent without a customer', () => {
    const a = toLiveAgent({ ...base, status: 'READY', lead_id: 55, lead_phone: '3125550100' });
    expect(a).toMatchObject({ state: 'waiting', leadId: null, phone: null, callType: null });
    expect(toLiveAgent({ ...base, status: 'CLOSER' }).state).toBe('waiting');
  });

  it('tells a pause from the wrap-up after a call', () => {
    expect(toLiveAgent({ ...base, status: 'PAUSED', pause_code: 'LUNCH' })).toMatchObject({ state: 'paused', pauseCode: 'LUNCH' });
    expect(toLiveAgent({ ...base, status: 'PAUSED', lead_id: 9, pause_code: 'LUNCH' })).toMatchObject({
      state: 'wrap_up',
      pauseCode: null,
      leadId: 9,
    });
  });

  it('marks a session that stopped reporting', () => {
    expect(toLiveAgent({ ...base, status: 'READY', last_update_time: '2026-12-19 09:50:00' }).stale).toBe(true);
  });

  it('copes with missing columns and unknown statuses', () => {
    const a = toLiveAgent({ user: '7', status: 'WEIRD' });
    expect(a).toMatchObject({ state: 'other', stateSec: null, callsToday: null, stale: false });
    // older dialers have no last_state_change: a call still gets its start time
    expect(toLiveAgent({ ...base, last_state_change: undefined, status: 'INCALL', last_call_time: '2026-12-19 09:59:30' }).stateSec).toBe(30);
  });
});
