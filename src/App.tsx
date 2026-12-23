import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  CircleDot,
  Clock3,
  Feather,
  FilePlus2,
  Film,
  FolderOpen,
  LayoutList,
  Maximize2,
  Minus,
  Monitor,
  Moon,
  Move,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Save,
  Sun,
  Redo2,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { z } from 'zod';
import { mergeProjects } from './merge';

const TICKS_PER_SECOND = 120_000;
const SNAP_SECONDS = 0.5;
const PROJECT_ENDPOINT = '/api/project';
const DEFAULT_INSPECTOR_HEIGHT = 300;
const MIN_INSPECTOR_HEIGHT = 150;

// Layout preferences (outline collapsed, inspector height) are remembered per browser.
const readPref = (key: string) => {
  try { return window.localStorage.getItem(`looper:${key}`); } catch { return null; }
};
const writePref = (key: string, value: string) => {
  try { window.localStorage.setItem(`looper:${key}`, value); } catch { /* storage unavailable: just don't remember */ }
};
const clampInspectorHeight = (height: number) =>
  Math.round(Math.min(Math.max(height, MIN_INSPECTOR_HEIGHT), Math.max(MIN_INSPECTOR_HEIGHT + 50, window.innerHeight * 0.7)));
const EVENTS_ENDPOINT = '/api/events';
const SAVE_RETRY_MS = 3000;

const CategorySchema = z.object({ id: z.string(), label: z.string().min(1), color: z.string() });
const PersonSchema = z.object({ id: z.string(), name: z.string().min(1) });
const ScenePersonSchema = z.object({ personId: z.string(), notes: z.string().default('') });
const MediaReferenceSchema = z.object({
  assetId: z.string(),
  sourceIn: z.number().int().nonnegative(),
  sourceOut: z.number().int().nonnegative(),
});
const SceneSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  setting: z.string().default(''),
  people: z.array(ScenePersonSchema).default([]),
  tags: z.array(z.string()).default([]),
  start: z.number().int().nonnegative(),
  duration: z.number().int().positive(),
  track: z.number().int().nonnegative().optional(),
  media: z.array(MediaReferenceSchema).optional(),
  // Id of the scene or loop this scene starts after; its start then follows that item's end.
  startAfter: z.string().optional(),
});
const LoopSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  categoryId: z.string(),
  track: z.number().int().nonnegative().optional(),
});
const AssetSchema = z.object({ id: z.string(), name: z.string(), uri: z.string() });
const ProjectSchema = z.object({
  formatVersion: z.literal(1),
  id: z.string(),
  title: z.string().min(1),
  updatedAt: z.string(),
  ticksPerSecond: z.number().int().positive(),
  scenes: z.array(SceneSchema),
  loops: z.array(LoopSchema),
  categories: z.array(CategorySchema),
  people: z.array(PersonSchema).default([]),
  tagColors: z.record(z.string(), z.string()).default({}),
  assets: z.array(AssetSchema).default([]),
});

