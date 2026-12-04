/*
 * Markdown Notes — application logic
 *
 * Notes are stored in IndexedDB (database "notesDB", object store "notes"),
 * so they stay in this browser. The preview is rendered by marked.js, the one
 * dependency (loaded from a CDN in index.html), and sanitized here. Everything
 * else is plain JavaScript with no build step.
 *
 * A note is { id, title, content, createdAt, updatedAt }:
 *   id         Date.now() when created (bumped if two notes share a millisecond)
 *   title      the note's first "# Heading", or else its first line
 *   createdAt  epoch milliseconds
 *   updatedAt  epoch milliseconds; indexed so notes list newest first
 */

'use strict';

/* Config
   ========================================================================== */

const DB_NAME = 'notesDB';
const DB_VERSION = 1;
const STORE_NAME = 'notes';
const UPDATED_AT_INDEX = 'updatedAt';

const DEFAULT_TITLE = 'Untitled Note';
const SAVE_DELAY_MS = 500; // save once typing has paused this long

/* Elements and state
   ========================================================================== */

const newNoteButton = document.getElementById('new-note-btn');
const searchInput = document.getElementById('search-input');
const noteList = document.getElementById('note-list');
const noteListStatus = document.getElementById('note-list-status');
const noteItemTemplate = document.getElementById('note-item-template');
const editor = document.getElementById('editor');
const importButton = document.getElementById('import-btn');
const importInput = document.getElementById('import-input');
const exportButton = document.getElementById('export-btn');
const saveStatus = document.getElementById('save-status');
const preview = document.getElementById('preview');
const previewStatus = document.getElementById('preview-status');
const menuButton = document.getElementById('menu-btn');
const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
const workspace = document.getElementById('workspace');

const state = {
  notes: [],      // every note, newest first, as last read from the database
  activeId: null, // id of the note open in the editor; null when there are none
  query: '',      // what's typed in the sidebar search box
};

/* IndexedDB
   ========================================================================== */

let dbPromise = null;

/** Opens notesDB, creating the "notes" store on first run. Shares one connection. */
function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex(UPDATED_AT_INDEX, 'updatedAt');
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        // Another tab wants to upgrade or delete the database: close so we
        // don't block it. The next operation here opens a fresh connection.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => reject(request.error);
    });

    // If opening failed, let the next call try again.
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

/** Resolves with an IDBRequest's result. */
function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Resolves once a transaction commits; rejects if it errors or aborts. */
function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => reject(event.target.error);
    tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
  });
}

/* CRUD
   ========================================================================== */

let lastId = 0;

/** Date.now(), bumped when needed so two notes never share an id. */
function generateId() {
  lastId = Math.max(Date.now(), lastId + 1);
  return lastId;
}

/**
 * Creates a note, saves it, and refreshes the sidebar. Resolves with the note.
 * It's empty unless given a title and content (as when importing a file).
 */
async function createNote({ title = DEFAULT_TITLE, content = '' } = {}) {
  const now = Date.now();
  const note = {
    id: generateId(),
    title,
    content,
    createdAt: now,
    updatedAt: now,
  };

  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).add(note); // add() fails rather than overwrite an existing id
  await transactionDone(tx);

  await refreshSidebar();
  return note;
}

/** Resolves with every note, most recently modified first. */
async function getNotes() {
  const db = await openDB();
  const index = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).index(UPDATED_AT_INDEX);
  const notes = await requestToPromise(index.getAll()); // oldest first
  return notes.reverse();
}

/** Saves a note's title and content and bumps its updatedAt. Resolves with the saved note. */
async function updateNote(id, title, content) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  let updated = null;

  // Read, modify and write in one transaction so createdAt is kept. The put
  // has to be queued from the get's callback, while the transaction is active.
  const request = store.get(id);
  request.onsuccess = () => {
    if (!request.result) return; // deleted in another tab; don't bring it back
    updated = { ...request.result, title, content, updatedAt: Date.now() };
    store.put(updated);
  };

  await transactionDone(tx);
  if (!updated) throw new Error(`Note ${id} no longer exists.`);
  return updated;
}

/** Permanently removes a note. */
async function deleteNote(id) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).delete(id);
  await transactionDone(tx);
}

