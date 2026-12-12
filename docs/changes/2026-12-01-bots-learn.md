# Bots always learn; the social prompt is retired

2026-12-01

A bot is an agent, so it gets what agents have. `learningOf` returns `enabled` and `memory` for any agent whose metadata marks it as a bot, whatever its stored settings; `auto_approve` is still the stored value, so proposals wait for review by default. This needs the deployment's self-learning to be on, and each finished chat of a bot now costs a review call (within the owner's limits).

The social prompt is no longer mounted and `bot_social` is removed; a bot's behaviour is its instructions. The profile field stays in the wire shape for compatibility and has no effect.
