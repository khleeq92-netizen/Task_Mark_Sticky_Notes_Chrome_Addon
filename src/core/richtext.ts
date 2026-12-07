import { imageToDataUrl, isImage, NOTE_SYNC_LIMIT_BYTES, noteBytes } from './images';
import { sanitizeHtml } from './sanitize';
import { FONTS, type FontKey } from './types';

// Framework-free rich-text helpers shared by the React editor and the
// floating notes in the content script. Works inside a shadow root.

export type RichCommand = 'bold' | 'italic' | 'underline' | 'h1' | 'h2' | 'p' | 'ul' | 'ol' | 'check' | 'clear' | 'font' | 'size';

export const FONT_SIZES = [
  { value: '2', label: 'Small' },
  { value: '3', label: 'Normal' },
  { value: '5', label: 'Large' },
  { value: '6', label: 'Huge' },
];

function selectionNode(editor: HTMLElement): Node | null {
  const root = editor.getRootNode() as any;
  const selection: Selection | null = typeof root.getSelection === 'function' ? root.getSelection() : document.getSelection();
  return selection?.anchorNode ?? null;
}

function closest(editor: HTMLElement, tags: string[]): HTMLElement | null {
  let node = selectionNode(editor);
  while (node && node !== editor) {
    if (node.nodeType === 1 && tags.includes((node as HTMLElement).tagName)) return node as HTMLElement;
    node = node.parentNode;
  }
  return null;
}

const exec = (command: string, value?: string) => document.execCommand(command, false, value);

export function runCommand(editor: HTMLElement, command: RichCommand, value?: string) {
  editor.focus();
  exec('styleWithCSS', 'false');
  switch (command) {
    case 'bold':
    case 'italic':
    case 'underline':
      exec(command);
      break;
    case 'h1':
    case 'h2':
      exec('formatBlock', closest(editor, [command.toUpperCase()]) ? 'DIV' : command.toUpperCase());
      break;
    case 'p':
      exec('formatBlock', 'DIV');
      break;
    case 'ol':
      exec('insertOrderedList');
      break;
    case 'ul': {
      const list = closest(editor, ['UL']);
      if (list?.classList.contains('checklist')) list.removeAttribute('class');
      else exec('insertUnorderedList');
      break;
    }
    case 'check': {
      const list = closest(editor, ['UL']);
      if (list?.classList.contains('checklist')) exec('insertUnorderedList'); // toggles the list off
      else {
        if (!list) exec('insertUnorderedList');
        closest(editor, ['UL'])?.classList.add('checklist');
      }
      break;
    }
    case 'font':
      exec('fontName', FONTS[value as FontKey]?.css ?? FONTS.sans.css);
      break;
    case 'size':
      exec('fontSize', value ?? '3');
      break;
    case 'clear':
      exec('removeFormat');
      break;
  }
  editor.dispatchEvent(new Event('input', { bubbles: true }));
}

function selectionIn(editor: HTMLElement): Selection | null {
  const root = editor.getRootNode() as any;
  return typeof root.getSelection === 'function' ? root.getSelection() : document.getSelection();
}

/** The caret position inside the editor, if there is one, so it can be restored later. */
export function saveCaret(editor: HTMLElement): Range | null {
  const selection = selectionIn(editor);
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return editor.contains(range.commonAncestorContainer) ? range.cloneRange() : null;
}

function restoreCaret(editor: HTMLElement, range: Range | null) {
  editor.focus();
  const selection = selectionIn(editor);
  if (!selection) return;
  if (range && editor.contains(range.commonAncestorContainer)) {
    selection.removeAllRanges();
    selection.addRange(range);
  } else if (!saveCaret(editor)) {
    // No caret in the editor: put it at the end.
    const end = document.createRange();
    end.selectNodeContents(editor);
    end.collapse(false);
    selection.removeAllRanges();
    selection.addRange(end);
  }
}

