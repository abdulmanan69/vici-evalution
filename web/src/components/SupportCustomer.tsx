import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, UserSearch } from 'lucide-react';
import { api } from '../api/client';
import type { Transfer } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { switchCompany } from './Layout';
import { DispoChip } from './DispoChip';
import { Chip, fmtDateTime, fmtDuration } from './ui';

interface CustomerCall {
  id: string;
  companyId: string;
  companyName: string;
  kind: Transfer['kind'];
  queueStatus: Transfer['queueStatus'];
  xferTime: string;
  saleDisposition: string | null;
  saleCallId: string | null;
  dialerName: string;
  fronterName: string | null;
  closerName: string | null;
  closerStatus: string | null;
  closerLength: number | null;
}

interface CustomerResponse {
  customerPhone: string | null;
  source: 'notes' | 'caller_id' | 'manual' | null;
  callerId: string | null;
  notes: string | null;
  calls: CustomerCall[];
}

const SOURCE_LABEL: Record<string, string> = {
  notes: "from the agent's call notes",
  caller_id: 'caller ID of this call',
  manual: 'set by a reviewer',
};

/** 5551234567 → (555) 123-4567; anything else unchanged. */
export function fmtPhone(value: string | null | undefined): string {
  if (!value) return '—';
  const d = value.replace(/\D/g, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : value;
}

function kindLabel(c: CustomerCall): string {
  if (c.kind === 'support') return 'Support call';
  if (c.kind === 'inbound_sale') return 'Inbound sale';
  if (c.kind === 'callback_sale') return 'Callback sale';
  return c.queueStatus === 'closed' ? 'Sale (transfer)' : 'Transfer';
}

/**
 * Who the customer on a support call is, and their other calls. Support
 * calls are forwarded from one number, so the customer's own number comes
 * from the agent's call notes — or a reviewer types it here after hearing it.
 */
export function SupportCustomer({ transferId, compact }: { transferId: string; compact?: boolean }) {
  const id = useId();
  const queryClient = useQueryClient();
  const { hasPerm, user } = useAuth();
  const canEdit = hasPerm('qa.evaluate');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['transfer-customer', transferId],
    queryFn: () => api<CustomerResponse>(`/queues/detail/${transferId}/customer`),
    staleTime: 30_000,
  });

  const save = useMutation({
    mutationFn: (phone: string | null) =>
      api(`/queues/detail/${transferId}/customer`, { method: 'PATCH', body: { phone } }),
    onSuccess: () => {
      setEditing(false);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['transfer-customer', transferId] });
      void queryClient.invalidateQueries({ queryKey: ['transfer', transferId] });
      void queryClient.invalidateQueries({ queryKey: ['transfer-lead', transferId] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      window.setTimeout(() => editRef.current?.focus(), 0);
    },
    onError: (err) => setError(err instanceof Error ? err.message : 'Could not save the number'),
  });

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const startEdit = () => {
    setText(data?.customerPhone ?? '');
    setError(null);
    setEditing(true);
  };
  const submit = () => {
    const digits = text.replace(/\D/g, '');
    if (text.trim() !== '' && digits.length < 10) {
      setError('Enter the full phone number (10 digits).');
      inputRef.current?.focus();
      return;
    }
    save.mutate(text.trim() === '' ? null : text.trim());
  };

  const open = async (c: CustomerCall) => {
    // a call of another company opens after the session moves to that company
    if (user?.companyId && c.companyId !== user.companyId) {
      setOpening(c.id);
      setOpenError(null);
      try {
        await switchCompany(c.companyId);
      } catch (err) {
        setOpening(null);
        setOpenError(err instanceof Error ? err.message : `Could not open the call in ${c.companyName}`);
        return;
      }
    }
    window.location.assign(`/transfers/${c.id}`);
  };

  const forwarded = !!data && data.source !== 'caller_id';
  return (
    <section className={compact ? 'mt-3 rounded-md border border-ink/10 p-3' : 'card p-4'} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="mb-3 flex items-center gap-2 font-display text-sm font-bold">
        <UserSearch size={15} className="text-ink-3" aria-hidden="true" /> Customer
      </h2>
      {isLoading ? (
        <p className="text-sm text-ink-3" role="status">
          Looking up the customer…
        </p>
      ) : isError || !data ? (
        <p className="text-sm text-bad">The customer details could not load.</p>
      ) : (
        <>
          <dl className={`grid gap-x-4 gap-y-2 text-sm ${compact ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>
            <div>
              <dt className="label">Customer number</dt>
              <dd>
                {editing ? (
                  <form
                    className="flex flex-wrap items-center gap-2"
                    noValidate
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit();
                    }}
                  >
                    <input
                      ref={inputRef}
                      className="input w-44 font-mono"
                      type="tel"
                      inputMode="tel"
                      autoComplete="off"
                      placeholder="(555) 123-4567"
                      aria-label="Customer phone number"
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? `${id}-error` : `${id}-hint`}
                      value={text}
                      onChange={(e) => {
                        setText(e.target.value);
                        if (error) setError(null);
                      }}
                    />
                    <button type="submit" className="btn-primary" disabled={save.isPending}>
                      {save.isPending ? 'Saving…' : 'Save'}
                    </button>
                    <button type="button" className="btn-secondary" onClick={() => setEditing(false)} disabled={save.isPending}>
                      Cancel
                    </button>
                    {error ? (
                      <p id={`${id}-error`} className="w-full text-2xs text-bad" role="alert">
                        {error}
                      </p>
                    ) : (
                      <p id={`${id}-hint`} className="w-full text-2xs text-ink-3">
                        Leave empty to go back to the number from the call notes.
                      </p>
                    )}
                  </form>
                ) : (
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {data.customerPhone ? (
                      <span className="font-mono font-semibold">{fmtPhone(data.customerPhone)}</span>
                    ) : (
                      <span className="text-ink-2">Not captured</span>
                    )}
                    {data.customerPhone && data.source && (
                      <span className="text-2xs text-ink-3">{SOURCE_LABEL[data.source] ?? data.source}</span>
                    )}
                    {canEdit && (
                      <button
                        ref={editRef}
                        type="button"
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium text-brand hover:bg-brand-soft"
                        onClick={startEdit}
                      >
                        <Pencil size={11} aria-hidden="true" /> {data.customerPhone ? 'Change' : 'Add number'}
                      </button>
                    )}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="label">{forwarded ? 'Came in from' : 'Caller ID'}</dt>
              <dd>
                <span className="font-mono">{fmtPhone(data.callerId)}</span>
                {forwarded && <span className="ml-2 text-2xs text-ink-3">forwarding line — shared by every caller</span>}
              </dd>
            </div>
          </dl>

          <div className="mt-3">
            <div className="label">Agent's call notes</div>
            {data.notes ? (
              <p className="mt-1 whitespace-pre-wrap rounded-md bg-bg px-3 py-2 text-sm">{data.notes}</p>
            ) : (
              <p className="mt-1 text-sm text-ink-2">
                No note was saved in the dialer for this call.
                {!data.customerPhone && ' Listen for the customer’s number or name on the recording and add it above.'}
              </p>
            )}
          </div>

          <div className="mt-4">
            <h3 className="label mb-1">This customer's other calls</h3>
            {openError && (
              <p className="mb-2 rounded-md bg-bad-soft px-3 py-2 text-sm text-bad" role="alert">
                {openError}
              </p>
            )}
            {!data.customerPhone ? (
              <p className="text-sm text-ink-2">Add the customer's number to find their sale and earlier calls.</p>
            ) : data.calls.length === 0 ? (
              <p className="text-sm text-ink-2">
                No other call with {fmtPhone(data.customerPhone)} in the companies you work in.
              </p>
            ) : (
              <ul className="divide-y divide-ink/5 rounded-md border border-ink/10">
                {data.calls.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                    <span className="font-mono text-2xs text-ink-2">{fmtDateTime(c.xferTime)}</span>
                    <Chip value={c.queueStatus} label={kindLabel(c)} />
                    <span className="text-ink-2">{c.companyName}</span>
                    <span>
                      {c.kind === 'support' ? 'Agent' : 'Closer'}: <span className="font-medium">{c.closerName ?? '—'}</span>
                      {c.closerLength != null && <span className="ml-1 font-mono text-2xs text-ink-3">{fmtDuration(c.closerLength)}</span>}
                    </span>
                    {c.fronterName && <span className="text-ink-2">Fronter: {c.fronterName}</span>}
                    <DispoChip code={c.saleDisposition ?? c.closerStatus} />
                    <button
                      type="button"
                      className="ml-auto font-medium text-brand hover:underline disabled:text-ink-3"
                      onClick={() => void open(c)}
                      disabled={opening != null}
                      title={
                        user?.companyId && c.companyId !== user.companyId
                          ? `Opens in ${c.companyName} (switches your company)`
                          : 'Open this call'
                      }
                    >
                      {opening === c.id ? `Opening in ${c.companyName}…` : 'Open'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
