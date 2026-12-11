import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// App.svelte is not mounted under vitest, so these pin the refresh wiring at source level.
const app = readFileSync(fileURLToPath(new URL("../entrypoints/app/App.svelte", import.meta.url)), "utf8")

describe("app change refresh wiring", () => {
    it("refreshes the library only while the tab is visible, plus once on every return to it", () => {
        expect(app).toMatch(
            /subscribeChangesWhenVisible\(\s*LIBRARY_TABLES,\s*batch => \{\s*if \(!batch \|\| wakesLibrary\(batch\)\) void refresh\(\)\s*\},\s*\{ debounceMs: PAGE_DEBOUNCE_MS, everyShow: true \}\s*\)/
        )
        expect(app).not.toMatch(/\bsubscribeChanges\(/)
        expect(app).not.toMatch(/\bsubscribeLive(WhenVisible)?\(/)
        expect(app).not.toMatch(/addEventListener\("visibilitychange"/)
    })

    it("reloads site sessions only while the tab is visible", () => {
        expect(app).toContain('subscribeChangesWhenVisible(["siteSessions"], () => void loadSiteSessions())')
    })
})

describe("app stats loading", () => {
    const body = (name: string) => {
        const start = app.indexOf(`async function ${name}() {`)
        expect(start).toBeGreaterThan(-1)
        return app.slice(start, app.indexOf("\n    }\n", start))
    }

    it("does not request stats on load or refresh, only marks them stale", () => {
        for (const name of ["load", "refresh"]) {
            expect(body(name)).not.toContain("stats:get")
            expect(body(name)).toContain("statsStale = true")
        }
    })

    it("requests stats only from the Stats tab, once per stale mark", () => {
        expect(app.match(/type: "stats:get"/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(activeSection === "Stats" && statsStale\) \{\s*statsStale = false\s*void sendRuntimeMessage<typeof stats>\(\{ type: "stats:get" \}\)/
        )
    })
})
