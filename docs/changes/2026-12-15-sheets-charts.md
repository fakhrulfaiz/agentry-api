# Sheet charts (2026-12-15)

A sheet of the JSON workbook (see `2026-12-15-sheets-canvas.md`) takes an optional `charts` list: `{"type":"bar","title":"Spending","range":"A1:C6"}`. The range's first row is the series names and its first column the labels; every other column is a series (pie uses the first). The web draws them from the computed cell values; the API only stores and validates them. Validation (`src/sheet-workbook.ts`), first problem wins:
- `charts` is a list of at most 6; each chart has only `type`, `title`, `range`;
- `type` is `bar`, `line`, `area` or `pie`; `title` is 1-80 characters;
- `range` is two A1 cells joined by `:` (columns A-AZ, rows 1-2000), top-left first, covering at least 2 rows and 2 columns.

`edit_cells { app_id, sheet?, cells?, charts? }`: `charts` is the sheet's whole new chart list (`[]` clears); `cells` is optional when `charts` is given and the other way round; one is required (`cells or charts is required: ...`). Errors from `charts` read `Sheet "<name>": charts[<i>]: ...` (or `sheets[<n>]: charts[<i>]: ...` in a whole workbook). The result is the whole new JSON, counted as a version like any `edit_cells`. Excel export of charts is not part of this.
