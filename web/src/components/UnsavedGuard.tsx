import { useEffect, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { Modal } from './ui';

/**
 * Stops work from being lost by a stray click. While `dirty`, moving to
 * another page (sidebar, a link, the browser's back button) opens a popup
 * that offers to save first; closing or reloading the tab gets the browser's
 * own "leave site?" question.
 */
export function UnsavedGuard({
  dirty,
  onSave,
  saveLabel = 'Save and leave',
  what = 'this evaluation',
}: {
  dirty: boolean;
  /** saves the work; rejects with an Error whose message can be shown */
  onSave: () => Promise<unknown>;
  saveLabel?: string;
  what?: string;
}) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // older browsers need a value to show their question
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const blocked = blocker.state === 'blocked';
  useEffect(() => {
    if (blocked) setError(null);
  }, [blocked]);

  const stay = () => {
    if (!saving && blocker.state === 'blocked') blocker.reset();
  };
  const saveAndLeave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave();
      if (blocker.state === 'blocked') blocker.proceed();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Saving failed. Your work is still here.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="You have unsaved work" open={blocked} onClose={stay}>
      <div className="space-y-4 text-sm">
        <p>
          What you entered on {what} is not saved yet. If you leave this page now, it will be lost.
        </p>
        {error && <div className="rounded-md bg-bad-soft px-3 py-2 text-bad">{error}</div>}
        <div className="flex flex-wrap justify-end gap-2">
          <button
            className="btn-secondary text-bad"
            disabled={saving}
            onClick={() => blocker.state === 'blocked' && blocker.proceed()}
          >
            Leave without saving
          </button>
          <button className="btn-secondary" disabled={saving} onClick={stay}>
            Stay on this page
          </button>
          <button className="btn-primary" disabled={saving} onClick={() => void saveAndLeave()} autoFocus>
            {saving ? 'Saving…' : saveLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
