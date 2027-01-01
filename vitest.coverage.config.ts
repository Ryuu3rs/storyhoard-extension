import { defineConfig } from "vitest/config"
import { EvenParts } from "./apps/extension/test-support/even-parts"
import { fastIndexedDb, HANG_LIMIT_MS, ROOM_FOR_NEW_VALUES, svelteModules } from "./apps/extension/vitest.config"

export default defineConfig({
    plugins: [svelteModules(), fastIndexedDb()],
    test: {
        include: ["packages/*/src/**/*.test.ts", "apps/extension/src/**/*.test.ts"],
        exclude: ["**/node_modules/**", "**/archive/**", "**/tooling/**"],
        environment: "node",
        testTimeout: HANG_LIMIT_MS,
        hookTimeout: HANG_LIMIT_MS,
        execArgv: [ROOM_FOR_NEW_VALUES],
        sequence: { sequencer: EvenParts },
        coverage: {
            provider: "v8",
            include: ["packages/*/src/**/*.ts", "apps/extension/src/**/*.ts"],
            exclude: ["**/*.test.ts", "**/node_modules/**", "**/__fixtures__/**", "**/*.d.ts"]
        }
    }
})
