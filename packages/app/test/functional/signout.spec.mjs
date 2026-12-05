import assert from "node:assert/strict";
import { expect, test } from "./fixtures.mjs";

for (const [layout, viewport] of [["desktop", { width: 1200, height: 900 }], ["mobile", { width: 390, height: 844 }]]) {
  test(`${layout} sign-out opens the public landing and Back cannot restore protected data`, async ({ page, origin }) => {
    await page.setViewportSize(viewport);
    let active = true, signedOutClientReads = 0;
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    await page.route("**/api/v1/session", route => route.fulfill({ json: active ? {
      authenticated: true, user: { id: "owner-a", email: "owner@example.test" },
      team: { id: "workspace-a", name: "Private Workspace", role: "owner" },
      capabilities: ["team:read","integrations:read"], expiresAt,
    } : { authenticated: false } }));
    await page.route("**/api/v1/access/authorized-clients", route => {
      if (!active) {
        signedOutClientReads++;
        return route.fulfill({ status: 401, json: { error: { message: "Sign in required." } } });
      }
      return route.fulfill({ json: [{
        grantId: "private", clientId: "private", clientName: "Private client marker", scopes: [],
        authorizationDate: "2026-12-01T10:00:00Z", expiresAt: null,
      }] });
    });
    await page.route("**/api/v1/team-permissions", route => route.fulfill({ json: [] }));
    await page.route("**/api/v1/auth/logout", route => {
      active = false;
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(origin + "/");
    await expect(page.getByRole("heading", { name: "Private Workspace" })).toBeVisible();
    const dashboard = page.getByRole("navigation", { name: "Dashboard navigation" });
    await dashboard.getByRole("link", { name: "Clients", exact: true }).click();
    await expect(page.getByText("Private client marker").first()).toBeVisible();
    await dashboard.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Permissions" })).toBeVisible();

    await page.getByRole("button", { name: "Your account", exact: true }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page).toHaveURL(origin + "/");
    await expect(page.getByRole("heading", { name: "Welcome to Factorize" })).toBeVisible();
    await expect(dashboard).toHaveCount(0);
    assert.equal(await page.evaluate(() => localStorage.length), 0);

    await page.goBack();
    await expect(page).toHaveURL(/\/auth\/login(?:\?|$)/);
    await expect(page.getByText("Private client marker")).toHaveCount(0);
    await expect(dashboard).toHaveCount(0);
    assert.equal(signedOutClientReads, 0);
  });
}
