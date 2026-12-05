import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Card, Page } from "../shared/ui";
import { sessionQuery } from "../features/auth/session";
export function MigrationIndex() {
  const session = useQuery(sessionQuery);
  if (session.data?.authenticated) return <Page>
    <h1 className="mb-6">{session.data.team.name ?? "Your workspace"}</h1>
    <ul className="grid gap-3 sm:grid-cols-3">
      <li><Card><Link to="/clients">Clients</Link></Card></li>
      <li><Card><Link to="/workloads">Workloads</Link></Card></li>
      <li><Card><Link to="/settings/apps">Apps</Link></Card></li>
    </ul>
  </Page>;
  return <Page className="mx-auto max-w-3xl p-6"><Card className="mx-auto my-8 max-w-xl"><p className="mb-2 text-xs font-semibold uppercase tracking-widest text-factorize-700">Your software factory</p><h1>Welcome to Factorize</h1><p className="mb-6 text-slate-600 dark:text-slate-400">Connect your tools and manage access for clients, workloads, and apps.</p>{session.isPending && <p role="status">Loading your account…</p>}{session.error && <p role="alert">{session.error.message}</p>}<p className="mt-4"><Link to="/auth/login">Sign in</Link> · <Link to="/auth/signup">Create an account</Link></p><p className="mt-4"><a href="https://factorize.sh">About Factorize</a></p></Card></Page>;
}
