# Workflows over MCP

The API serves an MCP endpoint that lets an agent (Claude Code, Codex, any MCP client) build, run and fix your workflows.

`POST <API address>/v1/agents/workflows/mcp` (Streamable HTTP, JSON answers, no session), with the same `Authorization: Bearer` key or token as the REST routes. It can do what that key can do.

Claude Code:

```sh
claude mcp add --transport http agentry-workflows http://127.0.0.1:3080/v1/agents/workflows/mcp \
  --header "Authorization: Bearer $AGENTRY_API_KEY"
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.agentry-workflows]
url = "http://127.0.0.1:3080/v1/agents/workflows/mcp"
bearer_token_env_var = "AGENTRY_API_KEY"
```

Tools: `workflow_guide`, `list_workflows`, `get_workflow`, `create_workflow`, `update_workflow`, `delete_workflow`, `run_workflow`, `get_run`, `cancel_run`, `run_step`, `get_step`, `find_app_actions`, `list_agents`, `list_sandboxes`.

There is no tool to decide an approval step: that stays with you, in the web app. Running a workflow or a step acts for real (requests, app actions, notifications, code in your sandbox).