type Project = z.infer<typeof ProjectSchema>;
type Scene = Project['scenes'][number];
type Loop = Project['loops'][number];
type Category = Project['categories'][number];
type Person = Project['people'][number];
type ScenePerson = Scene['people'][number];
type Selection = { kind: 'scene' | 'loop'; id: string } | null;
type SelectionGroup = { kind: 'scene' | 'loop'; ids: string[] } | null;
type TagColorPopover = { tag: string; left: number; top: number } | null;
type ProjectHistory = { past: Project[]; future: Project[] };
type DragState = {
  kind: 'scene' | 'loop';
  id: string;
  ids: string[];
  mode: 'move' | 'start' | 'end';
  originX: number;
  originY: number;
  originStart: number;
  originEnd: number;
  rowHeight: number;
  originRows: Record<string, number>;
  originProject: Project;
};
type WindowWithFilePickers = Window & {
  showOpenFilePicker?: (options: {
    multiple: boolean;
    types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<{ getFile: () => Promise<File> }[]>;
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob | string) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
};

const categoryColors = ['#f47761', '#298a78', '#d39a32', '#6d7e91', '#ad6a9d'];
const defaultTagColors = ['#d96c5f', '#c58a22', '#6d914f', '#298a78', '#3986a3', '#6878a8', '#a35f85', '#8c6d50', '#758078', '#bd5b67'];
const seconds = (value: number) => Math.round(value * TICKS_PER_SECOND);
const secondsFromTicks = (value: number) => value / TICKS_PER_SECOND;

function formatClock(ticks: number) {
  const totalSeconds = Math.max(0, Math.floor(secondsFromTicks(ticks)));
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

const formatSecondsInput = (ticks: number) => Number(secondsFromTicks(ticks).toFixed(1));
// crypto.randomUUID only exists on HTTPS/localhost; fall back to getRandomValues on plain HTTP.
const makeId = () => crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
  (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16));
const getDefaultTagColor = (tag: string) => {
  let hash = 0;
  for (const character of tag) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return defaultTagColors[hash % defaultTagColors.length];
};
const getTagColor = (project: Project, tag: string) => project.tagColors[tag] ?? getDefaultTagColor(tag);

function AutoResizeTextarea({ value, inputRef, ...props }: Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'rows'> & {
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? ownRef;
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const resize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${textarea.scrollHeight}px`;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [value]);
  return <textarea {...props} ref={textareaRef} rows={1} value={value} />;
}

// Dropdown lists are position: fixed so a short, scrolling panel can't clip them. They open
// upwards when there isn't room below the anchor.
function getListPlacement(bounds: DOMRect, width: number): React.CSSProperties {
  const below = window.innerHeight - bounds.bottom;
  const upwards = below < 200 && bounds.top > below;
  return {
    left: bounds.left,
    width,
    maxHeight: Math.min(220, (upwards ? bounds.top : below) - 12),
    ...(upwards ? { bottom: window.innerHeight - bounds.top + 4 } : { top: bounds.bottom + 4 }),
  };
}

// A fixed list would float away from its anchor on scroll or resize, so close it instead.
function useCloseOnScroll(active: boolean, listRef: React.RefObject<HTMLElement | null>, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!active) return;
    const onScroll = (event: Event) => {
      if (!listRef.current?.contains(event.target as Node)) closeRef.current();
    };
    const onResize = () => closeRef.current();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [active, listRef]);
}

// ---- Colour themes ----
// The colours themselves live in themes.css (generated by scripts/themes.mjs). The chosen theme is
// remembered per browser; "system" follows the device's light/dark setting. index.html applies the
// saved theme before the app loads, so the page never flashes the wrong colours.
type ThemeChoice = 'system' | 'light' | 'dark' | 'paper';
const THEME_CHOICES: { value: ThemeChoice; label: string; hint: string; icon: React.ReactNode }[] = [
  { value: 'system', label: 'System', hint: 'Match this device', icon: <Monitor size={14} /> },
  { value: 'light', label: 'Light', hint: 'Bright and crisp', icon: <Sun size={14} /> },
  { value: 'dark', label: 'Dark', hint: 'Easy on the eyes at night', icon: <Moon size={14} /> },
  { value: 'paper', label: 'Paper', hint: 'Warm, like a notebook', icon: <Feather size={14} /> },
];
const readThemeChoice = (): ThemeChoice => {
  const saved = readPref('theme');
  return THEME_CHOICES.some((choice) => choice.value === saved) ? saved as ThemeChoice : 'system';
};

function ThemeMenu({ choice, onChange }: { choice: ThemeChoice; onChange: (choice: ThemeChoice) => void }) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<React.CSSProperties>({});
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const current = THEME_CHOICES.find((item) => item.value === choice) ?? THEME_CHOICES[0];
  const menuWidth = 220;
  useCloseOnScroll(open, menuRef, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); } };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    // Move focus into the menu so it can be used from the keyboard.
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);
  const toggle = () => {
    const bounds = buttonRef.current?.getBoundingClientRect();
    if (bounds) setPlacement({ ...getListPlacement(bounds, menuWidth), left: Math.max(8, bounds.right - menuWidth) });
    setOpen((value) => !value);
  };
  return (
    <>
      <button ref={buttonRef} className="button button-quiet" type="button" title={`Theme: ${current.label}`} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>{current.icon}<span>{current.label}</span></button>
      {open && <ul className="option-list theme-menu" role="menu" aria-label="Theme" ref={menuRef} style={placement}>
        {THEME_CHOICES.map((item) => (
          <li key={item.value} role="none">
            <button
              type="button"
              role="menuitemradio"
              aria-checked={item.value === choice}
              className={`option-item theme-option ${item.value === choice ? 'option-item-active' : ''}`}
              onClick={() => { onChange(item.value); setOpen(false); buttonRef.current?.focus(); }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
                const index = buttons.indexOf(event.currentTarget);
                buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
              }}
            >
              <span className="theme-option-icon">{item.icon}</span>
              <span className="theme-option-text"><strong>{item.label}</strong><small>{item.hint}</small></span>
              {item.value === choice && <Check size={13} className="theme-option-check" />}
            </button>
          </li>
        ))}
      </ul>}
    </>
  );
}

// ---- [[links]] between scenes and loops ----
// Titles are matched ignoring case and surrounding spaces. Scene and loop titles share one
// namespace, so every title must be unique across both.
type LinkTarget = { kind: 'scene' | 'loop'; id: string; title: string; color: string };
const LINK_PATTERN = /\[\[([^[\]\n]+?)\]\]/g;
const titleKey = (title: string) => title.trim().toLowerCase();
// Text with the brackets removed, for places that can only show plain text (the timeline).
const plainLinkText = (text: string) => text.replace(LINK_PATTERN, (_match, inner: string) => inner.trim());
// Rewrite [[old]] links to [[new]] after a rename.
const relinkText = (text: string, oldTitle: string, newTitle: string) =>
  text.replace(LINK_PATTERN, (match, inner: string) => titleKey(inner) === titleKey(oldTitle) ? `[[${newTitle.trim()}]]` : match);

// A title input that only saves unique, linkable titles. While the typed title is invalid it shows
// why and keeps the last good title saved; leaving the field puts the saved title back.
function TitleField({ label, value, validate, onCommit }: {
  label: string;
  value: string;
  validate: (title: string) => string | null;
  onCommit: (title: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setDraft(value); }, [value, focused]);
  const problem = validate(draft);
  return (
    <label className="field-label">{label}
      <input
        className={`text-field title-field ${problem ? 'text-field-invalid' : ''}`}
        aria-invalid={problem ? true : undefined}
        value={draft}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          if (!validate(draft) && draft.trim() !== draft) onCommit(draft.trim());
          setDraft(value.trim() === draft.trim() || validate(draft) ? value : draft.trim());
        }}
        onChange={(event) => {
          setDraft(event.target.value);
          if (!validate(event.target.value)) onCommit(event.target.value);
        }}
      />
      {problem && <small className="field-error">{problem}</small>}
    </label>
  );
}

// ---- Rich text field with live [[links]] ----
// The field is a contentEditable div holding plain text plus link "pills". It is always saved as a
// plain string where each pill is written as [[Title]]. A link becomes a pill as soon as its closing
// ]] is typed (or it is picked from the [[ suggestions). Zero-width spaces sit around each pill so the
// cursor has somewhere to go next to it; they are never saved.
const ZWSP = '​';
const stripZwsp = (text: string) => text.replace(/​/g, '');
const COMPLETE_LINK = /\[\[([^[\]\n]+?)\]\]/;
const isLinkPill = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.dataset.linkTitle !== undefined;
const isBlock = (node: Node) => node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P');

// Saved length of a DOM node: pills count as their full [[Title]] text.
function savedLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return stripZwsp(node.textContent ?? '').length;
  if (isLinkPill(node)) return (node.dataset.linkTitle ?? '').length + 4;
  if (node instanceof HTMLElement && node.tagName === 'BR') return 1;
  return Array.from(node.childNodes).reduce((sum, child) => sum + savedLength(child), 0) + (isBlock(node) ? 1 : 0);
}

// DOM -> saved string. Handles stray <br>/<div> a browser may insert, so the result is always right.
function serializeLinked(root: HTMLElement) {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) out += stripZwsp(node.textContent ?? '');
    else if (isLinkPill(node)) out += `[[${node.dataset.linkTitle}]]`;
    else if (node instanceof HTMLElement && node.tagName === 'BR') out += '\n';
    else {
      if (node !== root && isBlock(node) && out !== '') out += '\n';
      node.childNodes.forEach(walk);
    }
  };
  walk(root);
  return out;
}

// Saved-string position of a DOM position (container + offset), or null if it isn't inside root.
function savedOffset(root: HTMLElement, container: Node, offset: number) {
  if (!root.contains(container)) return null;
  let total = 0;
  let found = false;
  const walk = (node: Node) => {
    if (found) return;
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) total += stripZwsp((node.textContent ?? '').slice(0, offset)).length;
      else Array.from(node.childNodes).slice(0, offset).forEach((child) => { total += savedLength(child); });
      found = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE || isLinkPill(node) || (node instanceof HTMLElement && node.tagName === 'BR')) {
      // A position inside a pill counts as just after it.
      if (isLinkPill(node) && node.contains(container)) found = true;
      total += savedLength(node);
      return;
    }
    if (node !== root && isBlock(node) && total > 0) total += 1;
    node.childNodes.forEach(walk);
  };
  walk(root);
  return total;
}

function getSelectionOffsets(root: HTMLElement) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = savedOffset(root, range.startContainer, range.startOffset);
  const end = savedOffset(root, range.endContainer, range.endOffset);
  return start === null || end === null ? null : { start, end };
}

// Put the cursor at a saved-string position. Assumes the flat layout renderLinked() builds.
function placeCaret(root: HTMLElement, offset: number) {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  let remaining = offset;
  let placed = false;
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      const length = stripZwsp(text).length;
      if (remaining <= length) {
        let index = 0;
        let seen = 0;
        while (index < text.length && (seen < remaining || text[index] === ZWSP)) {
          if (text[index] !== ZWSP) seen += 1;
          index += 1;
        }
        range.setStart(node, index);
        placed = true;
        break;
      }
      remaining -= length;
    } else {
      const length = savedLength(node);
      if (remaining < length) {
        range.setStartAfter(node);
        placed = true;
        break;
      }
      remaining -= length;
    }
  }
  if (!placed) {
    range.selectNodeContents(root);
    range.collapse(false);
  } else {
    range.collapse(true);
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

// Saved string -> DOM: text nodes and pills, with zero-width spaces around each pill.
function renderLinked(root: HTMLElement, value: string, resolve: (title: string) => LinkTarget | undefined) {
  const nodes: Node[] = [];
  let last = 0;
  for (const match of value.matchAll(LINK_PATTERN)) {
    const index = match.index ?? 0;
    nodes.push(document.createTextNode(value.slice(last, index) + ZWSP));
    const title = match[1];
    const target = resolve(title);
    const pill = document.createElement('span');
    pill.contentEditable = 'false';
    pill.dataset.linkTitle = title;
    pill.className = `text-link ${target ? `text-link-${target.kind}` : 'text-link-broken'}`;
    if (target?.kind === 'loop') pill.style.color = target.color;
    pill.title = target ? `Go to ${target.kind} “${target.title.trim()}”` : `No scene or loop is called “${title.trim()}”`;
    pill.textContent = target ? target.title.trim() : title.trim();
    nodes.push(pill);
    last = index + match[0].length;
    nodes.push(document.createTextNode(ZWSP));
  }
  const tail = value.slice(last);
  // A trailing newline needs something after it to show as an empty line.
  nodes.push(document.createTextNode(tail + (tail.endsWith('\n') ? ZWSP : '')));
  root.replaceChildren(...(value === '' ? [] : nodes.filter((node) => node.textContent !== '')));
}

// A notes field that understands [[Title]] links, Obsidian-style: links show as clickable pills
// while you type, and typing [[ suggests scene and loop titles.
function LinkedTextField({ value, onChange, placeholder, ariaLabel, className, targets, resolve, onNavigate }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  className: string;
  targets: LinkTarget[];
  resolve: (title: string) => LinkTarget | undefined;
  onNavigate: (target: LinkTarget) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const shownValue = useRef<string | null>(null);
  const shownSignature = useRef<string | null>(null);
  const [query, setQuery] = useState<{ start: number; text: string } | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [placement, setPlacement] = useState<React.CSSProperties>({});
  const listId = useId();

  // Pills depend on what each link resolves to (title, kind, colour), not only on the text.
  const signature = [...value.matchAll(LINK_PATTERN)].map((match) => {
    const target = resolve(match[1]);
    return target ? `${target.kind}:${target.id}:${target.title}:${target.color}` : `-:${match[1]}`;
  }).join('|');

  // Rebuild the DOM when the value changes from outside (sync, undo, rename) or links re-resolve.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || (value === shownValue.current && signature === shownSignature.current)) return;
    const caret = document.activeElement === root ? getSelectionOffsets(root) : null;
    renderLinked(root, value, resolve);
    shownValue.current = value;
    shownSignature.current = signature;
    if (caret) placeCaret(root, Math.min(caret.start, value.length));
  });

  const matches = query === null ? [] : targets
    .filter((target) => titleKey(target.title).includes(titleKey(query.text)))
    .sort((left, right) => Number(titleKey(right.title).startsWith(titleKey(query.text))) - Number(titleKey(left.title).startsWith(titleKey(query.text))) || left.title.localeCompare(right.title))
    .slice(0, 8);
  const showList = query !== null && matches.length > 0;
  const closeList = () => setQuery(null);
  useCloseOnScroll(showList, listRef, closeList);

  // An open "[[..." (no closing brackets yet) right before the cursor starts a suggestion.
  const updateQuery = () => {
    const root = rootRef.current;
    const offsets = root && document.activeElement === root ? getSelectionOffsets(root) : null;
    const match = offsets && offsets.start === offsets.end ? /\[\[([^[\]\n]*)$/.exec((shownValue.current ?? '').slice(0, offsets.start)) : null;
    const next = match ? { start: match.index, text: match[1] } : null;
    if (next?.start === query?.start && next?.text === query?.text) return;
    setQuery(next);
    setHighlight(0);
    if (next && root) {
      const bounds = root.getBoundingClientRect();
      setPlacement(getListPlacement(bounds, Math.min(320, bounds.width)));
    }
  };

  // Replace the whole value, redraw it, and put the cursor at `caret`.
  const applyEdit = (next: string, caret: number) => {
    const root = rootRef.current;
    if (!root) return;
    renderLinked(root, next, resolve);
    shownValue.current = next;
    shownSignature.current = null; // let the next render refresh pill styling if needed
    placeCaret(root, caret);
    onChange(next);
    requestAnimationFrame(updateQuery);
  };

  const replaceSelection = (text: string) => {
    const root = rootRef.current;
    const offsets = root ? getSelectionOffsets(root) : null;
    if (!offsets) return;
    const current = shownValue.current ?? '';
    applyEdit(current.slice(0, offsets.start) + text + current.slice(offsets.end), offsets.start + text.length);
  };

  const insertLink = (target: LinkTarget) => {
    const root = rootRef.current;
    const offsets = root ? getSelectionOffsets(root) : null;
    if (!offsets || !query) return;
    const current = shownValue.current ?? '';
    const skip = current.slice(offsets.start).startsWith(']]') ? 2 : 0;
    const link = `[[${target.title.trim()}]]`;
    setQuery(null);
    applyEdit(current.slice(0, query.start) + link + current.slice(offsets.start + skip), query.start + link.length);
  };

  return (
    <>
      <div
        ref={rootRef}
        className={`${className} linked-text-editor`}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel ?? placeholder}
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={showList ? `${listId}-${highlight}` : undefined}
        data-placeholder={placeholder}
        spellCheck
        onInput={(event) => {
          const root = event.currentTarget;
          const next = serializeLinked(root);
          const composing = (event.nativeEvent as InputEvent).isComposing;
          // A just-closed [[link]] (or a stray <div>/<br> from the browser) is redrawn as a pill.
          const needsRedraw = !composing && (Array.from(root.childNodes).some((node) => (node.nodeType === Node.TEXT_NODE && COMPLETE_LINK.test(node.textContent ?? '')) || (node instanceof HTMLElement && !isLinkPill(node))) || (next === '' && root.childNodes.length > 0));
          if (needsRedraw) {
            const caret = getSelectionOffsets(root);
            applyEdit(next, caret ? caret.start : next.length);
            return;
          }
          shownValue.current = next;
          onChange(next);
          updateQuery();
        }}
        onSelect={updateQuery}
        onBlur={() => setQuery(null)}
        onMouseDown={(event) => {
          // Clicking a pill follows the link instead of moving the cursor.
          if ((event.target as HTMLElement).closest('[data-link-title]')) event.preventDefault();
        }}
        onClick={(event) => {
          const pill = (event.target as HTMLElement).closest<HTMLElement>('[data-link-title]');
          if (!pill) return;
          const target = resolve(pill.dataset.linkTitle ?? '');
          if (target) onNavigate(target);
        }}
        onPaste={(event) => {
          event.preventDefault();
          replaceSelection(event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
        }}
        onDrop={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          const root = event.currentTarget;
          if (showList) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setHighlight((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
              return;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
              event.preventDefault();
              insertLink(matches[highlight] ?? matches[0]);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              closeList();
              return;
            }
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            replaceSelection('\n');
            return;
          }
          // Backspace/Delete next to a pill removes the whole link in one go.
          if (event.key === 'Backspace' || event.key === 'Delete') {
            const offsets = getSelectionOffsets(root);
            if (!offsets || offsets.start !== offsets.end) return;
            const current = shownValue.current ?? '';
            if (event.key === 'Backspace') {
              const match = /\[\[[^[\]\n]+?\]\]$/.exec(current.slice(0, offsets.start));
              if (match) {
                event.preventDefault();
                applyEdit(current.slice(0, offsets.start - match[0].length) + current.slice(offsets.start), offsets.start - match[0].length);
              }
            } else {
              const match = /^\[\[[^[\]\n]+?\]\]/.exec(current.slice(offsets.start));
              if (match) {
                event.preventDefault();
                applyEdit(current.slice(0, offsets.start) + current.slice(offsets.start + match[0].length), offsets.start);
              }
            }
          }
        }}
      />
      {showList && <ul className="option-list" id={listId} role="listbox" ref={listRef} style={placement}>
        {matches.map((target, index) => (
          <li
            key={`${target.kind}-${target.id}`}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === highlight}
            className={`option-item ${index === highlight ? 'option-item-active' : ''}`}
            onMouseDown={(event) => { event.preventDefault(); insertLink(target); }}
            onMouseEnter={() => setHighlight(index)}
          >
            <span className="option-swatch" style={{ backgroundColor: target.color }} />
            <span className="option-text">{target.title}</span>
            <span className="option-kind">{target.kind}</span>
          </li>
        ))}
      </ul>}
    </>
  );
}

// Text box with a "previously used" dropdown: the list opens when you click into the empty box
// and closes as soon as you start typing. Enter or + adds the typed text; clicking an option adds it.
// Pass `values` to get a chip input instead: the chosen values sit inside the box as removable
// pills, the list stays open after each pick, and Backspace in the empty box removes the last one.
function OptionPicker({ placeholder, addLabel, options, swatch, onAdd, values, onRemove }: {
  placeholder: string;
  addLabel: string;
  options: string[];
  swatch?: (option: string) => string;
  onAdd: (value: string) => void;
  values?: string[];
  onRemove?: (value: string) => void;
}) {
  const chipMode = values !== undefined;
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [placement, setPlacement] = useState<React.CSSProperties>({});
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const showList = open && draft === '' && options.length > 0;
  const close = () => { setOpen(false); setHighlight(-1); };
  const openList = () => {
    const bounds = wrapRef.current?.getBoundingClientRect();
    if (bounds) setPlacement(getListPlacement(bounds, chipMode ? bounds.width : Math.max(160, bounds.width - 40)));
    setOpen(true);
  };
  useCloseOnScroll(showList, listRef, close);
  const add = (value: string) => {
    if (!value.trim()) return;
    onAdd(value);
    setDraft('');
    if (chipMode) {
      // Keep picking: reopen once the new chip is laid out, since the box may have grown a line.
      setHighlight(-1);
      requestAnimationFrame(() => { if (document.activeElement === inputRef.current) openList(); });
    } else {
      close();
    }
  };
  const step = (direction: 1 | -1) => {
    if (!open) openList();
    setHighlight((current) => current < 0 ? (direction === 1 ? 0 : options.length - 1) : (current + direction + options.length) % options.length);
  };
  const input = (
        <input
          ref={inputRef}
          className={chipMode ? 'chip-input-field' : 'text-field'}
          role="combobox"
          aria-label={placeholder}
          aria-autocomplete="none"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && highlight >= 0 ? `${listId}-${highlight}` : undefined}
          placeholder={chipMode && values.length > 0 ? '' : placeholder}
          value={draft}
          onFocus={openList}
          onMouseDown={openList}
          onBlur={close}
          onChange={(event) => {
            setDraft(event.target.value);
            setHighlight(-1);
            if (event.target.value === '') openList();
            else setOpen(false);
          }}
          onKeyDown={(event) => {
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && draft === '' && options.length > 0) {
              event.preventDefault();
              step(event.key === 'ArrowDown' ? 1 : -1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              add(showList && highlight >= 0 ? options[highlight] : draft);
            } else if (event.key === 'Escape' && showList) {
              event.preventDefault();
              close();
            } else if (event.key === 'Backspace' && chipMode && draft === '' && values.length > 0) {
              event.preventDefault();
              onRemove?.(values[values.length - 1]);
            }
          }}
        />
  );
  return (
    <div className="option-picker">
      {chipMode ? <div
        className="text-field chip-input"
        ref={wrapRef}
        onMouseDown={(event) => {
          // Clicking the box's empty space (not a chip) focuses the typing area and opens the list.
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          inputRef.current?.focus();
          openList();
        }}
      >
        {values.map((value) => {
          const color = swatch?.(value) ?? '#718078';
          return <span className="scene-tag-chip" key={value} style={{ color, backgroundColor: `${color}1f`, borderColor: `${color}66` }}>
            <span className="scene-tag-chip-text">{value}</span>
            <button className="icon-button tag-chip-remove" type="button" title={`Remove ${value}`} aria-label={`Remove ${value}`} onMouseDown={(event) => event.preventDefault()} onClick={() => onRemove?.(value)}><X size={11} /></button>
          </span>;
        })}
        {input}
      </div> : <div className="person-picker" ref={wrapRef}>
        {input}
        <button className="icon-button subtle-icon person-add-button" type="button" title={addLabel} aria-label={addLabel} onClick={() => add(draft)}><Plus size={15} /></button>
      </div>}
      {showList && <ul className="option-list" id={listId} role="listbox" ref={listRef} style={placement}>
        {options.map((option, index) => (
          <li
            key={option}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === highlight}
            className={`option-item ${index === highlight ? 'option-item-active' : ''}`}
            onMouseDown={(event) => { event.preventDefault(); add(option); }}
            onMouseEnter={() => setHighlight(index)}
          >
            {swatch && <span className="option-swatch" style={{ backgroundColor: swatch(option) }} />}
            <span className="option-text">{option}</span>
          </li>
        ))}
      </ul>}
    </div>
  );
}

function createSampleProject(): Project {
  const categories: Category[] = [
    { id: 'question', label: 'Question', color: '#f47761' },
    { id: 'build', label: 'Build', color: '#298a78' },
    { id: 'explainer', label: 'Explainer', color: '#d39a32' },
  ];
  return {
    formatVersion: 1,
    id: makeId(),
    title: 'Why does a city go quiet?',
    updatedAt: new Date().toISOString(),
    ticksPerSecond: TICKS_PER_SECOND,
    scenes: [
      { id: 's1', title: 'The last train', summary: 'A platform empties, but the lights stay on.', setting: '', people: [], tags: ['intro'], start: seconds(0), duration: seconds(13) },
      { id: 's2', title: 'After the rush', summary: 'The city settles into its second shift.', setting: '', people: [], tags: ['context'], start: seconds(17), duration: seconds(14) },
      { id: 's3', title: 'Inside the grid', summary: 'Follow the invisible systems still at work.', setting: '', people: [], tags: ['explainer'], start: seconds(34), duration: seconds(16) },
      { id: 's4', title: 'A softer landing', summary: 'Return to the platform with a new perspective.', setting: '', people: [], tags: ['outro'], start: seconds(54), duration: seconds(12) },
    ],
    loops: [
      { id: 'l1', title: 'Why are the lights still on?', description: 'The opening question. Resolve it after we see the night shift.', start: seconds(4), end: seconds(34), categoryId: 'question' },
      { id: 'l2', title: 'The overnight build', description: 'A visual montage of maintenance, kitchens, and freight.', start: seconds(19), end: seconds(42), categoryId: 'build' },
      { id: 'l3', title: 'How the grid breathes', description: 'Explain demand, storage, and the people balancing both.', start: seconds(31), end: seconds(58), categoryId: 'explainer' },
    ],
    categories,
    people: [],
    tagColors: {},
    assets: [],
  };
}

// The server's copy of the project and its revision number; also the common ancestor for merges.
type ServerState = { revision: number; project: Project | null };
type SaveResult = { ok: true; revision: number } | { ok: false; revision: number; project: Project | null };

const parseProject = (value: unknown) => {
  if (value == null) return null;
  const parsed = ProjectSchema.safeParse(value);
  if (!parsed.success) throw new Error('Server sent an invalid project');
  return parsed.data;
};

async function readServerProject(): Promise<ServerState> {
  const response = await fetch(PROJECT_ENDPOINT, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Load failed: ${response.status}`);
  const body = await response.json();
  return { revision: Number(body.revision), project: parseProject(body.project) };
}

async function writeServerProject(project: Project, baseRevision: number, clientId: string): Promise<SaveResult> {
  const response = await fetch(PROJECT_ENDPOINT, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseRevision, project, clientId }),
  });
  const body = await response.json();
  if (response.status === 409) return { ok: false, revision: Number(body.revision), project: parseProject(body.project) };
  if (!response.ok) throw new Error(`Save failed: ${response.status}`);
  return { ok: true, revision: Number(body.revision) };
}

