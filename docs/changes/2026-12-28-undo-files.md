# Undo for files

2026-12-28. One call puts the files an answer changed back as they were before it, and another brings them again.

## Recording

`src/history/changes-recorder.ts` records a chat's folder at the start and end of each turn in a shadow git repository
(never the folder's own `.git`). Two places:

- `sandbox-changes.ts`: inside the sandbox, `/tmp/agentry-changes/<session>.git`. Records live in memory.
- `host-shadow.ts`: on the API's machine, `<DSH home>/agentry/undo/<session>.git` with `<session>.json` beside it, so
  records survive a restart. Git is run with a list of arguments, an environment of its own and no settings of the
  machine or the folder.

Bytes are kept as they are (`* -text -filter -ident -working-tree-encoding`). Each model request and tool call of a turn
waits for the start recording, at most 10 s for a folder's first one and 3 s after that; a turn whose recording comes
later has no Undo.

## Wire

- `GET …/turns/{turn_id}/changes`: `undo` is `ready`, `undone` or `null`.
- `POST …/turns/{turn_id}/changes/undo` and `…/redo`, body `{ "force": boolean }`: the new state. 409 `turn_running`,
  `files_changed` (with `error.files`) or `restore_blocked`; 404 when the copies are gone.

The person's next message carries one flagged block (`agentryHeard`) that names up to 10 files; the item list hides it.

## Limits

- Not copied: a home or root folder, a folder with keys or Agentry's data in it, more than 20,000 files or 500 MB (the
  first recording counts everything, later ones what is new or changed). DSH's recorder then shows the card as before.
- All copies on this machine together stay under 5 GB: the longest unused chats' copies go first.
- Not put back: what `.gitignore` leaves out, `node_modules`, `__pycache__`, `.venv`, repositories inside the folder, and
  on Windows links.
- No Undo for a turn during which another chat worked in the same folder: whose change is whose is not known.
- What a person or another program changes in the folder while an answer runs counts as the answer's.
- A restored file is written anew: permissions beyond "it runs" are given back to files that were changed, not to ones
  that were deleted; owners, hard links and extended attributes are not.
