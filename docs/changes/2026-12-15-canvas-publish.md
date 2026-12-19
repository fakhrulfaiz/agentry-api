# Direct publish from the canvas (2026-12-15)

`POST /v1/agents/sessions/{id}/apps/{app_id}/publish` with `{ destination?, name?, html }`.

- The person's press of Publish (after a confirmation in the web app) is the approval; no agent turn runs.
- The page is the request body, stored as the site's only file, `index.html`, through `PublishService.publishHtml`. Nothing is read from the chat's workspace (sandbox or local folder), so both kinds of chat publish the same way. `publish_site` is unchanged.
- Owner-scoped: another owner's chat is 404; an app id not shown in the chat is 404 `app_not_found`.
- The deploy token is looked up as the owner (Vault `NETLIFY_TOKEN` / `VERCEL_TOKEN`), not restricted to the chat's agent.
- Name: made safe by `siteName`; empty falls back to the app's title. The same owner, name and destination updates the same address (`republished: true`).
- Errors: 400 bad destination or html, 404, 409 `no_host` (destination not set up), 413 `app_too_large` (over 25 MB), 502 `publish_failed` (host refused).
- Response: `{ id, name, url, destination, files, size_bytes, skipped, republished }`.
- `GET /v1/agents/published` rows gain `app_id` (migration `0032-published-app.sql`); `session_id` is the chat's id, `null` `app_id` for `publish_site`.
- `GET /v1/agents/published/destinations` answers `{ object: "list", data: [{ id: "netlify"|"vercel"|"agentry", ready: true }] }`: the destinations the publish route would accept for this owner now (`PublishService.destinations`, which calls the route's own `destinationFor` check), so the canvas can show Agentry links when `AGENTRY_PUBLIC_URL` is set.
