# Outside agents behind the Agentry API

Status: approved by the user, with `runs_on` and CrewAI added; checked against the code by a second reader. Date: 2026-12-22. "agent-dock" is a working name.

## Intent

The Agentry API should be the one front door for any agent. Today every agent runs on the DSH harness, and not all of them need it. The user wants to write an agent in LangGraph, CrewAI, Google ADK or plain code, plug it into Agentry, and use it like any other agent, from the web app, from bots or from another program. It is mostly for personal use, and flexibility is the point.

It lives in its own repo and connects to Agentry through a plugin (user's decision, 2026-12-22).

## Goals of this first part

- One LangGraph agent, then one CrewAI crew, run by a new Python service, answers in Agentry through the ordinary sessions API. The caller does nothing special.
- It works in chats, bots and schedules, and other agents can delegate to it.
- Text streams. Steps show while it works. Stop stops it. A graph that pauses to ask something gets its answer from the next message.
- Works in the server edition and the desktop app.
- With the plugin absent or its service down, everything else in Agentry works as before.

## Non-goals of this first part

- Kanban cards and workflow agent steps (stage 2). A card is finished through Agentry's Kanban tools, which these agents do not have, and a question asked in a workflow would be taken as the step's answer. Until then both refuse such an agent with a clear sentence.
- Changing an existing chat to or from an outside agent. The API answers 400 `model_switch_unsupported`; start a new chat. DSH summarises a chat on a switch, which an outside agent cannot do.
- A Google ADK adapter, and linking an arbitrary A2A agent (stage 2).
- Files in and out (stage 2). Until then a message with an attachment is refused with a clear sentence.
- The card with one row per crew member (stage 3). Steps show as the reply's thinking text for now.
- Agentry's tools, apps and approval cards for these agents (stage 4).
- Deploying an agent from Agentry into a sandbox (stage 5).
- SeaweedFS. Agents never touch Agentry's storage, so it can change later without changing them.

## Anti-goals

- A framework name anywhere in the API repo.
- A second way of running a turn beside the existing one.
- Loading someone's code into the API from the web page. The operator installs the plugin.

## Checked in DSH first

- DSH has no A2A support.
- DSH does have the socket: `ctx.llm.registerAdapter(providers, adapter)` (`packages/llm/llm`). A plugin extends `LlmAdapter` and streams text, reasoning, usage and a finish. `GenerateOptions` carries the session id, the abort signal and the `purpose` of helper calls.
- A finish can carry `replayState`, private data DSH saves with the reply. Not used: it is lost when a turn is stopped or fails (`core/agent-loop/src/agent.ts`). The conversation id is derived from the session id instead.

## Approaches

**A. The outside agent is a model provider (recommended).** The plugin registers provider `dock`, and each agent is one of its models. A saved agent or bot chooses it with `runs_on` (section 3). The harness runs a normal turn whose single model call is answered by the outside agent. Chats, bots, schedules and delegation already go through that path, so streaming, history, Stop and usage rows need no second version. Cost: the harness still wraps the chat, and a step inside the outside agent can only show as thinking text until stage 3.

**B. A new "runs on" field and a second turn path in the API.** Cleaner in name, and steps could be real items from the start. But `triggerTurn`, room turns, schedules, workflows, Kanban, delegation, Stop, restart recovery and history would each need the second path. Too much to get wrong for the same result.

**C. The existing brain path (ACP, "Add agent").** Works today, but only on This computer, only for bots and the web app (a plain API message still runs the harness), and each agent is a local command, not a service.

Earlier in the conversation the socket was described as a new part of the API. Reading DSH showed it already exists, so A replaces that idea. The user chose the separate repo and plugin. The user approved A, with `runs_on` as the public name so that `model` stays free for the agent's own model.

## How it fits together

```
any client -> Agentry API -> harness turn -> plugin (provider "dock")
                                                |  A2A 1.0 over HTTP, bearer token
                                          agent-dock service
                                                |  one process per agent
                                        agents/<id>/  (own packages)
```

### 1. The service (Python, new repo `~/code/agent-dock`)

- An agent is a folder: `agents/<id>/` with `agent.yaml`, its code and its own `pyproject.toml`.

  ```yaml
  name: Invoice checker
  description: Reads an invoice and says whether to approve it
  framework: langgraph
  entry: graph:builder        # module:object, an uncompiled StateGraph
  input: topic                # optional: the text field the message goes in
  output: summary             # optional: the field shown as the reply
  model: deepseek-flash       # optional: the default model
  models: [deepseek-flash, gemini-flash]   # optional: the choices Agentry shows
  env: [DEEPSEEK_API_KEY, GEMINI_API_KEY]  # the only variables passed on to it
  ```

- Commands: `dock serve`, `dock check <id>` (loads it and prints its fields and any problem), `dock run <id> "message"` (tries it without Agentry).
- Each agent is its own process in its own `uv` environment, started on its first message and stopped after 15 idle minutes. Two agents can then need different versions of the same package, and a crash takes down one agent.
- It speaks **A2A 1.0** (JSON-RPC and server-sent events) with the `a2a-sdk` package (Apache-2.0), so other A2A programs can use the agents without Agentry. `GET /agents` lists ids, names, descriptions and state (`ready`, `needs_key` naming the variable, `failed` with a sentence).
- It uses the MIT `langgraph` library directly. LangGraph's own server (`langgraph-api`) is under the Elastic licence, so it is not a dependency.
- It listens on 127.0.0.1 by default and always needs a token (`DOCK_TOKEN`, 32 characters or more). It refuses to start without one.

**Input and output**

| The graph's input | What the message becomes |
|---|---|
| has `messages` | a new user message; the graph keeps its own history |
| one text field, or `input` names one | that field |
| several required fields | not in this part: `dock check` and the agent's state say so |

The reply is the field `output` names, else the last assistant message, else the only text field of the output. If none fits, `dock check` fails and asks for `output`.

**Model.** The chosen model travels in the message's metadata and reaches the graph in its run config (`configurable.model`). The agent's code decides which parts use it. Without `models`, the agent has no choice to offer. Keys belong to the service, not to Agentry.

**CrewAI** (after the plugin checkpoint). The message fills the crew's one input, the last task's output is the reply, and each member's work is a step. A crew keeps no history of its own, so each message is a new run. Stop ends the agent's process if the crew does not stop by itself.

**State.** LangGraph's SQLite checkpointer, one file per agent, with the A2A `contextId` as the thread. A conversation survives a restart of the service.

**Questions.** A graph that calls `interrupt()` ends the A2A task turn as `INPUT_REQUIRED` with the question. The service remembers that the conversation is waiting: the next message in the same context resumes the graph with its text, with or without the task id.

**Messages arrive once.** The service keeps the ids of the messages it has accepted in each context and ignores a repeat. It accepts a context id chosen by the client, and says whether it already knew it.

**Steps.** Each node that starts sends a status update with the node's name, repeated visits included. Only the output is sent as an artifact; text written by inner nodes is not mixed into the reply.

### 2. The plugin (TypeScript, same repo, `plugin/`)

- A DSH plugin package that extends `LlmAdapter`. Off unless an address and token are set (`AGENT_DOCK_URL`, `AGENT_DOCK_TOKEN`).
- Inside DSH the model id is `dock/<id>`, or `dock/<id>@<model>` when a model is chosen, so it never clashes with a real one. Clients never see this form.
- **The list must survive an outage.** `lookUpModel` falls back to the default provider when no provider lists a model, which would send the chat to an ordinary model. The plugin keeps the last good list on disk under `DSH_HOME` and keeps listing it; a call then fails with "Agent dock is not reachable".
- **Conversation id:** the A2A `contextId` is derived from the session id. Nothing has to be stored, and it is still right after a stopped turn, a failed turn or a restart. A forked chat has a new session id, so it gets its own conversation.
- **What it sends:** the user messages since the last completed reply, each with its own message id. The service drops the ones it already has, so a message that never arrived is delivered and one that did is not acted on twice. Agentry's system prompt, tools and its own notes (the flagged coding note) are not sent.
- If the service does not know the context but the chat has history (a fork, or lost service data), the earlier messages go in front as plain text, at most the last 20,000 characters. A graph with a single text field gets only the new message.
- What comes back: node updates become reasoning lines, artifact text becomes the reply, token counts become usage when the agent reports them.
- Stop aborts the signal; the plugin closes the stream and sends A2A `CancelTask`.
- **No automatic retry** once the service has accepted a message, because the agent may already have acted. The plugin's retry policy allows none; only a refused connection is tried again, by the plugin itself, for up to 5 seconds.
- Helper calls (`purpose` set) never reach the agent. A chat title is made from the first message's words. Any other purpose is refused, and so is a call with no session id.
- It declares text input only and a very large context window, so automatic compaction never starts. `/compact` answers that the agent keeps its own history.
- Agents are shared by every owner of the Agentry server. Fine for a personal server; the README says so.

### 3. The Agentry API (this repo)

Small and generic:

- **`runs_on`** on agents and bots: `dock/<id>`, or null for Agentry's own loop. `model` is then the agent's own model: one from its list, or its default. `agentOptionsFor` is the one place that turns the pair into a provider and model for DSH. `runs_on` and `brain` cannot both be set (400 `runs_on_conflict`).
- **The default is configurable (user, 2026-12-22).** The owner's default brain setting also takes an outside agent and its model, so there is one default and not two. It starts as Agentry. New chats and bots that have not chosen follow it. As with `brain` today, a bot can choose Agentry on purpose (null), which is not the same as not having chosen. A choice on the bot or chat always wins. Existing chats keep what they run on. Saved agents, Kanban cards and workflow steps do not follow the default. If the default agent is gone or down, the message fails with that sentence and nothing else answers.

- A provider can mark its models as **self-contained**: the model is a whole agent, and Agentry's instructions, tools, apps, skills and memory do not reach it. The mark is a list of provider ids in the plugin's config of `@agentry/api` (`selfContainedProviders`, default none).
- `GET /agents/harnesses` lists those models with `self_contained: true` and their names. Today it reads only providers set up in the model settings, so this is new listing work. They are never picked as the stand-in for a default model without a key.
- For a session on such a model the API mounts no Agentry tools, applies no default reasoning effort (DSH refuses one on a model that declares none), and answers 400 `model_takes_no_files` to a message with files.
- `lookUpModel`: a model id that belongs to a self-contained provider never falls back to the default provider.
- **Delegation passes the provider with the model.** `mount-delegate-tools.ts` passes only the model, and the child then takes the parent's provider. This also looks wrong for ordinary saved agents on another provider, so it is fixed for all.
- **No automatic carry-on after a restart.** Agentry sends an interrupted bot chat "carry on" as a message, which a graph would take as new input. On these models the turn stays interrupted until the person writes.

### 4. The web app

- Agents and bots get a Runs on picker with a Your agents group. The Model picker then offers that agent's models, and is hidden when it has none.
- With one chosen, the settings that do not reach it (Tools, Apps, Skills, Reasoning effort, Instructions) are off and say `<name>'s own`, as they do for other brains.
- Settings, Connect agents: the Default brain picker also lists Your agents, with the model beside it.
- No new page.

### 5. Desktop

- The build ships the plugin, switched off. It does not ship Python or the service.
- Settings get an address and a token with a Test button, built like `desktop/sandbox-service.mjs`: address in settings, token in the secrets store, both given to the API process on its stdin line.
- The service runs on the same computer (started by the person) or on a server.

### Server

- The service ships as a container beside the API, with `agents/` and its state as volumes. The API reaches it by its container name; no public port.

## When things go wrong

| Case | What the person sees |
|---|---|
| Service down | The turn fails: "Agent dock is not reachable". Other agents are unaffected |
| Wrong token | "Agent dock refused the token" |
| A key is missing | "Invoice checker needs DEEPSEEK_API_KEY" |
| The graph raises an error | The turn fails with the error's first line; the full trace stays in the service's log |
| The API restarts mid-run | The turn shows as interrupted, as today. Nothing continues by itself; the next message goes to the same conversation |
| The service restarts mid-run | The turn fails. The graph's saved state is kept |
| A turn was stopped or failed | The next message goes to the same conversation; the earlier one is not acted on twice |

## Spending

Agentry counts the tokens an agent reports. The owner can set a price for the agent as for any model, and limits then count it. That is an estimate when an agent mixes models. With no price set it shows as unpriced and **limits do not stop it**. A cost reported by the agent itself is stage 3.

## Constraints

- LangGraph is MIT; A2A SDKs are Apache-2.0. Exact versions pinned.
- No AI attribution in commits. API and web work on `develop`, with CHANGELOG entries.
- Agents and bots stay loosely coupled: nothing here names bots.

## Proof that it works

1. A chat-style graph answers a plain `POST` to the sessions API from `curl`, streaming.
2. The same agent answers in a web chat, as a bot, and from a schedule.
3. A graph that pauses asks its question and continues after the reply.
4. Stop ends the graph's process work, not just the display.
5. With the service stopped, its chats fail with the sentence above and no other model answers in its place.
6. An agent that writes a line to a file writes it once when the connection drops mid-reply, and once more only after a new message.
7. A first turn that is stopped, then a second message: same conversation.
8. Another agent on a different provider delegates to it.

Automated tests stay few: input and output mapping, resume, the no-fallback rule, no repeats after a stop, helper calls, forked chats, delegation.

## Build order

1. Service with one graph, tried by `dock run`.
2. Plugin against the service, in the server edition. Include stop, failure, a dropped connection and an API restart. **If these do not behave as described, stop and come back to approach B.**
3. The CrewAI adapter and one example crew.
4. The API part, then the web app.
5. Desktop setting and the container.

## Later stages

2. ADK and any A2A agent by address; files in and out; graphs with several input fields; Kanban cards and workflow steps.
3. A card with one row per member or node; cost reported by the agent.
4. Agentry's tools, apps and approvals for these agents, over MCP.
5. Deploy from Agentry into a sandbox.

## Left to the builder

- The internal protocol between `dock serve` and an agent's process.
- Repo layout beyond `agents/` and `plugin/`, and the test tools.
- Exact wording of thinking lines, within "node name first".
- Where in the API the tool mounting is skipped.