function getLoopRows(loops: Loop[]) {
  const rowEnds: number[] = [];
  return [...loops].sort((left, right) => left.start - right.start).map((loop) => {
    let row = loop.track ?? 0;
    while (rowEnds[row] !== undefined && rowEnds[row] > loop.start) row += 1;
    rowEnds[row] = loop.end;
    return { loop, row };
  });
}

function getSceneRows(scenes: Scene[]) {
  const rowEnds: number[] = [];
  return [...scenes].sort((left, right) => left.start - right.start).map((scene) => {
    let row = scene.track ?? 0;
    while (rowEnds[row] !== undefined && rowEnds[row] > scene.start) row += 1;
    rowEnds[row] = scene.start + scene.duration;
    return { scene, row };
  });
}

// ---- "Starts after" links on a scene's start ----
// A scene with startAfter set starts exactly where that scene or loop ends. Chains are followed
// (A after B after C); a cycle or a missing target leaves the scene's start where it is.
// Returns the same project object when nothing needs to move.
function applyStartAnchors(project: Project): Project {
  if (!project.scenes.some((scene) => scene.startAfter)) return project;
  const scenesById = new Map(project.scenes.map((scene) => [scene.id, scene]));
  const loopsById = new Map(project.loops.map((loop) => [loop.id, loop]));
  const starts = new Map<string, number>();
  const resolving = new Set<string>();
  const startOf = (scene: Scene): number => {
    const known = starts.get(scene.id);
    if (known !== undefined) return known;
    let start = scene.start;
    if (scene.startAfter && !resolving.has(scene.id)) {
      resolving.add(scene.id);
      const sceneTarget = scenesById.get(scene.startAfter);
      const loopTarget = loopsById.get(scene.startAfter);
      if (sceneTarget) start = startOf(sceneTarget) + sceneTarget.duration;
      else if (loopTarget) start = loopTarget.end;
      resolving.delete(scene.id);
    }
    starts.set(scene.id, start);
    return start;
  };
  let changed = false;
  const scenes = project.scenes.map((scene) => {
    const start = startOf(scene);
    if (start === scene.start) return scene;
    changed = true;
    return { ...scene, start };
  });
  return changed ? { ...project, scenes } : project;
}

// After deleting items, scenes that started after them keep their current start, unlinked.
const unlinkStartsAfter = (scenes: Scene[], removedIds: Set<string>) =>
  scenes.map((scene) => scene.startAfter && removedIds.has(scene.startAfter) ? { ...scene, startAfter: undefined } : scene);

// Start field: seconds, or [[a scene or loop]] to start where it ends. While linked it shows the
// target as a pill (click to go there, × to unlink); typing a number replaces the link.
function StartField({ seconds, anchor, options, resolve, onSeconds, onAnchor, onUnlink, onNavigate }: {
  seconds: number;
  anchor: LinkTarget | undefined;
  options: LinkTarget[];
  resolve: (title: string) => LinkTarget | undefined;
  onSeconds: (value: string) => void;
  onAnchor: (target: LinkTarget) => void;
  onUnlink: () => void;
  onNavigate: (target: LinkTarget) => void;
}) {
  const [draft, setDraft] = useState(anchor ? '' : String(seconds));
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [placement, setPlacement] = useState<React.CSSProperties>({});
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  useEffect(() => { if (!focused) setDraft(anchor ? '' : String(seconds)); }, [seconds, anchor?.id, focused]);

  const openLink = /^\s*\[\[([^[\]]*)$/.exec(draft);
  const query = openLink ? openLink[1] : null;
  const matches = query === null ? [] : options
    .filter((target) => titleKey(target.title).includes(titleKey(query)))
    .sort((left, right) => Number(titleKey(right.title).startsWith(titleKey(query))) - Number(titleKey(left.title).startsWith(titleKey(query))) || left.title.localeCompare(right.title))
    .slice(0, 8);
  const showList = focused && matches.length > 0;
  useCloseOnScroll(showList, listRef, () => inputRef.current?.blur());
  useEffect(() => {
    const bounds = wrapRef.current?.getBoundingClientRect();
    if (showList && bounds) setPlacement(getListPlacement(bounds, Math.max(220, bounds.width)));
  }, [showList]);

  const closedLink = /^\s*\[\[([^[\]]+)\]\]\s*$/.exec(draft);
  const typedTarget = closedLink ? resolve(closedLink[1]) : undefined;
  const trimmed = draft.trim();
  const problem = closedLink
    ? (!typedTarget ? `No scene or loop is called “${closedLink[1].trim()}”.` : 'A scene can’t start after itself or after a scene that starts after it.')
    : trimmed !== '' && !trimmed.startsWith('[') && !(Number(trimmed) >= 0) ? 'Enter seconds, or [[a title]] to start after it.' : null;

  const choose = (target: LinkTarget) => {
    onAnchor(target);
    setDraft('');
    setHighlight(0);
  };
  return (
    <div className="field-label">
      <div>Start <small className="field-hint">(sec or [[ ]])</small></div>
      <div className={`text-field chip-input start-field ${anchor ? 'start-field-linked' : ''} ${problem ? 'text-field-invalid' : ''}`} ref={wrapRef} onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        inputRef.current?.focus();
      }}>
        {anchor && <span className="start-anchor">
          <span className="start-anchor-after">after</span>
          <button type="button" className={`text-link text-link-${anchor.kind}`} style={anchor.kind === 'loop' ? { color: anchor.color } : undefined} title={`Starts when ${anchor.kind} “${anchor.title.trim()}” ends. Click to go there.`} onMouseDown={(event) => event.preventDefault()} onClick={() => onNavigate(anchor)}>{anchor.title.trim()}</button>
          <button type="button" className="icon-button tag-chip-remove" title="Unlink: keep the current start time" aria-label="Unlink start" onMouseDown={(event) => event.preventDefault()} onClick={() => { onUnlink(); setDraft(String(seconds)); }}><X size={11} /></button>
        </span>}
        <input
          ref={inputRef}
          className="chip-input-field start-field-input"
          inputMode="decimal"
          aria-label="Start, in seconds, or [[a scene or loop]] to start after it"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList ? `${listId}-${highlight}` : undefined}
          aria-invalid={problem ? true : undefined}
          placeholder={anchor ? '' : 'sec or [['}
          value={draft}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => {
            const next = event.target.value;
            setDraft(next);
            setHighlight(0);
            const closed = /^\s*\[\[([^[\]]+)\]\]\s*$/.exec(next);
            const target = closed ? resolve(closed[1]) : undefined;
            if (target && options.some((option) => option.id === target.id)) { choose(target); return; }
            const value = next.trim();
            if (value !== '' && !value.startsWith('[') && Number(value) >= 0) onSeconds(value);
          }}
          onKeyDown={(event) => {
            if (showList && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setHighlight((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
            } else if (showList && (event.key === 'Enter' || event.key === 'Tab')) {
              event.preventDefault();
              choose(matches[highlight] ?? matches[0]);
            } else if (event.key === 'Backspace' && draft === '' && anchor) {
              event.preventDefault();
              onUnlink();
              setDraft(String(seconds));
            } else if (event.key === 'Enter') {
              inputRef.current?.blur();
            }
          }}
        />
      </div>
      {anchor && <small className="field-hint">Starts at {seconds}s</small>}
      {problem && <small className="field-error">{problem}</small>}
      {showList && <ul className="option-list" id={listId} role="listbox" ref={listRef} style={placement}>
        {matches.map((target, index) => (
          <li
            key={`${target.kind}-${target.id}`}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === highlight}
            className={`option-item ${index === highlight ? 'option-item-active' : ''}`}
            onMouseDown={(event) => { event.preventDefault(); choose(target); }}
            onMouseEnter={() => setHighlight(index)}
          >
            <span className="option-swatch" style={{ backgroundColor: target.color }} />
            <span className="option-text">{target.title}</span>
            <span className="option-kind">{target.kind}</span>
          </li>
        ))}
      </ul>}
    </div>
  );
}

