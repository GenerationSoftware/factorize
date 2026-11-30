import { z } from "zod";
import {
  route,
  jsonSchema,
  type RouteContract,
} from "../../transport/rest/route-contract";
import { redemption } from "../application/session";
import { grantRef, grantInput } from "../application/grants";

const receipt = z.strictObject({
  tenant: z.uuid(),
  workload: z.uuid(),
  attachment: z.uuid(),
  secret: z.string(),
});
function doc(summary: string, schema: z.ZodType) {
  return {
    summary,
    responses: {
      "200": {
        description: summary,
        content: {
          "application/json": { schema: jsonSchema(schema, "output") },
        },
      },
    },
  };
}
export const portableRoutes = [
  route(
    "POST",
    "/api/v1/workloads/grants",
    "vms:edit",
    doc("Create a portable workload grant from the operator's effective workload permissions", grantRef),
    (service, { body }) => service.portableGrants.create(body),
    { body: grantInput },
  ),
  route(
    "POST",
    "/api/v1/workloads/grants/{grantId}/enrollments",
    "vms:edit",
    doc("Issue a two-minute single-use portable enrollment", receipt),
    (service, { params }) => service.portableGrants.enroll(params.grantId),
    { ownerSession: true, parameters: grantRef },
  ),
  route(
    "DELETE",
    "/api/v1/workloads/grants/{grantId}",
    "vms:edit",
    doc("Revoke a portable workload grant", z.object({ revoked: z.boolean() })),
    (service, { params }) => service.portableGrants.revoke(params.grantId),
    { ownerSession: true, parameters: grantRef },
  ),
  ...["redeem", "heartbeat", "disconnect"].map((action) =>
    route(
      "POST",
      "/api/v1/workloads/" + action,
      [],
      {
        ...doc(
          "Authenticate portable workload " + action,
          z.object({ active: z.boolean() }),
        ),
        security: [{attachmentProof:[]}],
        description:
          "Requires an ES256 X-Factorize-Attachment-Proof bound to the exact request. See docs/portable-workloads.md.",
      },
      async () => {
        throw new Error("Attachment proof required");
      },
      {body:action==="redeem"?redemption:z.strictObject({}),maxBodyBytes:2048},
    ),
  ),
] satisfies RouteContract[];
