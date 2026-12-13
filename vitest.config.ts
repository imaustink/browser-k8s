import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

// Unit tests: test/**/*.test.ts, in Node (jsdom where a file asks for it).
// unkernel needs a browser, so the modules that import it get a stub.
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      include: ["test/**/*.test.ts"],
      environment: "node",
      alias: { unkernel: new URL("./test/stubs/unkernel.ts", import.meta.url).pathname },
    },
  }),
);
