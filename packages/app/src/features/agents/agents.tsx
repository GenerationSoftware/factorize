import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, type paths } from "factorize-api-client";
import { Badge, Button, Card, Disclosure, Input, Label, Page, PageHeader, Select, Summary, Textarea } from "../../shared/ui";
import { queryClient } from "../../shared/query-client";
import { messageOf } from "../auth/session";

type AgentInput = paths["/api/v1/agents"]["post"]["requestBody"]["content"]["application/json"];
type Agent = paths["/api/v1/agents/{agentId}"]["get"]["responses"][200]["content"]["application/json"];
type Role = paths["/api/v1/agent-roles"]["post"]["responses"][201]["content"]["application/json"];
type Connection = paths["/api/v1/agent-connections"]["post"]["responses"][201]["content"]["application/json"];
const link = "font-semibold text-factorize-700 hover:underline dark:text-factorize-500";
function value<T>({ data,error }: { data?: T; error?: unknown }) {
  if (error || data === undefined) throw new Error(messageOf(error));
  return data;
}
const keys = {
  agents: ["agents"], roles: ["agent-roles"], connections: ["agent-connections"], runs: ["agent-runs"],
};

function AgentEditor({ agent, agents, roles, connections, close }: { agent?: Agent; agents: Agent[]; roles: Role[]; connections: Connection[]; close: () => void }) {
  const [connectionId,setConnectionId] = useState(agent?.connectionId ?? "");
  const gateway = connections.find(item => item.id === connectionId)?.provider === "cloudflare_ai_gateway";
  const save = useMutation({ mutationFn: async (body: AgentInput) => value(agent
    ? await api.PUT("/api/v1/agents/{agentId}",{ params: { path: { agentId: agent.id } },body: { ...body,revision: agent.revision } })
    : await api.POST("/api/v1/agents",{ body })),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: keys.agents }); close(); }, });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? "");
    save.mutate({ name: text("name"),prompt: text("prompt"),model: text("model"),roleId: text("role"),connectionId: text("connection"),
      exportTrace: fields.get("exportTrace") === "on",childAgents: fields.getAll("childAgents").map(String),
      skills: text("skills").split("\n").map(uri => uri.trim()).filter(Boolean),maxTokens: Number(text("tokens")),maxDurationMs: Number(text("minutes"))*60_000 });
  }
  return <Card><h2 className="mb-4 text-lg font-semibold">{agent ? "Edit Agent" : "New Agent"}</h2>
    <form className="grid gap-4 sm:grid-cols-2" onSubmit={submit}>
      <Label>Name<Input name="name" defaultValue={agent?.name} required maxLength={100} /></Label>
      <Label>Model ID<Input name="model" defaultValue={agent?.model} placeholder={gateway ? "openai/gpt-4.1" : "gpt-4.1"} required maxLength={200} /></Label>
      <Label>Model connection<Select name="connection" required value={connectionId} onChange={event => setConnectionId(event.target.value)}><option value="">Select a connection</option>{connections.map(item => <option key={item.id} value={item.id}>{item.name} ({item.provider === "cloudflare_ai_gateway" ? "Cloudflare AI Gateway" : "OpenAI"})</option>)}</Select></Label>
      <Label>Workload role<Select name="role" required defaultValue={agent?.roleId ?? ""}><option value="">Select a role</option>{roles.filter(role => !role.archivedAt).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Label>
      <Label className="sm:col-span-2">Instructions<Textarea name="prompt" defaultValue={agent?.prompt} required maxLength={16_000} /></Label>
      <Label className="sm:col-span-2">Built-in skill URIs, one per line<Textarea name="skills" defaultValue={agent?.skills.join("\n")} /></Label>
      {agents.some(item => !item.archivedAt && item.id !== agent?.id) && <Label>Allowed child Agents<Select name="childAgents" multiple defaultValue={agent?.childAgents ?? []}>
        {agents.filter(item => !item.archivedAt && item.id !== agent?.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></Label>}
      <Label className="flex items-center gap-1"><Input name="exportTrace" type="checkbox" defaultChecked={agent?.exportTrace} /> Export run telemetry to Arize AX</Label>
      <Label>Token limit<Input name="tokens" type="number" min={128} max={128_000} defaultValue={agent?.maxTokens ?? 16_000} required /></Label>
      <Label>Time limit in minutes<Input name="minutes" type="number" min={1} max={60} step="any" defaultValue={agent ? agent.maxDurationMs/60_000 : 10} required /></Label>
      {save.error && <p role="alert" className="sm:col-span-2">{save.error.message}</p>}
      <div className="flex gap-2 sm:col-span-2"><Button type="submit" variant="primary" disabled={save.isPending}>{agent ? "Save changes" : "Create Agent"}</Button><Button type="button" onClick={close}>Cancel</Button></div>
    </form>
  </Card>;
}

function TeamSetup({ roles }: { roles: Role[] }) {
  const [provider,setProvider] = useState<Connection["provider"]>("openai");
  const [editingRole,setEditingRole] = useState<Role>();
  const [roleError,setRoleError] = useState("");
  const destination = useQuery({ queryKey: ["agent-trace-destination"],queryFn: async () => value(await api.GET("/api/v1/agent-trace-destination")) });
  const trace = useMutation({ mutationFn: async (fields: FormData | null) => fields ? value(await api.PUT("/api/v1/agent-trace-destination",{ body: {
    spaceId: String(fields.get("spaceId")),project: String(fields.get("project")),apiKey: String(fields.get("apiKey")),
  } })) : value(await api.DELETE("/api/v1/agent-trace-destination")),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["agent-trace-destination"] }); }, });
  const connection = useMutation({ mutationFn: async (fields: FormData) => {
    const text = (name: string) => String(fields.get(name) ?? "");
    const inputPrice = text("inputPrice"), outputPrice = text("outputPrice");
    const pricing = inputPrice && outputPrice ? { inputUsdPerMillion: Number(inputPrice),outputUsdPerMillion: Number(outputPrice) } : undefined;
    const name = text("name");
    return value(await api.POST("/api/v1/agent-connections",{ body: provider === "cloudflare_ai_gateway"
      ? { provider,name,accountId: text("accountId"),gatewayId: text("gatewayId"),apiToken: text("credential"),pricing }
      : { provider,name,apiKey: text("credential"),pricing } }));
  }, onSuccess: () => { void queryClient.invalidateQueries({ queryKey: keys.connections }); }, });
  const role = useMutation({ mutationFn: async (body: { name: string; grants: Role["grants"] }) => value(editingRole
    ? await api.PUT("/api/v1/agent-roles/{roleId}",{ params: { path: { roleId: editingRole.id } },body: { ...body,revision: editingRole.revision } })
    : await api.POST("/api/v1/agent-roles",{ body })),
    onSuccess: () => { setEditingRole(undefined); void queryClient.invalidateQueries({ queryKey: keys.roles }); }, });
  const revoke = useMutation({ mutationFn: async (item: Role) => value(await api.DELETE("/api/v1/agent-roles/{roleId}",{
    params: { path: { roleId: item.id },query: { revision: item.revision } }, })),
    onSuccess: () => { setEditingRole(undefined); void queryClient.invalidateQueries({ queryKey: keys.roles }); }, });
  function submitRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRoleError("");
    const fields = new FormData(event.currentTarget);
    const grants = String(fields.get("grants")).split("\n").map(line => line.trim()).filter(Boolean).map(line => {
      const [connectionId,...operation] = line.split(/\s+/);
      return { connectionId,tool: "request_api" as const,operation: operation.join(" ") };
    });
    if (grants.some(item => !item.operation)) { setRoleError("Enter one integration ID, HTTP method, and path per line."); return; }
    role.mutate({ name: String(fields.get("name")),grants });
  }
  return <Disclosure><Summary>Configure model connections and workload roles</Summary>
    <div className="grid gap-6 sm:grid-cols-2">
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        connection.mutate(new FormData(form),{ onSuccess: () => form.reset() });
      }}><h3 className="font-semibold">Add a model connection</h3>
        <Label>Provider<Select value={provider} onChange={event => setProvider(event.target.value === "cloudflare_ai_gateway" ? "cloudflare_ai_gateway" : "openai")}>
          <option value="openai">OpenAI</option><option value="cloudflare_ai_gateway">Cloudflare AI Gateway</option>
        </Select></Label>
        <Label>Connection name<Input name="name" required /></Label>
        {provider === "cloudflare_ai_gateway" && <div className="grid gap-2 md:grid-cols-2">
          <Label>Cloudflare account ID<Input name="accountId" pattern="[a-fA-F0-9]{32}" required /></Label>
          <Label>Gateway ID<Input name="gatewayId" required /></Label>
        </div>}
        <Label>{provider === "cloudflare_ai_gateway" ? "Cloudflare API token" : "OpenAI API key"}<Input key={provider} name="credential" type="password" autoComplete="off" required /></Label>
        <div className="grid gap-2 md:grid-cols-2"><Label>Input USD per million tokens<Input name="inputPrice" type="number" step="any" min={0} /></Label>
          <Label>Output USD per million tokens<Input name="outputPrice" type="number" step="any" min={0} /></Label></div>
        {connection.error && <p role="alert">{connection.error.message}</p>}{connection.isSuccess && <p role="status">Connection saved.</p>}
        <Button type="submit" disabled={connection.isPending}>Add connection</Button>
      </form>
      <div><form key={editingRole?.id ?? "new"} className="space-y-3" onSubmit={submitRole}>
        <h3 className="font-semibold">{editingRole ? "Edit workload role" : "Create a workload role"}</h3>
        <Label>Role name<Input name="name" required defaultValue={editingRole?.name} /></Label>
        <Label>Allowed requests<Textarea name="grants" placeholder="Integration UUID GET /resource" defaultValue={editingRole?.grants.map(grant => `${grant.connectionId} ${grant.operation}`).join("\n")} /></Label>
        {(roleError || role.error) && <p role="alert">{roleError || role.error?.message}</p>}
        <Button type="submit" disabled={role.isPending}>{editingRole ? "Save role" : "Create role"}</Button>
        {editingRole && <Button type="button" onClick={() => setEditingRole(undefined)}>Cancel</Button>}
      </form><ul className="mt-4 space-y-2">{roles.filter(item => !item.archivedAt).map(item => <li key={item.id} className="flex flex-wrap items-center gap-2"><span className="grow">{item.name}</span><Button onClick={() => setEditingRole(item)}>Edit role</Button><Button variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate(item)}>Revoke role</Button></li>)}</ul>
      {revoke.error && <p role="alert">{revoke.error.message}</p>}</div>
    </div>
    <form className="mt-6 grid gap-3 border-t border-stone-200 pt-5 sm:grid-cols-3 dark:border-slate-700" onSubmit={event => {
      event.preventDefault(); const form = event.currentTarget;
      trace.mutate(new FormData(form),{ onSuccess: () => form.reset() });
    }}><h3 className="font-semibold sm:col-span-3">Arize AX destination</h3>
      {destination.data?.destination && <p className="sm:col-span-3">Current project: {destination.data.destination.project}</p>}
      <Label>Space ID<Input name="spaceId" required /></Label><Label>Project<Input name="project" required /></Label>
      <Label>Arize API key<Input name="apiKey" type="password" autoComplete="off" required /></Label>
      {trace.error && <p role="alert" className="sm:col-span-3">{trace.error.message}</p>}
      <div className="flex gap-2 sm:col-span-3"><Button type="submit" disabled={trace.isPending}>Save destination</Button>
        {destination.data?.destination && <Button type="button" variant="destructive" onClick={() => trace.mutate(null)} disabled={trace.isPending}>Disable export</Button>}</div>
    </form></Disclosure>;
}

