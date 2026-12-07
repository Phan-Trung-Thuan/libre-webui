# Document Preview and Comment-to-Edit Review (`PF01` & `PF02`)

Libre WebUI supports side-by-side document preview (`PF01`) and anchored AI-assisted Comment-to-Edit workflows (`PF02`) inside the right-hand Document Review panel while keeping Chat open on the left.

## Entry Points and Access Control

Files can be opened into the Document Review panel from:

- **Chat**: attached documents, generated document drafts, and promoted chat artifacts
- **Work**: workspace files opened in `WorkspacePane`
- **Knowledge / Storage**: uploaded documents and shared knowledge collections (`SettingsDocumentsTab`)

Every read, comment, `@AI` edit, revision download, revision restore, lock, and resolve operation enforces IAM-01 resource ownership, collection/document sharing grants, and lock state:

- Read-only grants render in **View only** mode (`403` on AI edits, resolve/reopen, lock, or restore)
- Unshared documents return `404`

Saved Chat turns that request a specification, report, or a supported file can open Document Review as soon as generation starts. The model streams the draft into the panel. On completion, Chat keeps a brief message with the downloadable file attached, and Document Review opens the saved file for comments and revisions. The action follows the existing Chat tools access and assistant profile settings. Supported outputs include DOCX, PDF, XLSX, CSV, TSV, Markdown, HTML, plain text, LaTeX source, and recognized code extensions when named in the request. Images with supported upload types are reviewable in the same panel. Legacy binary `.doc` and `.xls` files require conversion to `.docx` and `.xlsx` before review.

Storage cleanup retains the data for saved revisions. If a revision's data is missing, preview and download can use the saved source only when it matches the revision's checksum and size. A missing revision without an exact copy is reported as unavailable.

