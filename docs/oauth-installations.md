# OAuth client connections and permissions

A connection is one installation of an OAuth client authorized by an owner in
one team. The registered client ID or callback alone does not identify it.
On a client-initiated Reconnect, choose the existing named connection in the
Factorize consent page. Creating a separate connection is the default. Only
compatible client IDs and matching callbacks can be selected. The old
credential is replaced only when the new authorization is successfully
exchanged for a token. Abandoning the flow leaves the old credential alone.

Save additions and removals in **Clients** to update the active connection.
The owner-approved changes apply on the next request. Existing OAuth tokens
keep their issued scope claims. Provider restrictions still apply.

Device authorization creates a separate connection. Factorize adopts legacy
OAuth grants individually. An older grant without callback information cannot
be selected as an exact callback match.