function EventBindings({ agentId }: { agentId: string }) {
  const path = { agentId };
  const key = ["agent-events",agentId];
  const events = useQuery({ queryKey: ["events","agent-options"],queryFn: async () => value(await api.GET("/api/v1/events")) });
  const bindings = useQuery({ queryKey: key,queryFn: async () => value(await api.GET("/api/v1/agents/{agentId}/events",{ params: { path } })) });
  const save = useMutation({ mutationFn: async ({ eventId,remove }: { eventId: string; remove?: boolean }) => value(remove
    ? await api.DELETE("/api/v1/agents/{agentId}/events/{eventId}",{ params: { path: { agentId,eventId } } })
    : await api.PUT("/api/v1/agents/{agentId}/events/{eventId}",{ params: { path: { agentId,eventId } } })),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: key }); }, });
  return <div className="space-y-3"><form className="flex flex-wrap items-end gap-2" onSubmit={event => {
    event.preventDefault(); save.mutate({ eventId: String(new FormData(event.currentTarget).get("event")) });
  }}><Label>Launch on Event<Select name="event" required defaultValue=""><option value="">Select an Event</option>{events.data?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Label>
    <Button type="submit" disabled={save.isPending}>Add Event</Button></form>
    {bindings.data?.items.map(({ eventId }) => <div className="flex flex-wrap items-center gap-2" key={eventId}>
      <span>{events.data?.find(item => item.id === eventId)?.name ?? eventId}</span><Button disabled={save.isPending} onClick={() => save.mutate({ eventId,remove: true })}>Remove Event</Button></div>)}
    {(save.error || bindings.error || events.error) && <p role="alert">{(save.error || bindings.error || events.error)?.message}</p>}
  </div>;
}