Generic requests to export prior content use Word `.docx` by default. Requests for a specific supported format use that format. Chat hides the system prompt in the transcript and keeps applying configured prompts during generation. Untitled saved chats take a short title from the first user message while any configured model-generated title is pending. Recognized provider marks are bundled locally from [Simple Icons](https://github.com/simple-icons/simple-icons).

Click in a Word paragraph to position the caret and type. Enter adds a line break. Libre WebUI saves changes to all edited paragraphs in one revision three seconds after the last keystroke. Select text to attach a comment to it. Click an Excel cell to position the caret and edit its value directly. Libre WebUI saves changed cells, including edits across worksheets, three seconds after the last input. Right-click a cell or select a row or column header to insert or delete at that position. Cell operations shift the contents of that row horizontally. Structural operations are available on simple worksheets without formulas, dependent layout features, or open comments. Changes create a revision through `POST /api/document-review/files/:fileId/revisions` using `officeEdit`. Editing requires write access to the latest saved revision and runs locally. Word table cells remain available for preview and comments.

- Files locked by another collaborator return `423` for mutations

## Format Support Matrix

| Format                     | Preview (`PF01`)                                                                                      | Anchored Commenting (`PF02`)                                     | Surgical Revision Editing (`PF02`)                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **DOCX**                   | Outline, headings, paragraphs, tables, embedded objects, zoom                                         | Paragraph, heading, table, text quote, and object anchors        | Native surgical OOXML `word/document.xml` patch + line diff                   |
| **XLSX**                   | Sheet switcher, cell grid, range selection, live formula bar                                          | Worksheet cell and `A1:B4` range anchors with formula snapshots  | Native surgical OOXML worksheet value & `<f>` formula update + cell diff      |
| **PPTX**                   | Slide thumbnail rail, navigation, shape blocks                                                        | Slide & shape (`pptx_shape`) anchors                             | Native surgical OOXML `slideN.xml` shape text update + line diff              |
| **PDF (text layer)**       | Local PDF.js worker (`pdfjs-dist` v6), continuous scroll, editable page number, selectable text, zoom | Text span (`pdf_text`) & normalized rectangle (`pdf_region`)     | In-thread answers and a Word conversion prompt for content edit requests      |
| **PDF (scanned / raster)** | Local PDF.js canvas + explicit `Scanned PDF (annotation only)` indicator                              | Normalized rectangle (`pdf_region`) annotations                  | Non-destructive annotations and a Word conversion prompt for content edits    |
| **PNG / JPEG / WebP**      | Pan & zoom viewport + W3C/Annotorious SVG overlay                                                     | Rectangle (`FragmentSelector`) & polygon (`SvgSelector`) regions | Explicit `Annotate only` vs `Edit image pixels` toggle with before/after diff |
| **Markdown**               | Rendered GFM view + selectable source lines                                                           | Line range / quote (`markdown_range`) anchors                    | Source patch + line diff                                                      |
| **HTML**                   | Strict `<iframe sandbox="" />` isolation (`scripts` & `allow-same-origin` disabled) + source lines    | Line range / quote (`html_range`) anchors                        | Source patch + line diff                                                      |

## Integration Evaluation Decisions

- **Office (`ONLYOFFICE` evaluated and rejected for bundled core)**: ONLYOFFICE Community Edition is licensed under **AGPLv3** (network copyleft incompatible with Libre WebUI's Apache-2.0 distribution), and programmatic Automation / `Connector` APIs require a commercial ONLYOFFICE Docs Developer Edition license. Libre WebUI therefore implements built-in native OOXML parsing and surgical XML patching over Node 22 ZIP archives with zero copyleft or commercial runtime dependency.
- **PDF (`PDF.js` / `pdfjs-dist` v6, Apache-2.0)**: Bundled locally via `pdfjs-dist` with local module worker resolution (no external CDN dependencies). Scroll between pages or type a page number and press Enter. Text uses the viewer's native selection and a drawn region uses a light blue highlight.
- **Image Regions (`Annotorious` W3C Model, BSD-3-Clause)**: Adopts W3C Web Annotation selectors (`FragmentSelector` with `xywh=percent:...` and `SvgSelector` with `<svg viewBox="0 0 1000 1000"><polygon .../></svg>`) directly on an interactive React 19 SVG + Pointer Events overlay, avoiding React 18 peer-dependency conflicts.

## Review Lifecycle, Concurrency, and Data Policy

For a PDF content edit, Libre WebUI asks whether to create an edited Word copy.
The requesting reviewer can confirm in the same thread with “yes” or “có”.
The thread links to the new DOCX and the PDF stays on its current revision.
The Word copy reconstructs text, applies the requested change on the selected
page, and carries the other pages' extracted text in order. It requires
selectable text on every page and does not preserve the original visual layout.
Provider consent still applies to the selected page and recent thread context.

AI uses recent messages from the same review thread to interpret short
follow-ups and references to an earlier edit request.

1. **Lifecycle**: `open` -> `ai_processing` -> `pending_review` -> `resolved`. Resolved threads are hidden by default (`?includeResolved=false`) and can be viewed and reopened by authorized collaborators.
2. **Concurrent Edits & Re-anchoring**: Every thread records `file_id`, immutable creation `revision_id`, `current_revision_id`, and structured anchor coordinates. When a collaborator modifies the document while another AI edit or restore runs, deterministic `tryReanchor` re-attaches only when unambiguously safe; ambiguous or overlapping edits preserve the newest revision untouched, flag `anchorStatus: 'conflict'`, return `409 Conflict`, and prompt the reviewer to re-select a region (`PATCH /api/document-review/threads/:threadId/reanchor`).
3. **Revision History & Restore**: All revisions are stored encrypted via `BlobStore` and downloadable raw (`GET /api/document-review/files/:fileId/revisions/:revisionId/raw`). Restoring an earlier revision appends a new non-destructive `restore` revision (`POST /api/document-review/files/:fileId/revisions/:revisionId/restore`).
4. **Provider Data Policy**: Before sending selected file excerpts to AI, `assertProviderDataPolicy` verifies `DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS`. When set to `false`, remote cloud providers are rejected (`403`); when unset, remote plugins require explicit per-request consent in addition to opt-in provider routing.

## API Endpoints

Mounted at `/api/document-review` (authenticated):

- `GET /api/document-review/files/:fileId/preview`
- `GET /api/document-review/files/:fileId/revisions`
- `POST /api/document-review/files/:fileId/revisions`
- `GET /api/document-review/files/:fileId/revisions/:revisionId/raw`
- `POST /api/document-review/files/:fileId/revisions/:revisionId/restore`
- `PUT /api/document-review/files/:fileId/lock`
- `DELETE /api/document-review/files/:fileId/lock`
- `GET /api/document-review/files/:fileId/threads`
- `POST /api/document-review/files/:fileId/threads`
- `POST /api/document-review/threads/:threadId/replies`
- `POST /api/document-review/threads/:threadId/resolve`
- `POST /api/document-review/threads/:threadId/reopen`
- `PATCH /api/document-review/threads/:threadId/reanchor`
