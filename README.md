# Local-First Notes

A zero-backend, privacy-first Markdown notes app. Your data never leaves your browser.

No account, no server, no build step: three static files (`index.html`, `style.css`, `app.js`) that run entirely in your browser and keep your notes there.

## How to use

### Open it locally

Download or clone this repository, then open `index.html` in your browser. That's all: nothing to install and no server to run.

### Host it on GitHub Pages

1. Push this repository to GitHub.
2. In the repository, open **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch** (not **GitHub Actions**), pick the branch that has `index.html` (usually `main` or `master`) and the **/ (root)** folder, then click **Save**.
4. After a minute or two the app is live at `https://<your-username>.github.io/<repository-name>/`. You can watch the deployment in the **Actions** tab.

### Writing notes

- Click **+ New Note** and start typing Markdown on the left; the preview on the right updates as you type.
- Notes save automatically half a second after you stop typing. The editor header shows **Saving…**, then when the note was last edited.
- A note's title is its first `# Heading`, or its first line if it has no heading.
- Type in the search box to filter notes. Press **Esc** to clear it.
- On a phone, tap the **☰** menu button to show your notes.

## Features

- **Markdown preview:** GitHub-flavored Markdown (headings, lists, task lists, tables, code blocks, links and images), rendered live as you type, even in long notes.
- **Offline support:** notes are stored in your browser, so writing, saving, searching, importing and exporting all work without a connection. For use with no connection at all, open a local copy of `index.html`; the Markdown renderer is cached after your first online visit (see [Dependencies](#dependencies)).
- **Import and export:** import `.md` and `.txt` files as new notes (several at once); export any note as a `.md` file.
- **Search:** instantly filters notes by title and content. It ignores case and accents and matches every word you type.
- **Auto-save:** with a save indicator and a "Last edited" time.
- **Mobile friendly:** on small screens the note list moves into a slide-out menu.

## Your data

- Notes are stored in your browser's IndexedDB. Nothing is uploaded: there's no server, no account and no analytics.
- Storage belongs to one browser on one site. Notes in a copy opened from disk are separate from notes on your GitHub Pages site, and from notes in another browser. Use **Export** and **Import** to move notes between them.
- Clearing your browser's site data deletes your notes, so export the ones you want to keep.
- HTML inside a note is shown as text, never run, so pasting a snippet can't execute code in the app.

## Dependencies

The only dependency is [marked](https://marked.js.org/), the Markdown parser. It's loaded from jsDelivr, pinned to an exact version with an integrity hash, and cached by your browser after the first visit. If it can't load, for example offline on the very first visit, the preview shows plain text and everything else keeps working. To make the app fully self-contained, save `marked.umd.js` next to `index.html` and point the `<script>` tag in `index.html` at it.

## Project structure

| File | What's in it |
| --- | --- |
| `index.html` | The page structure |
| `style.css` | All styles: the dark theme and the responsive layout |
| `app.js` | All logic: storage, Markdown preview, search, import and export |
