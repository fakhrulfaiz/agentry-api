# A sandbox per bot

2026-11-30

`BotProfile.environment_id` (JSON profile body, no migration; absent reads as `null`). Updating it checks that the id is one of the owner's `sandbox` environments.

Room sessions store `bot_environment_id` in their metadata and are reused only when it matches the bot's current choice, because a session cannot move between environments. The new session starts without the earlier session's history. Room schedules are created in the same environment; schedules that already exist keep theirs.

Session creation moved inside the turn's error handling: a removed sandbox used to leave the room busy. It now adds an `activity` line, `Could not start <name>: <reason>`.
