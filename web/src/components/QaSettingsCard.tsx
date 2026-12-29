import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Flag, Lock } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useCompanyScope } from './Layout';

interface QaSettings {
  evaluationEditWindowMinutes: number;
  /** the evaluation methods on which reviewers can raise a QA ticket */
  ticketMethods: string[];
}

const TICKET_METHODS: [string, string][] = [
  ['transfer', 'Transfer'],
  ['unclosed', 'Unclosed'],
  ['closed', 'Closed'],
  ['support', 'Support'],
];

/**
 * Manager settings for evaluations: how long after completing one the
 * reviewer may still change it. Rendered only for managers.
 */
export function QaSettingsCard() {
  const { hasPerm, isSuperAdmin } = useAuth();
  const { companyId } = useCompanyScope();
  const queryClient = useQueryClient();
  const [hours, setHours] = useState('');
  const canManage = hasPerm('qa.forms.manage');
  const needsCompany = isSuperAdmin && !companyId;

  const settings = useQuery({
    queryKey: ['qa-settings', companyId],
    queryFn: () => api<{ settings: QaSettings }>('/qa/settings', { query: { companyId: companyId || undefined } }),
    enabled: canManage && !needsCompany,
  });
  useEffect(() => {
    if (settings.data) setHours(String(settings.data.settings.evaluationEditWindowMinutes / 60));
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () =>
      api<{ settings: QaSettings }>('/qa/settings', {
        method: 'PATCH',
        body: { companyId: companyId || undefined, evaluationEditWindowMinutes: Math.round(Number(hours) * 60) },
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['qa-settings'] }),
  });
  // each switch saves on its own
  const saveMethods = useMutation({
    mutationFn: (ticketMethods: string[]) =>
      api<{ settings: QaSettings }>('/qa/settings', { method: 'PATCH', body: { companyId: companyId || undefined, ticketMethods } }),
    onSuccess: (res) => {
      queryClient.setQueryData(['qa-settings', companyId], res);
      void queryClient.invalidateQueries({ queryKey: ['evaluation-tickets'] });
    },
  });
  const ticketMethods = settings.data?.settings.ticketMethods ?? [];

  if (!canManage) return null;
  const minutes = Math.round(Number(hours) * 60);
  const valid = hours !== '' && Number.isFinite(Number(hours)) && minutes >= 0 && minutes <= 30 * 24 * 60;
  const dirty = settings.data ? minutes !== settings.data.settings.evaluationEditWindowMinutes : false;

  return (
    <>
    <div className="card mb-4 p-4">
      <h2 className="mb-1 flex items-center gap-2 font-display text-sm font-bold">
        <Lock size={14} className="text-brand" /> Evaluation edit window
      </h2>
      {needsCompany ? (
        <p className="text-sm text-ink-2">Pick a company in the scope selector above to change its settings.</p>
      ) : (
        <>
          <p className="text-sm text-ink-2">
            After a reviewer completes an evaluation they can still correct it for this long. After that it is locked
            and only the score remains. Reviewers see the deadline before they complete and on the finished evaluation.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
            <span>Reviewers can edit for</span>
            <input
              type="number"
              min={0}
              max={720}
              step={0.5}
              className="input w-24"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              aria-label="Hours"
            />
            <span>hours after completing</span>
            <span className="text-2xs text-ink-3">(0 = locked the moment it is completed)</span>
            <button className="btn-primary" onClick={() => save.mutate()} disabled={!valid || !dirty || save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            {save.isSuccess && !dirty && <span className="text-2xs text-good">Saved.</span>}
            {save.isError && (
              <span className="text-2xs text-bad">{save.error instanceof ApiError ? save.error.message : 'Could not save.'}</span>
            )}
          </div>
        </>
      )}
    </div>
    {!needsCompany && (
      <div className="card mb-4 p-4">
        <h2 className="mb-1 flex items-center gap-2 font-display text-sm font-bold">
          <Flag size={14} className="text-brand" /> QA tickets to team leads
        </h2>
        <p className="text-sm text-ink-2">
          Reviewers see “Raise ticket to team lead” on the evaluation page only for the methods switched on here.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {TICKET_METHODS.map(([key, label]) => {
            const on = ticketMethods.includes(key);
            return (
              <button
                key={key}
                type="button"
                role="switch"
                aria-checked={on}
                disabled={!settings.data || saveMethods.isPending}
                onClick={() => saveMethods.mutate(on ? ticketMethods.filter((m) => m !== key) : [...ticketMethods, key])}
                className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm ${
                  on ? 'border-good/40 bg-good-soft text-good' : 'border-ink/10 bg-bg text-ink-2'
                }`}
              >
                <span className={`relative h-4 w-7 rounded-full transition-colors ${on ? 'bg-good' : 'bg-ink/25'}`} aria-hidden="true">
                  <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${on ? 'left-3.5' : 'left-0.5'}`} />
                </span>
                {label}
                <span className="text-2xs font-semibold uppercase">{on ? 'On' : 'Off'}</span>
              </button>
            );
          })}
        </div>
        {saveMethods.isError && (
          <p className="mt-2 text-2xs text-bad">
            {saveMethods.error instanceof ApiError ? saveMethods.error.message : 'Could not save.'}
          </p>
        )}
      </div>
    )}
    </>
  );
}
