# Storage, logs and monitoring

All of this is in the web app under Settings, Storage and Settings, Monitoring. It works the same with SQLite (the desktop app) and Postgres. Monitoring is for admins: the owners in `auth.admins` or `AGENTRY_ADMIN_OWNERS`, and in the desktop app its one person.

## What a chat keeps on disk

| What | Where |
| --- | --- |
| Its working folder, unless you chose another | `<workspaces>/<owner>/<chat id>` |
| DSH's log of the chat and its subagents | `<DSH home>/sessions/<project>/<session id>` |
| Files the agent handed over | `<workspaces>/.kept/sessions/<chat id>`, or S3 |

Deleting a chat removes all three. A folder you chose yourself is never removed, nor one that another chat works in. Uploaded pictures and files in DSH's attachment store stay, because chats share them.

Before 0.9 a deleted chat left its folder and log. `GET /agents/storage` counts these as `leftovers`, and `POST /agents/storage/clear` removes them. Anything changed in the last 24 hours is left out, and so is the log of a chat that ran in a Linux sandbox: nothing in it says whose it was.

## Auto-delete

Off until a person chooses days (`PUT /agents/storage/auto-delete`), for their own chats and for finished workflow runs. Checked every hour, at most 200 chats at a time.

Never deleted: a chat that is starred, running, waiting for an answer, a bot's, a Kanban card's or part of a scheduled task; a workflow run that has not finished; and the last scheduled run of a trigger, which tells when the next one is due.

## Logs

The API writes its log to `logs/` beside its server id (`<uploads.dir>`, or `<DSH home>/agentry`; beside the database file with SQLite) as one JSON object per line, as well as to the terminal. Files are readable by the service's user only. By default 14 days and 100 MB are kept, at level `info`; both can be changed while it runs.

Keys, tokens and passwords are masked by their form before a line is written. A secret that looks like an ordinary word cannot be told, so treat a downloaded log as private.

In Docker the container's own log is limited to five files of 10 MB (`docker/compose.yaml`).

## Tracing

Every finished turn can be sent as a trace over OTLP/HTTP (JSON) to one address, for example Langfuse, Grafana Tempo or Jaeger. The spans are the turn (`invoke_agent`), each step of the model (`chat`), each tool call (`execute_tool`) and each subagent, with the OpenTelemetry `gen_ai` attributes.

- Without **Include chat text** a trace has names, times, token counts and states only.
- Headers are sealed with `AGENTRY_SECRETS_KEY` and never answered. When the address moves to another host the saved ones are dropped.
- Redirects are not followed. When the receiver is away, up to 200 turns wait; more are left out. A chat never waits for it.

## Metrics

`GET /metrics` answers 404 until an admin turns it on, which makes a token. Then Prometheus reads it with `Authorization: Bearer <token>`:

```yaml
scrape_configs:
  - job_name: agentry
    authorization: { credentials: "<token>" }
    static_configs: [{ targets: ["127.0.0.1:3080"] }]
```

| Metric | What it tells |
| --- | --- |
| `agentry_up` | 1 while the database is open |
| `agentry_http_requests_total`, `agentry_http_request_duration_seconds` | Requests by route and status, and how long they took (without event streams) |
| `agentry_turns_total{result}`, `agentry_turn_duration_seconds` | Finished answers: completed, failed, cancelled, and their time |
| `agentry_tokens_total{kind}` | Tokens: input, cached (part of input), output |
| `agentry_tool_calls_total{result}` | Tool calls, completed or failed |
| `agentry_chats_running`, `agentry_chats_waiting` | Chats at work, and chats waiting for a person |
| `agentry_log_lines_total{level}` | Errors and warnings |
| `agentry_memory_bytes`, `agentry_disk_free_bytes`, `agentry_disk_total_bytes` | Memory and disk |

No label holds the name or id of a person, a chat or an agent. Counters start at 0 with the process.

The code is in `src/ops/`.