// A tag segment is a run of consecutive scenes (in time order) that all carry the tag.
// Its length is the time it spans; a gap in the run starts a new segment.
type TagSegment = { tag: string; start: number; end: number; sceneIds: string[] };
const segmentLength = (segment: TagSegment) => segment.end - segment.start;

function getTagSegments(scenes: Scene[]) {
  const segments: TagSegment[] = [];
  const orderedScenes = [...scenes].sort((left, right) => left.start - right.start);
  let previousSegments = new Map<string, TagSegment>();

  for (const scene of orderedScenes) {
    const sceneEnd = scene.start + scene.duration;
    const currentSegments = new Map<string, TagSegment>();
    for (const tag of new Set(scene.tags.map((value) => value.trim()).filter(Boolean))) {
      const continued = previousSegments.get(tag);
      if (continued) {
        continued.end = sceneEnd;
        continued.sceneIds.push(scene.id);
        currentSegments.set(tag, continued);
      } else {
        const segment = { tag, start: scene.start, end: sceneEnd, sceneIds: [scene.id] };
        segments.push(segment);
        currentSegments.set(tag, segment);
      }
    }
    previousSegments = currentSegments;
  }
  return segments;
}

// Lengths used to order tags longest-first everywhere: per scene (the length of the run that
// scene belongs to) and per tag (its longest run anywhere, for tags not yet on a scene).
function getTagLengths(segments: TagSegment[]) {
  const byScene = new Map<string, Map<string, number>>();
  const longest = new Map<string, number>();
  for (const segment of segments) {
    const length = segmentLength(segment);
    longest.set(segment.tag, Math.max(longest.get(segment.tag) ?? 0, length));
    for (const sceneId of segment.sceneIds) {
      const sceneLengths = byScene.get(sceneId) ?? new Map<string, number>();
      sceneLengths.set(segment.tag, length);
      byScene.set(sceneId, sceneLengths);
    }
  }
  return { byScene, longest };
}

function getSceneTagRows(segments: TagSegment[]) {
  const rowIntervals: { start: number; end: number }[][] = [];
  return [...segments].sort((left, right) => segmentLength(right) - segmentLength(left) || left.start - right.start).map((segment) => {
    let row = rowIntervals.findIndex((intervals) => intervals.every((interval) => interval.end <= segment.start || segment.end <= interval.start));
    if (row < 0) row = rowIntervals.length;
    rowIntervals[row] ??= [];
    rowIntervals[row].push({ start: segment.start, end: segment.end });
    return { tag: segment.tag, start: segment.start, end: segment.end, row };
  });
}

