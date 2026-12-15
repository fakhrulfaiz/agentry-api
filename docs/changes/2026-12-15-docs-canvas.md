# Docs canvas (2026-12-15)

A doc is an app of kind `doc`: the same store as slides and pages (log lines, `app_edits`, listing, `read_app`, publish).

- `show_app` accepts `kind: doc` (also in `openapi` and `app_edits`, migration `0033`). `html` is a body fragment only (headings, paragraphs, lists, tables, links); the web editor drops anything else.
- `edit_app { app_id, find, replace, replace_all? }` (same tool group as `show_app`) replaces exact text in the app's current HTML (the log merged with hand edits), any kind. Result `{ app_id, title, kind, html }` with the whole new HTML; the listing counts it as a new version like a `show_app`. Errors (the model reads them): unknown app, `find` not found, `find` found more than once without `replace_all`, result empty or over 256 KB. Same guard as `show_app`: refused with "Call read_app first" while a hand edit is unread.
- `POST /v1/agents/sessions/{id}/apps` `{ title, kind, html? }` makes an app by hand: `{ app_id: "app_<12 hex>", title, kind, updated_at }` (epoch seconds, the `base_updated_at` for the first `PUT`). Stored as the first `app_edits` row, so there is no log line and no model turn; it lists with `edited: true`, `versions: 1`, after the logged apps. 400 for an empty or over-long title (120) or an unknown kind, 404 for an unknown session or another owner's, 413 `app_too_large`.
- `PUT .../apps/{app_id}`, publish, `read_app` and the `show_app` guard also work for an app made by hand (a later `show_app` on its id keeps its kind).
