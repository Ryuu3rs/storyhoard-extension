import { defineConfig } from "vitest/config"
import { fastIndexedDb, svelteModules } from "./apps/extension/vitest.config"

export default defineConfig({
    plugins: [svelteModules(), fastIndexedDb()],
    test: {
        include: ["packages/*/src/**/*.test.ts", "apps/extension/src/**/*.test.ts"],
        exclude: ["**/node_modules/**", "**/archive/**", "**/tooling/**"],
        environment: "node",
        coverage: {
            provider: "v8",
            include: ["packages/*/src/**/*.ts", "apps/extension/src/**/*.ts"],
            exclude: ["**/*.test.ts", "**/node_modules/**", "**/__fixtures__/**", "**/*.d.ts"]
        }
    }
})