/* Titles, excerpts and dates for the sidebar
   These don't use marked, so a note gets the same title online or offline.
   ========================================================================== */

const TITLE_MAX_LENGTH = 100;
const EXCERPT_MAX_LENGTH = 160;
const SUMMARY_SCAN_LENGTH = 2000; // excerpts only need the start of a note

/** Strips the most common Markdown syntax so text reads cleanly in the sidebar. */
function toPlainText(markdown) {
  return markdown
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')                         // code fence lines
    .replace(/^[ \t]*([-*_=])(?:[ \t]*\1){2,}[ \t]*$/gm, '')        // rules and setext underlines
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')                   // links and images → their text
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])(?:[ \t]+|$)/gm, '') // heading, quote, list markers
    .replace(/[*~`]+/g, '');                                          // emphasis, strikethrough, code
}

/** The non-empty lines at the start of a note, as plain text. */
function summaryLines(content) {
  return toPlainText(content.slice(0, SUMMARY_SCAN_LENGTH))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The text of the note's first level-1 heading ("# Title"), or null. Skips code blocks. */
function firstHeading(markdown) {
  let fence = null; // the open code fence, e.g. "```"
  for (const line of markdown.split('\n')) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const closes = fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length;
      if (closes) fence = null;
    } else if (fenceMatch) {
      fence = fenceMatch[1];
    } else {
      const heading = /^ {0,3}#(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (heading) return heading[1] ?? '';
    }
  }
  return null;
}

/** A note's title: its first "# Heading" if it has one, otherwise its first line. */
function deriveTitle(content) {
  const heading = firstHeading(content);
  const title = (heading && toPlainText(heading).trim()) || summaryLines(content)[0] || '';
  return title.slice(0, TITLE_MAX_LENGTH) || DEFAULT_TITLE;
}

