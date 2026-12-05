import { relations } from "drizzle-orm";

import { tenants, members } from "./identity-schema";
import { connections } from "../credentials/storage/schema";
export const tenantRelations = relations(tenants, ({ many }) => ({ members: many(members), connections: many(connections) }));