/**
 * Inserts image files (screenshots) at the caret, scaled down so the note stays
 * small enough to sync. Returns how many were added.
 */
export async function insertImages(editor: HTMLElement, files: Iterable<File>, notify?: (message: string) => void, at?: Range | null): Promise<number> {
  const images = [...files].filter(isImage);
  if (!images.length) {
    notify?.('Only image files can be added to a note.');
    return 0;
  }
  const caret = at ?? saveCaret(editor);
  const urls: string[] = [];
  for (const file of images) {
    try {
      urls.push(await imageToDataUrl(file));
    } catch {
      notify?.('That image could not be read.');
    }
  }
  if (!urls.length) return 0;
  restoreCaret(editor, caret);
  exec('insertHTML', urls.map((src) => `<img src="${src}" alt="Image"><br>`).join(''));
  if (noteBytes(editor.innerHTML) > NOTE_SYNC_LIMIT_BYTES) {
    notify?.('This note is now too large to sync, so it stays on this computer. Move some images to another note to sync it.');
  }
  return urls.length;
}

/** Opens the file picker and inserts the chosen images at the caret. */
export function pickImages(editor: HTMLElement, notify?: (message: string) => void) {
  const caret = saveCaret(editor);
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.addEventListener('change', () => {
    if (input.files?.length) void insertImages(editor, input.files, notify, caret);
  });
  input.click();
}

/** Wires checklist ticking, safe paste, image paste/drop and change notification onto an editable element. */
export function bindEditor(editor: HTMLElement, onChange: () => void, notify?: (message: string) => void): () => void {
  const onClick = (event: MouseEvent) => {
    const li = (event.target as HTMLElement).closest?.('li');
    if (!li || !li.parentElement?.classList.contains('checklist')) return;
    if (event.clientX - li.getBoundingClientRect().left > 24) return; // only the box toggles
    event.preventDefault();
    if (li.getAttribute('data-checked') === 'true') li.removeAttribute('data-checked');
    else li.setAttribute('data-checked', 'true');
    onChange();
  };
  const onInput = (event: Event) => {
    // A new checklist line starts unticked, even when split from a ticked one.
    if ((event as InputEvent).inputType === 'insertParagraph') closest(editor, ['LI'])?.removeAttribute('data-checked');
    onChange();
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    // A screenshot or a copied image: insert the picture itself.
    const files = [...event.clipboardData.files].filter(isImage);
    if (files.length) {
      void insertImages(editor, files, notify);
      return;
    }
    const html = event.clipboardData.getData('text/html');
    if (html) exec('insertHTML', sanitizeHtml(html));
    else exec('insertText', event.clipboardData.getData('text/plain'));
  };
  const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files');
  const onDragOver = (event: DragEvent) => {
    if (hasFiles(event)) event.preventDefault();
  };
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event) || !event.dataTransfer) return;
    event.preventDefault();
    // Drop where the pointer is, when the browser can tell us.
    const doc = document as any;
    let at: Range | null = null;
    const root = editor.getRootNode();
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY, root instanceof ShadowRoot ? { shadowRoots: [root] } : undefined);
    if (position && editor.contains(position.offsetNode)) {
      at = document.createRange();
      at.setStart(position.offsetNode, position.offset);
      at.collapse(true);
    }
    void insertImages(editor, event.dataTransfer.files, notify, at);
  };
  // Copy and cut fill the clipboard themselves (plain text + formatted), so the
  // note always ends up on the clipboard as the user sees it. If the browser's
  // own copy does not happen (another extension or the page cancelled the key),
  // a short moment later the Clipboard API is used instead.
  let copiedAt = 0;
  const selected = () => {
    const selection = selectionIn(editor);
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return null;
    const box = document.createElement('div');
    box.append(range.cloneContents());
    const text = selection.toString();
    return text || box.querySelector('img') ? { text, html: sanitizeHtml(box.innerHTML) } : null;
  };
  const onCopy = (event: ClipboardEvent) => {
    const picked = selected();
    if (!picked || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', picked.text);
    event.clipboardData.setData('text/html', picked.html);
    event.preventDefault();
    event.stopPropagation();
    copiedAt = Date.now();
    if (event.type === 'cut') exec('delete');
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    if (!(event.ctrlKey || event.metaKey) || event.altKey || (key !== 'c' && key !== 'x')) return;
    const picked = selected();
    if (!picked) return;
    const pressedAt = Date.now();
    setTimeout(async () => {
      if (copiedAt >= pressedAt) return; // the normal copy worked
      try {
        if (typeof ClipboardItem !== 'undefined') {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([picked.text], { type: 'text/plain' }), 'text/html': new Blob([picked.html], { type: 'text/html' }) })]);
        } else await navigator.clipboard.writeText(picked.text);
        if (key === 'x') {
          editor.focus();
          exec('delete');
        }
      } catch {
        notify?.('Could not copy here. Use the note’s Copy button instead.');
      }
    }, 120);
  };
  editor.addEventListener('click', onClick);
  editor.addEventListener('input', onInput);
  editor.addEventListener('paste', onPaste);
  editor.addEventListener('dragover', onDragOver);
  editor.addEventListener('drop', onDrop);
  editor.addEventListener('copy', onCopy);
  editor.addEventListener('cut', onCopy);
  editor.addEventListener('keydown', onKeyDown);
  return () => {
    editor.removeEventListener('click', onClick);
    editor.removeEventListener('input', onInput);
    editor.removeEventListener('paste', onPaste);
    editor.removeEventListener('dragover', onDragOver);
    editor.removeEventListener('drop', onDrop);
    editor.removeEventListener('copy', onCopy);
    editor.removeEventListener('cut', onCopy);
    editor.removeEventListener('keydown', onKeyDown);
  };
}

