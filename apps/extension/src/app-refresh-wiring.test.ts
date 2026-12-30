import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// App.svelte is not mounted under vitest, so these pin the refresh wiring at source level.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const app = read("../entrypoints/app/App.svelte")
const statsSection = read("../entrypoints/app/sections/StatsSection.svelte")
const settingsSection = read("../entrypoints/app/sections/SettingsSection.svelte")
const dataSection = read("../entrypoints/app/sections/DataSection.svelte")
const sourcesSection = read("../entrypoints/app/sections/SourcesSection.svelte")
const discoverSection = read("../entrypoints/app/sections/DiscoverSection.svelte")
const titleDrawer = read("../entrypoints/app/sections/TitleDrawer.svelte")
const librarySection = read("../entrypoints/app/sections/LibrarySection.svelte")

describe("app change refresh wiring", () => {
    it("refreshes the library only while the tab is visible, plus once on every return to it", () => {
        const store = read("./ui/stores/library.svelte.ts")
        expect(store).toMatch(
            /subscribeChangesWhenVisible\(\s*LIBRARY_TABLES,\s*batch => \{\s*if \(!batch\) onChange\(\)\s*else if \(wakesLibrary\(batch\)\) onChange\(batch\)\s*\},\s*\{ debounceMs: PAGE_DEBOUNCE_MS, everyShow: true \}\s*\)/
        )
        expect(app).toContain("unsubscribeLibraryChanges = libraryStore.listen(batch => void refresh(batch))")
        expect(app).toMatch(
            /async function refresh\(batch\?: ChangeBatch\) \{\s*const \[current, nextSettings\] = await Promise\.all\(\[\s*libraryStore\.update\(batch\),/
        )
        expect(app).not.toMatch(/\bsubscribeChanges(WhenVisible)?\(/)
        expect(app).not.toMatch(/\bsubscribeLive(WhenVisible)?\(/)
        expect(app).not.toMatch(/addEventListener\("visibilitychange"/)
    })

    it("reloads site sessions only while the tab is visible, from the open Sources section", () => {
        expect(sourcesSection).toContain('subscribeChangesWhenVisible(["siteSessions"], () => void loadSiteSessions())')
        expect(app).not.toContain("site-session:list")
    })
})

describe("app section loading", () => {
    const body = (name: string) => {
        const start = app.indexOf(`async function ${name}(`)
        expect(start).toBeGreaterThan(-1)
        return app.slice(start, app.indexOf("\n    }\n", start))
    }

    it("does not request stats on load or refresh, only marks them stale", () => {
        for (const name of ["readPage", "refresh"]) {
            expect(body(name)).not.toContain("stats:get")
            expect(body(name)).toContain("statsVersion += 1")
        }
        expect(body("load")).toContain("await readPage()")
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
        expect(settingsSection).toContain('import { updateSetting } from "../../../src/ui/save-setting"')
        expect(read("./ui/save-setting.ts")).toContain("settingsStore.update(patch)")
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
    it("loads the Sources section only once Sources is opened, and hands it a popup's find request", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/SourcesSection\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/SourcesSection\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(
            /if \(nav\.section === "Sources" && !SourcesSection\) \{\s*void import\("\.\/sections\/SourcesSection\.svelte"\)/
        )
        expect(app).toMatch(/\{:else if nav\.section === "Sources"\}\s*\{#if SourcesSection\}\s*<SourcesSection\s/)
        for (const type of ["sources:ping", "source:find-titles", "source:move", "source:rename", "source:remove"]) {
            expect(app).not.toContain(`type: "${type}"`)
            expect(sourcesSection).toContain(`type: "${type}"`)
        }
        expect(app).toMatch(
            /nav\.section = "Sources"\s*window\.history\.replaceState\([^)]*\)\s*sourcesFindOn = findOn/
        )
        expect(sourcesSection).toMatch(
            /if \(!findOn\) return\s*const sourceId = findOn\s*onfindstarted\(\)\s*void findTitlesHere\(sourceId\)/
        )
        expect(sourcesSection).not.toContain('nav.section === "Sources"')
    })

    it("loads the Discover section before the first paint when it is the start page, else on first open", () => {
        const main = read("../entrypoints/app/main.ts")
        const loader = read("../entrypoints/app/discover-section.ts")
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/DiscoverSection\.svelte"/m)
        expect(main).not.toContain("DiscoverSection.svelte")
        expect(loader.match(/import\("\.\/sections\/DiscoverSection\.svelte"\)/g)).toHaveLength(1)
        expect(main).toMatch(/if \(section === "Discover"\) await loadDiscoverSection\(\)/)
        expect(main).toMatch(/Promise\.all\(\[primeSidebarCollapsed\(\), startSection\]\)\.then\(\(\) =>\s*mount\(App/)
        expect(app).toContain("let DiscoverSection = $state.raw(loadedDiscoverSection())")
        expect(app).toMatch(
            /if \(nav\.section === "Discover" && !DiscoverSection\) \{\s*void loadDiscoverSection\(\)\.then/
        )
        expect(app).toMatch(/\{#if nav\.section === "Discover"\}\s*\{#if DiscoverSection\}\s*<DiscoverSection\s/)
    })

    it("loads the Library section before the first paint when it is the start page, else on first open", () => {
        const main = read("../entrypoints/app/main.ts")
        const loader = read("../entrypoints/app/library-section.ts")
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/LibrarySection\.svelte"/m)
        expect(main).not.toContain("LibrarySection.svelte")
        expect(loader.match(/import\("\.\/sections\/LibrarySection\.svelte"\)/g)).toHaveLength(1)
        expect(main).toMatch(/else if \(section === "Library"\) await loadLibrarySection\(\)/)
        expect(app).toContain("let LibrarySection = $state.raw(loadedLibrarySection())")
        expect(app).toMatch(
            /if \(nav\.section === "Library" && !LibrarySection\) \{\s*void loadLibrarySection\(\)\.then/
        )
        expect(app).toMatch(/\{:else if nav\.section === "Library"\}\s*\{#if LibrarySection\}\s*<LibrarySection\s/)
    })

    it("lets the Library section own its bulk, row and tool actions while App keeps the shared row actions", () => {
        for (const type of ["chapter:adjacent", "chapter:track", "library:merge", "library:metadata:backfill"]) {
            expect(app).not.toContain(`type: "${type}"`)
            expect(librarySection).toContain(`type: "${type}"`)
        }
        expect(app).not.toContain("statusRequests(")
        expect(librarySection).toContain("statusRequests(")
        for (const fn of ["read", "rate", "remove", "markCaughtUp", "openInBrowser", "openInReader", "changeTags"]) {
            expect(app).toMatch(new RegExp(`\\n    (async )?function ${fn}\\(`))
        }
        expect(librarySection).toContain("onMount(() => void suggestionsStore.loadNextInSeries())")
        expect(librarySection).not.toContain('nav.section === "Library"')
        expect(app).not.toContain("seriesRequestedForVisit")
    })

    it("keeps the Library's filters and loaded rows while another page shows", () => {
        const moduleScript = librarySection.slice(0, librarySection.indexOf("</script>"))
        for (const state of ["query", "librarySort", "genreFilter", "libraryFilter", "libraryLimit", "libraryView"]) {
            expect(moduleScript).toMatch(new RegExp(`\\n    let ${state} = \\$state`))
        }
        expect(librarySection).toMatch(
            /if \(key === pagingKey\) return\s*pagingKey = key\s*libraryLimit = libraryPageSize/
        )
    })

    it("lets the Discover section own its searches and rails, and hands it requests from other pages", () => {
        for (const type of [
            "catalog:search",
            "catalog:offer",
            "catalog:site-chapters",
            "search:other-names",
            "manga:chapters",
            "library:add",
            "discover:weeb",
            "community:trending"
        ]) {
            expect(app).not.toContain(`type: "${type}"`)
            expect(discoverSection).toContain(`type: "${type}"`)
        }
        expect(app).not.toContain('name: "search-stream"')
        expect(discoverSection).toContain('name: "search-stream"')
        for (const request of ["{ search: q }", "{ find: title,", "{ similar: title }"]) {
            expect(app).toContain(`discoverRequest = ${request}`)
        }
        expect(discoverSection).toMatch(
            /onMount\(\(\) => \{\s*void loadSuggestions\(false\)\s*void suggestionsStore\.loadNextInSeries\(\)\s*void loadCommunityReads\(\)\s*void loadWeebDiscover\(\)/
        )
        expect(discoverSection).toMatch(/const asked = request\s*if \(!asked\) return/)
        expect(discoverSection).not.toContain('nav.section === "Discover"')
    })

    it("fetches the title drawer when the page is idle and on any open, so a title never waits on it", () => {
        expect(app).not.toMatch(/^\s*import (?!type )[\w{}, ]+ from "\.\/sections\/TitleDrawer\.svelte"/m)
        expect(app.match(/import\("\.\/sections\/TitleDrawer\.svelte"\)/g)).toHaveLength(1)
        expect(app).toMatch(/requestIdleCallback\(loadTitleDrawer, \{ timeout: 2000 \}\)/)
        expect(app).toMatch(/if \(detailManga && !TitleDrawer\) loadTitleDrawer\(\)/)
        expect(app).toMatch(
            /\{#if detailManga\}\s*\{#if TitleDrawer\}\s*<TitleDrawer\s+bind:library=\{libraryStore\.rows\}\s+bind:detailManga\s/
        )
        expect(app).toContain("nav.handleOpenTitle(")
    })

    it("lets the title drawer own its merge, mirrors, notes and per-title settings", () => {
        expect(titleDrawer).toContain('type: "library:merge"')
        for (const type of [
            "work:record-mirrors",
            "library:note",
            "library:nsfw",
            "library:reading-prefs",
            "manga:genres",
            "community:manga-stats"
        ]) {
            expect(app).not.toContain(`type: "${type}"`)
            expect(titleDrawer).toContain(`type: "${type}"`)
        }
        expect(titleDrawer).toMatch(/onDestroy\(\(\) => \{\s*void saveNote\(\)\s*tagDraft = ""/)
        expect(titleDrawer).toMatch(/<script lang="ts">[\s\S]*let noteDraft = \$state\(openNote\("", undefined\)\)/)
    })

    // "Find a site" once only scrolled to the sources section. On a title with no site that section is already
    // the top of the drawer, so the click did nothing at all.
    it("starts the find-a-site flow from the drawer's Find a site and Fix source buttons", () => {
        const findSource = read("../entrypoints/app/FindSource.svelte")
        expect(titleDrawer).not.toContain("scrollIntoView")
        expect(titleDrawer).toMatch(
            /onclick=\{\(\) => detailManga && nav\.findSite\(detailManga\.id\)\}\s*>Find a site</
        )
        expect(titleDrawer).toMatch(
            /onclick=\{\(\) => detailManga && nav\.findSite\(detailManga\.id\)\}\s*>Fix source</
        )
        expect(titleDrawer).toMatch(/onDestroy\(\(\) => \{[^}]*nav\.dropFindSite\(\)/)
        expect(findSource).toMatch(
            /\$effect\(\(\) => \{\s*if \(nav\.findSiteFor !== manga\.id\) return\s*untrack\(\(\) => \{\s*if \(nav\.takeFindSite\(manga\.id\)\) startFromAsk\(\)/
        )
        expect(findSource).toMatch(/function startFromAsk\(\) \{[\s\S]*?scrollIntoView[\s\S]*?void findSource\(\)/)
    })

    it("offers Find a site on a Discover title that is in the library with no site, above the drawer", () => {
        expect(discoverSection).toMatch(
            /function findSiteFor\(entry: LibraryManga\) \{\s*clearSearch\(\)\s*nav\.findSite\(entry\.id\)/
        )
        expect(discoverSection).toMatch(/onclick=\{\(\) => findSiteFor\(ownedNoSite\)\}>Find a site</)
    })

    it("puts Search the web, then Search your sites, straight under Where to read, above every other option", () => {
        const at = (text: string) => {
            const index = discoverSection.indexOf(text)
            expect(index).toBeGreaterThan(-1)
            return index
        }
        const heading = at('<h3 class="where-heading">Where to read</h3>')
        const web = at("{@render webSearchRow(title)}")
        const sites = at(">Search your sites ↗</button>")
        const noSite = at("This title has no site of yours yet.")
        const official = at('<div class="where-row where-official">')
        expect([heading, web, sites, noSite, official]).toEqual(
            [heading, web, sites, noSite, official].sort((a, b) => a - b)
        )
        expect(discoverSection.match(/\{@render webSearchRow\(title\)\}/g)).toHaveLength(1)
    })

    it("searches only the sites in the user's own library with Search your sites", () => {
        expect(discoverSection).toMatch(
            /ownSiteHosts\(\s*library\s*\.filter\(entry => !hasNoSite\(entry\) && !isStillSample\(entry\)\)/
        )
        expect(discoverSection).toMatch(/siteSearchText\(selectedTitle\.title, ownSites\)/)
        expect(discoverSection).toMatch(/\{#if webSearchShown && ownSiteSearch\}/)
    })

    it("still stops a running find on page close after the Sources section is left", () => {
        expect(sourcesSection).toMatch(
            /<script module lang="ts">[\s\S]*window\.addEventListener\("pagehide", \(\) => \{\s*if \(findPanel\?\.phase === "looking"\) cancelFindOn\(findPanel\.sourceId\)[\s\S]*<\/script>\s*<script lang="ts">/
        )
    })
    it("requests stats from the open Stats section, once per stale mark", () => {
        expect(statsSection.match(/type: "stats:get"/g)).toHaveLength(1)
        expect(statsSection).toMatch(/if \(statsVersion !== statsLoadedVersion\) \{\s*void readNumbers\(\)/)
        expect(statsSection).toMatch(
            /async function readNumbers\(\) \{\s*statsLoadedVersion = statsVersion[\s\S]*?sendRuntimeMessage<typeof stats>\(\{ type: "stats:get" \}\)/
        )
    })
})
