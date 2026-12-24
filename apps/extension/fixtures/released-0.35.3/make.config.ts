import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"
import { fastIndexedDb, svelteModules } from "../../vitest.config"

// Code under .v0353 sees the workspace packages of its own version.
function ownPackages(): Plugin {
    return {
        name: "released-packages",
        enforce: "pre",
        resolveId(source, importer) {
            const root = /^(.*\/\.v0353)\//.exec(importer?.replaceAll("\\", "/") ?? "")?.[1]
            if (!root || !source.startsWith("@amr/")) return null
            const path = `${root}/packages/${source.slice("@amr/".length)}/src/index.ts`
            return existsSync(path) ? path : null
        }
    }
}

export default defineConfig({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    plugins: [ownPackages(), svelteModules(), fastIndexedDb()],
    server: { fs: { strict: false } },
    test: { include: ["fixtures/released-0.35.3/make-*.ts"], testTimeout: 120_000 }
})
