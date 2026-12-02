# Bot mascot profile fields (2026-12-01)

Bot profile updates accept two optional presentation fields:

- `mascot_body`: `pointer`, `orb`, `tile`, `capsule`, `drop`, `prism`, or `comet`.
- `mascot_face`: `friendly`, `curious`, `focused`, `sleepy`, or `playful`.

They are returned by the existing bot read and list routes and can be changed through `POST /v1/bots/{bot_id}/update`. The API validates both values against fixed allow-lists. Existing profiles omit them and clients choose the defaults (`orb`, `friendly`). The profile store already holds the full bot record as JSON, so this change needs no migration and does not alter the bot's saved agent setup.
