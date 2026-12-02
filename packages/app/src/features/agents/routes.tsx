import { createRoute, lazyRouteComponent, redirect, type AnyRootRoute } from "@tanstack/react-router";
import { queryClient } from "../../shared/query-client";
import { sessionQuery } from "../auth/session";

export function agentRoutes(root: AnyRootRoute) {
  const beforeLoad = async ({ location }: { location: { href: string } }) => {
    if (!(await queryClient.ensureQueryData(sessionQuery)).authenticated) {
      throw redirect({ to: "/auth/login",search: { returnTo: location.href,token: undefined } });
    }
  };
  return [
    createRoute({ getParentRoute: () => root,path: "/agents",beforeLoad,component: lazyRouteComponent(() => import("./agents"),"AgentsPage") }),
    createRoute({ getParentRoute: () => root,path: "/agents/runs/$runId",beforeLoad,component: lazyRouteComponent(() => import("./run"),"AgentRunPage") }),
  ];
}
