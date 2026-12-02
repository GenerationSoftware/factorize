import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, type paths } from "factorize-api-client";
import { Badge, Button, Card, Input, Label, Page, PageHeader } from "../../shared/ui";
import { queryClient } from "../../shared/query-client";
import { messageOf } from "../auth/session";

type Answer = paths["/api/v1/agent-runs/{runId}/input"]["post"]["requestBody"]["content"]["application/json"]["inputResponses"][string];
const ongoing = (status?: string) => status === "working" || status === "input_required";
export function AgentRunPage() {
  const { runId } = useParams({ strict: false }) as { runId: string };
  const key = ["agent-run",runId], params = { path: { runId } };
  const run = useQuery({ queryKey: key,queryFn: async ({ signal }) => {
    const { data,error } = await api.GET("/api/v1/agent-runs/{runId}",{ params,signal });
    if (error || !data) throw new Error(messageOf(error));
    return data;
  }, refetchInterval: query => ongoing(query.state.data?.status) ? 1000 : false });
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: key }); };
  const input = useMutation({ mutationFn: async ({ id,answer }: { id: string; answer: Answer }) => {
    const { error } = await api.POST("/api/v1/agent-runs/{runId}/input",{ params,body: { inputResponses: { [id]: answer } } });
    if (error) throw new Error(messageOf(error));
  },onSuccess: refresh });
  const cancel = useMutation({ mutationFn: async () => {
    const { error } = await api.POST("/api/v1/agent-runs/{runId}/cancel",{ params });
    if (error) throw new Error(messageOf(error));
  },onSuccess: refresh });
  const detail = run.data;
  return <Page><Link to="/agents" className="mb-4 inline-block underline">Back to Agents</Link>
    <PageHeader title={detail ? `${detail.agentName} run` : "Agent run"}>{detail && ongoing(detail.status) && <Button variant="destructive" disabled={cancel.isPending || detail.statusMessage === "Cancelling"} onClick={() => cancel.mutate()}>Cancel run</Button>}</PageHeader>
    {run.isPending && <p role="status">Loading run…</p>}
    {(run.error || input.error || cancel.error) && <p role="alert">{(run.error || input.error || cancel.error)?.message}</p>}
    {detail && <div className="grid gap-4">
      <Card><div role="status" className="flex flex-wrap items-center gap-3"><Badge>{detail.status.replaceAll("_"," ")}</Badge><span>{detail.statusMessage}</span></div>
        {detail.task.error && <p className="mt-3" role="alert">{detail.task.error.message}</p>}
        {detail.task.result?.content.map((content,index) => <p className="mt-3 whitespace-pre-wrap break-words" key={index}>{content.text}</p>)}
      </Card>
      {Object.entries(detail.task.inputRequests ?? {}).map(([id,request]) => <Card key={id}><h2 className="font-semibold">Input required</h2>
        <p className="mt-2 whitespace-pre-wrap break-words">{request.params.message}</p>
        <form className="mt-3 space-y-3" onSubmit={event => {
          event.preventDefault();
          const content: Record<string,string> = {};
          new FormData(event.currentTarget).forEach((value,key) => { content[key] = String(value); });
          input.mutate({ id,answer: { action: "accept",content } });
        }}>{Object.entries(request.params.requestedSchema.properties).map(([name,field]) => <Label key={name}>{field.title ?? name}<Input name={name} required maxLength={4000} /></Label>)}
          <div className="flex gap-2"><Button type="submit" variant="primary" disabled={input.isPending}>{Object.keys(request.params.requestedSchema.properties).length ? "Send answer" : "Approve"}</Button>
            <Button type="button" disabled={input.isPending} onClick={() => input.mutate({ id,answer: { action: "decline" } })}>Decline</Button></div>
        </form>
      </Card>)}
      <Card><h2 className="font-semibold">Run configuration</h2><p className="mt-2">{detail.configuration.model} · revision {detail.configuration.revision}</p>
        <p className="mt-2 whitespace-pre-wrap break-words">{detail.configuration.prompt}</p>
        {detail.pinnedSkills.length > 0 && <ul className="mt-3 break-all">{detail.pinnedSkills.map(skill => <li key={skill.uri}>{skill.uri} · {skill.digest}</li>)}</ul>}
      </Card>
      {detail.childRunIds && detail.childRunIds.length > 0 && <Card><h2 className="font-semibold">Child runs</h2><ul className="mt-3 space-y-2">
        {detail.childRunIds.map(id => <li key={id}><Link className="underline" to="/agents/runs/$runId" params={{ runId: id }}>{id}</Link></li>)}
      </ul></Card>}
      <Card><h2 className="font-semibold">Activity</h2><p className="mt-2">{detail.usage.inputTokens} input tokens · {detail.usage.outputTokens} output tokens{detail.usage.costUsd !== null && ` · $${detail.usage.costUsd.toFixed(6)}`}</p>
        {detail.traceExport && <p className="mt-2">Trace export: {detail.traceExport.state}{detail.traceExport.rejectedSpans && ` (${detail.traceExport.rejectedSpans} rejected spans)`}</p>}
        <ul className="mt-3 space-y-3">{detail.tools.map((tool,index) => <li key={index}>{tool.name} · {tool.status}{tool.durationMs !== undefined && ` · ${tool.durationMs} ms`}</li>)}</ul>
        {detail.messages.map((message,index) => <div className="mt-3" key={index}><p className="font-semibold capitalize">{message.role}</p><p className="whitespace-pre-wrap break-words">{message.text}{message.truncated && "…"}</p></div>)}
      </Card>
    </div>}
  </Page>;
}
