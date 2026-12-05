import { z } from "zod";

export const integrationRemovalKind = z.enum(["linear", "exe", "amp", "github", "cloudflare", "fly", "bearer"]);
export const integrationRemovalTarget = z.strictObject({ kind: integrationRemovalKind, id: z.string().min(1).max(128) });
export const integrationRemovalConfirmation = integrationRemovalTarget.extend({ fingerprint: z.string().min(1).max(128), confirmImpact: z.boolean() });
const object = z.object({id: z.string(), name: z.string()});
export const integrationRemovalPreview = z.object({
  fingerprint: z.string(), needsConfirmation: z.boolean(),
  clients: z.array(object), workloads: z.array(object.extend({revoked: z.boolean()})),
});
export type IntegrationRemovalTarget = z.infer<typeof integrationRemovalTarget>;