function App() {
  const [project, setProject] = useState<Project>(createSampleProject);
  const [ready, setReady] = useState(false);
  const [saveState, setSaveState] = useState('Loading project');
  const [selection, setSelection] = useState<Selection>({ kind: 'loop', id: 'l1' });
  const [selectionGroup, setSelectionGroup] = useState<SelectionGroup>({ kind: 'loop', ids: ['l1'] });
  const [view, setView] = useState<'timeline' | 'loops'>('timeline');
  const [scale, setScale] = useState(12);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [categoryDraftOpen, setCategoryDraftOpen] = useState(false);
  const [categoryDraft, setCategoryDraft] = useState('');
  const [tagColorPopover, setTagColorPopover] = useState<TagColorPopover>(null);
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<ProjectHistory>({ past: [], future: [] });
  const projectRef = useRef(project);
  const historyRef = useRef(history);
  const lastHistoryEditRef = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [clientId] = useState(makeId);
  const [live, setLive] = useState(false);
  const [outlineCollapsed, setOutlineCollapsed] = useState(() => readPref('outlineCollapsed') === '1');
  const [inspectorHeight, setInspectorHeight] = useState(() => clampInspectorHeight(Number(readPref('inspectorHeight')) || DEFAULT_INSPECTOR_HEIGHT));
  useEffect(() => writePref('outlineCollapsed', outlineCollapsed ? '1' : '0'), [outlineCollapsed]);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(readThemeChoice);
  // Apply the theme to <html data-theme>, following the device setting live when "system".
  useEffect(() => {
    writePref('theme', themeChoice);
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const theme = themeChoice === 'system' ? (media.matches ? 'dark' : 'light') : themeChoice;
      document.documentElement.dataset.theme = theme;
      // Tint the browser/phone toolbar to match.
      const ground = getComputedStyle(document.documentElement).getPropertyValue('--c-f2f4ef').trim();
      if (ground) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ground);
    };
    apply();
    if (themeChoice !== 'system') return;
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [themeChoice]);
  useEffect(() => writePref('inspectorHeight', String(inspectorHeight)), [inspectorHeight]);
  // Drag the inspector's top edge to resize it; double-click the edge to reset.
  const startInspectorResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = inspectorHeight;
    const onMove = (move: PointerEvent) => setInspectorHeight(clampInspectorHeight(startHeight - (move.clientY - startY)));
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('resizing-rows');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    document.body.classList.add('resizing-rows');
  };
  const serverRef = useRef<ServerState>({ revision: 0, project: null });
  const savingRef = useRef(false);
  const retryTimerRef = useRef<number | undefined>(undefined);

  const setHistoryState = (next: ProjectHistory) => {
    historyRef.current = next;
    setHistory(next);
  };
  const recordHistory = (snapshot: Project, coalesce = true) => {
    const now = Date.now();
    const current = historyRef.current;
    const isSameEdit = coalesce && now - lastHistoryEditRef.current < 700;
    setHistoryState({
      past: isSameEdit ? current.past : [...current.past, snapshot].slice(-100),
      future: [],
    });
    lastHistoryEditRef.current = now;
  };
  const commitProject = (proposed: Project, record = true) => {
    const current = projectRef.current;
    if (current === proposed) return;
    const next = applyStartAnchors(proposed);
    if (record) recordHistory(current);
    projectRef.current = next;
    setProject(next);
  };
  const updateProject = (change: (current: Project) => Project) => {
    const current = projectRef.current;
    commitProject({ ...change(current), updatedAt: new Date().toISOString() });
  };
  const selectOne = (kind: 'scene' | 'loop', id: string) => {
    setSelection({ kind, id });
    setSelectionGroup({ kind, ids: [id] });
    setTagColorPopover(null);
  };
  const toggleMultiSelection = (kind: 'scene' | 'loop', id: string) => {
    const currentIds = selectionGroup?.kind === kind ? selectionGroup.ids : [];
    const isSelected = currentIds.includes(id);
    const ids = isSelected ? currentIds.filter((selectedId) => selectedId !== id) : [...currentIds, id];
    if (ids.length === 0) {
      setSelection(null);
      setSelectionGroup(null);
      return;
    }
    const activeId = isSelected && selection?.kind === kind && ids.includes(selection.id) ? selection.id : ids.includes(id) ? id : ids[0];
    setSelection({ kind, id: activeId });
    setSelectionGroup({ kind, ids });
  };
  const clearSelection = () => {
    setSelection(null);
    setSelectionGroup(null);
  };
  const isSelected = (kind: 'scene' | 'loop', id: string) => selectionGroup?.kind === kind && selectionGroup.ids.includes(id);
  const replaceProject = (next: Project) => {
    projectRef.current = next;
    setProject(next);
    setHistoryState({ past: [], future: [] });
    lastHistoryEditRef.current = 0;
    clearSelection();
  };
  const restoreProject = (next: Project) => {
    projectRef.current = next;
    setProject(next);
    if (!selection || !selectionGroup) return;
    const items = selectionGroup.kind === 'scene' ? next.scenes : next.loops;
    const ids = selectionGroup.ids.filter((id) => items.some((item) => item.id === id));
    if (ids.length === 0) {
      clearSelection();
      return;
    }
    const id = ids.includes(selection.id) ? selection.id : ids[0];
    setSelection({ kind: selectionGroup.kind, id });
    setSelectionGroup({ kind: selectionGroup.kind, ids });
  };
  const undo = () => {
    const current = historyRef.current;
    if (current.past.length === 0) return;
    const previous = current.past[current.past.length - 1];
    setHistoryState({ past: current.past.slice(0, -1), future: [...current.future, projectRef.current].slice(-100) });
    lastHistoryEditRef.current = 0;
    restoreProject(previous);
  };
  const redo = () => {
    const current = historyRef.current;
    if (current.future.length === 0) return;
    const next = current.future[current.future.length - 1];
    setHistoryState({ past: [...current.past, projectRef.current].slice(-100), future: current.future.slice(0, -1) });
    lastHistoryEditRef.current = 0;
    restoreProject(next);
  };

  // Apply a newer server version, keeping any edits this tab hasn't saved yet.
  const applyRemote = (revision: number, remote: Project | null) => {
    const server = serverRef.current;
    if (!remote || revision <= server.revision) return;
    const base = server.project;
    const local = projectRef.current;
    serverRef.current = { revision, project: remote };
    // Rebase undo/redo onto the new version, so undo only steps back through this tab's own edits.
    const current = historyRef.current;
    if (base && (current.past.length > 0 || current.future.length > 0)) {
      const rebase = (snapshot: Project) => mergeProjects(base, snapshot, remote, 'remote');
      setHistoryState({ past: current.past.map(rebase), future: current.future.map(rebase) });
    }
    // Merging two people's edits can move a scene that another scene starts after, so re-anchor.
    // (applyStartAnchors returns the same object when nothing moves, so "nothing to save" still works.)
    const merged = applyStartAnchors(mergeProjects(base, local, remote, 'local'));
    if (merged !== local) restoreProject(merged);
    // Local edits survived the merge: send them up on top of the new version.
    if (merged !== remote) void latest.current.flushSave();
  };

  // Push this tab's project to the server. Only one save runs at a time; when it finishes,
  // it checks again so edits made meanwhile are sent too.
  const flushSave = async () => {
    window.clearTimeout(retryTimerRef.current);
    if (savingRef.current) return;
    const sent = projectRef.current;
    if (sent === serverRef.current.project) {
      setSaveState('All changes synced');
      return;
    }
    savingRef.current = true;
    setSaveState('Saving');
    let failed = false;
    try {
      const result = await writeServerProject(sent, serverRef.current.revision, clientId);
      if (result.ok) {
        // A newer version may already have arrived over the event stream; don't step back to this one.
        if (result.revision > serverRef.current.revision) serverRef.current = { revision: result.revision, project: sent };
      } else {
        // Someone saved first: merge with their version, then applyRemote/the re-check below saves the result.
        latest.current.applyRemote(result.revision, result.project);
      }
    } catch {
      failed = true;
      setSaveState('Could not save, retrying');
    } finally {
      savingRef.current = false;
    }
    if (failed) retryTimerRef.current = window.setTimeout(() => void latest.current.flushSave(), SAVE_RETRY_MS);
    else void latest.current.flushSave();
  };

  // Event handlers and timers outlive renders; they call the latest versions through this ref.
  const latest = useRef({ applyRemote, flushSave });
  latest.current = { applyRemote, flushSave };

  useEffect(() => {
    let active = true;
    readServerProject().then((server) => {
      if (!active) return;
      serverRef.current = server;
      if (server.project) replaceProject(applyStartAnchors(server.project));
      setReady(true);
      setSaveState('All changes synced');
    }).catch(() => {
      // Don't enable autosave: an unreachable server must not be overwritten with the sample project.
      if (!active) return;
      setSaveState('Server unavailable, not saving');
    });
    return () => {
      active = false;
      window.clearTimeout(retryTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (project !== serverRef.current.project) setSaveState('Saving');
    const timeout = window.setTimeout(() => void latest.current.flushSave(), 350);
    return () => window.clearTimeout(timeout);
  }, [project, ready]);

  // Live updates: the server pushes every saved version to every open tab.
  useEffect(() => {
    if (!ready) return;
    const events = new EventSource(EVENTS_ENDPOINT);
    events.onopen = () => setLive(true);
    events.onerror = () => setLive(false); // EventSource reconnects by itself; the server resends the current state
    events.addEventListener('project', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data);
        if (data.clientId === clientId) return; // our own save echoing back
        latest.current.applyRemote(Number(data.revision), parseProject(data.project));
      } catch {
        // Ignore a malformed message; the next one carries the full project again.
      }
    });
    return () => events.close();
  }, [ready, clientId]);

  useEffect(() => {
    if (!drag) return;
    const handleMove = (event: PointerEvent) => {
      const rawDelta = ((event.clientX - drag.originX) / scale) * TICKS_PER_SECOND;
      const delta = Math.round(rawDelta / seconds(SNAP_SECONDS)) * seconds(SNAP_SECONDS);
      const rowDelta = drag.mode === 'move' ? Math.round((event.clientY - drag.originY) / drag.rowHeight) : 0;
      if (drag.kind === 'scene') {
        const originalScenes = drag.originProject.scenes.filter((scene) => drag.ids.includes(scene.id));
        const moveDelta = Math.max(delta, -Math.min(...originalScenes.map((scene) => scene.start)));
        commitProject({
          ...projectRef.current,
          updatedAt: new Date().toISOString(),
          scenes: projectRef.current.scenes.map((scene) => {
            if (!drag.ids.includes(scene.id)) return scene;
            const original = drag.originProject.scenes.find((item) => item.id === scene.id);
            if (!original) return scene;
            if (drag.mode === 'move') {
              const track = rowDelta === 0 ? original.track : Math.max(0, drag.originRows[scene.id] + rowDelta);
              // Dragging sideways sets a manual start, so it unlinks a "starts after" scene.
              const startAfter = moveDelta === 0 ? original.startAfter : undefined;
              return { ...scene, start: original.start + moveDelta, track, startAfter };
            }
            if (drag.mode === 'start') {
              const start = Math.max(0, Math.min(drag.originStart + delta, drag.originEnd - seconds(1)));
              return { ...scene, start, duration: drag.originEnd - start, startAfter: start === original.start ? original.startAfter : undefined };
            }
            return { ...scene, duration: Math.max(seconds(1), drag.originEnd + delta - scene.start) };
          }),
        }, false);
      } else {
        const originalLoops = drag.originProject.loops.filter((loop) => drag.ids.includes(loop.id));
        const moveDelta = Math.max(delta, -Math.min(...originalLoops.map((loop) => loop.start)));
        commitProject({
          ...projectRef.current,
          updatedAt: new Date().toISOString(),
          loops: projectRef.current.loops.map((loop) => {
            if (!drag.ids.includes(loop.id)) return loop;
            const original = drag.originProject.loops.find((item) => item.id === loop.id);
            if (!original) return loop;
            if (drag.mode === 'move') {
              const track = rowDelta === 0 ? original.track : Math.max(0, drag.originRows[loop.id] + rowDelta);
              return { ...loop, start: original.start + moveDelta, end: original.end + moveDelta, track };
            }
            if (drag.mode === 'start') return { ...loop, start: Math.max(0, Math.min(drag.originStart + delta, loop.end - seconds(1))) };
            return { ...loop, end: Math.max(loop.start + seconds(1), drag.originEnd + delta) };
          }),
        }, false);
      }
    };
    const handleUp = () => {
      if (projectRef.current !== drag.originProject) {
        recordHistory(drag.originProject, false);
        lastHistoryEditRef.current = 0;
      }
      setDrag(null);
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp, { once: true });
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [drag, scale]);

  const selectedScene = selection?.kind === 'scene' ? project.scenes.find((scene) => scene.id === selection.id) : undefined;
  const selectedLoop = selection?.kind === 'loop' ? project.loops.find((loop) => loop.id === selection.id) : undefined;
  const usedTagNames = [...new Set(project.scenes.flatMap((scene) => scene.tags.map((tag) => tag.trim()).filter(Boolean)))].sort((left, right) => left.localeCompare(right));
  const usedTagColors = [...new Set(usedTagNames.map((tag) => getTagColor(project, tag)))];
  const tagSegments = getTagSegments(project.scenes);
  const tagLengths = getTagLengths(tagSegments);
  // A scene's tags, longest consecutive run first (ties alphabetical).
  const sortSceneTags = (scene: Scene) => {
    const lengths = tagLengths.byScene.get(scene.id);
    return [...scene.tags].sort((left, right) => (lengths?.get(right.trim()) ?? 0) - (lengths?.get(left.trim()) ?? 0) || left.localeCompare(right));
  };
  // Tags not on a scene yet, ordered by their longest run anywhere.
  const byLongestTag = (left: string, right: string) => (tagLengths.longest.get(right) ?? 0) - (tagLengths.longest.get(left) ?? 0) || left.localeCompare(right);
  useEffect(() => {
    if (tagColorPopover && !usedTagNames.includes(tagColorPopover.tag)) setTagColorPopover(null);
  }, [tagColorPopover, usedTagNames]);
  const timelineEnd = Math.max(0, ...project.scenes.map((scene) => scene.start + scene.duration), ...project.loops.map((loop) => loop.end));
  const visibleSeconds = Math.max(75, Math.ceil((secondsFromTicks(timelineEnd) + 25) / 15) * 15);
  const trackX = 132;
  const timelineWidth = trackX + visibleSeconds * scale + 40;
  const sceneRows = getSceneRows(project.scenes);
  const sceneRowCount = Math.max(1, ...sceneRows.map(({ row }) => row + 1));
  const loopRows = getLoopRows(project.loops);
  const loopRowCount = Math.max(2, ...loopRows.map(({ row }) => row + 1));
  const sceneTagRows = getSceneTagRows(tagSegments);
  const sceneTagRowCount = Math.max(0, ...sceneTagRows.map(({ row }) => row + 1));
  const sceneTagRowHeight = 18;
  const sceneTop = 74 + Math.max(0, sceneTagRowCount - 1) * sceneTagRowHeight;
  const sceneRowHeight = 86;
  const sceneHeight = sceneRowCount * sceneRowHeight;
  const loopsTop = sceneTop + sceneHeight + 49;
  const loopRowHeight = 67;
  const timelineHeight = loopsTop + loopRowCount * loopRowHeight + 26;
  const rulerStep = scale >= 10 ? 5 : 10;
  const selectedCategory = selectedLoop && project.categories.find((category) => category.id === selectedLoop.categoryId);

  // Every scene and loop as a [[link]] target: scenes first, each group in timeline order.
  const linkTargets: LinkTarget[] = [
    ...[...project.scenes].sort((left, right) => left.start - right.start)
      .map((scene) => ({ kind: 'scene' as const, id: scene.id, title: scene.title, color: '#298a78' })),
    ...[...project.loops].sort((left, right) => left.start - right.start)
      .map((loop) => ({ kind: 'loop' as const, id: loop.id, title: loop.title, color: project.categories.find((category) => category.id === loop.categoryId)?.color ?? '#718078' })),
  ];
  // If two items ever share a title (e.g. both created at once by two people), links go to the first.
  const linkIndex = new Map<string, LinkTarget>();
  for (const target of linkTargets) {
    if (titleKey(target.title) && !linkIndex.has(titleKey(target.title))) linkIndex.set(titleKey(target.title), target);
  }
  const resolveLink = (title: string) => linkIndex.get(titleKey(title));
  const navigateTo = (target: LinkTarget) => {
    selectOne(target.kind, target.id);
    setView('timeline');
  };
  // Returns why a title can't be used for the item with this id, or null when it's fine.
  const validateTitle = (id: string) => (title: string) => {
    const key = titleKey(title);
    if (!key) return 'Needs a title so it can be linked with [[ ]].';
    if (/[[\]]/.test(title)) return 'Titles can’t contain [ or ].';
    const clash = linkTargets.find((target) => target.id !== id && titleKey(target.title) === key);
    return clash ? `A ${clash.kind} is already called “${clash.title.trim()}”.` : null;
  };
  // "New scene", then "New scene 2", "New scene 3", ...
  const uniqueTitle = (base: string) => {
    const taken = new Set(linkTargets.map((target) => titleKey(target.title)));
    if (!taken.has(titleKey(base))) return base;
    let number = 2;
    while (taken.has(titleKey(`${base} ${number}`))) number += 1;
    return `${base} ${number}`;
  };
  // Rename a scene or loop, and rewrite every [[link]] that pointed at its old title.
  const renameItem = (kind: 'scene' | 'loop', id: string, title: string) => updateProject((current) => {
    const items = [...current.scenes, ...current.loops];
    const oldTitle = items.find((item) => item.id === id)?.title ?? '';
    const oldIsUnique = titleKey(oldTitle) !== '' && items.filter((item) => titleKey(item.title) === titleKey(oldTitle)).length === 1;
    const relink = (text: string) => oldIsUnique ? relinkText(text, oldTitle, title) : text;
    return {
      ...current,
      scenes: current.scenes.map((scene) => {
        const renamed = kind === 'scene' && scene.id === id ? { ...scene, title } : scene;
        const summary = relink(renamed.summary);
        const setting = relink(renamed.setting);
        const people = renamed.people.map((person) => {
          const notes = relink(person.notes);
          return notes === person.notes ? person : { ...person, notes };
        });
        const peopleChanged = people.some((person, index) => person !== renamed.people[index]);
        if (summary === renamed.summary && setting === renamed.setting && !peopleChanged) return renamed;
        return { ...renamed, summary, setting, people };
      }),
      loops: current.loops.map((loop) => kind === 'loop' && loop.id === id ? { ...loop, title } : loop),
    };
  });

  const addScene = () => {
    const scene: Scene = {
      id: makeId(), title: uniqueTitle('New scene'), summary: '',
      setting: '', people: [],
      tags: [],
      start: Math.ceil(timelineEnd / seconds(1)) * seconds(1), duration: seconds(12),
    };
    updateProject((current) => ({ ...current, scenes: [...current.scenes, scene] }));
    selectOne('scene', scene.id);
  };
  const addLoop = () => {
    const start = selectedScene?.start ?? 0;
    const loop: Loop = {
      id: makeId(), title: uniqueTitle('New loop'), description: '', start,
      end: start + seconds(12), categoryId: project.categories[0]?.id ?? 'question',
    };
    updateProject((current) => ({ ...current, loops: [...current.loops, loop] }));
    selectOne('loop', loop.id);
    setView('timeline');
  };
  const deleteSelection = () => {
    if (!selection) return;
    if (selection.kind === 'scene') {
      const ids = new Set(selectionGroup?.kind === 'scene' ? selectionGroup.ids : [selection.id]);
      updateProject((current) => ({ ...current, scenes: unlinkStartsAfter(current.scenes.filter((scene) => !ids.has(scene.id)), ids) }));
    } else {
      const ids = new Set(selectionGroup?.kind === 'loop' ? selectionGroup.ids : [selection.id]);
      updateProject((current) => ({ ...current, loops: current.loops.filter((loop) => !ids.has(loop.id)), scenes: unlinkStartsAfter(current.scenes, ids) }));
    }
    clearSelection();
  };
  const setSceneField = (key: 'title' | 'summary' | 'setting' | 'start' | 'duration', value: string) => {
    if (!selectedScene) return;
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => {
        if (scene.id !== selectedScene.id) return scene;
        if (key === 'start' || key === 'duration') {
          const number = Number(value);
          if (!Number.isFinite(number) || number < 0 || (key === 'duration' && number < 1)) return scene;
          // Typing a start time replaces a "starts after" link.
          if (key === 'start') return { ...scene, start: seconds(number), startAfter: undefined };
          return { ...scene, [key]: seconds(number) };
        }
        return { ...scene, [key]: value };
      }),
    }));
  };
  const setStartAfter = (sceneId: string, targetId: string | undefined) => {
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.id === sceneId ? { ...scene, startAfter: targetId } : scene),
    }));
  };
  // Items a scene may start after: anything except itself and scenes that (via a chain) start after it.
  const startAfterOptions = (sceneId: string) => {
    const byId = new Map(project.scenes.map((scene) => [scene.id, scene]));
    const followsScene = (candidateId: string) => {
      const seen = new Set<string>();
      let current = byId.get(candidateId);
      while (current?.startAfter && !seen.has(current.id)) {
        if (current.startAfter === sceneId) return true;
        seen.add(current.id);
        current = byId.get(current.startAfter);
      }
      return false;
    };
    return linkTargets.filter((target) => target.id !== sceneId && !(target.kind === 'scene' && followsScene(target.id)));
  };
  const setTagColor = (tag: string, color: string) => {
    updateProject((current) => ({ ...current, tagColors: { ...current.tagColors, [tag]: color } }));
  };
  const openTagColorPopover = (tag: string, anchor: Element, clientX: number, clientY: number) => {
    const frame = anchor.closest('.timeline-frame');
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    const anchorBounds = anchor.getBoundingClientRect();
    const leftLimit = Math.max(8, bounds.width - 258);
    const topLimit = Math.max(8, bounds.height - 230);
    const left = Math.max(8, Math.min(leftLimit, (clientX || anchorBounds.left) - bounds.left + 8));
    const top = Math.max(8, Math.min(topLimit, (clientY || anchorBounds.bottom) - bounds.top + 8));
    setTagColorPopover({ tag, left, top });
  };
  const addPersonToScene = (personName: string) => {
    if (!selectedScene) return;
    const name = personName.trim();
    if (!name) return;
    const existing = project.people.find((person) => person.name.toLowerCase() === name.toLowerCase());
    if (existing && selectedScene.people.some((person) => person.personId === existing.id)) return;
    const person: Person = existing ?? { id: makeId(), name };
    updateProject((current) => ({
      ...current,
      people: current.people.some((item) => item.id === person.id) ? current.people : [...current.people, person],
      scenes: current.scenes.map((scene) => scene.id !== selectedScene.id ? scene : {
        ...scene,
        people: [...scene.people, { personId: person.id, notes: '' }],
      }),
    }));
  };
  // Adds one or more tags (comma-separated) to the selected scene, reusing an existing tag's spelling
  // when the typed name matches it apart from capitalisation.
  const addTagToScene = (input: string) => {
    if (!selectedScene) return;
    const onScene = new Set(selectedScene.tags.map((tag) => tag.toLowerCase()));
    const additions: string[] = [];
    for (const typed of input.split(',').map((value) => value.trim()).filter(Boolean)) {
      const tag = usedTagNames.find((name) => name.toLowerCase() === typed.toLowerCase()) ?? typed;
      if (onScene.has(tag.toLowerCase())) continue;
      onScene.add(tag.toLowerCase());
      additions.push(tag);
    }
    if (additions.length === 0) return;
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.id !== selectedScene.id ? scene : { ...scene, tags: [...scene.tags, ...additions] }),
    }));
  };
  const removeTagFromScene = (tag: string) => {
    if (!selectedScene) return;
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.id !== selectedScene.id ? scene : { ...scene, tags: scene.tags.filter((item) => item !== tag) }),
    }));
  };
  const setPersonNotes = (personId: ScenePerson['personId'], notes: string) => {
    if (!selectedScene) return;
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.id !== selectedScene.id ? scene : {
        ...scene,
        people: scene.people.map((person) => person.personId === personId ? { ...person, notes } : person),
      }),
    }));
  };
  const removePersonFromScene = (personId: ScenePerson['personId']) => {
    if (!selectedScene) return;
    updateProject((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.id !== selectedScene.id ? scene : {
        ...scene,
        people: scene.people.filter((person) => person.personId !== personId),
      }),
    }));
  };
  const setLoopField = (key: 'title' | 'description' | 'start' | 'end' | 'categoryId', value: string) => {
    if (!selectedLoop) return;
    updateProject((current) => ({
      ...current,
      loops: current.loops.map((loop) => {
        if (loop.id !== selectedLoop.id) return loop;
        if (key === 'start' || key === 'end') {
          const number = Number(value);
          if (!Number.isFinite(number) || number < 0) return loop;
          const ticks = seconds(number);
          if (key === 'start') return { ...loop, start: Math.min(ticks, loop.end - seconds(1)) };
          return { ...loop, end: Math.max(ticks, loop.start + seconds(1)) };
        }
        return { ...loop, [key]: value };
      }),
    }));
  };
  const addCategory = () => {
    const label = categoryDraft.trim();
    if (!label) return;
    const category: Category = { id: makeId(), label, color: categoryColors[project.categories.length % categoryColors.length] };
    updateProject((current) => ({ ...current, categories: [...current.categories, category] }));
    if (selectedLoop) setLoopField('categoryId', category.id);
    setCategoryDraft('');
    setCategoryDraftOpen(false);
  };
  const startDrag = (event: React.PointerEvent, kind: 'scene' | 'loop', id: string, mode: DragState['mode'], start: number, end: number, row: number) => {
    event.preventDefault();
    event.stopPropagation();
    if (mode === 'move' && event.shiftKey) {
      toggleMultiSelection(kind, id);
      return;
    }
    let ids = [id];
    if (mode === 'move' && selection?.kind === kind && selectionGroup?.kind === kind && selectionGroup.ids.includes(id)) {
      ids = selectionGroup.ids;
    } else {
      selectOne(kind, id);
    }
    const originRows: Record<string, number> = {};
    for (const selectedId of ids) {
      originRows[selectedId] = kind === 'scene'
        ? sceneRows.find((item) => item.scene.id === selectedId)?.row ?? row
        : loopRows.find((item) => item.loop.id === selectedId)?.row ?? row;
    }
    setDrag({ kind, id, ids, mode, originX: event.clientX, originY: event.clientY, originStart: start, originEnd: end, rowHeight: kind === 'scene' ? sceneRowHeight : loopRowHeight, originRows, originProject: projectRef.current });
  };

  const importProject = async (file: File) => {
    try {
      const parsed = ProjectSchema.safeParse(JSON.parse(await file.text()));
      if (!parsed.success) throw new Error('Invalid project');
      replaceProject(parsed.data);
      clearSelection();
      setMessage('Project opened');
    } catch {
      setMessage('That file is not a valid Looper project.');
    }
  };
  const openProjectFile = async () => {
    const picker = (window as WindowWithFilePickers).showOpenFilePicker;
    if (!picker) { fileInput.current?.click(); return; }
    try {
      const [handle] = await picker({ multiple: false, types: [{ description: 'Looper project', accept: { 'application/json': ['.json'] } }] });
      await importProject(await handle.getFile());
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setMessage('Could not open that project file.');
    }
  };
  const saveProjectFile = async () => {
    const contents = JSON.stringify(project, null, 2);
    const filename = `${project.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'looper-project'}.json`;
    const picker = (window as WindowWithFilePickers).showSaveFilePicker;
    if (picker) {
      try {
        const handle = await picker({ suggestedName: filename, types: [{ description: 'Looper project', accept: { 'application/json': ['.json'] } }] });
        const writable = await handle.createWritable();
        await writable.write(contents);
        await writable.close();
        setMessage('Project saved as JSON');
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setMessage('Could not save the project file.');
        return;
      }
    }
    const blobUrl = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(blobUrl);
    setMessage('Project downloaded as JSON');
  };
  const newProject = () => {
    const fresh = createSampleProject();
    fresh.title = 'Untitled project';
    fresh.scenes = [];
    fresh.loops = [];
    replaceProject(fresh);
    clearSelection();
    setView('timeline');
    setMessage('New project created');
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        const canRestore = event.shiftKey ? historyRef.current.future.length > 0 : historyRef.current.past.length > 0;
        if (canRestore) {
          event.preventDefault();
          if (event.shiftKey) redo();
          else undo();
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y' && historyRef.current.future.length > 0) {
        event.preventDefault();
        redo();
        return;
      }
      if ((event.key === 'Backspace' || event.key === 'Delete') && selection) {
        const target = event.target as HTMLElement;
        if (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
        event.preventDefault();
        deleteSelection();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveProjectFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark"><CircleDot size={18} strokeWidth={2.4} /></div>
          <span className="brand-name">looper<span>.</span></span><span className="brand-divider" /><span className="brand-edition">STORY STUDIO</span>
        </div>
        <div className="project-name-wrap">
          <input aria-label="Project name" className="project-name" value={project.title} onChange={(event) => updateProject((current) => ({ ...current, title: event.target.value }))} />
          <ChevronRight className="project-chevron" size={14} />
          <span className="save-indicator"><span className={`save-dot ${saveState.includes('Could not') || saveState.includes('unavailable') || (ready && !live) ? 'save-dot-warn' : ''}`} />{message || saveState}{ready && !live ? ' · reconnecting' : ''}</span>
        </div>
        <div className="top-actions">
          <ThemeMenu choice={themeChoice} onChange={setThemeChoice} />
          <button className="button button-quiet" title="Create a new project" onClick={newProject}><FilePlus2 size={15} /><span>New</span></button>
          <button className="button button-quiet" title="Open a Looper JSON project" onClick={() => void openProjectFile()}><FolderOpen size={15} /><span>Open</span></button>
          <button className="button button-primary" title="Save a JSON project file" onClick={() => void saveProjectFile()}><Save size={15} /><span>Save JSON</span></button>
          <input ref={fileInput} className="visually-hidden" type="file" accept="application/json,.json" onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void importProject(file);
            event.target.value = '';
          }} />
        </div>
      </header>

      <div className={`workspace ${outlineCollapsed ? 'workspace-outline-collapsed' : ''}`}>
        {outlineCollapsed ? <aside className="outline-panel outline-collapsed" aria-label="Outline (collapsed)">
          <button className="icon-button subtle-icon" title="Show outline" aria-label="Show outline" aria-expanded={false} onClick={() => setOutlineCollapsed(false)}><PanelLeftOpen size={15} /></button>
          <span className="outline-rail-count" title={`${project.scenes.length} scenes`}><Film size={13} />{String(project.scenes.length).padStart(2, '0')}</span>
          <span className="outline-rail-count" title={`${project.loops.length} loops`}><CircleDot size={13} />{String(project.loops.length).padStart(2, '0')}</span>
        </aside> : <aside className="outline-panel">
          <div className="panel-heading"><div><span className="eyebrow">PROJECT MAP</span><h2>Outline</h2></div><button className="icon-button subtle-icon" title="Hide outline" aria-label="Hide outline" aria-expanded onClick={() => setOutlineCollapsed(true)}><PanelLeftClose size={15} /></button></div>
          <div className="outline-section-title"><span>SCENES</span><span className="outline-section-actions"><span className="count-pill">{String(project.scenes.length).padStart(2, '0')}</span><button className="icon-button subtle-icon outline-add-item" title="Create scene" aria-label="Create scene" onClick={addScene}><Plus size={14} /></button></span></div>
          <div className="outline-list">
            {[...project.scenes].sort((a, b) => a.start - b.start).map((scene, index) => (
              <button key={scene.id} className={`outline-item ${isSelected('scene', scene.id) ? 'outline-item-selected' : ''}`} onClick={(event) => { if (event.shiftKey) toggleMultiSelection('scene', scene.id); else selectOne('scene', scene.id); setView('timeline'); }}>
                <span className="outline-index">{String(index + 1).padStart(2, '0')}</span><span className="outline-copy"><strong>{scene.title || 'Untitled scene'}</strong><small>{formatClock(scene.start)} <span>·</span> {formatClock(scene.start + scene.duration)}</small>{scene.tags.length > 0 && <span className="scene-tags">{sortSceneTags(scene).map((tag) => <span className="scene-tag" key={tag} style={{ color: getTagColor(project, tag), backgroundColor: `${getTagColor(project, tag)}20` }}>{tag}</span>)}</span>}</span>
              </button>
            ))}
            {project.scenes.length === 0 && <p className="empty-note">Your scene sequence starts here.</p>}
          </div>
          <div className="outline-section-title loop-outline-heading"><span>LOOPS</span><span className="outline-section-actions"><span className="count-pill count-pill-coral">{String(project.loops.length).padStart(2, '0')}</span><button className="icon-button subtle-icon outline-add-item" title="Create loop" aria-label="Create loop" onClick={addLoop}><Plus size={14} /></button></span></div>
          <div className="outline-list loop-outline-list">
            {[...project.loops].sort((a, b) => a.start - b.start).map((loop) => {
              const category = project.categories.find((item) => item.id === loop.categoryId);
              return <button key={loop.id} className={`outline-item loop-outline-item ${isSelected('loop', loop.id) ? 'outline-item-selected' : ''}`} onClick={(event) => { if (event.shiftKey) toggleMultiSelection('loop', loop.id); else selectOne('loop', loop.id); setView('timeline'); }}>
                <span className="loop-color-dot" style={{ background: category?.color ?? '#718078' }} /><span className="outline-copy"><strong>{loop.title || 'Untitled loop'}</strong><small>{category?.label ?? 'Uncategorised'} <span>·</span> {formatClock(loop.start)}–{formatClock(loop.end)}</small></span>
              </button>;
            })}
            {project.loops.length === 0 && <p className="empty-note">Open a question, idea, or visual thread.</p>}
          </div>
          <div className="outline-footer"><span className="footer-mark"><Move size={13} /></span><span>Shape the story in time.</span></div>
        </aside>}

        <main className="editor-panel">
          <div className="editor-heading">
            <div className="editor-title-block"><span className="eyebrow">STORY STRUCTURE <span className="eyebrow-dot">/</span> {String(project.scenes.length).padStart(2, '0')} SCENES <span className="eyebrow-dot">/</span> {String(project.loops.length).padStart(2, '0')} LOOPS</span><h1>{view === 'timeline' ? 'Timeline' : 'Loop index'}<span className="heading-period">.</span></h1></div>
            <div className="editor-toolbar">
              <div className="view-switch" role="tablist" aria-label="Editor view">
                <button role="tab" aria-selected={view === 'timeline'} className={view === 'timeline' ? 'view-tab view-tab-active' : 'view-tab'} onClick={() => setView('timeline')}><Film size={14} />Timeline</button>
                <button role="tab" aria-selected={view === 'loops'} className={view === 'loops' ? 'view-tab view-tab-active' : 'view-tab'} onClick={() => setView('loops')}><LayoutList size={14} />Loops</button>
              </div>
              <button className="icon-button zoom-button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={history.past.length === 0} onClick={undo}><Undo2 size={15} /></button><button className="icon-button zoom-button" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled={history.future.length === 0} onClick={redo}><Redo2 size={15} /></button>
              <span className="toolbar-divider" />
              <div className="zoom-tools" aria-label="Timeline zoom controls">
                <button className="icon-button zoom-button" title="Zoom out" aria-label="Zoom out" onClick={() => setScale((current) => Math.max(5, current - 2))}><Minus size={15} /></button><span className="zoom-label">{Math.round((scale / 12) * 100)}%</span><button className="icon-button zoom-button" title="Zoom in" aria-label="Zoom in" onClick={() => setScale((current) => Math.min(28, current + 2))}><Plus size={15} /></button><button className="icon-button zoom-button fit-button" title="Fit timeline" aria-label="Fit timeline" onClick={() => setScale(12)}><Maximize2 size={14} /></button>
              </div>
              <span className="toolbar-divider action-divider" />
              <button className="button button-add-scene" onClick={addScene}><Plus size={15} /><span>Scene</span></button><button className="button button-add-loop" onClick={addLoop}><Plus size={15} /><span>Loop</span></button>
            </div>
          </div>

          {view === 'timeline' ? <div className="timeline-frame" onPointerDown={(event) => {
            const target = event.target as Element;
            if (!target.closest('.scene-tag-pill, .tag-color-popover')) setTagColorPopover(null);
          }}>
            <div className="timeline-legend"><span><i className="legend-scene" />SCENES</span><span><i className="legend-loop" />LOOP SPANS</span><span className="legend-hint"><Move size={12} /> Drag to move or change track <b>·</b> Shift-click to select <b>·</b> Pull an edge to trim</span></div>
            <div className="timeline-scroll">
              <svg className="timeline-svg" width={timelineWidth} height={timelineHeight} viewBox={`0 0 ${timelineWidth} ${timelineHeight}`} role="img" aria-label="Interactive scene, tag, and loop timeline">
                <rect x="0" y="0" width={timelineWidth} height={timelineHeight} style={{ fill: 'var(--c-f5f7f3)' }} /><rect x="0" y="0" width={timelineWidth} height="51" style={{ fill: 'var(--c-f9faf8)' }} /><line x1="0" y1="50.5" x2={timelineWidth} y2="50.5" style={{ stroke: 'var(--c-dfe4dd)' }} />
                {Array.from({ length: Math.floor(visibleSeconds / rulerStep) + 1 }, (_, index) => {
                  const time = index * rulerStep; const x = trackX + time * scale;
                  return <g key={time}><line x1={x} y1="0" x2={x} y2={timelineHeight} style={{ stroke: time === 0 ? 'var(--c-b9c4bb)' : 'var(--c-e5e9e3)' }} strokeDasharray={time === 0 ? undefined : '2 5'} /><text x={x + 5} y="31" className="ruler-label">{formatClock(seconds(time))}</text></g>;
                })}
                {sceneTagRows.map(({ tag, start, end, row }, index) => {
                  const x = trackX + secondsFromTicks(start) * scale;
                  const width = Math.max(1, secondsFromTicks(end - start) * scale - 2);
                  const y = 54 + row * sceneTagRowHeight;
                  const clipId = `scene-tag-text-${index}`;
                  const color = getTagColor(project, tag);
                  return <g key={`${tag}-${start}-${end}`} className="scene-tag-pill" role="button" tabIndex={0} aria-label={`Edit color for ${tag}`} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => openTagColorPopover(tag, event.currentTarget, event.clientX, event.clientY)} onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      const bounds = event.currentTarget.getBoundingClientRect();
                      openTagColorPopover(tag, event.currentTarget, bounds.left, bounds.bottom);
                    }
                  }}>
                    <title>{tag}</title>
                    <defs><clipPath id={clipId}><rect x={x + 7} y={y} width={Math.max(0, width - 12)} height="15" /></clipPath></defs>
                    <rect x={x + 1} y={y} width={width} height="15" rx="7.5" className="scene-tag-span-bg" style={{ fill: color, stroke: color }} fillOpacity="0.16" strokeOpacity="0.65" />
                    <text x={x + 7} y={y + 10.5} className="scene-tag-span-text" clipPath={`url(#${clipId})`}>{tag}</text>
                  </g>;
                })}
                <text x="18" y={sceneTop + 18} className="track-kicker">01 / STORY</text><text x="18" y={sceneTop + 39} className="track-title">Scenes</text><text x="18" y={sceneTop + 58} className="track-caption">ordered beats</text>
                {Array.from({ length: sceneRowCount }, (_, row) => {
                  const y = sceneTop + row * sceneRowHeight;
                  return <g key={row}><rect x={trackX} y={y} width={timelineWidth - trackX} height={sceneRowHeight - 4} style={{ fill: row % 2 === 0 ? 'var(--c-edf0ea)' : 'var(--c-f0f2ed)' }} rx="5" />{sceneRowCount > 1 && <text x={trackX + 10} y={y + 17} className="scene-lane-label">{String(row + 1).padStart(2, '0')}</text>}</g>;
                })}
                {sceneRows.map(({ scene, row }) => {
                  const x = trackX + secondsFromTicks(scene.start) * scale;
                  const width = Math.max(54, secondsFromTicks(scene.duration) * scale);
                  const rowTop = sceneTop + row * sceneRowHeight;
                  const cardY = rowTop + 7;
                  const selected = isSelected('scene', scene.id);
                  return <g key={scene.id} className={`timeline-block scene-block ${selected ? 'timeline-block-selected' : ''}`} onPointerDown={(event) => startDrag(event, 'scene', scene.id, 'move', scene.start, scene.start + scene.duration, row)}>
                    <defs><clipPath id={`scene-text-${scene.id}`}><rect x={x + 14} y={cardY + 8} width={Math.max(0, width - 26)} height="48" /></clipPath></defs>
                    <rect x={x} y={cardY} width={width} height={sceneRowHeight - 14} rx="6" className="scene-block-bg" />
                    <text x={x + 14} y={rowTop + 30} className="scene-block-title" clipPath={`url(#scene-text-${scene.id})`}><title>{scene.title || 'Untitled scene'}</title>{scene.title || 'Untitled scene'}</text>
                    {width > 125 && <text x={x + 14} y={rowTop + 49} className="scene-block-summary" clipPath={`url(#scene-text-${scene.id})`}><title>{plainLinkText(scene.summary) || 'Add a beat description'}</title>{plainLinkText(scene.summary) || 'Add a beat description'}</text>}<text x={x + 14} y={rowTop + 70} className="block-duration">{formatClock(scene.start)}</text>
                    <rect x={x - 4} y={cardY} width="12" height={sceneRowHeight - 14} className="resize-hit-area resize-hit-left" onPointerDown={(event) => startDrag(event, 'scene', scene.id, 'start', scene.start, scene.start + scene.duration, row)} /><rect x={x + width - 8} y={cardY} width="12" height={sceneRowHeight - 14} className="resize-hit-area resize-hit-right" onPointerDown={(event) => startDrag(event, 'scene', scene.id, 'end', scene.start, scene.start + scene.duration, row)} />
                  </g>;
                })}
                <line x1="0" y1={sceneTop + sceneHeight + 20} x2={timelineWidth} y2={sceneTop + sceneHeight + 20} style={{ stroke: 'var(--c-dfe4dd)' }} /><text x="18" y={loopsTop + 15} className="track-kicker">02 / THREADS</text><text x="18" y={loopsTop + 36} className="track-title">Loops</text><text x="18" y={loopsTop + 55} className="track-caption">open → close</text>
                {Array.from({ length: loopRowCount }, (_, row) => <g key={row}><rect x={trackX} y={loopsTop + row * loopRowHeight} width={timelineWidth - trackX} height={loopRowHeight - 4} style={{ fill: row % 2 === 0 ? 'var(--c-edf0ea)' : 'var(--c-f0f2ed)' }} rx="4" /><text x={trackX + 10} y={loopsTop + row * loopRowHeight + 16} className="loop-lane-label">{String(row + 1).padStart(2, '0')}</text></g>)}
                {loopRows.map(({ loop, row }) => {
                  const category = project.categories.find((item) => item.id === loop.categoryId);
                  const x = trackX + secondsFromTicks(loop.start) * scale;
                  const width = Math.max(46, secondsFromTicks(loop.end - loop.start) * scale);
                  const y = loopsTop + row * loopRowHeight + 8;
                  const selected = isSelected('loop', loop.id);
                  return <g key={loop.id} className={`timeline-block loop-block ${selected ? 'timeline-block-selected' : ''}`} onPointerDown={(event) => startDrag(event, 'loop', loop.id, 'move', loop.start, loop.end, row)}>
                    <defs><clipPath id={`loop-text-${loop.id}`}><rect x={x + 18} y={y + 7} width={Math.max(0, width - 28)} height="36" /></clipPath></defs>
                    <rect x={x} y={y} width={width} height={loopRowHeight - 22} rx="5" fill={`${category?.color ?? '#718078'}24`} stroke={category?.color ?? '#718078'} strokeOpacity="0.7" className="loop-block-bg" /><rect x={x + 8} y={y + 8} width="3" height={loopRowHeight - 38} rx="1.5" fill={category?.color ?? '#718078'} />
                    <text x={x + 18} y={y + 22} className="loop-block-title" clipPath={`url(#loop-text-${loop.id})`}><title>{loop.title || 'Untitled loop'}</title>{loop.title || 'Untitled loop'}</text>{width > 122 && <text x={x + 18} y={y + 39} className="loop-block-category" fill={category?.color ?? '#718078'} clipPath={`url(#loop-text-${loop.id})`}>{category?.label ?? 'Uncategorised'} <tspan style={{ fill: 'var(--c-77817a)' }}>· {formatClock(loop.start)}–{formatClock(loop.end)}</tspan></text>}
                    <rect x={x - 5} y={y} width="12" height={loopRowHeight - 22} className="resize-hit-area resize-hit-left" onPointerDown={(event) => startDrag(event, 'loop', loop.id, 'start', loop.start, loop.end, row)} /><rect x={x + width - 7} y={y} width="12" height={loopRowHeight - 22} className="resize-hit-area resize-hit-right" onPointerDown={(event) => startDrag(event, 'loop', loop.id, 'end', loop.start, loop.end, row)} />
                  </g>;
                })}
                {project.scenes.length === 0 && project.loops.length === 0 && <text x={trackX + 24} y={sceneTop + 61} className="empty-timeline-label">Add a scene or loop to begin shaping your story.</text>}
              </svg>
            </div>
            {tagColorPopover && <div className="tag-color-popover" role="dialog" aria-label={`Color for ${tagColorPopover.tag}`} style={{ left: tagColorPopover.left, top: tagColorPopover.top }}>
              <div className="tag-color-popover-heading"><span className="tag-color-marker" style={{ backgroundColor: getTagColor(project, tagColorPopover.tag) }} /><strong>{tagColorPopover.tag}</strong><button className="icon-button tag-color-close" type="button" aria-label="Close tag color picker" title="Close" onClick={() => setTagColorPopover(null)}><X size={14} /></button></div>
              <div className="tag-color-section"><span className="tag-color-section-title">Default colors</span><div className="tag-color-swatches">{defaultTagColors.map((preset, index) => <button className={`tag-color-swatch ${getTagColor(project, tagColorPopover.tag).toLowerCase() === preset ? 'tag-color-swatch-selected' : ''}`} type="button" key={preset} title={`Default color ${index + 1}`} aria-label={`Set ${tagColorPopover.tag} to color ${preset}`} style={{ backgroundColor: preset }} onClick={() => setTagColor(tagColorPopover.tag, preset)}>{getTagColor(project, tagColorPopover.tag).toLowerCase() === preset && <Check size={11} />}</button>)}</div></div>
              <label className="tag-custom-color"><span>Custom color</span><input type="color" aria-label={`Custom color for ${tagColorPopover.tag}`} value={getTagColor(project, tagColorPopover.tag)} onChange={(event) => setTagColor(tagColorPopover.tag, event.target.value)} /></label>
              {usedTagColors.length > 0 && <div className="tag-color-section"><span className="tag-color-section-title">Currently used colors</span><div className="tag-color-swatches">{usedTagColors.map((usedColor) => <button className={`tag-color-swatch ${getTagColor(project, tagColorPopover.tag).toLowerCase() === usedColor.toLowerCase() ? 'tag-color-swatch-selected' : ''}`} type="button" key={usedColor} title={`Reuse ${usedColor}`} aria-label={`Set ${tagColorPopover.tag} to ${usedColor}`} style={{ backgroundColor: usedColor }} onClick={() => setTagColor(tagColorPopover.tag, usedColor)}>{getTagColor(project, tagColorPopover.tag).toLowerCase() === usedColor.toLowerCase() && <Check size={11} />}</button>)}</div></div>}
            </div>}
            <div className="timeline-footnote"><Clock3 size={13} /><span>Timeline time</span><span className="footnote-separator">/</span><span>Snap: 0.5 sec</span><span className="footnote-right">Gaps are story space, not missing data.</span></div>
          </div> : <div className="loop-index-view">
            <div className="loop-index-intro"><div><span className="eyebrow">INDEPENDENT STORY THREADS</span><h2>Every open thread, in one place.</h2></div><span className="index-total">{String(project.loops.length).padStart(2, '0')} <small>LOOPS</small></span></div>
            {project.categories.map((category) => {
              const categoryLoops = project.loops.filter((loop) => loop.categoryId === category.id).sort((a, b) => a.start - b.start);
              if (categoryLoops.length === 0) return null;
              return <section className="loop-category-section" key={category.id}><div className="category-heading"><span className="category-swatch" style={{ background: category.color }} /><h3>{category.label}</h3><span>{String(categoryLoops.length).padStart(2, '0')}</span></div><div className="loop-table">
                {categoryLoops.map((loop) => <button key={loop.id} className={`loop-table-row ${isSelected('loop', loop.id) ? 'loop-table-row-selected' : ''}`} onClick={(event) => { if (event.shiftKey) toggleMultiSelection('loop', loop.id); else selectOne('loop', loop.id); }}><span className="loop-table-name">{loop.title || 'Untitled loop'}<small>{loop.description || 'No notes yet'}</small></span><span className="loop-table-time">{formatClock(loop.start)} <i /> {formatClock(loop.end)}</span><span className="loop-table-duration">{formatSecondsInput(loop.end - loop.start)}s</span><ChevronRight size={15} /></button>)}
              </div></section>;
            })}
            {project.loops.length === 0 && <div className="empty-index"><CircleDot size={24} /><strong>No loops yet</strong><span>Create a loop to mark an open question, visual thread, or build.</span><button className="button button-add-loop" onClick={addLoop}><Plus size={15} />Create a loop</button></div>}
          </div>}
        </main>

        <section className="inspector-panel" aria-label="Inspector" style={{ '--inspector-height': `${inspectorHeight}px` } as React.CSSProperties}>
          <div className="inspector-resize" role="separator" aria-orientation="horizontal" aria-label="Resize inspector" title="Drag to resize, double-click to reset" onPointerDown={startInspectorResize} onDoubleClick={() => setInspectorHeight(clampInspectorHeight(DEFAULT_INSPECTOR_HEIGHT))} />
          <div className="inspector-bar">
            <span className="eyebrow">INSPECTOR</span>
            {selectionGroup && selectionGroup.ids.length > 1
              ? <div className="inspector-object-type"><span className={`object-icon ${selectionGroup.kind === 'scene' ? 'scene-object-icon' : 'loop-object-icon'}`}>{selectionGroup.kind === 'scene' ? <Film size={15} /> : <CircleDot size={15} />}</span><span>{selectionGroup.kind === 'scene' ? 'SCENES' : 'LOOPS'}</span><span className="object-id">{selectionGroup.ids.length} SELECTED</span></div>
              : selectedScene ? <div className="inspector-object-type"><span className="object-icon scene-object-icon"><Film size={15} /></span><span>SCENE</span><span className="object-id">{selectedScene.id.slice(0, 6).toUpperCase()}</span></div>
              : selectedLoop ? <div className="inspector-object-type"><span className="object-icon loop-object-icon" style={{ color: selectedCategory?.color }}><CircleDot size={15} /></span><span>LOOP</span><span className="object-id">{selectedLoop.id.slice(0, 6).toUpperCase()}</span></div>
              : null}
            <span className="inspector-assets"><Film size={12} />VIDEO ASSETS <small>Not linked yet</small></span>
            <button className="icon-button subtle-icon" title="Clear selection" aria-label="Clear selection" onClick={clearSelection}><X size={15} /></button>
          </div>
          {selectionGroup && selectionGroup.ids.length > 1 ? <div className="inspector-body">
            <div className="inspector-col inspector-col-main">
              <div className="selection-summary"><strong>{selectionGroup.ids.length} {selectionGroup.kind === 'scene' ? 'scenes' : 'loops'} selected</strong></div>
              <button className="delete-button" onClick={deleteSelection}><Trash2 size={14} />Delete selected</button>
            </div>
          </div> : selectedScene ? <div className="inspector-body inspector-body-three">
            <div className="inspector-col inspector-col-main">
              <TitleField key={selectedScene.id} label="Scene title" value={selectedScene.title} validate={validateTitle(selectedScene.id)} onCommit={(title) => renameItem('scene', selectedScene.id, title)} />
              <div className="field-label"><div>Tags</div><OptionPicker
                placeholder="Select or add a tag"
                addLabel="Add tag to scene"
                options={usedTagNames.filter((tag) => !selectedScene.tags.some((assigned) => assigned.toLowerCase() === tag.toLowerCase())).sort(byLongestTag)}
                swatch={(tag) => getTagColor(project, tag)}
                onAdd={addTagToScene}
                values={sortSceneTags(selectedScene)}
                onRemove={removeTagFromScene}
              /></div>
              <div className="field-row"><StartField
                key={`start-${selectedScene.id}`}
                seconds={formatSecondsInput(selectedScene.start)}
                anchor={selectedScene.startAfter ? linkTargets.find((target) => target.id === selectedScene.startAfter) : undefined}
                options={startAfterOptions(selectedScene.id)}
                resolve={resolveLink}
                onSeconds={(value) => setSceneField('start', value)}
                onAnchor={(target) => setStartAfter(selectedScene.id, target.id)}
                onUnlink={() => setStartAfter(selectedScene.id, undefined)}
                onNavigate={navigateTo}
              /><label className="field-label"><div>Duration <small className="field-hint">(sec)</small></div><input className="text-field numeric-field" type="number" min="1" step="0.5" value={formatSecondsInput(selectedScene.duration)} onChange={(event) => setSceneField('duration', event.target.value)} /></label></div>
              <button className="delete-button" onClick={deleteSelection}><Trash2 size={14} />Delete scene</button>
            </div>
            <div className="inspector-col inspector-col-detail">
              {/* div, not label: a label would forward clicks on "Setting" to the first link inside. */}
              <div className="field-label"><div>Setting</div><LinkedTextField key={`setting-${selectedScene.id}`} className="text-field notes-field" ariaLabel="Setting" placeholder="Where does this scene take place?" value={selectedScene.setting} onChange={(value) => setSceneField('setting', value)} targets={linkTargets} resolve={resolveLink} onNavigate={navigateTo} /></div>
              <div className="field-label"><div>Notes</div><LinkedTextField key={`notes-${selectedScene.id}`} className="text-field notes-field" ariaLabel="Notes" placeholder="What happens in this scene? Type [[ to link a scene or loop." value={selectedScene.summary} onChange={(value) => setSceneField('summary', value)} targets={linkTargets} resolve={resolveLink} onNavigate={navigateTo} /></div>
            </div>
            <div className="inspector-col inspector-col-side">
              <div className="field-label"><div>People</div><OptionPicker
                placeholder="Select or add a person"
                addLabel="Add person to scene"
                options={project.people
                  .filter((person) => !selectedScene.people.some((assigned) => assigned.personId === person.id))
                  .map((person) => person.name)
                  .sort((left, right) => left.localeCompare(right))}
                onAdd={addPersonToScene}
              /></div>
              {selectedScene.people.length > 0 && <div className="scene-people-list">{selectedScene.people.map((assignedPerson) => {
                const person = project.people.find((item) => item.id === assignedPerson.personId);
                if (!person) return null;
                return <div className="scene-person-entry" key={person.id}><div className="scene-person-content"><strong>{person.name}</strong><LinkedTextField key={`person-${selectedScene.id}-${person.id}`} className="text-field person-notes-field" ariaLabel={`Notes for ${person.name}`} placeholder={`Notes about ${person.name} in this scene`} value={assignedPerson.notes} onChange={(value) => setPersonNotes(person.id, value)} targets={linkTargets} resolve={resolveLink} onNavigate={navigateTo} /></div><button className="icon-button person-remove-button" type="button" title={`Remove ${person.name} from scene`} aria-label={`Remove ${person.name} from scene`} onClick={() => removePersonFromScene(person.id)}><X size={13} /></button></div>;
              })}</div>}
            </div>
          </div> : selectedLoop ? <div className="inspector-body">
            <div className="inspector-col inspector-col-main">
              <TitleField key={selectedLoop.id} label="Loop title" value={selectedLoop.title} validate={validateTitle(selectedLoop.id)} onCommit={(title) => renameItem('loop', selectedLoop.id, title)} />
              <label className="field-label">Category</label><div className="category-select-wrap"><span className="category-swatch" style={{ background: selectedCategory?.color ?? '#718078' }} /><select className="text-field category-select" value={selectedLoop.categoryId} onChange={(event) => setLoopField('categoryId', event.target.value)}>{project.categories.map((category) => <option value={category.id} key={category.id}>{category.label}</option>)}</select></div>
              {categoryDraftOpen ? <div className="new-category-row"><input autoFocus className="text-field" placeholder="New category" value={categoryDraft} onChange={(event) => setCategoryDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') addCategory(); if (event.key === 'Escape') setCategoryDraftOpen(false); }} /><button className="icon-button confirm-category" title="Add category" aria-label="Add category" onClick={addCategory}><Check size={15} /></button></div> : <button className="add-category-link" onClick={() => setCategoryDraftOpen(true)}><Plus size={13} />Create category</button>}
              <div className="field-row loop-time-fields"><label className="field-label"><div>Opens <small className="field-hint">(sec)</small></div><input className="text-field numeric-field" type="number" min="0" step="0.5" value={formatSecondsInput(selectedLoop.start)} onChange={(event) => setLoopField('start', event.target.value)} /></label><label className="field-label"><div>Closes <small className="field-hint">(sec)</small></div><input className="text-field numeric-field" type="number" min="1" step="0.5" value={formatSecondsInput(selectedLoop.end)} onChange={(event) => setLoopField('end', event.target.value)} /></label></div>
              <div className="loop-duration-card"><span>OPEN DURATION</span><strong>{formatSecondsInput(selectedLoop.end - selectedLoop.start)}<small> sec</small></strong></div>
              <button className="delete-button" onClick={deleteSelection}><Trash2 size={14} />Delete loop</button>
            </div>
            <div className="inspector-col inspector-col-detail">
              <label className="field-label">What opens here?<AutoResizeTextarea className="text-field notes-field auto-resize-textarea" placeholder="Describe the thread or payoff." value={selectedLoop.description} onChange={(event) => setLoopField('description', event.target.value)} /></label>
            </div>
          </div> : <div className="inspector-empty"><div className="inspector-empty-mark"><CircleDot size={21} /></div><div><strong>Select a scene or loop</strong><br /><span>Its timing, notes, and category will be ready to edit here.</span></div></div>}
        </section>
      </div>
      <div className="statusbar"><div><span className="status-indicator" />{live ? 'LIVE SYNC' : 'OFFLINE'} <span className="status-separator">/</span> JSON v1</div><div><span>TIMEBASE</span><strong>120,000 ticks / sec</strong><span className="status-separator">/</span><span className="status-draft">STORYBOARD MODE</span></div></div>
    </div>
  );
}

export default App;