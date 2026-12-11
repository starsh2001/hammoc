/**
 * useProjectMentions — the `@` project reference of the Hami input (Story 63.4):
 * whether the project list is open at the caret, its candidates and selection,
 * the keys it takes, the picked projects (chips) and the reference line a send
 * appends. Any input can hold it with ProjectMentionPalette + ProjectMentionChips
 * (ChatInput is the first; 63.5's sidebar Hami tab and 63.6's card input reuse it).
 *
 * The caller owns the text: it passes the text, a setter (which also saves the
 * draft) and the textarea, and calls `syncCaret` from the textarea's onChange /
 * onSelect so the caret the token is read at matches the text.
 *
 * `locked`: the input holds a message that is already sent (it waits for the page) —
 * the list stays shut and no pick, chip × or added pick changes the references the
 * message goes out with. Blocking the text alone would not do: a pick at a token
 * already typed in full changes no text, only the reference line
 * (RU-03.2.1 v2 verify19 신규-보류중음성).
 *
 * Not knowing the project list is not "no project matches": until a list read has
 * answered (listed, or failed), the open list shows that it is loading and takes
 * Enter / Tab without sending or picking — the key cannot yet know what it means
 * (RU-03.2.2 v2 verify30 #30). Escape still shuts the list, after which Enter sends.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ProjectInfo } from '@hammoc/shared';
import { useProjectStore } from '../stores/projectStore';
import {
  addMention,
  appendReferenceLine,
  applyMentionPick,
  filterMentionCandidates,
  findMentionToken,
  projectFolderName,
  removeMentionTokens,
  visibleMentions,
  type ProjectMention,
} from '../utils/projectMentions';

export const PROJECT_MENTION_LIST_ID = 'project-mention-palette';
export const projectMentionOptionId = (index: number) => `project-mention-option-${index}`;

/**
 * Whether this browser knows the project list: a read has listed it, or it already
 * holds projects, or the last read failed (no pick can come from waiting then, so
 * the input must not hold on to the key). An empty list alone is "not read yet".
 */
export const selectProjectListKnown = (s: Pick<ReturnType<typeof useProjectStore.getState>, 'hasListed' | 'projects' | 'error'>): boolean =>
  s.hasListed || s.projects.length > 0 || s.error !== null;