/** The note's text without its title line, flattened to one line. */
function excerptOf(content, title) {
  const lines = summaryLines(content);
  const titleLine = lines.findIndex((line) => line.slice(0, TITLE_MAX_LENGTH) === title);
  if (titleLine !== -1) lines.splice(titleLine, 1);
  return lines.join(' ').slice(0, EXCERPT_MAX_LENGTH);
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dayYearFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const fullDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** "3:42 PM" for today, "Dec 4" for this year, "Dec 4, 2025" before that. */
function formatDate(timestamp) {
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return timeFormat.format(date);
  if (date.getFullYear() === now.getFullYear()) return dayFormat.format(date);
  return dayYearFormat.format(date);
}

/* Search
   Filters the in-memory state.notes; IndexedDB isn't touched while typing.
   ========================================================================== */

/** Lowercase and accent-free, so "Café" and "cafe" match each other. */
function normalizeForSearch(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase();
}

// Sidebar data derived from a note, worked out once per saved version rather
// than on every keystroke: the excerpt, and (on first search) the search text.
const noteInfoCache = new Map(); // id → { updatedAt, excerpt, searchText }

function noteInfo(note) {
  let info = noteInfoCache.get(note.id);
  if (info?.updatedAt !== note.updatedAt) {
    info = {
      updatedAt: note.updatedAt,
      excerpt: excerptOf(note.content, note.title || DEFAULT_TITLE),
      searchText: null,
    };
    noteInfoCache.set(note.id, info);
  }
  return info;
}

/** The notes to list: all of them, or those whose title or content has every search word. */
function visibleNotes() {
  const words = normalizeForSearch(state.query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return state.notes;

  return state.notes.filter((note) => {
    const info = noteInfo(note);
    info.searchText ??= normalizeForSearch(`${note.title}\n${note.content}`);
    return words.every((word) => info.searchText.includes(word));
  });
}

/** Changes the search (and the box, if it differs), then re-filters the list. */
function setQuery(query) {
  if (searchInput.value !== query) searchInput.value = query;
  if (state.query === query) return;
  state.query = query;
  renderNoteList();
}

/** "No notes yet.", the match count while searching, or that nothing matched. */
function listStatus(shownCount) {
  const total = state.notes.length;
  const query = state.query.trim();
  if (total === 0) return 'No notes yet.';
  if (!query) return '';
  if (shownCount === 0) return `No notes match “${query}”.`;
  return `${shownCount} of ${total} ${total === 1 ? 'note' : 'notes'}`;
}

/* Sidebar
   ========================================================================== */

let refreshQueue = Promise.resolve();

/** Re-reads every note and redraws the sidebar. Calls run one at a time, in order. */
function refreshSidebar() {
  refreshQueue = refreshQueue
    .catch(() => {}) // one failed refresh shouldn't block the next
    .then(async () => {
      state.notes = await getNotes();
      const ids = new Set();
      for (const note of state.notes) {
        ids.add(note.id);
        lastId = Math.max(lastId, note.id);
      }
      for (const id of noteInfoCache.keys()) {
        if (!ids.has(id)) noteInfoCache.delete(id); // forget deleted notes
      }
      renderNoteList();
    });
  return refreshQueue;
}

/** Redraws the sidebar list: every note, or the ones matching the search. */
function renderNoteList() {
  // The buttons get replaced, so remember which one had focus and restore it.
  const focused = noteList.contains(document.activeElement) ? document.activeElement : null;
  const focusedId = focused?.closest('.note-list-item')?.dataset.id;
  const focusedPart = focused?.classList.contains('note-delete') ? '.note-delete' : '.note-item';

  const notes = visibleNotes();
  const items = document.createDocumentFragment();
  for (const note of notes) items.append(renderNoteListItem(note));
  noteList.replaceChildren(items);

  // Only touch the status when it changes, so screen readers don't repeat it.
  const status = listStatus(notes.length);
  if (noteListStatus.textContent !== status) noteListStatus.textContent = status;

  if (focusedId) {
    noteList.querySelector(`[data-id="${focusedId}"] ${focusedPart}`)?.focus();
  }
}

/** Builds one sidebar entry from the template. */
function renderNoteListItem(note) {
  const item = noteItemTemplate.content.firstElementChild.cloneNode(true);
  const title = note.title || DEFAULT_TITLE;
  item.dataset.id = note.id;

  if (note.id === state.activeId) {
    item.querySelector('.note-item').setAttribute('aria-current', 'true');
  }
  item.querySelector('.note-item-title').textContent = title;
  item.querySelector('.note-item-excerpt').textContent = noteInfo(note).excerpt || 'No additional text';

  const date = item.querySelector('.note-item-date');
  date.dateTime = new Date(note.updatedAt).toISOString();
  date.textContent = formatDate(note.updatedAt);
  date.title = `Edited ${fullDateFormat.format(note.updatedAt)}`;

  const deleteButton = item.querySelector('.note-delete');
  deleteButton.setAttribute('aria-label', `Delete “${title}”`);
  deleteButton.title = `Delete “${title}”`;

  return item;
}

/** Moves the open-note highlight without redrawing the list. */
function markActiveItem() {
  for (const item of noteList.children) {
    const button = item.querySelector('.note-item');
    if (Number(item.dataset.id) === state.activeId) {
      button.setAttribute('aria-current', 'true');
    } else {
      button.removeAttribute('aria-current');
    }
  }
}

/* Markdown preview
   ========================================================================== */

/** marked.js loads async from the CDN, so it may arrive late, or not at all offline. */
function markdownReady() {
  return typeof window.marked?.parse === 'function';
}

// The preview is kept block by block (paragraph, list, code block…) so that
// typing only re-renders the block being edited.
let previewBlocks = null; // [{ raw, nodes }] in document order; null when not tracked
let previewLinks = '';    // reference-link definitions the tracked blocks used
let markedConfigured = false;

/** Renders a note's Markdown into the preview pane. */
function renderPreview(markdown) {
  if (!markdown.trim()) {
    replacePreview(); // an empty preview shows a CSS placeholder
  } else if (!markdownReady()) {
    replacePreview(plainText(markdown));
  } else {
    try {
      renderMarkdown(markdown);
    } catch (error) {
      console.error('Couldn’t render Markdown; showing plain text.', error);
      replacePreview(plainText(markdown));
    }
  }
}

/** Parses with marked, then re-renders only the blocks that changed since last time. */
function renderMarkdown(markdown) {
  if (!markedConfigured) {
    marked.use({ renderer: { html: renderRawHtml } }); // raw HTML in notes shows as text
    markedConfigured = true;
  }
  const tokens = marked.lexer(markdown);

  // Any block can use a reference-style link, so new definitions mean starting over.
  const links = JSON.stringify(tokens.links);
  if (!previewBlocks || links !== previewLinks) {
    replacePreview();
    previewBlocks = [];
    previewLinks = links;
  }

  // Keep the unchanged blocks at either end and replace the ones in between.
  const blocks = tokens.filter((token) => token.type !== 'space');
  const old = previewBlocks;
  let start = 0;
  while (start < old.length && start < blocks.length && old[start].raw === blocks[start].raw) start++;
  let oldEnd = old.length;
  let newEnd = blocks.length;
  while (oldEnd > start && newEnd > start && old[oldEnd - 1].raw === blocks[newEnd - 1].raw) {
    oldEnd--;
    newEnd--;
  }

  for (const block of old.slice(start, oldEnd)) {
    for (const node of block.nodes) node.remove();
  }
  const { fragment, rendered } = renderBlocks(blocks.slice(start, newEnd));
  const nextNode = old.slice(oldEnd).find((block) => block.nodes.length > 0)?.nodes[0] ?? null;
  preview.insertBefore(fragment, nextNode);

  previewBlocks = [...old.slice(0, start), ...rendered, ...old.slice(oldEnd)];
}

/** Renders each block on its own, so a later edit can replace just that block. */
function renderBlocks(tokens) {
  const fragment = document.createDocumentFragment();
  const rendered = tokens.map((token) => {
    const block = toSafeFragment(marked.parser([token]));
    const nodes = [...block.childNodes];
    fragment.append(block);
    return { raw: token.raw, nodes };
  });
  return { fragment, rendered };
}

/* Sanitizing
   marked doesn't sanitize its output, and the preview shares an origin with
   your notes, so anything that ran there could read or wipe them. Two layers:
   raw HTML in a note is escaped into text (renderRawHtml), and what marked
   outputs is cut down to the elements and attributes marked itself produces,
   with link and image URLs checked (toSafeFragment). */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/** marked renderer for raw HTML: inline HTML shows as text, an HTML block as code. */
function renderRawHtml({ text, block }) {
  return block
    ? `<pre><code>${escapeHtml(text.replace(/\n+$/, ''))}\n</code></pre>\n`
    : escapeHtml(text);
}

// Everything marked produces, and the attributes each element may keep.
const PREVIEW_ELEMENTS = new Map(Object.entries({
  P: [], H1: [], H2: [], H3: [], H4: [], H5: [], H6: [], HR: [], BR: [],
  EM: [], STRONG: [], DEL: [], CODE: ['class'], PRE: [], BLOCKQUOTE: [],
  UL: [], OL: ['start'], LI: [], INPUT: ['type', 'checked', 'disabled'],
  TABLE: [], THEAD: [], TBODY: [], TR: [], TH: ['align'], TD: ['align'],
  A: ['href', 'title'], IMG: ['src', 'alt', 'title'],
}));

/** Parses marked's HTML in an inert template and keeps only what marked itself makes. */
function toSafeFragment(html) {
  const template = document.createElement('template');
  template.innerHTML = html; // inert: nothing inside a template runs or loads

  for (const element of [...template.content.querySelectorAll('*')]) {
    const allowed = PREVIEW_ELEMENTS.get(element.tagName);
    if (!allowed) {
      element.remove();
      continue;
    }
    for (const { name, value } of [...element.attributes]) {
      if (!allowed.includes(name) || !isSafeAttribute(name, value)) element.removeAttribute(name);
    }
    if (element.tagName === 'INPUT' && element.getAttribute('type') !== 'checkbox') {
      element.remove(); // marked only makes task-list checkboxes
    } else if (element.tagName === 'A' && element.hasAttribute('href') && !element.getAttribute('href').startsWith('#')) {
      element.target = '_blank'; // so clicking a link doesn't navigate away from the app
      element.rel = 'noopener noreferrer';
    }
  }
  return template.content;
}

/** Checks the values of attributes that could carry something harmful. */
function isSafeAttribute(name, value) {
  switch (name) {
    case 'href':
      return hasScheme(value, ['http:', 'https:', 'mailto:', 'tel:']);
    case 'src':
      return hasScheme(value, ['http:', 'https:']) || (hasScheme(value, ['data:']) && /^\s*data:image\//i.test(value));
    case 'class':
      return /^language-[\w#+.-]+$/.test(value);
    case 'start':
      return /^\d+$/.test(value);
    case 'align':
      return /^(left|center|right)$/.test(value);
    default:
      return true; // title, alt, type, checked, disabled: plain values
  }
}

/** Whether a URL, read the way the browser reads it, uses one of these schemes. Relative URLs count as https. */
function hasScheme(url, schemes) {
  try {
    return schemes.includes(new URL(url, 'https://relative.invalid/').protocol);
  } catch {
    return false;
  }
}

/** Replaces everything in the preview, which is then no longer tracked block by block. */
function replacePreview(...nodes) {
  preview.replaceChildren(...nodes);
  previewBlocks = null;
}

/** The note as plain text, for when the Markdown libraries aren't available. */
function plainText(text) {
  const block = document.createElement('p');
  block.className = 'preview-plain';
  block.textContent = text;
  return block;
}

const SLOW_RENDER_MS = 50; // slower than this (huge notes), wait for a pause in typing
let previewFrame = 0;
let previewTimer = 0;
let previewIsSlow = false;

/** Updates the preview on the next frame, or after a short pause if rendering is slow. */
function schedulePreview() {
  if (previewIsSlow) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 250);
  } else if (!previewFrame) {
    previewFrame = requestAnimationFrame(updatePreview);
  }
}

function updatePreview() {
  previewFrame = 0;
  const started = performance.now();
  renderPreview(editor.value);
  previewIsSlow = performance.now() - started > SLOW_RENDER_MS;
}

/* Opening notes
   ========================================================================== */

/** Loads a note into the editor and preview. */
function openNote(id, { focusEditor = false } = {}) {
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;

  state.activeId = id;
  editor.disabled = false;
  exportButton.disabled = false;
  editor.placeholder = 'Start writing in Markdown…';
  editor.value = note.content;
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
  preview.scrollTop = 0;
  previewIsSlow = false;
  renderPreview(note.content);
  markActiveItem();
  renderSaveStatus();

  if (focusEditor) editor.focus();
}

/** No note open: clear the editor and disable it until one is picked or created. */
function showEmptyState() {
  state.activeId = null;
  editor.value = '';
  editor.disabled = true;
  exportButton.disabled = true;
  editor.placeholder = state.notes.length > 0
    ? 'Pick a note from the list, or click “+ New Note”.'
    : 'Click “+ New Note” to start writing.';
  renderPreview('');
  markActiveItem();
  renderSaveStatus();
}

/* Auto-save
   ========================================================================== */

let pendingSave = null;            // { id, content } waiting out the debounce
let saveTimer = 0;
let saveQueue = Promise.resolve(); // saves run one at a time, in order
let savesInFlight = 0;             // saves being written right now
let failedSaveId = null;           // note whose latest save failed (reported once)

function scheduleSave() {
  pendingSave = { id: state.activeId, content: editor.value };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, SAVE_DELAY_MS);
  renderSaveStatus();
}

/** Saves any pending edit right away. Resolves once all queued saves are done. */
function flushSave() {
  clearTimeout(saveTimer);
  if (pendingSave) {
    const { id, content } = pendingSave;
    pendingSave = null;
    saveQueue = saveQueue.then(() => persist(id, content));
  }
  return saveQueue;
}

/** Writes one note, then refreshes the sidebar. Never rejects; failures are reported. */
async function persist(id, content) {
  savesInFlight++;
  try {
    await updateNote(id, deriveTitle(content), content);
    failedSaveId = null;
    await refreshSidebar().catch((error) => console.error('Couldn’t refresh the note list.', error));
  } catch (error) {
    if (failedSaveId === null) reportError('Couldn’t save your changes.', error);
    failedSaveId = id;
  } finally {
    savesInFlight--;
    renderSaveStatus();
  }
}

const editedThisYearFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
let editedLabelTimer = 0;

/** Editor header: "Saving…", "Couldn’t save", or when the open note was last edited. */
function renderSaveStatus() {
  clearTimeout(editedLabelTimer);
  const note = state.notes.find((n) => n.id === state.activeId);
  let text = '';
  let mode = 'idle';

  if (note && (pendingSave || savesInFlight > 0)) {
    text = 'Saving…';
    mode = 'saving';
  } else if (note && failedSaveId === note.id) {
    text = 'Couldn’t save';
    mode = 'error';
  } else if (note) {
    const age = Date.now() - note.updatedAt;
    if (age < 60000) {
      text = 'Last edited just now';
      editedLabelTimer = setTimeout(renderSaveStatus, 60000 - age); // then switch to the date
    } else {
      const date = new Date(note.updatedAt);
      const format = date.getFullYear() === new Date().getFullYear() ? editedThisYearFormat : dayYearFormat;
      text = `Last edited on ${format.format(date)}`;
    }
  }

  saveStatus.textContent = text;
  saveStatus.dataset.state = mode;
  saveStatus.title = note ? `Last edited ${fullDateFormat.format(note.updatedAt)}` : '';
}

/* Import and export
   ========================================================================== */

const IMPORT_MAX_BYTES = 5 * 1024 * 1024; // anything bigger is unlikely to be a note

/** Downloads the open note as "<title>.md". */
async function exportCurrentNote() {
  if (state.activeId === null) return;
  await flushSave(); // save pending edits first, so the file name matches the current title
  const note = state.notes.find((n) => n.id === state.activeId);
  const filename = `${toFilename(note?.title || DEFAULT_TITLE)}.md`;
  downloadFile(filename, editor.value, 'text/markdown;charset=utf-8');
}

/** Makes a title safe to use as a file name on Windows, macOS and Linux. */
function toFilename(title) {
  const name = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '-') // characters file systems reject
    .replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/g, '') // no leading dot (hidden file) or trailing dot/space
    .slice(0, 100);
  return name || DEFAULT_TITLE;
}

