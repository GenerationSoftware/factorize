# Factorize Agents v1

Agents v1 will let a user or authorized MCP client launch, inspect and cancel an unattended, permission-scoped run. Each launch creates one MCP Task. Each checklist item remains open until its evidence is recorded.

- [ ] Launch the same service from REST, MCP, the Run Agent button and scheduled or other Events. Retry one occurrence and observe one run. Verify team-managed roles and immutable skill version pins alongside the fixed prompt, OpenAI connection and model.
- [ ] Interrupt PiHarness execution in a Durable Object. Observe recovery without repeating a completed write and an explicit uncertain outcome for an in-flight ambiguous write. Verify cancellation prevents further dispatch and runtime, token, concurrency and child limits hold.
- [ ] At dispatch, intersect current tenant, tool, operation and connection grants with the launch ceiling. Test revocation, later additions, cross-tenant visibility, child-role assignment and separate cancellation authority. Exclude shell and arbitrary network operations.
- [ ] Exercise negotiated native MCP Task start, get, cancel and terminal result after reconnect. Use the official v2 requester against the authenticated Worker to verify per-request opt-in and `Mcp-Name` routing. Compare authorized list/detail output across REST, MCP and UI, including prompt, versions, messages, tool summaries and outcome. Exclude private reasoning.
- [ ] Verify encrypted server-only OpenAI credentials, opt-in Arize export, run/model/tool durations, errors, usage and cost provenance. Inspect redacted bounded previews and truncation markers. Fail export and verify the run completes without replay.
- [ ] In an isolated Worker, trace a scheduled harmless fixture action through UI, REST, MCP and a test Arize destination. Configure model prices before checking cost. Record measured preview sizes and ingestion separately from service-wide limits. Record interruption, cancellation, revocation, isolation and reconnect evidence. Run repository validation on Fly.io and confirm final machine state. Record missing live checks in the PR.

## Foundation verification

- Grant tests cover tuple intersection, revocation, tenant isolation and child-role containment.
- The recovery fixture terminates a Node process after a second write and before its receipt. A fresh process reopens the same Pi Durable SQLite database, retrieves the original submission, preserves the first receipt and finds an interruption diagnostic for the second write. The effect log records each write once.
- Skill snapshot tests rebuild a manifest from archived bytes after its catalog URI is retired and reject altered bytes.
- Trace response tests cover JSON and protobuf partial success, empty protobuf success, warnings with zero rejections, malformed and oversized responses, and transport failures. The helper retains the exact rejected count and discards collector diagnostics.

## Integration references

- [Cloudflare PiHarness](https://developers.cloudflare.com/agents/harnesses/pi/) provides the lifecycle and SQLite storage. Its submission operation ID must survive retries.
- [MCP Tasks](https://modelcontextprotocol.io/extensions/tasks/overview) uses per-request extension capabilities, server discovery and a terminal result on tasks/get.
- [July 2026 Tasks specification](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) defines the request negotiation and routing behavior.
- [OpenInference attributes](https://arize-ai.github.io/openinference/spec/semantic_conventions.html) define AGENT, LLM and TOOL spans and prompt/completion token fields.
- [Arize AX OpenTelemetry setup](https://arize.com/docs/ax/observe/tracing-integrations-auto/opentelemetry-integrations-for-arize/opentelemetry-arize-otel) describes collector configuration.
