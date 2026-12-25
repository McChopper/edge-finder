import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: the gSender SDK Vite plugin would
// otherwise run during tests and write vendor files into a dummy outDir.
export default defineConfig({
	test: { include: ["src/**/*.test.ts"], environment: "node" },
});
