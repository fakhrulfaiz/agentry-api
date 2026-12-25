# Add-ons

An add-on is a program of its own, with its own address and data, that gives Agentry two things: tools for agents and bots, and steps for workflows. Agentry has no code for any add-on. The add-on says what it has, and the web app draws the page and the forms from that.

People add one on the web app's **Plugins** page, under **Add-ons**, with its address and a key. What an add-on may see is decided by that key, in the add-on.

## Write one

Serve three calls. Each comes with `Authorization: Bearer <key>`. Redirects are not followed.

### `GET /api/addon`

```json
{
  "contract": 1,
  "id": "papers", "name": "Papers", "version": "1.0", "description": "Reads papers",
  "open": "/",
  "servers": [{ "label": "papers", "title": "Read papers", "path": "/mcp" }],
  "nodes": [{
    "name": "extract", "title": "Extract", "description": "Reads a PDF", "icon": "document",
    "fields": [
      { "name": "app", "label": "App", "type": "choice", "required": true, "choices": [{ "value": "invoice", "label": "Invoice" }] },
      { "name": "file", "label": "File", "type": "file", "required": true }
    ],
    "outputs": [{ "name": "data.total", "type": "number" }],
    "ways": [{ "name": "ready", "title": "Ready" }, { "name": "needs_review", "title": "Needs review" }]
  }]
}
```

- List only what the key may use. It is asked again whenever somebody opens the page or the workflow editor, so choices are never old.
- `servers` are MCP servers over HTTP at the add-on; the same key is sent to them.
- Field types: `text`, `long_text`, `number`, `yes_no`, `choice`, `file`. Also `default`, `placeholder` and `help`. A field with another type is left out.
- `ways` makes the step branch. A step without them has one way out.
- `icon`: `document`, `search`, `sum`, `robot`, `database`; anything else gets a plain one.
- Names are lower case letters, digits, `_` and `-`, starting with a letter. Names of fields may have capital letters too.

### `POST /api/addon/nodes/{name}`

`{ "fields": { ... }, "request_id": "..." }`. A file is `{ "name", "media_type", "data" }` with base64. Answer within a minute with one of:

- `{ "status": "done", "output": ..., "way": "ready" }`; `way` only when the step has ways
- `{ "status": "working", "job": "..." }`
- `{ "status": "failed", "error": "One sentence a person understands" }`

The same `request_id` can come again after a lost connection: do not do the work twice. A `request_id` that failed may be tried again. An error status with `{ "error": "..." }` also fails the step.

### `GET /api/addon/jobs/{job}?wait=20`

The same answer, waiting up to that many seconds.

### `DELETE /api/addon/requests/{request_id}`

Optional. Agentry sends it when the person stops the workflow or the step took longer than its time limit, also when `POST` has not answered yet. Stop the work of that request, answer when it has ended, and let a later request with the same id begin again. With nothing to stop, answer `404`. An add-on without it finishes its work as before.

## Limits

20 add-ons for each owner, 50 steps in each, 1 MB for the description, 1 MB for a result. Requests go only to the address that the owner typed.
