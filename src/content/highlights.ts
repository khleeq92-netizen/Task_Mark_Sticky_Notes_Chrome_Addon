import { HIGHLIGHT_COLORS, HIGHLIGHT_HEX, type Highlight, type HighlightColor } from '../core/types';

// Highlights on web pages. Plain DOM, runs in the content script.
//
// A highlight is saved as its text plus up to 32 characters on either side.
// To show it again, the page's text is searched for that text, and the
// occurrence whose surroundings match best is wrapped in <mark> elements.
// Pages that change a lot may not find every highlight; nothing breaks then.

const ATTR = 'data-jh-hl';
const CONTEXT = 32;
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'TEMPLATE', 'IFRAME', 'CANVAS', 'SVG']);

const skippable = (node: Node, host: Element | null): boolean => {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el === host || SKIP.has(el.tagName) || el.isContentEditable) return true;
  }
  return false;
};

/** All visible-ish text nodes of the page, in order, with their start offsets in the joined text. */
function textIndex(host: Element | null): { text: string; nodes: Text[]; starts: number[] } {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue && !skippable(n, host) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    nodes.push(n);
    starts.push(text.length);
    text += n.nodeValue;
  }
  return { text, nodes, starts };
}

function globalOffset(index: ReturnType<typeof textIndex>, node: Node, offset: number): number {
  if (node.nodeType !== Node.TEXT_NODE) {
    // Range boundary on an element: use the first text node at or after it.
    const child = node.childNodes[offset] ?? null;
    const probe = document.createRange();
    probe.setStart(node, offset);
    for (let i = 0; i < index.nodes.length; i++) {
      if (index.nodes[i] === child || probe.comparePoint(index.nodes[i], 0) >= 0) return index.starts[i];
    }
    return index.text.length;
  }
  const i = index.nodes.indexOf(node as Text);
  return i < 0 ? -1 : index.starts[i] + offset;
}

/** Describes the selected range so it can be found again later. Null if it holds no usable text. */
export function captureAnchor(range: Range, host: Element | null): Omit<Highlight, 'id' | 'color' | 'createdAt'> | null {
  const index = textIndex(host);
  const start = globalOffset(index, range.startContainer, range.startOffset);
  const end = globalOffset(index, range.endContainer, range.endOffset);
  if (start < 0 || end <= start) return null;
  const text = index.text.slice(start, end);
  if (!text.trim() || text.length > 2000) return null;
  return { text, prefix: index.text.slice(Math.max(0, start - CONTEXT), start), suffix: index.text.slice(end, end + CONTEXT) };
}

const commonTail = (a: string, b: string) => {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
};
const commonHead = (a: string, b: string) => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
};

/** Finds where a saved highlight is on the page now. */
function locate(index: ReturnType<typeof textIndex>, h: Highlight): [number, number] | null {
  let best = -1;
  let bestScore = -1;
  for (let at = index.text.indexOf(h.text); at >= 0; at = index.text.indexOf(h.text, at + 1)) {
    const score = commonTail(index.text.slice(Math.max(0, at - CONTEXT), at), h.prefix) + commonHead(index.text.slice(at + h.text.length, at + h.text.length + CONTEXT), h.suffix);
    if (score > bestScore) [best, bestScore] = [at, score];
  }
  return best < 0 ? null : [best, best + h.text.length];
}

/** Wraps the characters [start, end) of the page text in marks. */
function wrapSpan(index: ReturnType<typeof textIndex>, start: number, end: number, h: Pick<Highlight, 'id' | 'color'>) {
  for (let i = 0; i < index.nodes.length; i++) {
    const nodeStart = index.starts[i];
    const node = index.nodes[i];
    const nodeEnd = nodeStart + (node.nodeValue?.length ?? 0);
    if (nodeEnd <= start || nodeStart >= end) continue;
    const from = Math.max(start, nodeStart) - nodeStart;
    const to = Math.min(end, nodeEnd) - nodeStart;
    let target = node;
    if (to < (node.nodeValue?.length ?? 0)) target.splitText(to);
    if (from > 0) target = target.splitText(from);
    if (!target.nodeValue?.trim()) continue; // leave pure whitespace between blocks alone
    const mark = document.createElement('mark');
    mark.setAttribute(ATTR, h.id);
    mark.style.cssText = `background:${HIGHLIGHT_HEX[h.color]} !important;color:inherit !important;padding:0 !important;margin:0 !important;border-radius:2px;box-shadow:none !important;cursor:pointer;`;
    target.replaceWith(mark);
    mark.append(target);
  }
}

/** Highlights the given range right away (before it is saved). */
export function wrapRange(range: Range, h: Pick<Highlight, 'id' | 'color'>, host: Element | null) {
  const index = textIndex(host);
  const start = globalOffset(index, range.startContainer, range.startOffset);
  const end = globalOffset(index, range.endContainer, range.endOffset);
  if (start >= 0 && end > start) wrapSpan(index, start, end, h);
}

export function unwrap(id: string) {
  for (const mark of document.querySelectorAll(`mark[${ATTR}="${CSS.escape(id)}"]`)) {
    const parent = mark.parentNode;
    mark.replaceWith(...mark.childNodes);
    parent?.normalize();
  }
}

export function recolor(id: string, color: HighlightColor) {
  for (const mark of document.querySelectorAll<HTMLElement>(`mark[${ATTR}="${CSS.escape(id)}"]`)) mark.style.setProperty('background', HIGHLIGHT_HEX[color], 'important');
}

/**
 * Makes the page show exactly these highlights: adds missing ones, removes
 * ones that were deleted, updates colours. Returns the ids it could not find.
 */
export function applyHighlights(list: Highlight[], host: Element | null): string[] {
  const wanted = new Map(list.map((h) => [h.id, h]));
  const shown = new Set<string>();
  for (const mark of document.querySelectorAll<HTMLElement>(`mark[${ATTR}]`)) {
    const id = mark.getAttribute(ATTR)!;
    if (!wanted.has(id)) unwrap(id);
    else shown.add(id);
  }
  const missing: string[] = [];
  for (const h of list) {
    if (shown.has(h.id)) {
      recolor(h.id, h.color);
      continue;
    }
    const index = textIndex(host);
    const span = locate(index, h);
    if (span) wrapSpan(index, span[0], span[1], h);
    else missing.push(h.id);
  }
  return missing;
}

/** The highlight id under a click, if any. */
export const highlightAt = (target: EventTarget | null): string | null => (target instanceof Element ? target.closest(`mark[${ATTR}]`)?.getAttribute(ATTR) ?? null : null);

export { HIGHLIGHT_COLORS, HIGHLIGHT_HEX };