/** Saves text as a file: a Blob, a temporary blob: URL, and a click on a download link. */
function downloadFile(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000); // revoking right away can cancel the download
}

/** Reads a file as text (UTF-8 unless it starts with a byte-order mark saying otherwise). */
function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/** "meeting-notes.md" → "meeting-notes" */
function titleFromFilename(filename) {
  const title = filename.replace(/\.(md|markdown|txt|text)$/i, '').trim();
  return title.slice(0, TITLE_MAX_LENGTH) || DEFAULT_TITLE;
}

/** Imports text files as new notes titled with their file names, then opens the first. */
async function importFiles(files) {
  const imports = [];
  const skipped = [];
  for (const file of files) {
    try {
      if (file.size > IMPORT_MAX_BYTES) throw new Error('larger than 5 MB');
      const text = await readFileAsText(file);
      if (text.includes('\u0000')) throw new Error('not a text file');
      imports.push({ title: titleFromFilename(file.name), content: text.replace(/\r\n?/g, '\n') });
    } catch (error) {
      skipped.push(`• ${file.name} (${error.message})`);
    }
  }

  if (imports.length > 0) {
    try {
      await flushSave();
      setQuery(''); // an active search could hide the new notes
      // Create them last to first, so the first file ends up at the top of the list.
      let topNote = null;
      for (const fields of imports.reverse()) topNote = await createNote(fields);
      openNote(topNote.id);
    } catch (error) {
      reportError('Couldn’t import the notes.', error);
      return;
    }
  }
  if (skipped.length > 0) {
    window.alert(`These files weren’t imported:\n\n${skipped.join('\n')}`);
  }
}

