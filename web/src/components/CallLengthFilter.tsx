import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Timer } from 'lucide-react';
import {
  describeLength,
  parseMinutes,
  toMinutesInput,
  type LengthFilter,
  type LengthLeg,
  type LengthPreset,
} from '../lib/callLength';

const PRESETS: { value: LengthPreset; label: string; title: string }[] = [
  { value: 'any', label: 'Any', title: 'Every call, whatever its length' },
  { value: 'le7', label: '7 min or less', title: 'Calls of 7:00 or shorter' },
  { value: 'gt7', label: 'Over 7 min', title: 'Calls longer than 7:00' },
  { value: 'custom', label: 'Custom', title: 'Pick your own from / to length' },
];

/**
 * Call length filter: which leg to measure, a quick preset, or a custom
 * from / to range in minutes. Presets apply at once; a custom range applies
 * on Apply (or Enter) after it has been checked.
 */
export function CallLengthFilter({
  filter,
  onChange,
  singleLeg,
}: {
  filter: LengthFilter;
  onChange: (next: LengthFilter) => void;
  /** a queue whose calls have one leg only (Support): no leg to choose */
  singleLeg?: boolean;
}) {
  const id = useId();
  const fromRef = useRef<HTMLInputElement>(null);
  const toRef = useRef<HTMLInputElement>(null);
  // the radio the reviewer picked; "custom" stays picked while they type
  const [choice, setChoice] = useState<LengthPreset>(filter.preset);
  const [fromText, setFromText] = useState(toMinutesInput(filter.minSec));
  const [toText, setToText] = useState(toMinutesInput(filter.maxSec));
  const [error, setError] = useState<{ field: 'from' | 'to'; message: string } | null>(null);
  const focusFrom = useRef(false);

  // follow the URL when it changes elsewhere (Clear, another tab, Back)
  useEffect(() => {
    setChoice(filter.preset);
    if (filter.preset === 'custom') {
      setFromText(toMinutesInput(filter.minSec));
      setToText(toMinutesInput(filter.maxSec));
    }
    setError(null);
  }, [filter.preset, filter.minSec, filter.maxSec]);

  useEffect(() => {
    if (choice === 'custom' && focusFrom.current) {
      focusFrom.current = false;
      fromRef.current?.focus();
    }
  }, [choice]);

  const pick = (preset: LengthPreset) => {
    setChoice(preset);
    setError(null);
    if (preset !== 'custom') onChange({ preset, leg: filter.leg });
  };

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const minSec = parseMinutes(fromText);
    const maxSec = parseMinutes(toText);
    let problem: typeof error = null;
    if (minSec === null) problem = { field: 'from', message: 'Type minutes, like 5, 4.5 or 4:30.' };
    else if (maxSec === null) problem = { field: 'to', message: 'Type minutes, like 10, 9.5 or 9:30.' };
    else if (minSec == null && maxSec == null) problem = { field: 'from', message: 'Fill in a from length, a to length, or both.' };
    else if (minSec != null && maxSec != null && minSec > maxSec) {
      problem = { field: 'to', message: '"To" must be the same as or longer than "from".' };
    }
    setError(problem);
    if (problem) {
      // focus moves to the field, so its error (in aria-describedby) is read out
      (problem.field === 'from' ? fromRef : toRef).current?.focus();
      return;
    }
    onChange({ preset: 'custom', leg: filter.leg, minSec: minSec ?? undefined, maxSec: maxSec ?? undefined });
  };


  const pending =
    choice === 'custom' &&
    (filter.preset !== 'custom' || fromText.trim() !== toMinutesInput(filter.minSec) || toText.trim() !== toMinutesInput(filter.maxSec));

  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = (field: 'from' | 'to') => (error?.field === field ? `${errorId} ${hintId}` : hintId);

  return (
    <fieldset className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <legend className="sr-only">Call length</legend>
      <span className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-2" aria-hidden="true">
        <Timer size={14} className="text-ink-3" />
        Call length
      </span>

      {!singleLeg && (
        <select
          className="input w-auto"
          value={filter.leg}
          onChange={(e) => onChange({ ...filter, leg: e.target.value as LengthLeg })}
          aria-label="Call leg to measure"
          title="Which leg of the call to measure"
        >
          <option value="closer">Closer call</option>
          <option value="fronter">Fronter call</option>
        </select>
      )}

      <div className="flex rounded-md bg-bg p-0.5" role="radiogroup" aria-label="Length">
        {PRESETS.map((p) => (
          <label
            key={p.value}
            title={p.title}
            className="cursor-pointer whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium text-ink-2 hover:text-ink has-[:checked]:bg-surface has-[:checked]:text-brand has-[:checked]:shadow-card has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-brand"
          >
            <input
              type="radio"
              className="sr-only"
              name={`${id}-length`}
              value={p.value}
              checked={choice === p.value}
              onChange={() => pick(p.value)}
              // a mouse click on Custom jumps straight to the From box; arrow keys stay in the group
              onClick={(e) => {
                if (p.value === 'custom' && e.detail > 0) focusFrom.current = true;
              }}
            />
            {p.label}
          </label>
        ))}
      </div>

      {choice === 'custom' && (
        <form noValidate onSubmit={apply} className="flex flex-wrap items-center gap-2" aria-label="Custom call length">
          <label className="flex items-center gap-1.5 text-xs text-ink-2">
            From
            <input
              ref={fromRef}
              className={`input w-20 font-mono ${error?.field === 'from' ? 'border-bad focus:border-bad focus:ring-bad' : ''}`}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              value={fromText}
              onChange={(e) => {
                setFromText(e.target.value);
                if (error?.field === 'from') setError(null);
              }}
              aria-invalid={error?.field === 'from'}
              aria-describedby={describedBy('from')}
            />
          </label>
          <label className="flex items-center gap-1.5 text-xs text-ink-2">
            to
            <input
              ref={toRef}
              className={`input w-20 font-mono ${error?.field === 'to' ? 'border-bad focus:border-bad focus:ring-bad' : ''}`}
              inputMode="decimal"
              autoComplete="off"
              placeholder="any"
              value={toText}
              onChange={(e) => {
                setToText(e.target.value);
                if (error?.field === 'to') setError(null);
              }}
              aria-invalid={error?.field === 'to'}
              aria-describedby={describedBy('to')}
            />
            min
          </label>
          <button type="submit" className={pending ? 'btn-primary py-1' : 'btn-secondary py-1'}>
            Apply
          </button>
          <span id={hintId} className="text-2xs text-ink-3">
            {pending && filter.preset !== 'any' ? (
              <span className="text-amber-line">Not applied yet · showing {describeLength(filter)}</span>
            ) : (
              'Minutes, e.g. 5 or 4:30 · leave a box empty for no limit'
            )}
          </span>
          {error && (
            <p id={errorId} className="basis-full text-xs font-medium text-bad">
              {error.message}
            </p>
          )}
        </form>
      )}
    </fieldset>
  );
}
