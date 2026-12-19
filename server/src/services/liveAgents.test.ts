import { describe, expect, it } from 'vitest';
import { monitorRights, toLiveAgent } from './liveAgents.js';
import { listenFailure } from '../routes/live.js';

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

describe('monitorRights', () => {
  it('accepts an API user the dialer lets monitor calls', () => {
    expect(monitorRights({ active: 'Y', user_level: 9, vdc_agent_api_access: '1', api_allowed_functions: ' ALL_FUNCTIONS ' })).toEqual({
      ready: true,
      reason: null,
    });
    // older dialers have no per-function list
    expect(monitorRights({ active: 'Y', user_level: 8, vdc_agent_api_access: 1 }).ready).toBe(true);
  });

  it('names what the dialer admin has to change', () => {
    const r = monitorRights({ active: 'Y', user_level: 7, vdc_agent_api_access: '0', api_allowed_functions: 'recording_lookup' });
    expect(r.ready).toBe(false);
    expect(r.reason).toContain('user level 8');
    expect(r.reason).toContain('agent API access');
    expect(r.reason).toContain('blind_monitor');
    expect(monitorRights(null).ready).toBe(false);
  });
});

describe('listenFailure', () => {
  it('turns the dialer answer into something to act on', () => {
    expect(listenFailure('VICIdial API error: ERROR: blind_monitor INVALID PHONE LOGIN - 350a', '350a')).toContain('no phone login "350a"');
    expect(listenFailure('VICIdial API error: ERROR: blind_monitor INVALID SESSION ID - 8600051', 'x')).toBe('That call has just ended.');
    expect(listenFailure('VICIdial API error: ERROR: blind_monitor USER DOES NOT HAVE PERMISSION TO BLIND MONITOR - 6666|0', 'x')).toContain('level 8');
    expect(listenFailure('VICIdial API error: ERROR: something else', 'x')).toBe('The dialer refused: something else');
  });
});