/* Sidebar drawer (small screens)
   ========================================================================== */

// Must match the small-screen media query in style.css.
const smallScreen = window.matchMedia('(max-width: 640px), (max-width: 960px) and (max-height: 500px)');

/** Opens or closes the sidebar drawer. On larger screens the sidebar is always shown. */
function setSidebarOpen(open) {
  const isOpen = open && smallScreen.matches;
  const wasOpen = sidebar.classList.contains('is-open');
  sidebar.classList.toggle('is-open', isOpen);
  sidebarBackdrop.hidden = !isOpen;
  menuButton.setAttribute('aria-expanded', String(isOpen));
  workspace.inert = isOpen; // keep keyboard focus inside the open drawer

  if (isOpen && !wasOpen) {
    newNoteButton.focus();
  } else if (!isOpen && wasOpen && sidebar.contains(document.activeElement)) {
    menuButton.focus();
  }
}

/* Event handlers
   ========================================================================== */

async function handleNewNote() {
  setSidebarOpen(false);
  try {
    await flushSave();
    setQuery(''); // a new, empty note wouldn't match an active search
    const note = await createNote();
    openNote(note.id, { focusEditor: true });
  } catch (error) {
    reportError('Couldn’t create a new note.', error);
  }
}

function handleNoteListClick(event) {
  const item = event.target.closest('.note-list-item');
  if (!item) return;

  const id = Number(item.dataset.id);
  if (event.target.closest('.note-delete')) {
    confirmAndDelete(id);
  } else {
    setSidebarOpen(false); // on a phone, show the note that was picked
    selectNote(id);
  }
}

