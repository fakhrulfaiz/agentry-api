# Commands and skills of a brain (2026-12-30)

An agent that answers a chat (its brain) has commands and skills of its own. Agentry knew neither, and on the person's own computer the brain did not get Agentry's skills.

## Who has what

| | Agentry's skills (Built-in, Library, This agent) | The program's commands | The person's own skills |
|---|---|---|---|
| Server, sandbox | yes | yes | no: the program runs in a home of its own |
| This computer | yes, since this change | yes | yes, as the program finds them |

The library is what all brains share, also on a server. A person's own skill gets there with `POST /agents/skills/computer/{name}`.

## How

- **List** (`src/coding/brain-commands.ts`): Claude Code names its commands when its control channel opens, without a prompt and without cost. ACP agents send `available_commands_update` after a session starts; the check waits up to 1.5 s for it. Kept for 5 minutes, then read again in the background. Commands that make no sense in a chat, or that Agentry does itself, are left out (`CLAUDE_HIDDEN`).
- **Run** (`src/coding/slash.ts`): a program sees a command only at the very start of a message, so what Agentry adds goes after it.
- **Skills on this computer** (`src/coding/host-skills.ts`): the chat's skills are written to `agentry-brain-skills/<chat>` beside the skills folder and given to Claude Code as a plugin. Other programs have no switch for this, so they get a list with the paths. The folder goes with the chat.
- **The person's own skills** (`src/skills/computer-skills.ts`): only read, and only while this Agentry works on the person's own computer.

## Known gaps

- Codex names no commands of its own.
- An agent added by hand is asked for its commands when it is checked; they are forgotten when the API restarts.
- Commands that a repository brings (`.claude/commands`) work when typed, but are not in the list.
