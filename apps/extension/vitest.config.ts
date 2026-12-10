import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { compileModule } from "svelte/compiler"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"

// UI stores are `.svelte.ts` modules: once the TypeScript is stripped, Svelte compiles their runes for the
// client, and tests get the client runtime too, so a store's reactivity is what the tests exercise.
export function svelteModules(): Plugin {
    const clientEntry = join(dirname(createRequire(import.meta.url).resolve("svelte")), "index-client.js")
    return {
        name: "amr:svelte-modules",
        enforce: "post",
        config: () => ({ resolve: { alias: [{ find: /^svelte$/, replacement: clientEntry }] } }),
        transform(code, id) {
            if (!/\.svelte(\.test)?\.[jt]s$/.test(id.split("?")[0] ?? "")) return null
            const { js } = compileModule(code, { filename: id, generate: "client" })
            return { code: js.code, map: js.map }
        }
    }
}

export default defineConfig({
    plugins: [svelteModules()]
})