/** Typing: the preview follows on the next frame; the save waits for a pause. */
function handleEditorInput() {
  if (state.activeId === null) return;
  schedulePreview();
  scheduleSave();
}

async function selectNote(id) {
  if (id === state.activeId) return;
  await flushSave(); // finish saving the note we're leaving first
  openNote(id);
}

async function confirmAndDelete(id) {
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;

  const title = note.title || DEFAULT_TITLE;
  if (!window.confirm(`Delete “${title}”?\n\nThis can’t be undone.`)) return;

  const position = visibleNotes().indexOf(note);
  const focusWasInList = noteList.contains(document.activeElement);

  // Unsaved edits to this note don't matter any more.
  if (pendingSave?.id === id) {
    pendingSave = null;
    clearTimeout(saveTimer);
  }

  try {
    await deleteNote(id);
    await refreshSidebar();
  } catch (error) {
    reportError('Couldn’t delete the note.', error);
    return;
  }

  // The note that moved into the deleted one's place in the (possibly filtered) list.
  const remaining = visibleNotes();
  const next = remaining[Math.min(position, remaining.length - 1)];

  if (id === state.activeId) {
    if (next) openNote(next.id);
    else showEmptyState();
  }
  if (focusWasInList) {
    const nextButton = next && noteList.querySelector(`[data-id="${next.id}"] .note-item`);
    (nextButton || newNoteButton).focus();
  }
}