/** Text as the user sees it, one block per line. */
export const editorText = (editor: HTMLElement) => (editor.innerText ?? editor.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();

/** CSS for note content. Shared so notes look the same in the hub and on pages. */
export const CONTENT_CSS = `
.jh-content { outline: none; word-break: break-word; line-height: 1.5; }
.jh-content h1 { font-size: 1.5em; margin: .4em 0 .2em; line-height: 1.25; }
.jh-content h2 { font-size: 1.2em; margin: .4em 0 .2em; line-height: 1.3; }
.jh-content h3 { font-size: 1.05em; margin: .4em 0 .2em; }
.jh-content ul, .jh-content ol { margin: .25em 0; padding-left: 1.5em; }
.jh-content ul.checklist { list-style: none; padding-left: 0; }
.jh-content ul.checklist > li { position: relative; padding-left: 26px; }
.jh-content ul.checklist > li::before {
  content: ''; position: absolute; left: 2px; top: .22em; width: 14px; height: 14px;
  border: 1.5px solid currentColor; border-radius: 4px; opacity: .65; cursor: pointer; box-sizing: border-box;
}
.jh-content ul.checklist > li[data-checked="true"] { opacity: .55; text-decoration: line-through; }
.jh-content ul.checklist > li[data-checked="true"]::before {
  opacity: 1; background: currentColor;
  clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%, 0 52%, 38% 82%, 84% 26%, 72% 16%, 38% 60%, 14% 40%, 0 52%);
}
.jh-content blockquote { margin: .4em 0; padding-left: .8em; border-left: 3px solid currentColor; opacity: .85; }
.jh-content a { color: inherit; text-decoration: underline; }
.jh-content hr { border: 0; border-top: 1px solid currentColor; opacity: .3; margin: .6em 0; }
.jh-content img { display: block; max-width: 100%; height: auto; margin: .4em 0; border-radius: 6px; box-shadow: 0 1px 4px rgba(0,0,0,.18); }
`;