export function AgentsPage() {
  const navigate = useNavigate();
  const [editor,setEditor] = useState<Agent | "new">();
  const [eventsFor,setEventsFor] = useState<string>();
  const agents = useQuery({ queryKey: keys.agents,queryFn: async () => value(await api.GET("/api/v1/agents")) });
  const connections = useQuery({ queryKey: keys.connections,queryFn: async () => value(await api.GET("/api/v1/agent-connections")) });
  const roles = useQuery({ queryKey: keys.roles,queryFn: async () => value(await api.GET("/api/v1/agent-roles")) });
  const [cursor,setCursor] = useState<string>();
  const runs = useQuery({ queryKey: [...keys.runs,cursor],queryFn: async () => value(await api.GET("/api/v1/agent-runs",{ params: { query: { cursor } } })),refetchInterval: 5000 });
  const launch = useMutation({ mutationFn: async (agent: Agent) => value(await api.POST("/api/v1/agents/{agentId}/runs",{
    params: { path: { agentId: agent.id } },body: { idempotencyKey: crypto.randomUUID() }, })),
    onSuccess: ({ taskId }) => { void navigate({ to: "/agents/runs/$runId",params: { runId: taskId } }); }, });
  const archive = useMutation({ mutationFn: async (agent: Agent) => value(await api.DELETE("/api/v1/agents/{agentId}",{
    params: { path: { agentId: agent.id },query: { revision: agent.revision } }, })),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: keys.agents }); }, });
  const error = agents.error || roles.error || connections.error || runs.error || launch.error || archive.error;
  return <Page><PageHeader title="Agents"><Button variant="primary" onClick={() => setEditor("new")}>New Agent</Button></PageHeader>
    <TeamSetup roles={roles.data?.items ?? []} />
    {error && <p role="alert" className="my-4">{error.message}</p>}
    {editor && <AgentEditor key={editor === "new" ? "new" : editor.id} agent={editor === "new" ? undefined : editor} close={() => setEditor(undefined)} agents={agents.data?.items ?? []} roles={roles.data?.items ?? []} connections={connections.data?.items ?? []} />}
    <div className="mt-6 grid gap-4">{agents.data?.items.map(agent => <Card key={agent.id}>
      <div className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="font-semibold">{agent.name}</h2><p className="text-sm">{agent.model} · revision {agent.revision}</p></div>
        {agent.archivedAt ? <Badge>Archived</Badge> : <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={launch.isPending} onClick={() => launch.mutate(agent)}>Run Agent</Button>
          <Button onClick={() => setEditor(agent)}>Edit</Button><Button onClick={() => setEventsFor(eventsFor === agent.id ? undefined : agent.id)}>Events</Button>
          <Button variant="destructive" disabled={archive.isPending} onClick={() => archive.mutate(agent)}>Archive</Button>
        </div>}</div>{eventsFor === agent.id && <EventBindings agentId={agent.id} />}
    </Card>)}</div>{agents.data && !agents.data.items.length && <p className="my-4">No Agents yet.</p>}
    <Card className="mt-6"><h2 className="font-semibold">Run history</h2>
      {runs.data?.items.length ? <ul className="mt-3 space-y-3">{runs.data.items.map(run => <li className="flex flex-wrap items-center gap-3" key={run.taskId}>
        <Link className={link} to="/agents/runs/$runId" params={{ runId: run.taskId }}>{run.agentName} · {new Date(run.createdAt).toLocaleString()}</Link><Badge>{run.status.replaceAll("_"," ")}</Badge>
      </li>)}</ul> : <p className="mt-3">No Agent runs yet.</p>}
      <div className="mt-3 flex gap-2">{cursor && <Button onClick={() => setCursor(undefined)}>Recent runs</Button>}
        {runs.data?.nextCursor && <Button onClick={() => setCursor(runs.data?.nextCursor ?? undefined)}>Older runs</Button>}</div>
    </Card>
  </Page>;
}
