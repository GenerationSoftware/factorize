import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type paths } from "factorize-api-client";
import { Dialog } from "../../shared/dialog";
import { Button } from "../../shared/ui";
import { messageOf } from "../auth/session";
import { clientsQuery } from "./queries";
import { PermissionPicker } from "./permission-picker";

export type AuthorizedClient = paths["/api/v1/access/authorized-clients"]["get"]["responses"][200]["content"]["application/json"][number];
export function ClientPermissions({ client: initialClient, close }: { client: AuthorizedClient; close: () => void }) {
  const cache = useQueryClient();
  // Keep the edited scope selection and its revision tied to the same snapshot.
  const [client] = useState(() => initialClient);
  const [allowed, setAllowed] = useState(() => client.availableScopes.filter(scope => client.scopes.includes(scope)));
  const save = useMutation({ retry: false, mutationFn: async () => {
    const { error } = await api.PUT("/api/v1/access/authorizations/{grantId}/permissions", { params: { path: { grantId: client.grantId } }, body: { scopes: allowed, expectedRevision: client.revision } });
    if (error) throw new Error(messageOf(error));
  }, onSuccess: close, onSettled: () => cache.invalidateQueries({ queryKey: clientsQuery.queryKey }) });
  return <Dialog title={`Permissions for ${client.clientName}`} close={close}>
    <form className="grid gap-3" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
      <p className="text-sm">Changes apply to this connection as soon as you save.</p>
      <PermissionPicker options={client.availableScopes.map(scope => ({ scope, label: client.scopeLabels[scope] ?? scope }))}
        selected={allowed} onChange={setAllowed} disabled={save.isPending} />
      {save.error && <p role="alert">{save.error.message}</p>}
      <Button type="submit" variant="primary" disabled={save.isPending}>Save permissions</Button>
    </form>
  </Dialog>;
}
