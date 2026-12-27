# PDF Reader & Annotator for Orca

[简体中文](README.md) · English

Open PDFs from the Orca file tree, annotate them and resume reading where you left off. The reader includes local PDF.js assets for Chinese, Japanese and Korean text.

## Language

In v1.3.1, choose **Follow Orca**, **简体中文** or **English** in the reader toolbar, at the top of **Library & Notes**, or under **界面语言 / Language** in the plugin settings.

**Follow Orca** uses Simplified Chinese for Chinese locales and English for other locales. If Orca supplies no locale, the reader defaults to Simplified Chinese. A manual choice applies across open readers and the library and persists between sessions. You can switch while writing a note without losing the draft or your place in the PDF.

Markdown exports and synced excerpts use the selected language for generated headings, source labels and page numbers. PDF text, file names, custom bookmark names and your notes stay in their original language. Commands and plugin settings display labels in both languages.

## Getting started

Enable **PDF Reader & Annotator** in Orca's plugin settings and open a PDF. The library shows recent documents, reading progress, annotations and linked Markdown files. Click **Resume** to return to your last position.

| Action | Shortcut |
| --- | --- |
| Toggle the sidebar with the outline, thumbnails, notes, bookmarks and results | `B` |
| Find text, then move between matches | `Cmd/Ctrl + F`, then `Enter` or `Shift + Enter` |
| Go back or forward after a jump | `Alt + ←` or `Alt + →` |
| Enter or leave focus mode | `I` or `Esc` |
| Toggle a bookmark | `M` |
| Select, highlight, underline or strike through text | `V`, `H`, `U`, `S` |
| Add a sticky note, mark an area or draw freehand | `N`, `R`, `P` |
| Undo or redo an annotation change | `Cmd/Ctrl + Z` or `Cmd/Ctrl + Shift + Z` |

Text search handles Chinese line breaks and hyphenated English words across lines. Scanned pages need a text layer for search. You can still mark areas or draw on them.

## Notes and backups

- **Link a Markdown file.** Select text, click **Link MD**, choose a workspace file or enter a new path, then pick a heading or the end of the file. Enable sync to update the same excerpt on subsequent saves. If a linked excerpt has been edited by hand, review it in the Markdown file before syncing again.
- **Save annotations.** Progress, annotations and bookmarks save automatically in plugin storage. To include annotations in the PDF, choose **Export / Embed** and save a copy, or embed them in the current tab and press `Cmd/Ctrl + S` to save the file.
- **Keep a JSON backup.** Export the backup from **Export / Embed** to retain bookmarks and link information alongside annotations. Import previews show conflicts before merging. You can undo a merge.
- **Recover your work.** The reader restores missing annotations embedded by this plugin unless you explicitly deleted them locally. If two windows edit the same annotation concurrently, check both copies in the sidebar before embedding.

## Local development

Run these commands from the plugin directory.

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
npx -p typescript tsc -p .
orca plugin dev watch .
```

For browser tests, use Node.js 22.13 or later with Playwright and Chromium. Run `node tests/reader.e2e.mjs`. Set `PLAYWRIGHT_MODULE` and `CHROMIUM_BIN` if using local installations outside the default paths. The test generates its own PDF and simulates the Orca frame API.
