# Changelog

## 1.3.0

- HTML slides made by Marp can be shown with their motion, and memos written beside them. The memos are saved with the Markdown file of the same name, so the Markdown preview shows them too.
- Memos on any other HTML page, and on slides without their Markdown file. They are kept in a memo file beside the HTML. Pictures, styles and scripts in the folder of the page are shown; those from the internet are not loaded.
- A Word or Hangul file opened before is laid out again in the background when it changes, so that it opens at once.
- A document that is made again and again no longer pushes the stored layouts of other documents out.

## 1.2.0

- Memos on PDF, Word (`.docx`, `.docm`) and Hangul (`.hwpx`) files are saved in the file as its ordinary comments. Other programs show them, and they go along with the file. Memos kept beside such a file by 1.1.0 move into it when you write the next memo.
- Comments made in other programs are shown in the margin, with the name of their author.
- A memo that cannot go into the file (`.doc`, `.rtf`, `.hwp`, encrypted, signed or locked files) is kept beside it as before, and you are told why.
- The file as it was before the first change is kept in the extension's storage folder.
- Copying memos as a request to an AI agent is for Markdown files only. The request is now a setting, `marginMemo.copyPrompt`; empty it to copy the memos alone.
- New setting `marginMemo.author`: the name on memos in PDF, Word and Hangul files.
- A Word or Hangul file is not laid out again when only its memos have changed.

## 1.1.0

- PDF files open with memos in the margin.
- Word documents (`.docx`, `.doc`, `.docm`, `.rtf`) on Windows: shown as the installed Microsoft Word lays them out, with memos in the margin. Memos stay with their passage when the document is changed or built again.
- Hangul documents (`.hwpx`, `.hwp`) on Windows with Hancom Hwp: the same.
- The memo column can be closed (`Ctrl+Alt+B`) and its edge dragged to resize it, in every kind of preview.
- A table of contents beside the document, in every kind of preview (slides by number and title).
- The list of memos has a button that copies them all as one prompt.
- The time each step of opening a PDF, Word or Hangul file takes is written to the "Margin Memo" output log, on this computer only.
- When a Word or Hangul file has changed, its earlier layout is shown at once while the new one is made.
- PDF, Word and Hangul files: the same one-row toolbar as Markdown, find with previous and next, fitting a whole page, two pages side by side, and each file opens where it was left.
- Text copied from them keeps its paragraphs without line breaks inside; `Ctrl+Shift+C` adds the file name and page.
- Word and Hangul files can be saved as PDF as they are shown.
- Copied memos of a PDF or Word file give the page and heading, and name the Markdown file of the same name if there is one.
- Needs VS Code 1.90 or later.
- The side bar lists `.pdf` files, and `.docx`, `.hwp` and `.hwpx` files on Windows.

## 1.0.0

First public release, based on [Comment](https://github.com/erayalan/comment) 0.1.0 by erayalan. New since then:

- Edits in the preview are saved to the file, paragraph by paragraph, with undo and redo.
- Marp decks open as slides, with memos on slides.
- Changes made outside the preview are marked and can be accepted or declined.
- `Tab` on a selection starts a memo. Selecting text alone no longer opens one.
- Find and replace, a list of memos, and character counts per section.
- A one-row toolbar with menus for paragraph style, insertion and tables.
- Korean and English interface.
- Memo files are hidden and ignored by git only once the first memo is saved, and both can be turned off.
