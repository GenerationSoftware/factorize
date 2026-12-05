import { example } from "./helpers/docs-example";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { requestApiInput } from "../src/proxy/api/agent-api-contracts";
import { vmGrantInput } from "../src/vm-grants/api/vm-grant-contracts";

describe("canonical Factorize recipe inputs", () => {
  it("documents an isolated read without provider credentials or a request body", async () => {
    const body = requestApiInput.parse(await example("use-an-api", "request_api"));
    expect(body).toMatchObject({ method: "GET", path: "/sample" });
    expect(body.headers).toEqual({});
    expect(body.body).toBeUndefined();
  });

  it("documents enrollment of only an existing Machine and an explicit read grant", async () => {
    const body = vmGrantInput.parse(await example("vm-access", "grant_vm_permissions"));
    expect(body.target).toMatchObject({kind: "machine", requestKey: "hello-factorize-v1"});
    expect(body.permissions).toEqual({scopes: ["integrations:read"]});
  });

});
