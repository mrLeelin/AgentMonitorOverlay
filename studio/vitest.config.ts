import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const src = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "./builtin-loader.js": fileURLToPath(new URL("./packages/host/src/builtin-loader.test-support.ts", import.meta.url)),
      "@amo-studio/protocol": src("protocol"),
      "@amo-studio/testkit": src("testkit"),
      "@amo-studio/updates/electron": fileURLToPath(new URL("./packages/updates/src/electron.ts", import.meta.url)),
      "@amo-studio/updates": src("updates"),
      // Before the package itself: an alias matches as a prefix.
      "@amo-studio/locate/download": fileURLToPath(new URL("./packages/locate/src/download.ts", import.meta.url)),
      "@amo-studio/locate": src("locate"),
      "@amo-studio/traymenu": src("traymenu"),
      "@amo-studio/host/reviewer": fileURLToPath(new URL("./packages/host/src/reviewer-host.ts", import.meta.url)),
      "@amo-studio/host": src("host"),
      "@amo-studio/reviewer": src("reviewer"),
    },
  },
  test: {
    // scripts/: the release scripts' testable parts (release-manifest.mjs).
    include: ["packages/*/src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // A node:test smoke against a running android-fixture.mjs (node --test), not a vitest suite: vitest finds none in it and fails the run.
    exclude: [...configDefaults.exclude, "scripts/android-fixture.test.mjs"],
  },
});
