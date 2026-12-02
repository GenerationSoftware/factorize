import { test, expect } from "./fixtures.mjs";

test("reloads the current deep link only after confirming a different app build", async ({ page, origin }) => {
  const url = origin + "/auth/login?source=release-check&expired=false#signin";
  const nextVersion = "a".repeat(64);
  const build = page.locator('meta[name="factorize-build"]');
  let shellStatus = 503;
  let newerBuild = false;
  let navigations = 0;

  await page.route("**/api/v1/session", route => route.fulfill({ json: { authenticated: false } }));
  await page.route(origin + "/**", async route => {
    const request = route.request();
    if (request.isNavigationRequest()) navigations++;
    if (request.isNavigationRequest() || request.url() === origin + "/") {
      if (!request.isNavigationRequest() && shellStatus !== 200) return route.fulfill({ status: shellStatus });
      if (newerBuild) {
        const response = await route.fetch();
        const body = (await response.text()).replace(/(name="factorize-build" content=")[a-f0-9]{64}/, `$1${nextVersion}`);
        return route.fulfill({ response, body });
      }
    }
    return route.fallback();
  });

  const firstCheck = page.waitForResponse(origin + "/");
  await page.goto(url);
  expect((await firstCheck).status()).toBe(503);
  await expect(build).toHaveAttribute("content", /^[a-f0-9]{64}$/);
  expect(navigations).toBe(1);

  shellStatus = 200;
  newerBuild = true;
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(build).toHaveAttribute("content", nextVersion, { timeout: 250 });
  }).toPass({ timeout: 5_000 });
  await expect(page).toHaveURL(url);
  expect(navigations).toBe(2);
});
