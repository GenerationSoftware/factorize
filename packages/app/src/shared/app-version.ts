const buildSelector = 'meta[name="factorize-build"]';
const reloadKey = "factorize-build-reload";
const versionPattern = /^[a-f0-9]{64}$/;

export function watchAppVersion() {
  const current = document.querySelector<HTMLMetaElement>(buildSelector)?.content;
  if (!current || !versionPattern.test(current)) return;

  let checking = false;
  let reloading = false;
  async function checkVersion() {
    if (checking || reloading || document.visibilityState !== "visible") return;
    checking = true;
    try {
      const response = await fetch("/", {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return;
      const shell = new DOMParser().parseFromString(await response.text(), "text/html");
      const latest = shell.querySelector<HTMLMetaElement>(buildSelector)?.content;
      if (!latest || latest === current || !versionPattern.test(latest) || document.visibilityState !== "visible") return;

      // During propagation, a reload could still receive the old shell.
      const attempt = `${current}:${latest}`;
      try {
        if (sessionStorage.getItem(reloadKey) === attempt) return;
        sessionStorage.setItem(reloadKey, attempt);
      } catch {
        // Storage may be disabled. Still refresh when a new build is confirmed.
      }
      reloading = true;
      window.location.reload();
    } catch {
      // Transient failures leave the current page in place until the next check.
    } finally {
      checking = false;
    }
  }

  window.addEventListener("focus", checkVersion);
  window.addEventListener("pageshow", checkVersion);
  document.addEventListener("visibilitychange", checkVersion);
  window.addEventListener("vite:preloadError", checkVersion);
  window.setInterval(checkVersion, 60_000);
  void checkVersion();
}
