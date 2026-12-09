import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Color, TextStyle } from '@tiptap/extension-text-style';
import { Highlight } from '@tiptap/extension-highlight';
import {
  Bold,
  Italic,
  List,
  ListOrdered,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Underline,
  Undo2,
} from 'lucide-react';
import { toEditorHtml } from '../lib/richText';

/**
 * Rich text for reviewer comments, coaching notes and text answers: bold,
 * italic, underline, strike, lists, text colour and highlight. The value is
 * the editor's HTML ('' when empty); the server keeps only these marks and
 * CSV exports turn it back into plain text. Stored values are only ever
 * shown through the editor's schema — never as raw HTML.
 */

// only what the toolbar offers (plus paragraphs and line breaks)
const EXTENSIONS = [
  StarterKit.configure({ heading: false, code: false, codeBlock: false, horizontalRule: false, link: false }),
  TextStyle,
  Color,
  Highlight.configure({ multicolor: true }),
];

const TEXT_COLORS = [
  { label: 'Red', value: '#dc2626' },
  { label: 'Orange', value: '#ea580c' },
  { label: 'Green', value: '#16a34a' },
  { label: 'Blue', value: '#2563eb' },
  { label: 'Purple', value: '#9333ea' },
];

const HIGHLIGHTS = [
  { label: 'Yellow', value: '#fef08a' },
  { label: 'Green', value: '#bbf7d0' },
  { label: 'Blue', value: '#bfdbfe' },
  { label: 'Pink', value: '#fbcfe8' },
];

/** '#dc2626' and 'rgb(220, 38, 38)' compare equal (the browser rewrites one as the other). */
function sameColor(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  const rgb = (c: string) => {
    const hex = /^#([0-9a-f]{6})$/i.exec(c.trim());
    if (hex) {
      const n = parseInt(hex[1], 16);
      return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
    }
    return c.replace(/^rgba?\(|\)$|\s/g, '').split(',').slice(0, 3).join(',');
  };
  return rgb(a) === rgb(b);
}

function ToolButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="rich-tool"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      // keep the editor's selection while clicking
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {children}
    </button>
  );
}

/** A colour choice; `null` is "none" (a struck-through box). */
function Swatch({ color, label, pressed, onClick }: { color: string | null; label: string; pressed: boolean; onClick: () => void }) {
  return (
    <ToolButton label={label} pressed={pressed} onClick={onClick}>
      <span
        aria-hidden="true"
        className="block h-3.5 w-3.5 rounded-sm border border-ink/25"
        style={{
          background:
            color ?? 'linear-gradient(to top right, transparent 45%, #b3362c 45% 55%, transparent 55%)',
        }}
      />
    </ToolButton>
  );
}

/**
 * Arrow keys move between toolbar buttons and Tab leaves the toolbar: one tab
 * stop. Native `focusgroup` does this where supported; elsewhere this does.
 */
function useToolbarKeys() {
  const ref = useRef<HTMLDivElement>(null);
  const native = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
  useEffect(() => {
    const bar = ref.current;
    if (!bar || native) return;
    const items = () => [...bar.querySelectorAll<HTMLButtonElement>('button')];
    const list = items();
    list.forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
    const onFocusIn = (e: FocusEvent) => {
      const all = items();
      if (all.includes(e.target as HTMLButtonElement)) all.forEach((b) => (b.tabIndex = b === e.target ? 0 : -1));
    };
    bar.addEventListener('focusin', onFocusIn);
    return () => bar.removeEventListener('focusin', onFocusIn);
  }, [native]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (native || !ref.current) return;
    const all = [...ref.current.querySelectorAll<HTMLButtonElement>('button')];
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const rtl = getComputedStyle(ref.current).direction === 'rtl';
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + (rtl ? -1 : 1) + all.length) % all.length;
    else if (e.key === 'ArrowLeft') next = (i + (rtl ? 1 : -1) + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    if (next < 0) return;
    e.preventDefault();
    all[next].focus();
  };
  return { ref, onKeyDown, native };
}

