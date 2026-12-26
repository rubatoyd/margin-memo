# Margin Memo

Write memos in the margin of Markdown documents, [Marp](https://marp.app) slides, HTML pages, PDF, Word and Hangul files, edit Markdown text right in the preview, and accept or decline each change an AI agent makes to your files.

[한국어 설명](#한국어)

![Two memos in the margin beside the passages they refer to](docs/images/memos.png)

## What it does

- **Memos in the margin.** Select text, press `Tab`, and type. The memo stays beside the passage, even after the text around it changes. A Markdown file is not touched: its memos live in a hidden file next to it.
- **Editing in the preview.** Click and type. Headings, lists, tables, links and pictures are in the toolbar. Only the paragraphs you change are written to the file, about a second after you stop typing.
- **Marp slides as slides.** A file with `marp: true` opens as finished slides, with your own theme. Memos work on slides too. Switch to **Text** to edit.
- **HTML slides and pages.** Slides that Marp made as HTML are shown with their motion, with memos beside them. The memos are kept with the Markdown file of the same name. Any other HTML page takes memos too, kept in a hidden file beside it. The HTML itself is not changed.
- **Review of outside changes.** When an AI agent, or any other program, changes an open file, the changed words are marked. Accept or decline them one at a time, all at once, or across all files.
- **PDF files.** Select text in a PDF and write a memo beside it. It is saved in the PDF as an ordinary highlight with a comment, so other PDF programs show it and it goes along when you send the file. Comments made on text in other programs show in the margin too.
- **Word documents (Windows).** A `.docx` file is shown exactly as the installed Microsoft Word lays it out, with memos in the margin. They are saved in the document as Word comments, and comments already there are shown.
- **Hangul documents (Windows).** `.hwpx` and `.hwp` files are shown as the installed Hancom Hwp lays them out. Memos in `.hwpx` files are saved as Hangul memos.
- **Reading.** A table of contents in every preview. PDF, Word and Hangul files show a whole page or two pages at a time and open where you left them. Copied text keeps its paragraphs; `Ctrl+Shift+C` adds the file name and page. Word and Hangul files can be saved as PDF.
- **Markdown memos for your AI agent.** Copy the memos of one Markdown file or of all of them, with the line number and heading for each. A request to edit the documents is put before them; you can read, change or empty it in the setting `marginMemo.copyPrompt`.

![Words changed outside the preview, each with Accept and Decline](docs/images/review.png)

![A Marp deck shown as slides, with a memo](docs/images/slides.png)

## Start

1. Right-click a `.md` file and choose **Open Preview to the Side**, or pick a file in the Margin Memo side bar.
2. Select some text. Press `Tab` to write a memo, or just type to replace the text.
3. When you are done, press **Copy all** in the list of memos (or **Copy All Memos** in the side bar for every file) and paste the result into your agent.

To open every Markdown file this way, add this to your settings:

```json
"workbench.editorAssociations": { "*.md": "marginMemo.preview" }
```

For the other kinds, add `"*.docx": "marginMemo.word"` `"*.pdf": "marginMemo.pdf"` `"*.hwpx": "marginMemo.hwp"` and `"*.html": "marginMemo.html"`.

## Keys

| Key | What it does |
| --- | --- |
| `Tab` or `Ctrl+Alt+M` with text selected | Write a memo |
| `Ctrl+Alt+B` | Show or hide the memo column |
| `Ctrl+S` | Save now |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo, including a declined change |
| `Ctrl+F` / `Ctrl+H` | Find / replace |
| `Ctrl+click` on a paragraph | Open that line in the source file |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `marginMemo.autoSave` | on | Save preview edits shortly after you stop typing |
| `marginMemo.autoSaveDelay` | 1000 | Wait before saving, in milliseconds |
| `marginMemo.reviewExternalChanges` | on | Mark changes made outside the preview |
| `marginMemo.hideDataFiles` | on | Hide memo files in the Explorer |
| `marginMemo.addToGitignore` | on | Add memo files to `.gitignore` in a git repository |
| `marginMemo.copyPrompt` | a request to edit | The text put before copied Markdown memos. Empty: the memos alone |
| `marginMemo.author` | your user name on this computer | The name on memos in PDF, Word and Hangul files. People you send the file to see it |

Slides use the themes listed in `markdown.marp.themes` (the setting of the Marp extension) or a file `themes/<name>.css` in a folder above the deck.

## Files it writes

- `.<name>.md.comments.json` beside each Markdown document: its memos. If you rename or move the document, rename or move this file as well.
- `.<name>.html.comments.json` beside an HTML page that has no Markdown file: its memos.
- PDF, `.docx`, `.docm` and `.hwpx` files themselves: a memo you write, change or delete is saved in the file at once. The file as it was before the first change is kept in the extension's storage folder, the 20 latest copies.
- Where a memo cannot go into the file (`.doc`, `.rtf`, `.hwp`, encrypted or signed files, or a file open in another program), it is kept in a `.<name>.comments.json` file beside it, and you are told so. Such memos are not seen in other programs.
- `CommentRevisions/` in the workspace: a copy of each prompt you copied.
- When the first memo is saved, these are hidden in the Explorer and, in a git repository, added to `.gitignore`. Turn this off with the two settings above.

Margin Memo sends nothing anywhere. A slide theme that refers to web fonts or pictures loads them from the web.

## Limits

- Footnote lists, inline footnotes and raw HTML cannot be edited in the preview. Use **Source** to open the file.
- Slides are read-only in the slide view, and so are HTML pages. Pictures, styles and scripts in the folder of an HTML page are shown; those from the internet are not loaded.
- Word documents need Windows and Microsoft Word, Hangul documents Windows and Hancom Hwp, and their text is read-only here. The first opening takes about ten seconds; after that a document opens at once, and when it has changed its earlier layout is shown while the new one is made. The documents you opened last are laid out again in the background when they change. The laid-out copies are kept in the extension's storage folder, 60 at most and three for each document. Changes to a Word document are not marked for review.
- A scanned PDF without text can be read, but memos need text to select.
- Works on files on disk, in a trusted workspace.

## Questions and bugs

Please open an [issue](https://github.com/rubatoyd/margin-memo/issues), in English or Korean.

## Credits

Based on [Comment](https://github.com/erayalan/comment) by erayalan (MIT). Memos made with it open in Margin Memo. Slides are drawn with [Marp Core](https://github.com/marp-team/marp-core). See `ThirdPartyNotices.txt` for all included software. Margin Memo is not affiliated with Marp.

---

# 한국어

마크다운 문서와 [Marp](https://marp.app) 슬라이드의 여백에 메모를 달고, 미리보기에서 바로 고치고, AI 에이전트가 고친 곳을 하나씩 수락하거나 거절하는 확장입니다. VS Code를 한국어로 쓰면 화면도 한국어로 나옵니다.

## 기능

- **여백 메모**: 글을 선택하고 `Tab`을 누른 뒤 입력합니다. 주변 글이 바뀌어도 메모는 그 구절 옆에 남습니다. 마크다운 문서의 메모는 문서가 아니라 옆의 숨김 파일에 저장됩니다.
- **미리보기에서 고치기**: 눌러서 바로 입력합니다. 제목, 목록, 표, 링크, 그림은 도구 모음에 있습니다. 입력이 멈추고 1초쯤 뒤에 고친 문단만 파일에 저장됩니다.
- **Marp 슬라이드**: `marp: true`가 있는 파일은 테마가 적용된 슬라이드로 열립니다. 슬라이드에도 메모를 달 수 있습니다. 고칠 때는 **글**로 바꿉니다.
- **HTML 슬라이드와 웹페이지**: Marp로 만든 HTML 슬라이드를 움직임과 함께 보며 메모를 답니다. 메모는 같은 이름의 마크다운 파일에 딸린 메모로 저장됩니다. 그 밖의 HTML 파일에도 메모를 달 수 있으며, 옆의 숨김 파일에 저장됩니다. HTML 파일은 고치지 않습니다.
- **바깥에서 고친 곳 검토**: AI 에이전트나 다른 프로그램이 열린 파일을 고치면 바뀐 낱말을 표시합니다. 하나씩, 한꺼번에, 또는 모든 파일에서 수락하거나 거절합니다.
- **PDF**: PDF의 글을 선택해 옆에 메모를 답니다. 메모는 PDF 안에 일반적인 형광펜 메모로 저장되어 다른 PDF 프로그램에서도 보이고, 파일을 보내면 함께 갑니다. 다른 프로그램에서 글에 단 메모도 여백에 나타납니다.
- **Word 문서(Windows)**: `.docx` 파일을 이 PC에 설치된 Microsoft Word가 조판한 모양 그대로 보여 주고, 여백에 메모를 답니다. 메모는 문서 안에 Word 메모로 저장되며, 이미 있던 Word 메모도 보입니다.
- **한글 문서(Windows)**: `.hwpx`와 `.hwp` 파일을 이 PC의 한글이 조판한 모양 그대로 보여 주고 메모를 답니다. `.hwpx` 파일의 메모는 한글 메모로 저장됩니다.
- **메모 창 여닫기**: 도구 모음의 단추나 `Ctrl+Alt+B`로 메모 창을 닫고 문서를 넓게 봅니다.
- **읽기**: 모든 미리보기에 목차가 있습니다. PDF, Word, 한글 문서는 쪽 맞춤과 두 쪽 보기가 있고 보던 자리에서 열립니다. 글을 복사하면 줄이 끊기지 않고 문단으로 복사되며, `Ctrl+Shift+C`는 파일 이름과 쪽 번호를 붙입니다. Word와 한글 문서는 PDF로 저장할 수 있습니다.
- **마크다운 메모를 AI 에이전트에 전달**: 마크다운 파일 하나나 전체의 메모를 줄 번호, 제목과 함께 복사합니다. 맨 앞에 문서를 고쳐 달라는 요청문이 붙습니다. 요청문은 설정 `marginMemo.copyPrompt`에서 보고 고칠 수 있으며, 비우면 메모만 복사합니다.

## 시작하기

1. `.md` 파일을 마우스 오른쪽 단추로 누르고 **옆에 미리보기 열기**를 고르거나, Margin Memo 사이드바에서 파일을 고릅니다.
2. 글을 선택합니다. `Tab`을 누르면 메모를 쓰고, 그냥 입력하면 글이 바뀝니다.
3. 다 달았으면 메모 목록의 **모두 복사**(여러 파일이면 사이드바의 **메모 모두 복사**)를 누르고 AI 에이전트에 붙여 넣습니다.

마크다운 파일을 늘 이 화면으로 열려면 설정에 다음을 넣습니다.

```json
"workbench.editorAssociations": { "*.md": "marginMemo.preview" }
```

Word 문서는 `"*.docx": "marginMemo.word"`, PDF는 `"*.pdf": "marginMemo.pdf"`, 한글은 `"*.hwpx": "marginMemo.hwp"`, HTML은 `"*.html": "marginMemo.html"`을 넣습니다.

## 알아 둘 점

- 문서의 이름을 바꾸거나 옮기면 옆의 `.이름.md.comments.json`도 함께 바꾸거나 옮겨야 메모가 따라갑니다.
- PDF, `.docx`, `.docm`, `.hwpx` 파일에 메모를 달거나 고치면 그 파일에 바로 저장됩니다. 처음 고치기 전의 파일은 확장의 저장 폴더에 최근 20개까지 남깁니다.
- `.doc`, `.rtf`, `.hwp` 파일, 암호가 걸리거나 서명된 파일, 다른 프로그램에서 열려 있는 파일에는 메모를 넣을 수 없어 옆의 `.이름.comments.json` 파일에 보관하고 알려 줍니다. 이 메모는 다른 프로그램에서 보이지 않습니다.
- PDF, Word, 한글 파일의 메모에는 이 PC의 사용자 이름이 적히며 파일을 받는 사람에게 보입니다. 설정 `marginMemo.author`에서 바꿀 수 있습니다.
- 각주 목록, 본문 속 각주, HTML로 쓴 부분은 미리보기에서 고칠 수 없습니다. **원고** 단추로 파일을 열어 고칩니다.
- Word 문서와 한글 문서를 보려면 Windows와 그 프로그램이 있어야 하며, 고치기도 그 프로그램에서 합니다. 처음 열 때 10초쯤 걸리고, 내용이 그대로면 다음부터 바로 열립니다. 최근에 연 문서가 바뀌면 뒤에서 미리 조판해 둡니다. 바뀐 곳의 수락과 거절은 Word 문서에 적용되지 않습니다.
- HTML 파일은 같은 폴더의 그림, 모양, 스크립트만 보여 주고 인터넷에 있는 것은 불러오지 않습니다.
- 글자 정보가 없는 스캔 PDF는 볼 수만 있고 메모를 달 수 없습니다.
- 첫 메모를 저장할 때 메모 파일을 탐색기에서 숨기고, git 저장소이면 `.gitignore`에 넣습니다. 설정 `marginMemo.hideDataFiles`와 `marginMemo.addToGitignore`로 끌 수 있습니다.
- 확장이 문서 내용을 외부로 보내지 않습니다. 슬라이드 테마가 웹 글꼴이나 웹 그림을 쓰면 그 파일은 인터넷에서 불러옵니다.
- 질문과 오류는 [GitHub 이슈](https://github.com/rubatoyd/margin-memo/issues)에 한국어로 남기셔도 됩니다.
