import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// App.svelte is not mounted under vitest, so these pin the refresh wiring at source level.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const app = read("../entrypoints/app/App.svelte")
const statsSection = read("../entrypoints/app/sections/StatsSection.svelte")
const settingsSection = read("../entrypoints/app/sections/SettingsSection.svelte")
const dataSection = read("../entrypoints/app/sections/DataSection.svelte")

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

describe("app section loading", () => {
    const body = (name: string) => {
        const start = app.indexOf(`async function ${name}() {`)
        expect(start).toBeGreaterThan(-1)
        return app.slice(start, app.indexOf("\n    }\n", start))
    }

    it("does not request stats on load or refresh, only marks them stale", () => {
        for (const name of ["load", "refresh"]) {
            expect(body(name)).not.toContain("stats:get")
            expect(body(name)).toContain("statsVersion += 1")
        }
        expect(app).not.toContain("stats:get")
    })

    it("loads the Stats section only once Stats is opened", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/StatsSection\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/StatsSection\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(nav\.section === "Stats" && !StatsSection\) \{\s*void import\("\.\/sections\/StatsSection\.svelte"\)/
        )
        expect(app).toMatch(
            /\{:else if nav\.section === "Stats"\}\s*\{#if StatsSection\}\s*<StatsSection\s+\{statsVersion\}/
        )
    })

    it("loads the Activity section only once Activity is opened", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/ActivitySection\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/ActivitySection\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(nav\.section === "Activity" && !ActivitySection\) \{\s*void import\("\.\/sections\/ActivitySection\.svelte"\)/
        )
        expect(app).toMatch(/\{:else if nav\.section === "Activity"\}\s*\{#if ActivitySection\}\s*<ActivitySection\s/)
        expect(app).not.toContain("history:list")
    })

    it("loads the Settings section only once Settings is opened, and it saves through the settings store", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/SettingsSection\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/SettingsSection\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(nav\.section === "Settings" && !SettingsSection\) \{\s*void import\("\.\/sections\/SettingsSection\.svelte"\)/
        )
        expect(app).toMatch(/\{:else if SettingsSection\}\s*<SettingsSection\s/)
        expect(settingsSection).not.toContain("settings:update")
        expect(settingsSection).toContain("settingsStore.update(patch)")
    })

    it("loads the Data section only once Data is opened, and it owns the import, export and snapshot calls", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/DataSection\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/DataSection\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(nav\.section === "Data" && !DataSection\) \{\s*void import\("\.\/sections\/DataSection\.svelte"\)/
        )
        expect(app).toMatch(/\{:else if nav\.section === "Data"\}\s*\{#if DataSection\}\s*<DataSection\s/)
        for (const type of ["data:export", "data:import", "data:backup:list", "data:backup:restore", "import:reader"]) {
            expect(app).not.toContain(`type: "${type}"`)
            expect(dataSection).toContain(`type: "${type}"`)
        }
        expect(dataSection).not.toContain('nav.section !== "Data"')
    })

    it("reloads snapshots in an open Data section after a pull from the restore banner", () => {
        expect(app).toMatch(/account\.pullGist\(async \(\) => \{[^}]*backupsVersion \+= 1/)
        expect(dataSection).toMatch(
            /if \(backupsVersion === backupsSeenVersion\) return\s*backupsSeenVersion = backupsVersion\s*void loadBackups\(\)/
        )
    })
    it("requests stats from the open Stats section, once per stale mark", () => {
        expect(statsSection.match(/type: "stats:get"/g)).toHaveLength(1)
        expect(statsSection).toMatch(
            /if \(statsVersion !== statsLoadedVersion\) \{\s*statsLoadedVersion = statsVersion\s*void sendRuntimeMessage<typeof stats>\(\{ type: "stats:get" \}\)/
        )
    })
})
