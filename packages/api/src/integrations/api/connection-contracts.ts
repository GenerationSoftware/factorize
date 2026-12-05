import { z } from "zod";
import { okResult } from "../../transport/rest/result-contracts";

export const exeConnection = z.object({ connectionId: z.string(), credentialStatus: z.literal("connected") });
export const ampConnection = z.object({ connectionId: z.string(), project: z.string(), apiBaseUrl: z.string().optional() });
export const integrationStatus = z.object({ linear: z.object({ organizationName: z.string().nullable(), viewerEmail: z.string().nullable() }).nullable(), clickup: z.object({ teamName: z.string().nullable() }).nullable(), exe: exeConnection.nullable(), exeConnections: z.array(exeConnection), ampConnections: z.array(ampConnection) });
export const savedExe = okResult.extend({ connectionId: z.string() });
export const savedAmp = okResult.extend({ connectionId: z.string() });
