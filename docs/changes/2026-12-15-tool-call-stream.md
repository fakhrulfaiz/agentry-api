# `show_app` kinds and live arguments (2026-12-15)

Part of the live canvas (`agentry-web/docs/superpowers/specs/2026-12-15-live-canvas-design.md`): websites and slides appear beside the chat while the model writes them.

## `show_app`

- New `kind`: `app` (default), `slides`, `page`. Schema order is `title`, `kind`, `app_id`, `html`, so the small fields arrive first.
- `slides` html holds only `<style>` and `<section class="slide">` elements laid out at 1920x1080; the web frame scales and navigates them.
- The result is `{ app_id, title, kind }`. Bot room `app` lines store `kind` too; older lines have none (read them as `app`).

## Stream event

```ts
{ type: 'agent.session.tool_call.delta'; event_id: string; session_id: string; call_id: string; name: 'show_app'; offset: number; delta: string }
```

- `delta` is a piece of the raw JSON argument text; `offset` is the string length already sent for this `call_id`.
- Source: DSH `agent/assistant-stream` (`src/history/tool-stream.ts`), batched about every 100 ms; what is pending is sent when the model attempt ends.
- Live only: no SSE `id`, never replayed. A client that sees `offset` differ from what it holds (it joined mid-call) waits for the finished item.

## Limits

- Only `show_app` is streamed.
- Needs native tool calling (the Agentry preset's default). A deployment that switches DSH to the programmatic executor (`dsh-tool-executor-ptc`) has the model call `run_code` instead, so there is no live preview.
