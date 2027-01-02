import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { compile, compileModule } from "svelte/compiler"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"
import { MODERN_DEXIE } from "./src/build/modern-dexie"
import { EvenParts } from "./test-support/even-parts"

// UI stores are `.svelte.ts` modules: once the TypeScript is stripped, Svelte compiles their runes for the
// client, and tests get the client runtime too, so a store's reactivity is what the tests exercise. A
// `.svelte` component compiles for the client as well, for a test that mounts it in a parsed document.
export function svelteModules(): Plugin {
    const clientEntry = join(dirname(createRequire(import.meta.url).resolve("svelte")), "index-client.js")
    return {
        name: "amr:svelte-modules",
        enforce: "post",
        config: () => ({ resolve: { alias: [{ find: /^svelte$/, replacement: clientEntry }] } }),
        transform(code, id) {
            const path = id.split("?")[0] ?? ""
            if (path.endsWith(".svelte")) {
                const { js } = compile(code, { filename: id, generate: "client", css: "injected" })
                return { code: js.code, map: js.map }
            }
            if (!/\.svelte(\.test)?\.[jt]s$/.test(path)) return null
            const { js } = compileModule(code, { filename: id, generate: "client" })
            return { code: js.code, map: js.map }
        }
    }
}

// Large test libraries are slow in fake-indexeddb itself; the stand-in explains why and changes nothing else. The
// database library above it is the file the builds ship.
export function fastIndexedDb(): Plugin {
    const replacement = fileURLToPath(new URL("./test-support/fast-fake-indexeddb.mjs", import.meta.url))
    return {
        name: "amr:fast-indexed-db",
        config: () => ({ resolve: { alias: [{ find: /^fake-indexeddb\/auto$/, replacement }, MODERN_DEXIE] } })
    }
}

// Only there to end a test that hangs. Many tests load the module they check, which on a busy machine takes longer
// than vitest's 5 s; tests that limit speed measure processor time themselves.
export const HANG_LIMIT_MS = 30_000

// Tests make many short-lived rows. With more room for those, Node cleans up far less often.
export const ROOM_FOR_NEW_VALUES = "--max-semi-space-size=64"

export default defineConfig({
    plugins: [svelteModules(), fastIndexedDb()],
    test: {
        testTimeout: HANG_LIMIT_MS,
        hookTimeout: HANG_LIMIT_MS,
        execArgv: [ROOM_FOR_NEW_VALUES],
        sequence: { sequencer: EvenParts }
    }
})
