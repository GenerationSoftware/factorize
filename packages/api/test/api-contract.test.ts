import { describe, expect, it } from "vitest";
import { API_ROUTES, generateOpenApi, matchApiOperation } from "../src/api-contract";

describe("REST contract", () => {
  it("omits Events, Triggers and their delivery routes", () => {
    for (const path of ["/api/v1/events", "/api/v1/triggers", "/api/v1/event-subscriptions", "/api/v1/webhooks/deliveries"]) {
      expect(matchApiOperation("GET", path)).toBeUndefined();
      expect(generateOpenApi().paths).not.toHaveProperty(path);
    }
    const openapi = generateOpenApi();
    expect(Object.keys(openapi.paths)).toEqual([...new Set(API_ROUTES.map(route => route.path))]);
    expect(JSON.stringify(openapi)).not.toMatch(/TriggerInput|triggers:(read|write)/);
  });
});

describe("capability route registries", () => {
  it("contains one declaration per operation and keeps fixed paths separate from parameterized paths", () => {
    const keys = API_ROUTES.map(route => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(matchApiOperation("POST", "/api/v1/proxy-payloads/append")?.route.path).toBe("/api/v1/proxy-payloads/append");
    expect(matchApiOperation("GET", "/api/v1/proxy-payloads/append")?.params).toEqual({ handle: "append" });
  });
});
