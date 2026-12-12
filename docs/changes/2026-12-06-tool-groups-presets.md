# Tool groups and Agentry presets (2026-12-06)

Design: `agentry-web/docs/superpowers/specs/2026-12-06-smaller-prompts-design.md` (wave 1: `loaded` and `off` only).

- One table, `src/tool-groups.ts`, says which tools belong together. Groups compile to a hidden-name set that feeds the existing host-tool mask (`withToolFilter` for tools this API registers, DSH `tools.restrict` for DSH's); they never add a tool or change a grant, right or approval.
- Order of layers: server default per kind (`agent`, `bot`, `builtin`), preset, agent or bot `tool_groups`, chat. `core` is locked.
- Agentry presets (`src/tool-presets.ts`) are not DSH `agentPresets`. Shipped ones come from the plugin config `tools:` (`defaults`, `presets`, `defaultPreset`); owners add their own in `agentry_presets`.
- Tool order is fixed (shared block, kind block, per-agent block; group order, then name), set at agent build and unchanged for the life of the chat, so the cached prompt prefix is shared and stable. `tests/prompt-size.spec.ts` checks this and the size budget.
- Composio: the relay serves only SEARCH_TOOLS, MULTI_EXECUTE_TOOL and GET_TOOL_SCHEMAS; a hide set per chat is part of the relay token.
- Debug: `AGENTRY_DEBUG_PROMPT_SIZE=1` logs tool tokens per group when a chat is set up.
