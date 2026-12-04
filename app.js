/*
 * Markdown Notes — application logic
 *
 * Notes are stored in IndexedDB (database "notesDB", object store "notes"),
 * so they stay in this browser. No libraries, no build step.
 *
 * A note is { id, title, content, createdAt, updatedAt }:
 *   id         Date.now() when created (bumped if two notes share a millisecond)
 *   title      the note's first line, minus Markdown syntax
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
const SAVE_DELAY_MS = 400; // pause after the last keystroke before saving

/* Elements and state
   ========================================================================== */

const newNoteButton = document.getElementById('new-note-btn');
const noteList = document.getElementById('note-list');
const noteListEmpty = document.getElementById('note-list-empty');
const noteItemTemplate = document.getElementById('note-item-template');
const editor = document.getElementById('editor');
const preview = document.getElementById('preview');

const state = {
  notes: [],      // every note, newest first, as last read from the database
  activeId: null, // id of the note open in the editor; null when there are none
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

/** Creates an empty note, saves it, and refreshes the sidebar. Resolves with the note. */
async function createNote() {
  const now = Date.now();
  const note = {
    id: generateId(),
    title: DEFAULT_TITLE,
    content: '',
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
   ========================================================================== */

const TITLE_MAX_LENGTH = 100;
const EXCERPT_MAX_LENGTH = 160;
const SUMMARY_SCAN_LENGTH = 2000; // titles and excerpts only need the start of a note

/** Strips the most common Markdown syntax so text reads cleanly in the sidebar. */
function toPlainText(markdown) {
  return markdown
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')                   // code fence lines
    .replace(/^[ \t]*([-*_=])(?:[ \t]*\1){2,}[ \t]*$/gm, '')  // rules and setext underlines
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')             // links and images → their text
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, '') // heading, quote, list markers
    .replace(/[*~`]+/g, '');                                    // emphasis, strikethrough, code
}

/** The non-empty lines at the start of a note, as plain text. */
function summaryLines(content) {
  return toPlainText(content.slice(0, SUMMARY_SCAN_LENGTH))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** A note's title: its first line without Markdown syntax, or the default title. */
function deriveTitle(content) {
  const [firstLine = ''] = summaryLines(content);
  return firstLine.slice(0, TITLE_MAX_LENGTH) || DEFAULT_TITLE;
}

/** The text after the title line, flattened to one line. */
function excerptOf(content) {
  return summaryLines(content).slice(1).join(' ').slice(0, EXCERPT_MAX_LENGTH);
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

/* Rendering
   ========================================================================== */

let refreshQueue = Promise.resolve();

/** Re-reads every note and redraws the sidebar. Calls run one at a time, in order. */
function refreshSidebar() {
  refreshQueue = refreshQueue
    .catch(() => {}) // one failed refresh shouldn't block the next
    .then(async () => {
      state.notes = await getNotes();
      for (const note of state.notes) lastId = Math.max(lastId, note.id);
      renderNoteList();
    });
  return refreshQueue;
}

/** Redraws the sidebar list from state.notes. */
function renderNoteList() {
  // The buttons get replaced, so remember which one had focus and restore it.
  const focused = noteList.contains(document.activeElement) ? document.activeElement : null;
  const focusedId = focused?.closest('.note-list-item')?.dataset.id;
  const focusedPart = focused?.classList.contains('note-delete') ? '.note-delete' : '.note-item';

  const items = document.createDocumentFragment();
  for (const note of state.notes) items.append(renderNoteListItem(note));
  noteList.replaceChildren(items);
  noteListEmpty.hidden = state.notes.length > 0;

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
  item.querySelector('.note-item-excerpt').textContent = excerptOf(note.content) || 'No additional text';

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

/**
 * Shows a note in the preview pane. Markdown isn't rendered yet, so this
 * displays the raw text; real rendering replaces this function later.
 */
function renderPreview(markdown) {
  if (!markdown.trim()) {
    preview.replaceChildren(); // an empty preview shows a CSS placeholder
    return;
  }
  const text = document.createElement('p');
  text.className = 'preview-plain';
  text.textContent = markdown;
  preview.replaceChildren(text);
}

/** Loads a note into the editor and preview. */
function openNote(id, { focusEditor = false } = {}) {
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;

  state.activeId = id;
  editor.disabled = false;
  editor.placeholder = 'Start writing in Markdown…';
  editor.value = note.content;
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
  preview.scrollTop = 0;
  renderPreview(note.content);
  markActiveItem();

  if (focusEditor) editor.focus();
}

/** No notes: clear the editor and disable it until one is created. */
function showEmptyState() {
  state.activeId = null;
  editor.value = '';
  editor.disabled = true;
  editor.placeholder = 'Click “+ New Note” to start writing.';
  renderPreview('');
  markActiveItem();
}

/* Auto-save
   ========================================================================== */

let pendingSave = null;            // { id, content } waiting out the debounce
let saveTimer = 0;
let saveQueue = Promise.resolve(); // saves run one at a time, in order
let saveFailed = false;            // report a run of failures only once

function scheduleSave() {
  pendingSave = { id: state.activeId, content: editor.value };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, SAVE_DELAY_MS);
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
  try {
    await updateNote(id, deriveTitle(content), content);
  } catch (error) {
    if (!saveFailed) reportError('Couldn’t save your changes.', error);
    saveFailed = true;
    return;
  }
  saveFailed = false;

  try {
    await refreshSidebar();
  } catch (error) {
    console.error('Couldn’t refresh the note list.', error);
  }
}

/* Event handlers
   ========================================================================== */

async function handleNewNote() {
  try {
    await flushSave();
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
    selectNote(id);
  }
}

function handleEditorInput() {
  if (state.activeId === null) return;
  renderPreview(editor.value);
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

  const position = state.notes.indexOf(note);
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

  // The note that moved into the deleted one's place.
  const next = state.notes[Math.min(position, state.notes.length - 1)];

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

  // Save as soon as the tab is hidden or closed instead of waiting out the debounce.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSave();
  });
  window.addEventListener('pagehide', () => flushSave());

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
