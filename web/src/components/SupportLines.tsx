import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { ErrorState, Loading, Modal } from './ui';

interface Ingroup {
  id: string;
  companyId: string;
  dialerServerId: string;
  dialerName: string;
  viciGroupId: string;
  name: string | null;
  isSupport: boolean;
}

/**
 * Which dialer in-groups are customer-support lines. Calls answered in a
 * marked in-group are listed in the Support queue from the next sync on.
 */
export function SupportLinesModal({
  open,
  onClose,
  companyId,
}: {
  open: boolean;
  onClose: () => void;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  // turning a line off takes its un-reviewed calls out of the queue: asked first
  const [confirmOff, setConfirmOff] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['ingroups', companyId],
    queryFn: () => api<{ ingroups: Ingroup[] }>('/campaigns/ingroups', { query: { companyId: companyId || undefined } }),
    enabled: open,
  });
  const toggle = useMutation({
    mutationFn: (g: Ingroup) =>
      api<{ ingroup: Ingroup; removed: number }>(`/campaigns/ingroups/${g.id}`, {
        method: 'PATCH',
        body: { isSupport: !g.isSupport },
      }),
    onSuccess: (res, g) => {
      setConfirmOff(null);
      setMessage(
        res.ingroup.isSupport
          ? `${g.name ?? g.viciGroupId} is now a support line. Its calls appear here after the next sync (about a minute).`
          : `${g.name ?? g.viciGroupId} is no longer a support line${res.removed ? ` — ${res.removed} un-reviewed calls left the queue` : ''}.`,
      );
      void queryClient.invalidateQueries({ queryKey: ['ingroups'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
    },
    onError: (err) => setMessage(err instanceof Error ? err.message : 'Could not save'),
  });

  return (
    <Modal title="Support lines" open={open} onClose={onClose}>
      <p className="mb-3 text-sm text-ink-2">
        Tick the dialer in-groups that take customer-support calls. Every call an agent answers there is listed in the
        Support queue.
      </p>
      {message && (
        <p className="mb-3 rounded-md bg-info-soft px-3 py-2 text-sm text-info" role="status">
          {message}
        </p>
      )}
      {isLoading ? (
        <Loading />
      ) : isError || !data ? (
        <ErrorState message="In-groups could not load." onRetry={() => void refetch()} />
      ) : data.ingroups.length === 0 ? (
        <p className="text-sm text-ink-2">No in-groups have been imported from the dialer yet.</p>
      ) : (
        <ul className="max-h-96 divide-y divide-ink/5 overflow-y-auto rounded-md border border-ink/10">
          {data.ingroups.map((g) => (
            <li key={g.id} className="px-3 py-2">
              <label className="flex cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-brand"
                  checked={g.isSupport}
                  disabled={toggle.isPending}
                  onChange={() => {
                    setMessage(null);
                    if (g.isSupport) setConfirmOff(g.id);
                    else toggle.mutate(g);
                  }}
                />
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{g.name ?? g.viciGroupId}</span>
                  <span className="ml-2 font-mono text-2xs text-ink-3">{g.viciGroupId}</span>
                </span>
                <span className="text-2xs text-ink-3">{g.dialerName}</span>
              </label>
              {confirmOff === g.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-amber-soft px-3 py-2 text-sm" role="alert">
                  <span className="flex-1">
                    Stop listing this line? Its calls that nobody evaluated leave the Support queue.
                  </span>
                  <button type="button" className="btn-secondary" onClick={() => toggle.mutate(g)} disabled={toggle.isPending}>
                    {toggle.isPending ? 'Removing…' : 'Yes, stop'}
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => setConfirmOff(null)} disabled={toggle.isPending}>
                    Keep
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
