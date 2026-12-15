# Listing a chat's apps (2026-12-15)

`GET /v1/agents/sessions/{id}/apps` (owner-scoped) answers `{ object: 'list', data }`, one entry per app:

```ts
{ app_id: string; title: string; kind: 'app' | 'slides' | 'page'; updated_at: number; versions: number; html: string }
```

- Read from the session log: successful `show_app` calls (arguments and result). The latest version wins; `versions` counts them. The result's `kind` wins over the call's; logs without one are `app`.
- Cached like deliverables (until the session changes; a running session is always read), with fewer entries kept because they hold HTML.
- Apps shown by subagents are not listed (their calls are in the child logs).
