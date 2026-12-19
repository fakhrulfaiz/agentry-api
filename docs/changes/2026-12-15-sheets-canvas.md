# Sheets canvas (2026-12-15)

A sheet is an app of kind `sheet`: the same store as docs, slides and pages (log lines, `app_edits`, listing, `read_app`, `edit_*`). Its `html` is a **JSON workbook**. Migration `0034-app-edit-sheet.sql` widens the `app_edits.kind` check.

Workbook: `{"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B2":3.5,"B3":"=SUM(B2:B2)"},"colWidths":{"A":160},"frozenRows":1,"bold":["A1:B1"]}]}`. Validation (`src/sheet-workbook.ts`), first problem wins:
- valid JSON object with only the field `sheets`, a list of 1 to 5 sheets; the whole `html` at most 256 KB;
- a sheet has only `name`, `cells`, `colWidths`, `frozenRows`, `bold`; `name` is 1-31 characters without `[ ] : * ? / \`, unique ignoring case; `cells` is required (an object, may be empty);
- a cell key is an A1 ref, columns `A`-`AZ`, rows 1-2000; a value is a text (at most 32767 characters, `=` starts a formula), a finite number or a boolean (no `null`, no objects; empty cells are left out);
- `colWidths`: column letter (A-AZ) to a number above 0, at most 2000; `frozenRows`: whole number 0-2000; `bold`: list of a cell or range (`"A1"`, `"A1:B1"`).

Where it applies: `show_app` with `kind: sheet` (invalid JSON is a tool error the model reads; a replacement of a sheet keeps its kind), `edit_app` results on a sheet, `POST .../apps` (400 `invalid_sheet`; an empty `html` for a sheet becomes `{"sheets":[{"name":"Sheet1","cells":{}}]}`), `PUT .../apps/{app_id}` for a sheet (400 `invalid_sheet`). Publishing a sheet answers 400 `kind_not_publishable`.

`edit_cells { app_id, sheet?, cells }` (tool group of `show_app`): `cells` maps A1 refs to a text, number, boolean or formula; `null` clears. `sheet` is a sheet name (default: the first). Result `{ app_id, title, kind: "sheet", html }` with the whole new JSON, counted as a version in the listing like `edit_app`. Same unread-hand-edit guard ("Call read_app first"). Errors: `app_id is required: the id of a sheet`; `No app "<id>" was shown in this chat`; `App "<id>" is not a sheet (kind <kind>); use edit_app`; `No sheet "<name>" in this app (sheets: A, B)`; `cells is required: an object of cell reference to value, ...`; `"<ref>" is not an A1 cell such as B3 (columns A-AZ, rows 1-2000)`; `Cell <ref>: the value must be a text, a finite number or true/false (leave empty cells out)`; `Cell <ref>: the text is too long (at most 32767 characters)`; `the sheet would be too large (at most 256 KB)`. The model sees formulas, not computed values.

The per-turn note adds `For a sheet, change cells with edit_cells.` when a waiting item is a sheet.
