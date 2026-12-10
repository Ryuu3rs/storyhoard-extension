import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// App.svelte is not mounted under vitest, so these pin the refresh wiring at source level.
const app = readFileSync(fileURLToPath(new URL("../entrypoints/app/App.svelte", import.meta.url)), "utf8")

describe("app live refresh wiring", () => {
    it("refreshes the library only while the tab is visible, plus once on every return to it", () => {
        expect(app).toMatch(
            /subscribeLiveWhenVisible\(\["library", "chapters", "progress", "all"\], \(\) => void refresh\(\), \{\s*everyShow: true\s*\}\)/
        )
        expect(app).not.toMatch(/\bsubscribeLive\(/)
        expect(app).not.toMatch(/addEventListener\("visibilitychange"/)
    })

    it("reloads site sessions only while the tab is visible", () => {
        expect(app).toContain('subscribeLiveWhenVisible(["siteSessions"], () => void loadSiteSessions())')
    })
})
