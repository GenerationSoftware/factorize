import { Button, Input, Select, Label, Card } from "../../shared/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "factorize-api-client";
import { tokensQuery } from "./queries";
import { AccountSettingsLayout } from "../settings/navigation";
import { messageOf } from "../auth/session";

import { useTeamPermissions } from "./permissions";
import { PermissionPicker } from "./permission-picker";

export function ApiKeyCreate() {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const permissions = useTeamPermissions();
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["team:read"]);
  const [expiryDays, setExpiryDays] = useState<7 | 30 | 90>(30);
  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      const { data, error } = await api.POST("/api/v1/access-tokens", { body: { name, scopes, expiryDays } });
      if (!data || error) throw new Error(messageOf(error));
      const { token, ...metadata } = data;
      setSecret(token);
      return metadata;
    },
    onSuccess: async () => { setName(""); await cache.invalidateQueries({ queryKey: tokensQuery.queryKey }); },
  });
  return <AccountSettingsLayout title="Create API key">
    <Link to="/settings/api-keys" className="text-sm font-semibold">← API keys</Link>
    {secret ? <Card role="status" className="mt-5 border p-4">
      <p>Copy this key now. It will only be displayed once.</p>
      <pre className="break-all whitespace-pre-wrap" aria-label="One-time API key">{secret}</pre>
      <div className="flex flex-wrap gap-2"><Button onClick={() => void navigator.clipboard.writeText(secret)}>Copy key</Button><Button onClick={() => void navigate({ to: "/settings/api-keys" })}>Dismiss key</Button></div>
    </Card> : <form className="my-4 grid gap-3" onSubmit={e => { e.preventDefault(); if (permissions.data && !create.isPending && scopes.length) create.mutate(); }}>
      <Label>Key name <Input required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></Label>
      {permissions.isPending && <p role="status">Loading permissions…</p>}
      {permissions.error && <p role="alert">{permissions.error.message}</p>}
      {permissions.data && <PermissionPicker options={permissions.data.filter(row => row.available)
        .map(row => ({ scope: row.scope, label: row.label ?? row.name }))}
        selected={scopes} onChange={setScopes} disabled={create.isPending} />}
      <Label>Expiry <Select value={expiryDays} onChange={e => setExpiryDays(Number(e.target.value) as 7 | 30 | 90)}>{[7, 30, 90].map(days => <option key={days} value={days}>{days} days</option>)}</Select></Label>
      {create.error && <p role="alert">{create.error.message}</p>}
      <Button variant="primary" disabled={create.isPending || !permissions.data || !scopes.length}>{create.isPending ? "Creating…" : "Create key"}</Button>
    </form>}
  </AccountSettingsLayout>;
}
