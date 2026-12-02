# Factorize Agents v1

A team owner configures a model connection and workload roles in the Agents dashboard. A saved Agent selects a fixed prompt, model, role, built-in skills, and runtime and token limits. Creating or reassigning a definition requires `agents:assign` in addition to `agents:manage`. The owner can bind an Event, including an Event published by a scheduled Trigger, to launch the Agent automatically.

## Model connections

In **Agents → Configure model connections and workload roles**, select OpenAI or Cloudflare AI Gateway. Direct OpenAI connections use an OpenAI API key and a bare model ID such as `gpt-4.1`. For Cloudflare AI Gateway, enter the Cloudflare account ID, gateway ID, and an account API token with **AI Gateway Run** permission. Select the saved connection on the Agent and enter a qualified model ID supported by the gateway’s Responses endpoint, such as `openai/gpt-4.1`. Gateway credentials are encrypted and sent to Cloudflare’s account-scoped REST endpoint. Factorize asks the gateway to skip response caching and omit input and output bodies from its logs. [Cloudflare AI Gateway REST API](https://developers.cloudflare.com/ai-gateway/usage/rest-api/)

## MCP contract

| Tools | Purpose |
| --- | --- |
| `list_agents`, `get_agent` | Discover saved definitions. |
| `create_agent`, `update_agent`, `archive_agent` | Manage definitions and preserve run history. |
| `run_agent` | Launch a durable run and receive a native MCP Task. |
| `list_agent_runs`, `get_agent_run` | Read run history, pinned configuration and skills, trace summaries, and outcomes. |

Declare `io.modelcontextprotocol/tasks` in the per-request client capabilities on `2026-07-28` calls. `run_agent` returns the run ID as `taskId`. Use that ID in `tasks/get`, `tasks/update`, and `tasks/cancel`, including the `Mcp-Name` HTTP header. A completed task carries the tool result inline. Scope launch, read, respond, and cancel permissions separately.

When a task is `input_required`, display each `inputRequests` entry in the client. Send the answers under the same keys in `tasks/update.params.inputResponses`. Acknowledged updates may take a poll to appear. The server can accept an answer again after reconnect without applying it twice. A cancelled run cannot be resumed through a late answer. [MCP Tasks specification](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)

## Execution and telemetry

D1 stores definitions, the run snapshot and state, and the Event launch queue. The SQLite-backed Durable Object runs PiHarness. Launches use durable operation IDs, and Event launches deduplicate by occurrence and Agent. Reads and writes must match an exact integration, method, and path in both the pinned and current workload grants. Writes require an approval and record their intent before dispatch. Completed writes retain the recorded result. An ambiguous write is fenced against automatic replay. Child runs use roles contained within the parent role, a depth limit of one, and bounded concurrency.

Arize AX export requires a team destination and an Agent that opts in. It sends run, model, and tool spans with timing and usage metadata after terminal state is committed. Collector failures and partial rejection leave the task outcome intact. The live acceptance gate uses a separate test OAuth client, an OpenAI test connection, and an opted-in AX destination. Verify a harmless scheduled run through the dashboard, REST, MCP, and AX, including input, cancellation, and reconnect. [Arize AX OpenTelemetry setup](https://arize.com/docs/ax/integrations/opentelemetry/opentelemetry-arize-otel)
