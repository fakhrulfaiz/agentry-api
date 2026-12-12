# Bots have what agents have

2026-12-01

A bot is an agent row marked as a bot. The saved-agent read and update routes, and the `agent_get` / `agent_update` tools, now accept it; listings and delegation targets still leave it out. Updates keep the bot mark and copy name, description, icon and colour to the contact card.

`POST /v1/bots` with no source creates a blank bot (deployment default model, starter instructions, a greeting) that asks for its job and rewrites itself with the owner's approval. Bots get the app tool scope `bot`: search and save tools like the assistant, limited to the apps their grants allow. `bot_new` lets the assistant create one.

Not changed: a bot is still stored with a contact card and a `dm` room.
