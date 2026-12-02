import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

const themeSource = readFileSync(new URL("./src/shared/theme-init.js", import.meta.url), "utf8");
const themeAsset = `assets/theme-init-${createHash("sha256").update(themeSource).digest("hex").slice(0, 12)}.js`;
export default defineConfig({
  plugins: [tailwindcss(), {
    name: "factorize-initial-theme",
    // A classic blocking script must precede CSS; module scripts are deferred.
    transformIndexHtml() { return [{ tag: "script", attrs: { src: "/" + themeAsset }, injectTo: "head-prepend" }]; },
    generateBundle() { this.emitFile({ type: "asset", fileName: themeAsset, source: themeSource }); },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/" + themeAsset) return next();
        response.setHeader("Content-Type", "application/javascript"); response.end(themeSource);
      });
    },
  }, {
    name: "factorize-build-version",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string") return;

        // Include the complete build so CSS, lazy routes, and shell-only changes
        // all produce a new version.
        const hash = createHash("sha256");
        for (const filename of Object.keys(bundle).sort()) {
          const file = bundle[filename];
          const content = file.type === "asset" ? file.source : file.code;
          hash.update(`${filename}:${Buffer.byteLength(content)}:`).update(content);
        }
        const version = hash.digest("hex");
        index.source = index.source.replace("</head>", `  <meta name="factorize-build" content="${version}">\n  </head>`);
      },
    },
  }],
  // No server environment variables are exposed to browser bundles.
  envPrefix: [],
  server: {
    https: existsSync(new URL("../../.dev-certs/key.pem", import.meta.url)) ? { key: readFileSync(new URL("../../.dev-certs/key.pem", import.meta.url)), cert: readFileSync(new URL("../../.dev-certs/cert.pem", import.meta.url)) } : undefined,
    // Keep Host and Origin together for the backend's same-origin checks.
    // Run the API with APP_ORIGIN=https://localhost:5173 for local browser work.
    proxy: Object.fromEntries(
      ["/api", "/oauth", "/auth", "/authorize", "/device", "/webhooks", "/internal", "/mcp", "/healthz", "/.well-known"].map(
        path => [path, {
          target: "https://localhost:8787", changeOrigin: false, secure: false,
          bypass(request) {
            // Native-auth and consent/device GET screens are owned by Vite.
            // Provider callbacks, legacy POST forms and protocols stay on the API.
            if (request.method === "GET" && /^(?:\/authorize|\/device)(?:\?|$)/.test(request.url ?? "")) return "/index.html";
            if (request.method === "GET" && /^\/auth\/(?:login|signup|password-reset|verify(?:\/request)?)(?:\?|$)/.test(request.url ?? "")) return "/index.html";
          },
        }],
      ),
    ),
  },
});
