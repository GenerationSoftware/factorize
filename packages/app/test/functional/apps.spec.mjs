import { test, expect } from "./fixtures.mjs";

test("Settings shows installed and registered apps on one page", async ({ page, origin }) => {
  await page.route("**/api/v1/session", route => route.fulfill({ json: {
    authenticated: true, user: { id: "owner" }, team: { id: "team", name: "Team" }, capabilities: [],
  } }));
  await page.route("**/api/v1/app-connections", route => route.fulfill({ json: [
    { id: "connection", name: "Installed fixture", scopes: ["openid"] },
  ] }));
  await page.route("**/api/v1/apps", route => route.fulfill({ json: [
    { id: "registration", name: "Registered fixture", enabled: true, public: false },
  ] }));
  await page.goto(origin + "/apps?source=bookmark");
  await expect(page).toHaveURL(origin + "/settings/apps?source=bookmark");
  const dashboard = page.getByRole("navigation", { name: "Dashboard navigation" });
  await expect(dashboard.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(dashboard.getByRole("link", { name: "Apps", exact: true })).toHaveCount(0);
  const settings = page.getByRole("navigation", { name: "Settings", exact: true });
  await expect(settings.getByRole("link", { name: "Apps" })).toHaveAttribute("href", "/settings/apps");
  await expect(page.getByRole("heading", { name: "Apps", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Installed apps" }).getByText("Installed fixture")).toBeVisible();
  await expect(page.getByRole("region", { name: "Registered apps" }).getByText("Registered fixture")).toBeVisible();
});

test("retired Events and Triggers have no application routes", async ({ page, origin }) => {
  await page.route("**/api/v1/session", route => route.fulfill({ json: { authenticated: false } }));
  for (const path of ["/events", "/triggers", "/triggers/new"]) {
    await page.goto(origin + path);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  }
});
