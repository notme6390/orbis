import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: { alias: {
    "@orbis/money": path.resolve(__dirname, "packages/money/src/index.ts"),
    "@orbis/personal": path.resolve(__dirname, "packages/personal/src/index.ts"),
    "@orbis/business": path.resolve(__dirname, "packages/business/src/index.ts"),
  } },
  test: { include: ["packages/**/__tests__/**/*.test.ts"] },
});
