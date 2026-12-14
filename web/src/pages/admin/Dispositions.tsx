import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { Dialer, DispoMapping, MappingCheck } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { useCompanyScope } from '../../components/Layout';
import { Chip, EmptyState, ErrorState, Field, Loading, Modal, PageHeader } from '../../components/ui';

const MEANINGS: { value: DispoMapping['meaning']; label: string; hint: string }[] = [
  { value: 'transfer', label: 'Transfer', hint: 'Fronter handed the call to a closer (e.g. XFER)' },
  { value: 'sale', label: 'Sale', hint: 'Closer completed a sale — moves the call to Closed' },
  { value: 'no_sale', label: 'No sale', hint: 'Closer finished without a sale' },
  { value: 'callback', label: 'Callback', hint: 'Scheduled follow-up' },
  { value: 'dnc', label: 'Do not call', hint: 'DNC request' },
  { value: 'other', label: 'Other', hint: 'Tracked but neutral' },
];

/** a few calls a day carry no campaign on the dialer itself; only a real gap is worth a warning */
const UNLINKED_MIN = 25;

export function DispositionsPage() {
  const { companyId } = useCompanyScope();
  const { isSuperAdmin } = useAuth();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [meaning, setMeaning] = useState<DispoMapping['meaning']>('sale');
  const [dialerId, setDialerId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['dispositions', companyId],
    queryFn: () => api<{ mappings: DispoMapping[] }>('/dispositions', { query: { companyId: companyId || undefined } }),
  });
  const { data: dialers } = useQuery({
    queryKey: ['dialers', companyId],
    queryFn: () => api<{ dialers: Dialer[] }>('/dialers', { query: { companyId: companyId || undefined } }),
  });

  const { data: check } = useQuery({
    queryKey: ['dispositions', 'check', companyId],
    queryFn: () => api<{ companies: MappingCheck[] }>('/dispositions/check', { query: { companyId: companyId || undefined } }),
    staleTime: 5 * 60 * 1000,
  });
  const findings = (check?.companies ?? []).filter(
    (c) => c.issues.length > 0 || c.unlinked.withoutCampaign >= UNLINKED_MIN || c.unlinked.withoutIngroup >= UNLINKED_MIN,
  );

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['dispositions'] });

  const mapAsSale = useMutation({
    mutationFn: (v: { companyId: string; code: string }) =>
      api('/dispositions', { method: 'POST', body: { companyId: v.companyId, dispositionCode: v.code, meaning: 'sale', dialerServerId: null } }),
    onSuccess: invalidate,
  });
  const askMapAsSale = (c: MappingCheck, code: string, calls: number) => {
    const ok = window.confirm(
      `Count ${code} as a sale for ${c.companyName}?\n\n${calls} call${calls === 1 ? '' : 's'} of the last 30 days move to Closed and count as sales. You can switch the mapping off again later.`,
    );
    if (ok) mapAsSale.mutate({ companyId: c.companyId, code });
  };

  const create = useMutation({
    mutationFn: () =>
      api('/dispositions', {
        method: 'POST',
        body: {
          companyId: companyId || undefined,
          dispositionCode: code,
          meaning,
          dialerServerId: dialerId || null,
        },
      }),
    onSuccess: () => {
      setOpen(false);
      setCode('');
      setError(null);
      invalidate();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Create failed.'),
  });

  const toggle = useMutation({
    mutationFn: (m: DispoMapping) => api(`/dispositions/${m.id}`, { method: 'PATCH', body: { active: !m.active } }),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/dispositions/${id}`, { method: 'DELETE' }),
    onSuccess: invalidate,
  });

  const dialerName = (id: string | null) => (id ? (dialers?.dialers.find((d) => d.id === id)?.name ?? id) : 'All dialers');

  return (
    <div>
      <PageHeader
        title="Disposition mappings"
        subtitle="Explicit semantics only — a call is never counted as a sale or transfer by name alone"
        actions={
          <button className="btn-primary" onClick={() => setOpen(true)} disabled={isSuperAdmin && !companyId}>
            <Plus size={14} /> Add mapping
          </button>
        }
      />

      {findings.length > 0 && (
        <div className="mb-4 rounded-md border border-amber-line/30 bg-amber-soft px-4 py-3 text-sm" role="status">
          <div className="flex items-center gap-2 font-semibold text-ink">
            <AlertTriangle size={15} className="text-amber-line" /> The dialers do not fully agree with these mappings
          </div>
          {findings.map((c) => (
            <div key={c.companyId} className="mt-2">
              {findings.length > 1 && <div className="text-xs font-semibold text-ink-2">{c.companyName}</div>}
              <ul className="mt-1 space-y-1.5">
                {c.issues.map((i) => (
                  <li key={`${i.kind}-${i.code}-${i.dialerId ?? ''}`} className="flex flex-wrap items-center gap-2 text-ink-2">
                    <span>{i.message}</span>
                    {i.kind === 'sale_not_mapped' && (
                      <button className="btn-secondary px-2 py-0.5 text-xs" disabled={mapAsSale.isPending} onClick={() => askMapAsSale(c, i.code, i.calls)}>
                        Count {i.code} as a sale
                      </button>
                    )}
                  </li>
                ))}
                {c.unlinked.withoutCampaign >= UNLINKED_MIN && (
                  <li className="text-ink-2">
                    {c.unlinked.withoutCampaign.toLocaleString()} calls of the last 24 hours link to no campaign.
                  </li>
                )}
                {c.unlinked.withoutIngroup >= UNLINKED_MIN && (
                  <li className="text-ink-2">
                    {c.unlinked.withoutIngroup.toLocaleString()} closer calls of the last 24 hours link to no in-group.
                  </li>
                )}
              </ul>
            </div>
          ))}
        </div>
      )}

      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="Mappings could not load." onRetry={() => void refetch()} />
      ) : data.mappings.length === 0 ? (
        <EmptyState
          title="No mappings configured"
          hint="Without mappings the sync cannot detect transfers or sales. Start with XFER → Transfer and your sale codes → Sale."
        />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-ink/10">
              <tr>
                <th className="th">Disposition code</th>
                <th className="th">Meaning</th>
                <th className="th">Scope</th>
                <th className="th">Active</th>
                <th className="th"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink/5">
              {data.mappings.map((m) => (
                <tr key={m.id} className="hover:bg-bg/60">
                  <td className="td font-mono font-semibold">{m.dispositionCode}</td>
                  <td className="td">
                    <Chip value={m.meaning} />
                  </td>
                  <td className="td text-ink-2">{dialerName(m.dialerServerId)}</td>
                  <td className="td">
                    <button
                      className={`chip ${m.active ? 'bg-good-soft text-good' : 'bg-bg text-ink-3'}`}
                      onClick={() => toggle.mutate(m)}
                    >
                      {m.active ? 'active' : 'inactive'}
                    </button>
                  </td>
                  <td className="td">
                    <button
                      className="text-ink-3 hover:text-bad"
                      onClick={() => {
                        if (window.confirm(`Delete the mapping ${m.dispositionCode} → ${m.meaning}?`)) {
                          remove.mutate(m.id);
                        }
                      }}
                      aria-label="Delete mapping"
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal title="Add disposition mapping" open={open} onClose={() => setOpen(false)}>
        <div className="space-y-3">
          <Field label="Disposition code" hint="Exactly as VICIdial logs it (case-insensitive), e.g. XFER, SALE, NI.">
            <input className="input font-mono uppercase" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
          </Field>
          <Field label="Meaning">
            <select className="input" value={meaning} onChange={(e) => setMeaning(e.target.value as DispoMapping['meaning'])}>
              {MEANINGS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label} — {m.hint}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Scope">
            <select className="input" value={dialerId} onChange={(e) => setDialerId(e.target.value)}>
              <option value="">All dialers in the company</option>
              {dialers?.dialers.map((d) => (
                <option key={d.id} value={d.id}>
                  Only {d.name}
                </option>
              ))}
            </select>
          </Field>
          {error && <div className="rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
          <button className="btn-primary w-full justify-center" onClick={() => create.mutate()} disabled={!code.trim() || create.isPending}>
            Add mapping
          </button>
        </div>
      </Modal>
    </div>
  );
}