function Toolbar({ editor, label }: { editor: Editor; label: string }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      color: (e.getAttributes('textStyle').color as string | undefined) ?? null,
      highlight: e.isActive('highlight') ? ((e.getAttributes('highlight').color as string | undefined) ?? '#fef08a') : null,
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const keys = useToolbarKeys();
  const run = () => editor.chain().focus();
  const sep = <span role="separator" aria-orientation="vertical" className="mx-0.5 h-5 w-px border-l border-ink/15" />;

  return (
    <div
      ref={keys.ref}
      role="toolbar"
      aria-label={`${label} formatting`}
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      onKeyDown={keys.onKeyDown}
      className="flex flex-wrap items-center gap-0.5 border-b border-ink/10 px-1 py-1"
    >
      <div role="group" aria-label="Style" className="flex items-center gap-0.5">
        <ToolButton label="Bold" pressed={s.bold} onClick={() => run().toggleBold().run()}>
          <Bold size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Italic" pressed={s.italic} onClick={() => run().toggleItalic().run()}>
          <Italic size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Underline" pressed={s.underline} onClick={() => run().toggleUnderline().run()}>
          <Underline size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Strikethrough" pressed={s.strike} onClick={() => run().toggleStrike().run()}>
          <Strikethrough size={14} aria-hidden="true" />
        </ToolButton>
      </div>
      {sep}
      <div role="group" aria-label="Lists" className="flex items-center gap-0.5">
        <ToolButton label="Bulleted list" pressed={s.bullet} onClick={() => run().toggleBulletList().run()}>
          <List size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Numbered list" pressed={s.ordered} onClick={() => run().toggleOrderedList().run()}>
          <ListOrdered size={14} aria-hidden="true" />
        </ToolButton>
      </div>
      {sep}
      <div role="group" aria-label="Text color" className="flex items-center gap-0.5">
        <span className="px-0.5 text-2xs text-ink-3" aria-hidden="true">A</span>
        <Swatch color={null} label="Default text color" pressed={!s.color} onClick={() => run().unsetColor().run()} />
        {TEXT_COLORS.map((c) => (
          <Swatch
            key={c.value}
            color={c.value}
            label={`${c.label} text`}
            pressed={sameColor(s.color, c.value)}
            onClick={() => run().setColor(c.value).run()}
          />
        ))}
      </div>
      {sep}
      <div role="group" aria-label="Highlight" className="flex items-center gap-0.5">
        <span className="rounded-sm bg-[#fef08a] px-0.5 text-2xs text-ink-2" aria-hidden="true">ab</span>
        <Swatch color={null} label="No highlight" pressed={!s.highlight} onClick={() => run().unsetHighlight().run()} />
        {HIGHLIGHTS.map((c) => (
          <Swatch
            key={c.value}
            color={c.value}
            label={`${c.label} highlight`}
            pressed={sameColor(s.highlight, c.value)}
            onClick={() => run().setHighlight({ color: c.value }).run()}
          />
        ))}
      </div>
      {sep}
      <div role="group" aria-label="Edit" className="flex items-center gap-0.5">
        <ToolButton label="Clear formatting" onClick={() => run().unsetAllMarks().clearNodes().run()}>
          <RemoveFormatting size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Undo" disabled={!s.canUndo} onClick={() => run().undo().run()}>
          <Undo2 size={14} aria-hidden="true" />
        </ToolButton>
        <ToolButton label="Redo" disabled={!s.canRedo} onClick={() => run().redo().run()}>
          <Redo2 size={14} aria-hidden="true" />
        </ToolButton>
      </div>
    </div>
  );
}

/** Keep the editor showing `value` when it changes from outside (e.g. data loads). */
function useSyncedContent(editor: Editor | null, value: string | null | undefined) {
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const next = toEditorHtml(value);
    const current = editor.isEmpty ? '' : editor.getHTML();
    // never while someone is typing in it — that would move their cursor
    if (next !== current && !editor.isFocused) editor.commands.setContent(next, { emitUpdate: false });
  }, [editor, value]);
}

export function RichTextEditor({
  value,
  onChange,
  disabled = false,
  label,
  minHeight = '4.5rem',
}: {
  value: string | null | undefined;
  onChange: (html: string) => void;
  disabled?: boolean;
  /** accessible name of the text box */
  label: string;
  minHeight?: string;
}) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const editor = useEditor({
    extensions: EXTENSIONS,
    content: toEditorHtml(value),
    editable: !disabled,
    editorProps: {
      attributes: {
        class: 'rich-text px-2.5 py-1.5 focus:outline-none',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
      },
    },
    onUpdate: ({ editor: e }) => onChangeRef.current(e.isEmpty ? '' : e.getHTML()),
  });
  useSyncedContent(editor, value);
  useEffect(() => {
    // false: switching read-only on or off is not an edit, so no onChange
    if (editor && !editor.isDestroyed && editor.isEditable === disabled) editor.setEditable(!disabled, false);
  }, [editor, disabled]);
  const boxRef = useRef<HTMLDivElement>(null);

  return (
    <div className={`rich-editor ${disabled ? 'opacity-80' : ''}`}>
      {!disabled && editor && <Toolbar editor={editor} label={label} />}
      {/* grows with the text; drag the corner or the bottom edge to make it taller or shorter */}
      <div ref={boxRef} className="rich-scroll" style={{ minHeight }}>
        <EditorContent editor={editor} />
      </div>
      <ResizeGrip target={boxRef} label={`Resize ${label}`} />
    </div>
  );
}

const GRIP_STEP = 24;

/**
 * A drag bar along the box's bottom edge (the native corner handle only
 * covers one corner). Pointer drag, or ArrowUp/ArrowDown when focused.
 */
function ResizeGrip({ target, label }: { target: RefObject<HTMLDivElement | null>; label: string }) {
  const resizeTo = (box: HTMLDivElement, h: number) => {
    const min = parseFloat(getComputedStyle(box).minHeight) || 48;
    box.style.height = `${Math.max(min, Math.round(h))}px`;
  };
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      title="Drag to resize"
      tabIndex={0}
      className="rich-grip"
      onPointerDown={(e) => {
        const box = target.current;
        if (!box || e.button !== 0) return;
        e.preventDefault();
        const grip = e.currentTarget;
        const startY = e.clientY;
        const startH = box.getBoundingClientRect().height;
        grip.setPointerCapture(e.pointerId);
        const move = (ev: PointerEvent) => resizeTo(box, startH + ev.clientY - startY);
        const end = () => {
          grip.removeEventListener('pointermove', move);
          grip.removeEventListener('pointerup', end);
          grip.removeEventListener('pointercancel', end);
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', end);
        grip.addEventListener('pointercancel', end);
      }}
      onKeyDown={(e) => {
        const box = target.current;
        if (!box || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
        e.preventDefault();
        const h = box.getBoundingClientRect().height;
        resizeTo(box, h + (e.key === 'ArrowDown' ? GRIP_STEP : -GRIP_STEP));
      }}
    >
      <span aria-hidden="true" />
    </div>
  );
}

/** A stored comment shown read-only, with its formatting. */
export function RichTextView({ value, className = '' }: { value: string | null | undefined; className?: string }) {
  const editor = useEditor({
    extensions: EXTENSIONS,
    content: toEditorHtml(value),
    editable: false,
    editorProps: { attributes: { class: `rich-text ${className}` } },
  });
  useSyncedContent(editor, value);
  return <EditorContent editor={editor} />;
}
