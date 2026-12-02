import { defineConfig } from "vitest/config";

// Drives the real `pusher-js` client against an in-process server that speaks
// the Pusher wire protocol. Runs in Node, which also proves the Core is DOM-free.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
