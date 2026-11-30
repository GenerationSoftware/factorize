import { describe, expect, it } from "vitest";
import { childFitsParent, grantsDispatch } from "../src/agents/application/workload-grants";

const read = {tenantId: "a", connectionId: "first", tool: "fixture", operation: "read"};
const write = {...read, connectionId: "second", operation: "write"};
const ceiling = {tenantId: "a", roleId: "role", grants: [read, write]};

describe("workload role ceiling", () => {
  it("requires an entire tuple both at launch and at dispatch", () => {
    expect(grantsDispatch(ceiling, ceiling, read)).toBe(true);
    const different = {...read, operation: "write"};
    expect(grantsDispatch(ceiling, ceiling, different)).toBe(false);
    expect(grantsDispatch(ceiling, {...ceiling, grants: [...ceiling.grants, different]}, different)).toBe(false);
    expect(grantsDispatch(ceiling, {...ceiling, grants: [write]}, read)).toBe(false);
  });

  it("fails closed on role deletion, substitution and tenant mismatch", () => {
    expect(grantsDispatch(ceiling, undefined, read)).toBe(false);
    expect(grantsDispatch(ceiling, {...ceiling, roleId: "replacement"}, read)).toBe(false);
    expect(grantsDispatch(ceiling, {...ceiling, tenantId: "b"}, read)).toBe(false);
    expect(grantsDispatch(ceiling, ceiling, {...read, tenantId: "b"})).toBe(false);
  });

  it("bounds every child grant by the current and original parent grants", () => {
    const child = {...ceiling, roleId: "child", grants: [write]};
    expect(childFitsParent(ceiling, ceiling, child)).toBe(true);
    expect(childFitsParent(ceiling, {...ceiling, grants: [read]}, child)).toBe(false);
    expect(childFitsParent(ceiling, ceiling, {...child, tenantId: "b", grants: []})).toBe(false);
    expect(childFitsParent(ceiling, undefined, {...child, grants: []})).toBe(false);
  });
});