function reportError(message, error) {
  console.error(message, error);
  window.alert(`${message}\n\n${error?.message || error}`);
}

/* Start-up
   ========================================================================== */

async function init() {
  newNoteButton.addEventListener('click', handleNewNote);
  noteList.addEventListener('click', handleNoteListClick);
  editor.addEventListener('input', handleEditorInput);
  exportButton.addEventListener('click', () => {
    exportCurrentNote().catch((error) => reportError('Couldn’t export the note.', error));
  });
  importButton.addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', () => {
    const files = [...importInput.files];
    importInput.value = ''; // so picking the same file again still counts as a change
    if (files.length > 0) importFiles(files);
  });
  searchInput.addEventListener('input', () => setQuery(searchInput.value));
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault(); // clear it the same way in every browser
      setQuery('');
    }
  });

  // Small screens: the menu button toggles the sidebar drawer; tapping outside
  // it or pressing Esc (once any search is cleared) closes it.
  menuButton.addEventListener('click', () => setSidebarOpen(!sidebar.classList.contains('is-open')));
  sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) setSidebarOpen(false);
  });
  smallScreen.addEventListener('change', () => setSidebarOpen(false));

  // Save as soon as the tab is hidden or closed instead of waiting out the debounce.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSave();
  });
  window.addEventListener('pagehide', () => flushSave());

  // marked loads async and holds up the page's load event, so by then it has
  // either arrived (re-render properly) or failed (say so).
  window.addEventListener('load', () => {
    if (markdownReady()) {
      renderPreview(editor.value);
    } else {
      previewStatus.hidden = false;
    }
  });

  try {
    await refreshSidebar();
  } catch (error) {
    editor.placeholder = 'Your notes couldn’t be loaded.';
    reportError('Couldn’t open the notes database, so notes can’t be loaded or saved.', error);
    return;
  }

  // Start on the most recently edited note.
  if (state.notes.length > 0) {
    openNote(state.notes[0].id);
  } else {
    showEmptyState();
  }
}

init();