interface UseProjectMentionsOptions {
  /** Off: no list, no chips, no reference line — the input treats `@` as plain text. */
  enabled: boolean;
  text: string;
  setText: (next: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  locked?: boolean;
}

export interface ProjectMentions {
  open: boolean;
  /** Open while the project list is not known yet — no candidates, and Enter / Tab wait. */
  loading: boolean;
  candidates: ProjectInfo[];
  selectedIndex: number;
  /** Visible chips — the picks whose `@name` is still in the text, in pick order (a shared name keeps one chip per token, the latest pick leaving first). */
  chips: ProjectMention[];
  /** Read the caret from the textarea (onChange / onSelect). */
  syncCaret: () => void;
  /** Handles the list's keys while it is open; true when the key was taken. */
  handleKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  pick: (project: ProjectInfo) => void;
  /** A chip's ×: the pick and its `@name` tokens go together. */
  remove: (slug: string) => void;
  close: () => void;
  /** The text a send carries — the reference line appended when chips are showing. */
  withReferences: (text: string) => string;
  /** Forget the picks (after a send). */
  reset: () => void;
  /** Picks that arrive with filled text (the hand-off seed). */
  addMentions: (mentions: ProjectMention[]) => void;
}

export function useProjectMentions({ enabled, text, setText, textareaRef, locked = false }: UseProjectMentionsOptions): ProjectMentions {
  const projects = useProjectStore((s) => s.projects);
  const showHidden = useProjectStore((s) => s.showHidden);
  const listKnown = useProjectStore(selectProjectListKnown);
  const [mentions, setMentions] = useState<ProjectMention[]>([]);
  // The caret with the text it was read against — a text set without the caret
  // moving (a draft restore, a fill) never opens the list at a stale offset.
  const [caret, setCaret] = useState<{ pos: number; text: string } | null>(null);
  const [dismissedKey, setDismissedKey] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const token = useMemo(
    () => (enabled && caret && caret.text === text ? findMentionToken(text, caret.pos) : null),
    [enabled, caret, text],
  );
  // A token is its `@`: the offset alone names it, so typing or erasing filter
  // letters after a dismissed `@` keeps the same token (RU-03.2.2 v2 #28).
  const tokenKey = token ? token.start : null;
  // Escape shuts the list for the token it was open on, and only while that token
  // stands: once the caret's token is another one (or none — the `@` was erased,
  // the word ended, the caret left it), the dismissal is forgotten, so an `@` typed
  // again at the same offset is a new token and opens like any first `@`
  // (RU-03.2.2 v2 #22). Text and caret change in the same event, so no render sees
  // the token briefly gone right after an Escape.
  if (dismissedKey !== null && tokenKey !== dismissedKey) setDismissedKey(null);
  const open = !locked && tokenKey !== null && tokenKey !== dismissedKey;
  const query = token?.query ?? '';
  const loading = open && !listKnown;

  const candidates = useMemo(
    () => (open ? filterMentionCandidates(projects, query, showHidden) : []),
    [open, projects, query, showHidden],
  );
  const chips = useMemo(() => (enabled ? visibleMentions(mentions, text) : []), [enabled, mentions, text]);

  useEffect(() => { setSelectedIndex(0); }, [query]);

  // A chip leaves the references with its token (SM 결정 2) — retyping the name by
  // hand afterwards does not bring the pick back.
  useEffect(() => {
    setMentions((prev) => {
      const kept = visibleMentions(prev, text);
      return kept.length === prev.length ? prev : kept;
    });
  }, [text]);

  // The list needs the project list; load it once per opening when the store has none.
  const fetchedForOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      fetchedForOpenRef.current = false;
      return;
    }
    const { projects: listed, isLoading, fetchProjects } = useProjectStore.getState();
    if (listed.length === 0 && !isLoading && !fetchedForOpenRef.current) {
      fetchedForOpenRef.current = true;
      void fetchProjects();
    }
  }, [open]);

  const syncCaret = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const { selectionStart: pos, selectionEnd, value } = el;
    setCaret((prev) => {
      if (pos !== selectionEnd) return null;
      return prev && prev.pos === pos && prev.text === value ? prev : { pos, text: value };
    });
  }, [textareaRef]);

  const pendingCaretRef = useRef<{ text: string; caret: number } | null>(null);
  const pick = useCallback((project: ProjectInfo) => {
    if (locked || !token || !caret) return;
    const name = projectFolderName(project.originalPath);
    const next = applyMentionPick(text, token, caret.pos, name);
    setText(next.text);
    setMentions((prev) => addMention(prev, { slug: project.projectSlug, name }));
    setCaret({ pos: next.caret, text: next.text });
    pendingCaretRef.current = next;
  }, [locked, token, caret, text, setText]);

  // Put the caret after a picked name as the new text is committed — before the
  // browser takes the next key, so typing right after a pick lands there.
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    const el = textareaRef.current;
    if (!pending || !el || el.value !== pending.text) return;
    pendingCaretRef.current = null;
    el.focus();
    el.setSelectionRange(pending.caret, pending.caret);
  }, [text, textareaRef]);

  const close = useCallback(() => {
    if (tokenKey !== null) setDismissedKey(tokenKey);
  }, [tokenKey]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return true;
    }
    // The list is still loading: the key may be a pick, so it neither sends nor
    // picks — the person presses it again once the names show.
    if (loading && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault();
      return true;
    }
    if (candidates.length === 0) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev >= candidates.length - 1 ? 0 : prev + 1));
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev <= 0 ? candidates.length - 1 : prev - 1));
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const project = candidates[selectedIndex];
      if (project) pick(project);
      return true;
    }
    return false;
  }, [open, close, loading, candidates, selectedIndex, pick]);

  const remove = useCallback((slug: string) => {
    if (locked) return;
    const target = mentions.find((m) => m.slug === slug);
    if (!target) return;
    const rest = mentions.filter((m) => m.slug !== slug);
    setMentions(rest);
    // Two picked projects can share a folder name; their tokens are the same text,
    // so the tokens stay while another pick still stands on them.
    if (!rest.some((m) => m.name === target.name)) setText(removeMentionTokens(text, target.name, rest.map((m) => m.name)));
  }, [locked, mentions, text, setText]);

  const withReferences = useCallback(
    (outgoing: string) => (enabled ? appendReferenceLine(outgoing, visibleMentions(mentions, outgoing)) : outgoing),
    [enabled, mentions],
  );

  const reset = useCallback(() => {
    setMentions([]);
    setDismissedKey(null);
  }, []);

  const addMentions = useCallback((added: ProjectMention[]) => {
    if (locked) return;
    setMentions((prev) => added.reduce(addMention, prev));
  }, [locked]);

  return useMemo(
    () => ({ open, loading, candidates, selectedIndex, chips, syncCaret, handleKeyDown, pick, remove, close, withReferences, reset, addMentions }),
    [open, loading, candidates, selectedIndex, chips, syncCaret, handleKeyDown, pick, remove, close, withReferences, reset, addMentions],
  );
}
