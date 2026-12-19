# Project skills and sandbox skills (2026-12-15)

## Project skills

- `SkillScope` is `library | agent | project`. A `project` skill carries `project_id` (migration `0035-skill-project-scope.sql`; names stay unique per owner across scopes).
- Create, upload and import accept `scope: "project"` with `project_id`; a project that is not the caller's answers 404. `GET /agents/skills/installed?scope=project&project_id=` lists them, and the view route answers `kind: "project"`.
- `resolveAgentSkills` takes the chat's `projectId` (read from the session row on every catalog read, so a chat moved to another project follows it). Project skills are added for every agent and for the default chat; they never reach other projects or chats outside a project. A project skill replaces an installed skill of the same name.
- Archiving or deleting a project sets its skills' `lifecycle` to `archived` (they stay `project` skills, never join the library); unarchiving restores them. Files live under `<skills.dir>/<owner>/projects/<project_id>/<name>`.

## Sandbox skills

- `src/skills/sandbox-skills.ts`: `listSandboxSkills(provider, record)` finds `.agents/skills/<folder>/SKILL.md` through `provider.listFiles` / `readFile`. A folder needs a `SKILL.md` with a frontmatter `name` and `description` (the `loadBuiltins` rule); others are skipped quietly. At most 200 files, 1 MB per file, `node_modules` and `.git` ignored. Nothing from a sandbox skill runs on the server.
- Routes (owner-checked, foreign id 404): `GET /agents/environments/{id}/skills` (`unavailable: true` with an empty list when the sandbox cannot be read; a stopped sandbox is not started), `.../skills/{name}` and `.../skills/{name}/files/{path}`.
- A chat whose environment is a sandbox gets its sandbox skills in the catalog (`kind: sandbox`, source `agentry-sandbox`); the skill's folder in the sandbox is its resource base, so the agent reads its other files with its own tools. The sandbox is read once when the catalog is first needed and again each time the chat starts a turn; a sandbox that cannot be read leaves the chat with its other skills.
- Name order: sandbox, project, agent, library. A sandbox skill never takes a built-in's name.

## Limits

- `provider.listFiles` lists the whole workspace recursively, then the module keeps `.agents/skills`; a very large workspace makes the listing slow.
- Coding tools (Claude Code, Codex) get installed and project skills but not sandbox skills (they run their own folders in the sandbox).
