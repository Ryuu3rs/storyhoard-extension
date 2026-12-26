<script module lang="ts">
    import { tick, type Snippet } from "svelte"
    import type { LibraryManga } from "../../../src/ui/row-types"
    import { readableError, readableFailure, sendRuntimeMessage } from "../../../src/runtime"
    import { sourceOrigins } from "../../../src/features/sources/permissions"
    import { groupSearchResultsIntoWorks } from "../../../src/features/discover/search-grouping"
    import {
        catalogKey,
        type CatalogSearchResult,
        type CatalogMediaType,
        type CatalogTitle,
        type OfficialOffer
    } from "../../../src/features/discover/catalog-search"
    import {
        hostOnDomains,
        indexLibrary,
        matchNames,
        ownSiteHosts,
        ownedEntry,
        resultIsTitle,
        siteSearchHosts,
        siteSearchNote,
        siteSearchUrl,
        titleFacts
    } from "../../../src/features/discover/search-view"
    import {
        OFFICIAL_SITES_DEFAULT,
        getCachedOfficialSites,
        isOfficialUrl,
        type OfficialSite
    } from "../../../src/features/sources/official-sources"
    import type { Suggestion } from "../../../src/features/discover/suggestions"
    import {
        discoverItemAsTitle,
        isColdStartLibrary,
        planToReadRequest,
        withoutOwned,
        type WeebDiscover,
        type WeebDiscoverItem,
        type WeebDiscoverRail
    } from "../../../src/features/discover/weeb-discover"
    import {
        WEB_SEARCH_PERMISSION,
        runWebSearch,
        siteSearchText,
        webSearchAvailable,
        webSearchText
    } from "../../../src/features/discover/web-search"
    import { coverCrossOrigin, proxiedCoverUrl } from "../../../src/features/library/cover-crossorigin"
    import { openExternal } from "../../../src/ui/open-external"
    import { account } from "../../../src/ui/stores/account.svelte"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { updateSetting } from "../../../src/ui/save-setting"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import { SUGGESTIONS_PAGE, suggestions as suggestionsStore } from "../../../src/ui/stores/suggestions.svelte"
    import { copyText } from "../../../src/ui/copy-text"
    import { keepFocusIn } from "../../../src/ui/focus-trap"
    import { uniqueBy } from "../../../src/ui/unique"
    import { normalizeTitle } from "@amr/normalize"
    import { hasNoSite } from "../../../src/features/titles/find-source"
    import { isStillSample } from "../../../src/core/sample-rows"
    import { normTitle } from "../../../src/features/titles/reconcile-match"

    // A search or a focus asked for from another page (a Library row, a suggestion card, the title drawer),
    // carried out once this section is showing.
    export type DiscoverRequest = { search: string } | { find: string; searchTitles?: string[] } | { similar: string }

    // Discover's picks come from the suggestions store, which the Library's "Next in your series" shares.
    const suggestions = $derived(suggestionsStore.list)
    const suggestionsLoading = $derived(suggestionsStore.loading)
    const suggestionsFailed = $derived(suggestionsStore.failed)
    const visibleNextInSeries = $derived(suggestionsStore.visibleNextInSeries)
    function loadSuggestions(force: boolean) {
        return suggestionsStore.load(force)
    }
    const settings = $derived(settingsStore.value)
    const sourceName = sources.name

    let browseQuery = $state("")
    export type SearchResult = {
        sourceId: string
        sourceMangaId: string
        title: string
        url: string
        coverUrl?: string
        latestChapter?: string
        altTitles?: string[]
    }
    let searchResults = $state<SearchResult[]>([])
    let searchLoading = $state(false)
    // True once a search has been run this session and not yet cleared. Keeps the results
    // popover open even when a search settles with zero matches, so the "No results" message
    // shows instead of the popover silently unmounting (searchResults stays empty then).
    let hasSearched = $state(false)
    let searchTotal = $state(0)
    let searchSettled = $state(0)
    let expandedSourceGroups = $state<Set<string>>(new Set())
    // The first source to return results this search; auto-expanded until the user toggles a group.
    let autoExpandSourceId = $state<string | null>(null)
    // Search-result view: ON collapses the same work across mirrors into one card
    // carrying a source chip per mirror; OFF restores today's per-source grouping.
    let groupDuplicates = $state(true)
    function toggleSourceGroup(sourceId: string) {
        const next = new Set(expandedSourceGroups)
        if (next.has(sourceId)) next.delete(sourceId)
        else next.add(sourceId)
        expandedSourceGroups = next
    }
    let selectedManga = $state<{ title: string } | null>(null)
    let mangaChapters = $state<Array<{ id: string; title: string; chapter?: string; url: string }>>([])
    let chaptersLoading = $state(false)
    // True while the chapter list or global search results are showing on Home - the
    // continue-reading/recently-added shelves aren't relevant then and would otherwise
    // render directly underneath with no separation, reading as a layout glitch.
    const searchActive = $derived(
        Boolean(selectedManga) ||
            (browseQuery.trim().length > 0 && (searchLoading || searchResults.length > 0 || hasSearched))
    )

    // Search popover, step one: which title the user means (the shared catalog). Step two, once a
    // title is picked: where to read it - officially, in the library, on the user's own sites.
    let catalogResults = $state<CatalogTitle[]>([])
    let catalogLoading = $state(false)
    let catalogUnavailable = $state(false)
    let catalogFor = ""
    // The term the site results currently belong to: the user's search, or a picked title's name.
    let siteResultsFor = ""
    let selectedTitle = $state<CatalogTitle | null>(null)
    let selectedTitleOffer = $state<OfficialOffer | null>(null)
    // Set when the title page was opened from a weeb.ltd Discover rail, so going back returns to Discover.
    let titleFromRail = $state(false)
    let webSearchMessage = $state("")
    let webSearchShown = $state(true)
    let webSearchCopied = $state(false)
    // Sites the user reads on most come first; the rest of their sources wait behind "+N more".
    const SITE_CHIPS_SHOWN = 8
    let allSiteChips = $state(false)
    let showAllSiteResults = $state(false)
    let brokenCovers = $state<Set<string>>(new Set())
    // The other names of the picked title, tried in turn when a site search under its main name finds nothing.
    let titleNameQueue: string[] = []

    function markCoverBroken(url: string | null) {
        if (url) brokenCovers = new Set(brokenCovers).add(url)
    }

    async function runCatalogSearch(term: string) {
        catalogFor = term
        catalogLoading = true
        catalogUnavailable = false
        catalogResults = []
        try {
            const found = await sendRuntimeMessage<CatalogSearchResult>({ type: "catalog:search", term })
            if (catalogFor === term) {
                catalogResults = found.results
                catalogUnavailable = found.unavailable === true
            }
        } catch {
            if (catalogFor === term) {
                catalogResults = []
                catalogUnavailable = true
            }
        } finally {
            if (catalogFor === term) catalogLoading = false
        }
    }

    // Back from a title's page to the grid. The site results under the grid must be the user's own search
    // again, not the picked title's.
    function backToTitles() {
        const opener = titleOpener
        if (titleFromRail) {
            clearSearch()
        } else {
            selectedTitle = null
            selectedTitleOffer = null
            titleNameQueue = []
            const query = browseQuery.trim()
            if (query.length >= SEARCH_MIN_LENGTH && catalogFor !== query) doSearch()
            else if (query && siteResultsFor !== query) siteSearch(query)
            else tryNextOtherName()
        }
        restoreFocus(opener)
    }

    // The title view is a modal dialog: opening it moves focus in, and leaving it gives focus back to the
    // card that opened it, found again by key since a search card is drawn anew when the grid comes back.
    let titleDialog = $state<HTMLElement>()
    let titleBack = $state<HTMLButtonElement>()
    let titleHeading = $state<HTMLElement>()
    let titleOpener: string | null = null

    function restoreFocus(opener: string | null) {
        void tick().then(() => {
            const card = opener ? document.querySelector<HTMLElement>(`[data-opener="${CSS.escape(opener)}"]`) : null
            ;(card ?? document.querySelector<HTMLElement>(".home-search input"))?.focus()
        })
    }

    function openTitle(title: CatalogTitle, opener: string | null = null) {
        // A search still waiting on the last keystroke would close this title when it starts.
        cancelPendingSearch()
        selectedTitle = title
        titleOpener = opener
        void tick().then(() => titleBack?.focus())
        // The stored title is a state proxy of a fresh object (a rail item), so the offer check compares to it.
        const shown = selectedTitle
        selectedTitleOffer = null
        webSearchMessage = ""
        showAllSiteResults = false
        titleNameQueue = title.altTitles.filter(name => /[a-z]/i.test(name)).slice(0, 3)
        siteSearch(title.title)
        const id = title.workId ?? title.anilistId
        if (id !== null) {
            void sendRuntimeMessage<OfficialOffer | null>({ type: "catalog:offer", id })
                .then(offer => {
                    if (selectedTitle === shown) selectedTitleOffer = offer
                })
                .catch(() => {})
        }
    }

    const selectedTitleNames = $derived(selectedTitle ? matchNames(selectedTitle) : [])
    const selectedTitleSiteResults = $derived(
        selectedTitle
            ? searchResults
                  .filter(result => resultIsTitle(result.title, selectedTitleNames, result.altTitles))
                  .sort((a, b) => Number(isOfficialUrl(b.url)) - Number(isOfficialUrl(a.url)))
            : []
    )
    type SiteChapters =
        | { state: "checking" }
        | { state: "done"; count: number; latest?: number; latestAt?: number }
        | { state: "failed" }
    let siteChapters = $state<Record<string, SiteChapters>>({})
    let comparingSites = $state(false)

    // Reads each site's chapter list for the title in view, one site after another, so a site that is
    // behind or has stopped shows before the title is tracked.
    async function compareSiteChapters() {
        if (comparingSites) return
        comparingSites = true
        try {
            for (const result of selectedTitleSiteResults) {
                const key = resultKey(result)
                if (siteChapters[key]?.state === "done") continue
                siteChapters = { ...siteChapters, [key]: { state: "checking" } }
                try {
                    const summary = await sendRuntimeMessage<{ count: number; latest?: number; latestAt?: number }>({
                        type: "catalog:site-chapters",
                        sourceId: result.sourceId,
                        sourceMangaId: result.sourceMangaId,
                        url: result.url
                    })
                    siteChapters = { ...siteChapters, [key]: { state: "done", ...summary } }
                } catch {
                    siteChapters = { ...siteChapters, [key]: { state: "failed" } }
                }
            }
        } finally {
            comparingSites = false
        }
    }

    function updatedAgo(at: number): string {
        const days = Math.floor((Date.now() - at) / 86_400_000)
        if (days <= 0) return "updated today"
        if (days === 1) return "updated yesterday"
        if (days < 60) return `updated ${days} days ago`
        return `updated ${new Date(at).toLocaleDateString()}`
    }

    function siteChaptersText(info: SiteChapters | undefined, latestChapter: string | undefined): string {
        if (!info) return latestChapter ? `Latest ch ${latestChapter}` : ""
        if (info.state === "checking") return "Checking…"
        if (info.state === "failed") return "Couldn't read its chapters"
        const parts = [`${info.count} ch`]
        if (info.latest !== undefined) parts.push(`up to ${info.latest}`)
        if (info.latestAt !== undefined) parts.push(updatedAgo(info.latestAt))
        return parts.join(" · ")
    }

    let officialSites = $state<readonly OfficialSite[]>(OFFICIAL_SITES_DEFAULT)

    // Only one search-stream port should ever be in flight - a new search (typed or
    // submitted) disconnects whatever the previous one started so rapid typing doesn't
    // pile up concurrent streaming searches.
    let searchPort: ReturnType<typeof browser.runtime.connect> | null = null
    let searchDebounceHandle: ReturnType<typeof setTimeout> | null = null
    const SEARCH_DEBOUNCE_MS = 450
    const SEARCH_MIN_LENGTH = 3

    // The same series under its other names (Demon Slayer, Kimetsu no Yaiba). Sites index one or the other, so
    // when the site search finds nothing it is repeated under these, in turn. The box and the weeb.ltd titles
    // stay on what was searched for: only a click on a name changes them.
    let otherNames = $state<string[]>([])
    let otherNamesFor = ""
    let nextOtherName = 0
    // The other name the site results on show came from, or null when they are for the searched name.
    let resultsUnderName = $state<string | null>(null)
    async function offerOtherNames() {
        const term = catalogFor
        if (!term || otherNamesFor === term || browseQuery.trim() !== term) return
        otherNamesFor = term
        const names = await sendRuntimeMessage<string[]>({ type: "search:other-names", term }).catch(
            () => [] as string[]
        )
        if (otherNamesFor !== term) return
        otherNames = [...new Set(names)]
        tryNextOtherName()
    }
    function tryNextOtherName() {
        if (selectedTitle || searchLoading || searchResults.length > 0) return
        if (browseQuery.trim() !== otherNamesFor) return
        const name = otherNames[nextOtherName]
        if (name === undefined) return
        nextOtherName += 1
        siteSearch(name, true)
    }
    // The name searched before takes the clicked one's place, so it is one click away again.
    function searchOtherName(name: string) {
        const before = otherNamesFor
        otherNames = otherNames.map(other => (other === name ? before : other))
        otherNamesFor = name
        browseQuery = name
        doSearch()
    }

    function cancelPendingSearch() {
        if (searchDebounceHandle) clearTimeout(searchDebounceHandle)
        searchDebounceHandle = null
    }

    function doSearch() {
        const query = browseQuery.trim()
        if (!query) return
        cancelPendingSearch()
        if (otherNamesFor !== query) {
            otherNames = []
            otherNamesFor = ""
        }
        selectedTitle = null
        selectedTitleOffer = null
        titleFromRail = false
        showAllSiteResults = false
        webSearchMessage = ""
        titleNameQueue = []
        void runCatalogSearch(query)
        siteSearch(query)
    }

    // Searches every site the extension can search, streaming results in as each one answers.
    function siteSearch(query: string, underOtherName = false) {
        if (searchPort) {
            searchPort.disconnect()
            searchPort = null
        }
        siteResultsFor = query
        resultsUnderName = underOtherName ? query : null
        if (!underOtherName) nextOtherName = 0
        searchLoading = true
        searchResults = []
        hasSearched = true
        searchAddMessage = ""
        autoExpandSourceId = null
        searchTotal = 0
        searchSettled = 0
        expandedSourceGroups = new Set()
        selectedManga = null

        const port = browser.runtime.connect({ name: "search-stream" })
        searchPort = port

        port.onMessage.addListener(
            (msg: { type: string; total?: number; results?: SearchResult[]; sourceId?: string }) => {
                // An answer already on its way when a newer search took over.
                if (searchPort !== port) return
                if (msg.type === "start") {
                    searchTotal = msg.total ?? 0
                } else if (msg.type === "partial" && msg.results) {
                    searchResults = uniqueBy([...searchResults, ...msg.results], resultKey)
                    // Pin the first source that returns results as the auto-expanded group, so
                    // the ungrouped view doesn't re-pick "first" (and collapse what the user is
                    // reading) every time searchBySource re-sorts by count on a later partial.
                    if (autoExpandSourceId === null && msg.results[0]) autoExpandSourceId = msg.results[0].sourceId
                } else if (msg.type === "settled") {
                    // One source finished (matched, empty, timed out, or errored). Count
                    // settlements, not partials, so "X/Y sources" reflects true progress.
                    searchSettled++
                } else if (msg.type === "done") {
                    searchLoading = false
                    port.disconnect()
                    searchPort = null
                    if (selectedTitle && selectedTitleSiteResults.length === 0 && titleNameQueue.length > 0) {
                        siteSearch(titleNameQueue.shift()!)
                        return
                    }
                    void offerOtherNames()
                    tryNextOtherName()
                }
            }
        )

        port.onDisconnect.addListener(() => {
            if (searchPort !== port) return
            searchLoading = false
            searchPort = null
        })

        port.postMessage({ type: "manga:search", query })
    }

    // Close the search popover and return to the normal Discover page: stop any in-flight
    // search, drop the query and every result, so nothing lingers underneath the suggestions.
    function clearSearch() {
        cancelPendingSearch()
        if (searchPort) {
            searchPort.disconnect()
            searchPort = null
        }
        browseQuery = ""
        otherNames = []
        otherNamesFor = ""
        resultsUnderName = null
        catalogFor = ""
        catalogResults = []
        catalogLoading = false
        catalogUnavailable = false
        siteResultsFor = ""
        selectedTitle = null
        selectedTitleOffer = null
        titleFromRail = false
        titleOpener = null
        showAllSiteResults = false
        titleNameQueue = []
        searchResults = []
        searchLoading = false
        hasSearched = false
        searchTotal = 0
        searchSettled = 0
        selectedManga = null
        mangaChapters = []
        searchAddMessage = ""
        autoExpandSourceId = null
        expandedSourceGroups = new Set()
    }

    // Jump from the Library filter to a full source search for the same term: switch to
    // Discover, seed the query, and run it so the results popover opens. Lets the Library
    // filter double as "find something new" when a title isn't in the list yet.
    function searchSourcesFor(term: string) {
        const q = term.trim()
        if (!q) return
        nav.section = "Discover"
        browseQuery = q
        doSearch()
    }

    // Debounced type-to-search: fires ~450ms after the user stops typing, once the
    // query is at least 3 characters. Enter/submit (doSearch called directly) always
    // fires immediately regardless of this timer or the minimum length. Emptying the
    // field closes the popover straight away rather than leaving stale results behind.
    function scheduleAutoSearch() {
        cancelPendingSearch()
        if (browseQuery.trim().length === 0) {
            clearSearch()
            return
        }
        searchDebounceHandle = setTimeout(() => {
            searchDebounceHandle = null
            if (browseQuery.trim().length >= SEARCH_MIN_LENGTH) doSearch()
        }, SEARCH_DEBOUNCE_MS)
    }

    // Generation guard (mirrors refreshGeneration): two chapter-list loads can be in flight
    // at once (the user opens result Y while X's slow load is pending). Without this, X's late
    // response would land into mangaChapters while selectedManga still shows Y - the header and
    // the chapter list would disagree, and "Read" would open the wrong series' chapter.
    let openResultSeq = 0
    // A source with a chapters API can list chapters; other sources open the manga page directly.
    async function openResult(result: SearchResult) {
        if (result.sourceId !== "mangadex") {
            openExternal(result.url)
            return
        }
        const seq = ++openResultSeq
        selectedManga = { title: result.title }
        chaptersLoading = true
        mangaChapters = []
        try {
            const chapters = await sendRuntimeMessage<typeof mangaChapters>({
                type: "manga:chapters",
                mangaId: result.sourceMangaId
            })
            if (seq !== openResultSeq) return // a newer openResult superseded this one
            mangaChapters = chapters
        } catch {
            if (seq === openResultSeq) mangaChapters = []
        } finally {
            if (seq === openResultSeq) chaptersLoading = false
        }
    }

    let addingResultKey = $state<string | null>(null)
    let searchAddMessage = $state("")

    function resultKey(result: SearchResult): string {
        return `${result.sourceId}:${result.sourceMangaId}`
    }

    // Cold-start editor picks: shown only when the library is empty and there are no
    // recommendations yet. Clicking one runs a full source search so it can be added.
    const EDITOR_PICKS = [
        "One Piece",
        "Chainsaw Man",
        "Jujutsu Kaisen",
        "Solo Leveling",
        "Berserk",
        "Vinland Saga",
        "Frieren",
        "One Punch Man",
        "Vagabond",
        "Oshi no Ko"
    ]
    // "Trending in the community": most-read titles across all opted-in users (public
    // aggregate). Owned titles are filtered out so it stays a discovery rail.
    let trending = $state<{ title: string; sourceId: string; count: number }[]>([])
    const communitySuggestions = $derived(suggestions.filter(s => s.community))
    // Suggestions-tab filters. Genre keys are lowercased; a suggestion must carry ALL
    // selected genres (AND narrowing). Community-only keeps just the "readers also read"
    // picks. Sort re-orders the already score-ranked list.
    let sugQuery = $state("")
    let sugGenres = $state<string[]>([])
    let sugCommunityOnly = $state(false)
    let sugSort = $state<"score" | "frequency" | "title">("score")
    const sugFiltersActive = $derived(sugQuery.trim() !== "" || sugGenres.length > 0 || sugCommunityOnly)
    // Distinct genres present across the current suggestions, most-common first, keeping the
    // first-seen casing for display. Drives the filter chip row.
    const suggestionGenreOptions = $derived.by(() => {
        const counts = new Map<string, { name: string; count: number }>()
        for (const s of suggestions) {
            const seen = new Set<string>()
            for (const g of s.genres ?? []) {
                const key = g.toLocaleLowerCase("en")
                if (seen.has(key)) continue
                seen.add(key)
                const e = counts.get(key)
                if (e) e.count += 1
                else counts.set(key, { name: g, count: 1 })
            }
        }
        return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    })
    const filteredSuggestions = $derived.by(() => {
        const q = sugQuery.trim().toLocaleLowerCase("en")
        const need = sugGenres
        const out = suggestions.filter(s => {
            if (sugCommunityOnly && !s.community) return false
            if (q && !s.title.toLocaleLowerCase("en").includes(q)) return false
            if (need.length > 0) {
                const have = new Set((s.genres ?? []).map(g => g.toLocaleLowerCase("en")))
                for (const g of need) if (!have.has(g)) return false
            }
            return true
        })
        // `suggestions` arrives already score-sorted; only re-sort for the other modes.
        if (sugSort === "frequency")
            out.sort((a, b) => b.frequency - a.frequency || b.score - a.score || a.title.localeCompare(b.title))
        else if (sugSort === "title") out.sort((a, b) => a.title.localeCompare(b.title))
        return out
    })
    function toggleSugGenre(key: string) {
        sugGenres = sugGenres.includes(key) ? sugGenres.filter(g => g !== key) : [...sugGenres, key]
        suggestionsStore.shown = SUGGESTIONS_PAGE
    }
    function clearSugFilters() {
        sugQuery = ""
        sugGenres = []
        sugCommunityOnly = false
        suggestionsStore.shown = SUGGESTIONS_PAGE
    }
    // weeb.ltd's public rails (trending, this season, staff and community picks) lead Discover; the personal
    // picks follow below them.
    let weebDiscover = $state<WeebDiscover | null>(null)
    let weebDiscoverLoading = $state(false)
    async function loadWeebDiscover() {
        weebDiscoverLoading = true
        try {
            weebDiscover = await sendRuntimeMessage<WeebDiscover>({ type: "discover:weeb" })
        } catch {
            // weeb.ltd unreachable: Discover simply shows no weeb.ltd rails this visit.
        } finally {
            weebDiscoverLoading = false
        }
    }
    // A rail item opens the same title page a search result does: where to read, official offers (asked for
    // only now), and Track on the user's own sites.
    function openDiscoverItem(item: WeebDiscoverItem, opener: string) {
        void sendRuntimeMessage({ type: "analytics:record", event: "discover_rail_open" }).catch(() => {})
        browseQuery = item.title
        otherNames = []
        otherNamesFor = item.title
        showAllSiteResults = false
        openTitle(discoverItemAsTitle(item), opener)
        titleFromRail = true
    }
    // The browser's own default search engine, in a new tab. The permission request is the first call so
    // the browser still sees the click.
    function searchTheWeb(text: string) {
        const granted = browser.permissions.request(WEB_SEARCH_PERMISSION).catch(() => false)
        webSearchMessage = ""
        void granted.then(async ok => {
            if (!ok) {
                webSearchMessage = "Web search needs the browser's search permission, which was not given."
                return
            }
            const api = (browser as unknown as { search?: Parameters<typeof runWebSearch>[0] }).search
            const done = await runWebSearch(api, text, import.meta.env.BROWSER)
            if (!done) webSearchMessage = "Couldn't open a web search in this browser."
        })
    }
    // A library title with no site yet opens in its drawer at the find-a-site flow. The search popover sits
    // above the drawer, so it closes first.
    function findSiteFor(entry: LibraryManga) {
        clearSearch()
        nav.findSite(entry.id)
    }
    async function loadTrending() {
        try {
            trending = await sendRuntimeMessage<{ title: string; sourceId: string; count: number }[]>({
                type: "community:trending"
            })
        } catch {
            // Community offline / not configured - just no trending rail this visit.
        }
    }
    // Send the user to the global search prefilled with a suggestion's title so they can
    // add it from whichever mirror carries it.
    // A suggestion's AniList title (often romaji for a Korean/Chinese series) frequently doesn't match how
    // sites index it, so the names it came with are its other names from the start.
    function findSuggestion(title: string, searchTitles?: string[]) {
        const list = (searchTitles && searchTitles.length > 0 ? searchTitles : [title])
            .map(t => t.trim())
            .filter(Boolean)
        const uniq = [...new Set(list)]
        nav.section = "Discover"
        browseQuery = uniq[0] ?? title
        otherNames = uniq.slice(1)
        otherNamesFor = otherNames.length > 0 ? browseQuery.trim() : ""
        doSearch()
    }
    // Flip the "mix it up" ordering and re-render from the (cheap, cached) handler so the
    // change is visible immediately without a fresh AniList fetch.
    async function toggleDiversify() {
        if (await updateSetting({ discoverDiversify: !(settings?.discoverDiversify ?? true) }))
            void loadSuggestions(false)
    }
    // Suggestions past the top-3 podium feed the paginated grid; keep its lazy-load slice
    // counting against this so the podium picks are never duplicated below. Based on the
    // filtered list so paging respects the active filters.
    const restSuggestionsCount = $derived(Math.max(0, filteredSuggestions.length - 3))

    // --- Discover rails (all derived from the already-fetched `suggestions`, no new network) ---
    // "Because you read X": group suggestions by the owned titles that led to them (a
    // Suggestion carries the owned titles in `reasons`). One rail per owned title with
    // enough picks, strongest first.
    const becauseYouReadRails = $derived.by(() => {
        const byTitle = new Map<string, Suggestion[]>()
        for (const s of suggestions) {
            for (const reason of new Set(s.reasons)) {
                const arr = byTitle.get(reason) ?? []
                if (arr.length < 24) arr.push(s)
                byTitle.set(reason, arr)
            }
        }
        return [...byTitle.entries()]
            .filter(([, items]) => items.length >= 3)
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, 6)
            .map(([title, items]) => ({ title, items: items.slice(0, 15) }))
    })
    // "Hidden gems": highly rated on AniList but not widely read. Filter to well-scored picks
    // that carry a popularity figure, then surface the LEAST popular of them - a great title
    // most people haven't found. Needs a few to be worth a rail of its own.
    const hiddenGems = $derived.by(() => {
        const scored = suggestions.filter(s => (s.averageScore ?? 0) >= 75 && typeof s.popularity === "number")
        if (scored.length < 4) return []
        return [...scored]
            .sort(
                (a, b) =>
                    (a.popularity as number) - (b.popularity as number) || (b.averageScore ?? 0) - (a.averageScore ?? 0)
            )
            .slice(0, 15)
    })

    // Search results grouped by source, with display name + homepage from the registry.
    const searchBySource = $derived.by(() => {
        const groups = new Map<string, SearchResult[]>()
        for (const r of searchResults) {
            const arr = groups.get(r.sourceId) ?? []
            arr.push(r)
            groups.set(r.sourceId, arr)
        }
        return [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
    })
    // Cross-mirror "works" view: pure grouping by AniList id when present, else by a
    // normalized title key. No network - safe with every server off.
    const searchWorks = $derived(groupSearchResultsIntoWorks(searchResults))
</script>

<script lang="ts">
    import { onMount, untrack } from "svelte"

    let {
        library,
        libraryLoaded,
        hasPermission,
        onboardingDismissed,
        dismissOnboarding,
        onboardGrant,
        load,
        reloadLibraryList,
        read,
        readChapter,
        coverHue,
        coverMode,
        openWeebSite,
        startSignIn,
        genreBreakdown,
        sugCard,
        sugActions,
        overlayOpen,
        request,
        onrequestdone
    }: {
        library: LibraryManga[]
        libraryLoaded: boolean
        hasPermission: boolean
        onboardingDismissed: boolean
        dismissOnboarding: () => Promise<void>
        onboardGrant: () => Promise<void>
        load: () => Promise<void>
        reloadLibraryList: () => Promise<void>
        read: (manga: LibraryManga, event?: MouseEvent) => void
        readChapter: (chapterUrl: string) => Promise<void>
        coverHue: (title: string) => number
        coverMode: (src: string) => ReturnType<typeof coverCrossOrigin>
        openWeebSite: () => void
        startSignIn: () => void
        genreBreakdown: { name: string; count: number; titles: string[] }[]
        sugCard: Snippet<[Suggestion]>
        sugActions: Snippet<[Suggestion]>
        overlayOpen: boolean
        request: DiscoverRequest | null
        onrequestdone: () => void
    } = $props()

    let suggestionsSentinel = $state<HTMLElement>()

    // One load attempt per visit: a failed first load retries on the next visit, and a success
    // revalidates cheaply via the cached handler.
    onMount(() => {
        void loadSuggestions(false)
        void suggestionsStore.loadNextInSeries()
        void loadTrending()
        void loadWeebDiscover()
    })

    $effect(() => {
        const asked = request
        if (!asked) return
        untrack(() => {
            if ("similar" in asked) {
                discoverFocus = asked.similar
                suggestionsStore.shown = SUGGESTIONS_PAGE
            } else if ("find" in asked) {
                findSuggestion(asked.find, asked.searchTitles)
            } else {
                searchSourcesFor(asked.search)
            }
            onrequestdone()
        })
    })

    const ownedIndex = $derived(indexLibrary(library))
    const selectedTitleLibraryEntry = $derived(selectedTitle ? ownedEntry(selectedTitle, ownedIndex) : undefined)
    // A title added with no site yet points at its catalog page, which is not a site the user reads on.
    onMount(async () => {
        officialSites = await getCachedOfficialSites()
    })
    const readingHosts = $derived.by(() => {
        const searchable = new Set(sources.list.filter(s => s.canSearch).map(s => s.id))
        return siteSearchHosts(
            library.filter(entry => !hasNoSite(entry)).map(entry => entry.mangaUrl ?? entry.sourceUrl),
            sources.ordered.filter(info => !searchable.has(info.id)).flatMap(info => info.domains.slice(0, 1)),
            officialSites
        )
    })
    const searchedDomains = $derived(
        sources.list
            .filter(s => s.canSearch && !(settings?.searchDisabledSourceIds ?? []).includes(s.id))
            .flatMap(s => s.domains)
    )
    const hasUnsearchedSites = $derived(readingHosts.some(host => !hostOnDomains(host, searchedDomains)))
    // "Search your sites": only the sites in the user's own library, never a built-in list.
    const ownSites = $derived(
        ownSiteHosts(
            library
                .filter(entry => !hasNoSite(entry) && !isStillSample(entry))
                .map(entry => entry.mangaUrl ?? entry.sourceUrl),
            officialSites
        )
    )
    const ownSiteSearch = $derived(selectedTitle ? siteSearchText(selectedTitle.title, ownSites) : null)
    const ownedNoSite = $derived(
        selectedTitleLibraryEntry && hasNoSite(selectedTitleLibraryEntry) ? selectedTitleLibraryEntry : undefined
    )
    // No site for this title is known: in the library with no site, or not in it and no search found one.
    const titleHasNoSite = $derived(
        selectedTitleLibraryEntry ? ownedNoSite !== undefined : !searchLoading && selectedTitleSiteResults.length === 0
    )
    // If the title being browsed in the chapters panel is already in the library,
    // match it by normalized title so the last-read chapter can be highlighted.
    const selectedMangaLibraryEntry = $derived.by(() => {
        if (!selectedManga) return undefined
        const want = normTitle(selectedManga.title)
        return library.find(m => normTitle(m.title) === want)
    })

    $effect(() => {
        if (!searchActive) return
        const closeOnEscape = (event: KeyboardEvent) => {
            const dialog =
                event.target instanceof Element
                    ? event.target.closest('[role="dialog"], [role="alertdialog"], dialog')
                    : null
            if (overlayOpen || (dialog && dialog !== titleDialog)) return
            if (event.key === "Escape") {
                if (selectedTitle) backToTitles()
                else clearSearch()
            } else if (event.key === "Tab" && selectedTitle && titleDialog) {
                keepFocusIn(titleDialog, event)
            }
        }
        window.addEventListener("keydown", closeOnEscape)
        return () => window.removeEventListener("keydown", closeOnEscape)
    })

    // The "Added to your library." (and error) notice clears itself after 10s so it doesn't
    // sit on screen indefinitely. Re-arms on each new message; cleared if the message is reset.
    $effect(() => {
        if (!searchAddMessage) return
        const t = setTimeout(() => (searchAddMessage = ""), 10000)
        return () => clearTimeout(t)
    })

    function resultInLibrary(result: SearchResult): boolean {
        const id = `${result.sourceId}:manga:${result.sourceMangaId}`
        return library.some(m => m.id === id)
    }

    // Primary click on a search result adds the series in an unread state instead of
    // leaving the app. library:add takes the result's own series-level fields and works
    // for EVERY source (unlike the old page:capture path, which needed a capturable
    // chapter URL a search result never carries, so most sources fell back to
    // "open on site"). Dedupe is handled up front by the stable library id and again in
    // the handler, which reports added:false for a title already present.
    // `displayTitle` is the name the user picked the title under (a Discover page), kept over the source's
    // own name, which can be a romanization nobody searches for.
    async function addResult(result: SearchResult, displayTitle?: string) {
        const title = displayTitle?.trim() || result.title
        if (resultInLibrary(result)) {
            searchAddMessage = `${title} is already in your library.`
            return
        }
        addingResultKey = resultKey(result)
        searchAddMessage = ""
        try {
            const granted = await browser.permissions.request({ origins: sourceOrigins() })
            if (!granted) {
                searchAddMessage = "Site access was not granted."
                return
            }
            const added = await sendRuntimeMessage<{ added: boolean; mangaId: string }>({
                type: "library:add",
                sourceId: result.sourceId,
                sourceMangaId: result.sourceMangaId,
                mangaUrl: result.url,
                title,
                ...(result.coverUrl ? { coverUrl: result.coverUrl } : {})
            })
            if (added.added) {
                searchAddMessage = "Added to your library."
                await load()
            } else {
                searchAddMessage = `${title} is already in your library.`
            }
        } catch (cause) {
            searchAddMessage = readableError(cause, "This title could not be added.")
        } finally {
            addingResultKey = null
        }
    }

    // Ctrl/Cmd-click keeps the old behavior (open on the source site / API chapter
    // list) so that route isn't lost now that a plain click adds to the library.
    function activateResult(event: MouseEvent, result: SearchResult, displayTitle?: string) {
        if (event.ctrlKey || event.metaKey) {
            void openResult(result)
            return
        }
        void addResult(result, displayTitle)
    }

    // Middle-click opens on the source site without adding.
    function auxActivateResult(event: MouseEvent, result: SearchResult) {
        if (event.button === 1) {
            event.preventDefault()
            void openResult(result)
        }
    }

    const visibleTrending = $derived.by(() => {
        const owned = new Set(library.map(m => normalizeTitle(m.title)))
        return uniqueBy(trending, t => t.title)
            .filter(t => !owned.has(normalizeTitle(t.title)))
            .slice(0, 15)
    })
    const discoverColdStart = $derived(libraryLoaded && isColdStartLibrary(library.length))
    const weebRails = $derived(weebDiscover ? withoutOwned(weebDiscover.rails, ownedIndex) : [])
    // Adds the title on show with no site yet, as Plan to read (the same quick-add Discover suggestions use).
    // It then leaves the rails, and the user's sites can be searched for it from its library entry.
    let addingTitle = $state(false)
    async function addTitleToLibrary(title: CatalogTitle) {
        const request = planToReadRequest(title)
        if (!request || addingTitle) return
        addingTitle = true
        try {
            const res = await sendRuntimeMessage<{ added: boolean }>(request)
            const { anilistId } = request
            if (anilistId !== undefined) suggestionsStore.noteAdded(anilistId)
            suggestionsStore.showToast(
                res.added ? `Added “${title.title}” to plan-to-read` : `“${title.title}” is already in your library`
            )
            await reloadLibraryList()
        } catch (cause) {
            suggestionsStore.showToast(readableFailure("Add failed", cause))
        } finally {
            addingTitle = false
            // The focused Add button is gone or disabled now; keep focus in the title view.
            void tick().then(() => {
                if (titleDialog && !titleDialog.contains(document.activeElement)) titleHeading?.focus()
            })
        }
    }
    onMount(() => {
        void browser.runtime
            .getPlatformInfo()
            .then(info => (webSearchShown = webSearchAvailable(info.os)))
            .catch(() => {})
    })
    $effect(() => {
        // Reveal the next page when the end-of-list sentinel scrolls into view. The effect
        // re-runs whenever the sentinel is (re)mounted; once every item is shown the
        // sentinel is removed from the DOM and this cleanup tears the observer down.
        const el = suggestionsSentinel
        if (!el) return
        const observer = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting) && suggestionsStore.shown < restSuggestionsCount) {
                suggestionsStore.shown = Math.min(suggestionsStore.shown + SUGGESTIONS_PAGE, restSuggestionsCount)
            }
        })
        observer.observe(el)
        return () => observer.disconnect()
    })
    // The user's strongest genres, used to highlight matched-genre chips on the podium.
    const topGenreKeys = $derived(new Set(genreBreakdown.slice(0, 10).map(g => g.name.toLocaleLowerCase("en"))))
    function matchedGenres(s: Suggestion): string[] {
        if (!s.genres) return []
        return s.genres.filter(g => topGenreKeys.has(g.toLocaleLowerCase("en"))).slice(0, 3)
    }
    // "More <genre>": one rail per the user's strongest genres, filled from suggestions
    // carrying that genre. Skipped when a genre has too few picks to be worth a row.
    const byGenreRails = $derived.by(() => {
        const rails: { genre: string; items: Suggestion[] }[] = []
        for (const g of genreBreakdown) {
            const key = g.name.toLocaleLowerCase("en")
            const items = suggestions.filter(s => (s.genres ?? []).some(x => x.toLocaleLowerCase("en") === key))
            if (items.length >= 4) rails.push({ genre: g.name, items: items.slice(0, 15) })
            if (rails.length >= 5) break
        }
        return rails
    })
    // Focus mode: "Find similar" on a library title opens Discover scoped to that title's
    // picks (the suggestions whose `reasons` cite it). Null = the full Discover page.
    let discoverFocus = $state<string | null>(null)
    const focusedSuggestions = $derived(
        discoverFocus ? suggestions.filter(s => s.reasons.includes(discoverFocus as string)) : []
    )
    function clearDiscoverFocus() {
        discoverFocus = null
    }
</script>

<!-- StoryHoard does not search reading sites. This hands the name to the browser instead: its own search
     engine where it has a search API, and a copy to paste into its search bar where it has none
     (Firefox for Android). -->
{#snippet webSearchRow(item: { title: string; mediaType: CatalogMediaType | null })}
    {@const text = webSearchText(item)}
    {#if text}
        <div class="where-web">
            {#if webSearchShown}
                <button type="button" class="btn-sm btn-quiet" onclick={() => searchTheWeb(text)}
                    >Search the web ↗</button>
                <span class="where-web-hint">Your browser's default search engine, for “{text}”</span>
            {:else}
                <button
                    type="button"
                    class="btn-sm btn-quiet"
                    onclick={() => void copyText(text, v => (webSearchCopied = v))}
                    >{webSearchCopied ? "Copied ✓" : "Copy name"}</button>
                <span class="where-web-hint"
                    >Paste “{text}” into your browser's search bar to find it on your sites.</span>
            {/if}
        </div>
    {/if}
{/snippet}
{#snippet otherNameLinks()}
    {#if otherNames.length > 0}
        <p class="search-other-names">
            <span class="muted">Also known as:</span>
            {#each otherNames as name (name)}
                <button type="button" class="link-btn" onclick={() => searchOtherName(name)}>{name}</button>
            {/each}
        </p>
    {/if}
{/snippet}
{#if !hasPermission && !onboardingDismissed}
    <div class="onboarding">
        <h2>Welcome to StoryHoard</h2>
        <p class="muted">Track and read manga from many sources - everything stays local in your browser.</p>
        <ol class="onboarding-steps">
            <li>Grant access to the manga sites you use.</li>
            <li>Open a chapter and click “Read in StoryHoard”, or paste a chapter URL below.</li>
            <li>Look up a title in the search box, or set up Gist sync under Data.</li>
        </ol>
        <div class="onboarding-actions">
            <button type="button" onclick={() => void onboardGrant()}>Grant source access</button>
            <button type="button" class="btn-outline" onclick={() => void dismissOnboarding()}> Maybe later </button>
        </div>
    </div>
{/if}

<form
    class="search-bar global-search home-search"
    onsubmit={e => {
        e.preventDefault()
        doSearch()
    }}>
    <input
        bind:value={browseQuery}
        oninput={scheduleAutoSearch}
        placeholder="Search for a title…"
        aria-label="Search for a title" />
    <button type="submit" disabled={searchLoading || !browseQuery.trim()}>
        {searchLoading ? "Searching…" : "Search"}
    </button>
</form>
{#if searchActive}
    <!-- Results live in a popover over the page, not inline, so a long result list
         no longer shoves the Discover shelves down. Clicking the dim backdrop or the
         close button (or emptying the field) returns to the normal Discover page. -->
    <div class="search-overlay">
        <button type="button" class="search-backdrop" aria-label="Close search" onclick={clearSearch}></button>
        <div class="search-popover" aria-label="Search results">
            <button type="button" class="search-close" aria-label="Close search" onclick={clearSearch}>×</button>
            {#if selectedManga}
                <div class="chapters-panel">
                    <button
                        type="button"
                        class="btn-back"
                        onclick={() => {
                            selectedManga = null
                            mangaChapters = []
                        }}>← Back to search</button>
                    <h2 class="chapters-title">{selectedManga.title}</h2>
                    {#if chaptersLoading}
                        <p class="muted">Loading chapters...</p>
                    {:else if mangaChapters.length === 0}
                        <p class="muted">No English chapters found.</p>
                    {:else}
                        <p class="muted chapters-count">
                            {mangaChapters.length} chapter{mangaChapters.length === 1 ? "" : "s"}
                            {#if selectedMangaLibraryEntry?.lastReadChapterNumber !== undefined}
                                · last read ch {selectedMangaLibraryEntry.lastReadChapterNumber}
                            {/if}
                        </p>
                        <div class="chapter-list">
                            {#each mangaChapters as ch}
                                {@const isLastRead =
                                    !!selectedMangaLibraryEntry &&
                                    selectedMangaLibraryEntry.lastReadChapterId === ch.id}
                                <div class="chapter-row" class:chapter-row-current={isLastRead}>
                                    <p class="chapter-title">
                                        {ch.title}
                                        {#if isLastRead}<span class="chapter-lastread-badge">Last read</span>{/if}
                                    </p>
                                    <button type="button" onclick={() => void readChapter(ch.url)}>Read</button>
                                </div>
                            {/each}
                        </div>
                    {/if}
                </div>
            {:else if selectedTitle}
                {@const title = selectedTitle}
                {@const owned = selectedTitleLibraryEntry}
                <div
                    class="title-detail"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="title-view-name"
                    bind:this={titleDialog}>
                    <button type="button" class="search-back" bind:this={titleBack} onclick={backToTitles}
                        >{titleFromRail ? "← Discover" : "← All titles"}</button>
                    <div class="title-hero">
                        <div class="title-cover title-hero-cover">
                            {#if title.cover && !brokenCovers.has(title.cover)}
                                <img
                                    crossorigin={coverMode(title.cover)}
                                    src={proxiedCoverUrl(title.cover)}
                                    alt=""
                                    onerror={() => markCoverBroken(title.cover)} />
                            {:else}
                                <span>{title.title.charAt(0)}</span>
                            {/if}
                        </div>
                        <div class="title-hero-info">
                            <h2 class="title-hero-name" id="title-view-name" tabindex="-1" bind:this={titleHeading}>
                                {title.title}
                            </h2>
                            {#if title.altTitles.length > 0}
                                <p class="title-hero-alt">{title.altTitles.slice(0, 3).join(" · ")}</p>
                            {/if}
                            <div class="title-add">
                                {#if owned}
                                    <button type="button" class="btn-sm btn-quiet" disabled>✓ In your library</button>
                                {:else}
                                    <button
                                        type="button"
                                        class="btn-sm"
                                        disabled={addingTitle}
                                        onclick={() => void addTitleToLibrary(title)}
                                        >{addingTitle ? "Adding…" : "Add to library"}</button>
                                    <span class="title-add-hint">as Plan to read, no site needed</span>
                                {/if}
                            </div>
                            <div class="title-chips">
                                {#each titleFacts(title) as fact (fact)}<span class="title-chip">{fact}</span>{/each}
                                {#each title.genres.slice(0, 5) as genre (genre)}<span
                                        class="title-chip title-chip-soft">{genre}</span
                                    >{/each}
                            </div>
                        </div>
                    </div>

                    <h3 class="where-heading">Where to read</h3>
                    <div class="where-web-group">
                        {@render webSearchRow(title)}
                        {#if webSearchShown && ownSiteSearch}
                            {@const count = ownSiteSearch.hosts.length}
                            <div class="where-web">
                                <button
                                    type="button"
                                    class="btn-sm btn-quiet"
                                    onclick={() => searchTheWeb(ownSiteSearch.text)}>Search your sites ↗</button>
                                <span class="where-sites-hint"
                                    >{ownSiteSearch.capped
                                        ? `Your default search engine, on your ${count} most-read sites (you have ${ownSiteSearch.total})`
                                        : `Your default search engine, on your ${count === 1 ? "site" : `${count} sites`}`}</span>
                            </div>
                        {/if}
                        {#if titleHasNoSite}
                            <div class="where-nosite">
                                <p class="where-empty">
                                    This title has no site of yours yet.{webSearchShown
                                        ? " You can search the web for it with your browser's default search engine."
                                        : ""}
                                </p>
                                {#if ownedNoSite}
                                    <button
                                        type="button"
                                        class="btn-sm btn-secondary"
                                        title="Open this title and look for a site to track it on"
                                        onclick={() => findSiteFor(ownedNoSite)}>Find a site</button>
                                {/if}
                            </div>
                        {/if}
                        {#if webSearchMessage}<p class="where-empty">{webSearchMessage}</p>{/if}
                    </div>
                    {#if selectedTitleOffer}
                        {@const offer = selectedTitleOffer}
                        <div class="where-row where-official">
                            <span class="where-badge">Official</span>
                            <span class="where-site">{offer.name}{offer.format ? ` · ${offer.format}` : ""}</span>
                            <button type="button" class="btn-sm" onclick={() => openExternal(offer.outUrl)}
                                >Open ↗</button>
                        </div>
                    {/if}
                    {#if owned}
                        <div class="where-row where-owned">
                            <span class="where-badge where-badge-library">Library</span>
                            <span class="where-site">
                                {owned.lastReadChapterNumber !== undefined
                                    ? `You're on chapter ${owned.lastReadChapterNumber}`
                                    : owned.readingStatus === "planning"
                                      ? "In your library, plan to read"
                                      : "In your library, not started"}
                            </span>
                            {#if !hasNoSite(owned)}<button
                                    type="button"
                                    class="btn-sm"
                                    onclick={() => {
                                        clearSearch()
                                        read(owned)
                                    }}>Continue</button
                                >{/if}
                        </div>
                    {/if}

                    <p class="where-label">
                        On sites StoryHoard can search
                        {#if searchLoading}<span class="where-progress">checking {searchSettled}/{searchTotal}…</span
                            >{/if}
                        {#if !searchLoading && selectedTitleSiteResults.length > 0}
                            <button
                                type="button"
                                class="btn-sm btn-outline where-compare"
                                disabled={comparingSites}
                                title="Read each site's chapter list to see which one is furthest along"
                                onclick={() => void compareSiteChapters()}>
                                {comparingSites ? "Comparing…" : "Compare chapters"}
                            </button>
                        {/if}
                    </p>
                    {#each selectedTitleSiteResults as result (resultKey(result))}
                        {@const inLibrary = resultInLibrary(result)}
                        <div class="where-row">
                            {#if isOfficialUrl(result.url)}<span class="where-badge">Official</span>{/if}
                            <span class="where-site">{sourceName(result.sourceId)}</span>
                            <span class="where-latest"
                                >{siteChaptersText(siteChapters[resultKey(result)], result.latestChapter)}</span>
                            <button
                                type="button"
                                class="btn-sm"
                                disabled={inLibrary || addingResultKey === resultKey(result)}
                                title={inLibrary
                                    ? "Already in your library"
                                    : "Track it (Ctrl-click or middle-click to open on site)"}
                                onclick={e => activateResult(e, result, title.title)}
                                onauxclick={e => auxActivateResult(e, result)}>
                                {#if inLibrary}✓ Tracking{:else if addingResultKey === resultKey(result)}Adding…{:else}Track{/if}
                            </button>
                            <button
                                type="button"
                                class="btn-sm btn-quiet"
                                aria-label="Read {title.title} on {sourceName(result.sourceId)}"
                                onclick={() => void openResult(result)}>Read ↗</button>
                        </div>
                    {/each}
                    {#if !searchLoading}
                        {@const note = siteSearchNote({
                            asked: searchSettled,
                            found: selectedTitleSiteResults.length > 0,
                            unsearchedSites: hasUnsearchedSites,
                            look: !webSearchShown ? "copy-name" : ownSiteSearch ? "web-search" : "site-links"
                        })}
                        {#if note}<p class="where-empty" data-site-search-note>{note}</p>{/if}
                    {/if}

                    {#if readingHosts.length > 0}
                        <p class="where-label">Search a site yourself</p>
                        <div class="title-chips" data-site-search-chips>
                            {#each allSiteChips ? readingHosts : readingHosts.slice(0, SITE_CHIPS_SHOWN) as host (host)}
                                <button
                                    type="button"
                                    class="title-chip title-chip-link"
                                    onclick={() => openExternal(siteSearchUrl(host, title.title))}>{host} ↗</button>
                            {/each}
                            {#if readingHosts.length > SITE_CHIPS_SHOWN}
                                <button
                                    type="button"
                                    class="title-chip"
                                    aria-expanded={allSiteChips}
                                    onclick={() => (allSiteChips = !allSiteChips)}
                                    >{allSiteChips
                                        ? "Show fewer"
                                        : `+${readingHosts.length - SITE_CHIPS_SHOWN} more`}</button>
                            {/if}
                        </div>
                    {/if}
                    {#if searchAddMessage}<p class="notice">{searchAddMessage}</p>{/if}
                </div>
            {:else if !showAllSiteResults}
                <div class="title-results">
                    <p class="search-heading">Titles matching “{browseQuery.trim()}”</p>
                    {#if catalogLoading && catalogResults.length === 0}
                        <div class="title-grid" aria-busy="true">
                            {#each Array.from({ length: 8 }, (_, i) => i) as i (i)}
                                <div class="title-card title-card-skeleton">
                                    <div class="title-cover"></div>
                                    <span class="skeleton-line"></span>
                                    <span class="skeleton-line skeleton-line-short"></span>
                                </div>
                            {/each}
                        </div>
                    {:else if catalogResults.length > 0}
                        <div class="title-grid">
                            {#each catalogResults as title (catalogKey(title))}
                                {@const owned = ownedEntry(title, ownedIndex)}
                                {@const opener = `title:${catalogKey(title)}`}
                                <button
                                    type="button"
                                    class="title-card"
                                    data-opener={opener}
                                    onclick={() => openTitle(title, opener)}>
                                    <div class="title-cover">
                                        {#if title.cover && !brokenCovers.has(title.cover)}
                                            <img
                                                crossorigin={coverMode(title.cover)}
                                                src={proxiedCoverUrl(title.cover)}
                                                alt=""
                                                loading="lazy"
                                                onerror={() => markCoverBroken(title.cover)} />
                                        {:else}
                                            <span>{title.title.charAt(0)}</span>
                                        {/if}
                                        {#if owned}<span class="title-card-badge">In library</span>{/if}
                                    </div>
                                    <span class="title-card-name">{title.title}</span>
                                    <span class="title-card-meta">{titleFacts(title).join(" · ")}</span>
                                </button>
                            {/each}
                        </div>
                    {:else if catalogUnavailable}
                        <p class="where-empty">
                            Title search is unavailable right now. Try again in a moment, or see the other results
                            below.
                            <button
                                type="button"
                                class="link-btn"
                                onclick={() => void runCatalogSearch(browseQuery.trim())}>Try again</button>
                        </p>
                    {:else if !catalogLoading}
                        <p class="where-empty">No titles found for “{browseQuery.trim()}”.</p>
                        {@render webSearchRow({ title: browseQuery.trim(), mediaType: null })}
                        {#if webSearchMessage}<p class="where-empty">{webSearchMessage}</p>{/if}
                    {/if}
                    {@render otherNameLinks()}
                    <button type="button" class="search-all-sites" onclick={() => (showAllSiteResults = true)}>
                        Not here? See every result from the sites StoryHoard can search{resultsUnderName &&
                        searchResults.length > 0
                            ? `, under “${resultsUnderName}”`
                            : ""}
                        <span class="search-all-count"
                            >{searchLoading ? `${searchResults.length}…` : searchResults.length}</span>
                    </button>
                </div>
            {:else}
                <button type="button" class="search-back" onclick={() => (showAllSiteResults = false)}>← Titles</button>
                {@render otherNameLinks()}
                {#if resultsUnderName && searchResults.length > 0}
                    <p class="muted" data-results-under-name>
                        Nothing came up under “{browseQuery.trim()}”. These results are for its other name “{resultsUnderName}”.
                    </p>
                {/if}
                {#if searchLoading && searchResults.length === 0}
                    <p class="muted">
                        Searching…{searchTotal > 0 ? ` (${searchSettled}/${searchTotal} sources)` : ""}
                    </p>
                {/if}
                {#if searchResults.length > 0}
                    {#if searchLoading}
                        <p class="muted search-progress">
                            Searching… {searchSettled}/{searchTotal} sources - {searchResults.length} result{searchResults.length ===
                            1
                                ? ""
                                : "s"} so far
                        </p>
                    {/if}
                    <div style="display:flex;align-items:center;gap:8px;margin:4px 0 12px">
                        <label class="toggle">
                            <input
                                type="checkbox"
                                bind:checked={groupDuplicates}
                                aria-label="Group duplicate results across sources" />
                            <span class="track"></span>
                        </label>
                        <span class="muted">Group duplicates across sources</span>
                    </div>
                    {#if searchAddMessage}<p class="notice">{searchAddMessage}</p>{/if}
                    {#if groupDuplicates}
                        <div class="search-results">
                            {#each searchWorks as work (work.key)}
                                {@const bestOfficial = isOfficialUrl(work.best.url)}
                                {@const bestInLibrary = resultInLibrary(work.best)}
                                <div class="search-result">
                                    <div class="result-cover">
                                        {#if work.coverUrl}<img
                                                src={proxiedCoverUrl(work.coverUrl)}
                                                alt={work.title} />{:else}<span>{work.title[0]}</span>{/if}
                                    </div>
                                    <div class="result-info">
                                        <p class="result-title">{work.title}</p>
                                        <p class="muted">
                                            {#if bestOfficial}Read on the official site{:else if work.best.latestChapter}latest
                                                ch {work.best.latestChapter}{:else}Best available version{/if}
                                        </p>
                                        <div style="display:flex;gap:6px;margin-top:4px;align-items:center">
                                            <button
                                                type="button"
                                                class="btn-sm"
                                                disabled={bestInLibrary || addingResultKey === resultKey(work.best)}
                                                title={bestInLibrary
                                                    ? "Already in your library"
                                                    : "Add the best version (Ctrl-click or middle-click to open on site)"}
                                                onclick={e => activateResult(e, work.best)}
                                                onauxclick={e => auxActivateResult(e, work.best)}>
                                                {bestInLibrary ? "✓ In library" : "Add"}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn-sm"
                                                title="Open on site"
                                                aria-label="Open {work.title} on site"
                                                onclick={() => void openResult(work.best)}>Read ↗</button>
                                        </div>
                                        {#if work.members.length > 1}
                                            <details style="margin-top:6px">
                                                <summary class="muted" style="cursor:pointer"
                                                    >Other versions ({work.members.length})</summary>
                                                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">
                                                    {#each work.members as member, i (member.sourceId + ":" + member.sourceMangaId)}
                                                        {@const inLibrary = resultInLibrary(member)}
                                                        {@const official = isOfficialUrl(member.url)}
                                                        <span style="display:inline-flex;align-items:center;gap:2px">
                                                            <button
                                                                type="button"
                                                                class="btn-sm"
                                                                disabled={inLibrary ||
                                                                    addingResultKey === resultKey(member)}
                                                                title={inLibrary
                                                                    ? "Already in your library"
                                                                    : "Add this version (Ctrl-click or middle-click to open on site)"}
                                                                onclick={e => activateResult(e, member)}
                                                                onauxclick={e => auxActivateResult(e, member)}>
                                                                {inLibrary ? "✓ " : ""}{official
                                                                    ? "Official"
                                                                    : "Version " + (i + 1)}
                                                            </button>
                                                            <button
                                                                type="button"
                                                                class="btn-sm"
                                                                title="Open on site"
                                                                aria-label="Open this version on site"
                                                                onclick={() => void openResult(member)}>↗</button>
                                                        </span>
                                                    {/each}
                                                </div>
                                            </details>
                                        {/if}
                                    </div>
                                </div>
                            {/each}
                        </div>
                    {:else}
                        {#each searchBySource as [sourceId, results]}
                            {@const expanded =
                                expandedSourceGroups.has(sourceId) ||
                                (expandedSourceGroups.size === 0 && sourceId === autoExpandSourceId)}
                            <div class="source-group">
                                <button
                                    type="button"
                                    class="source-group-head"
                                    aria-expanded={expanded}
                                    onclick={() => toggleSourceGroup(sourceId)}>
                                    <span class="source-name">{sourceName(sourceId)}</span>
                                    <span class="muted">{results.length} result{results.length === 1 ? "" : "s"}</span>
                                    <span class="source-caret">{expanded ? "▾" : "▸"}</span>
                                </button>
                                {#if expanded}
                                    <div class="search-results">
                                        {#each results as result}
                                            {@const inLibrary = resultInLibrary(result)}
                                            <div class="search-result">
                                                <div class="result-cover">
                                                    {#if result.coverUrl}<img
                                                            src={proxiedCoverUrl(result.coverUrl)}
                                                            alt={result.title} />{:else}<span>{result.title[0]}</span
                                                        >{/if}
                                                </div>
                                                <div class="result-info">
                                                    <p class="result-title">{result.title}</p>
                                                    <p class="muted">
                                                        {#if result.latestChapter}latest ch {result.latestChapter}{:else}-{/if}
                                                    </p>
                                                </div>
                                                <div style="display:flex;gap:6px;align-items:center;flex-shrink:0">
                                                    <button
                                                        type="button"
                                                        disabled={inLibrary || addingResultKey === resultKey(result)}
                                                        title={inLibrary
                                                            ? "Already in your library"
                                                            : "Add to library (Ctrl-click or middle-click to open on site)"}
                                                        onclick={e => activateResult(e, result)}
                                                        onauxclick={e => auxActivateResult(e, result)}>
                                                        {#if inLibrary}✓ In library{:else if addingResultKey === resultKey(result)}Adding…{:else}Add{/if}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        title={result.sourceId === "mangadex"
                                                            ? "Browse chapters"
                                                            : "Open on source site"}
                                                        aria-label={result.sourceId === "mangadex"
                                                            ? "Browse chapters"
                                                            : "Open on source site"}
                                                        onclick={() => void openResult(result)}>
                                                        {result.sourceId === "mangadex" ? "Chapters" : "↗"}
                                                    </button>
                                                </div>
                                            </div>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        {/each}
                    {/if}
                {:else if browseQuery.trim() && !searchLoading}
                    <p class="muted">
                        {siteSearchNote({
                            asked: searchSettled,
                            found: false,
                            unsearchedSites: hasUnsearchedSites,
                            look: "title-page"
                        })}
                    </p>
                {/if}
            {/if}
        </div>
    </div>
{/if}
{#if !searchActive}
    {#snippet rail(heading: string, items: Suggestion[])}
        <section class="disc-rail">
            <h2 class="disc-rail-head">{heading}</h2>
            <div class="disc-rail-track">
                {#each uniqueBy(items, s => s.anilistId) as s (s.anilistId)}
                    {@render sugCard(s)}
                {/each}
            </div>
        </section>
    {/snippet}
    {#snippet weebRail(r: WeebDiscoverRail, main: boolean)}
        {@const ranked = main && r.rail === "trending"}
        <section class="weeb-rail" class:weeb-rail-main={main} aria-label={r.label}>
            <header class="weeb-rail-head">
                <h2>{r.label}</h2>
                {#if r.note}<p class="weeb-rail-note">{r.note}</p>{/if}
            </header>
            <div class="weeb-rail-track">
                {#each r.items as item, i (`${item.anilistId ?? ""}:${item.workId ?? ""}`)}
                    {@const opener = `rail:${r.rail}:${item.anilistId ?? ""}:${item.workId ?? ""}`}
                    <button
                        type="button"
                        class="weeb-card"
                        class:weeb-card-ranked={ranked}
                        data-opener={opener}
                        onclick={() => openDiscoverItem(item, opener)}>
                        {#if ranked}<span class="weeb-rank" aria-hidden="true">{i + 1}</span>{/if}
                        <span class="weeb-cover">
                            {#if item.cover && !brokenCovers.has(item.cover)}<img
                                    crossorigin={coverMode(item.cover)}
                                    src={proxiedCoverUrl(item.cover)}
                                    alt=""
                                    loading="lazy"
                                    decoding="async"
                                    onerror={() => markCoverBroken(item.cover)} />{:else}<span
                                    class="cover-initial"
                                    style="--ph-hue:{coverHue(item.title)}">{item.title.charAt(0)}</span
                                >{/if}
                        </span>
                        <span class="weeb-card-title">{item.title}</span>
                        {#if item.metric}<span class="weeb-card-metric">{item.metric}</span>{/if}
                    </button>
                {/each}
            </div>
        </section>
    {/snippet}
    {#if !discoverFocus && libraryLoaded}
        {#if weebRails.length > 0}
            <div class="weeb-discover weeb-discover-main">
                <div class="weeb-intro">
                    <p class="weeb-kicker">From weeb.ltd</p>
                    <h2>What readers are picking up</h2>
                    {#if discoverColdStart}
                        <p class="muted">
                            Open any title to add it to your library or see where to read or buy it. Once your library
                            has a few titles, Discover picks for you.
                        </p>
                    {:else}
                        <p class="muted">Open any title to add it or see where to read or buy it.</p>
                    {/if}
                </div>
                {#each weebRails as r (r.rail)}
                    {@render weebRail(r, true)}
                {/each}
            </div>
        {:else if weebDiscoverLoading && !weebDiscover}
            <div class="weeb-discover weeb-discover-main" aria-busy="true">
                <div class="weeb-rail-track">
                    {#each Array.from({ length: 6 }, (_, i) => i) as i (i)}
                        <div class="weeb-card weeb-card-skeleton"><span class="weeb-cover"></span></div>
                    {/each}
                </div>
            </div>
        {/if}
    {/if}
    {#if discoverFocus}
        <div class="disc-focus-head">
            <button type="button" class="link-btn" onclick={clearDiscoverFocus}>‹ Back to Discover</button>
            <h2>More like {discoverFocus}</h2>
        </div>
        {#if focusedSuggestions.length === 0}
            <p class="muted">
                No similar picks for {discoverFocus} yet. Read a bit more of it, then hit Refresh.
            </p>
        {:else}
            <div class="poster-grid">
                {#each focusedSuggestions as s (s.anilistId)}
                    {@render sugCard(s)}
                {/each}
            </div>
        {/if}
    {:else if !libraryLoaded || (suggestionsLoading && suggestions.length === 0)}
        <p class="muted">Finding titles you might like…</p>
    {:else if suggestions.length === 0}
        {#if suggestionsFailed && library.length > 0}
            <p class="muted">Couldn't reach AniList for recommendations right now. Try Refresh again later.</p>
        {:else}
            <div class="disc-empty">
                {#if !account.linked}
                    <div class="disc-signup">
                        <p class="disc-signup-title">Never lose your library</p>
                        <p class="muted">
                            A free weeb.ltd account syncs your list across devices and keeps an automatic cloud backup,
                            so a reinstall or new browser never loses your progress.
                        </p>
                        <button type="button" onclick={startSignIn}>Create a free account</button>
                    </div>
                {/if}
                {#if discoverColdStart && weebRails.length > 0}
                    <h2>Bring a list you already have</h2>
                    <p class="muted">
                        Recommendations grow from what you read. Import your list, or add a few titles from above.
                    </p>
                {:else if !discoverColdStart}
                    <h2>No picks for you yet</h2>
                    <p class="muted">
                        Discover picks from your titles once they are matched on AniList. That happens in the
                        background; connecting your AniList list matches them faster.
                    </p>
                {:else}
                    <h2>Start your library</h2>
                    <p class="muted">
                        Recommendations grow from what you read. Add one of these editor picks to get going, or bring a
                        list you already have.
                    </p>
                    <div class="disc-picks">
                        {#each EDITOR_PICKS as pick}
                            <button type="button" class="disc-pick" onclick={() => searchSourcesFor(pick)}>
                                {pick}
                            </button>
                        {/each}
                    </div>
                {/if}
                <div class="disc-empty-actions">
                    {#if !discoverColdStart}
                        <button
                            type="button"
                            class="btn-sm"
                            disabled={suggestionsLoading}
                            onclick={() => void loadSuggestions(true)}>
                            {suggestionsLoading ? "Refreshing…" : "Refresh"}
                        </button>
                    {/if}
                    <button type="button" class="btn-sm" onclick={() => (nav.section = "Data")}>
                        Import a backup (JSON)
                    </button>
                    <button type="button" class="btn-sm" onclick={() => (nav.section = "Data")}>
                        Connect an AniList list
                    </button>
                    <button type="button" class="btn-sm" onclick={() => (nav.section = "Sources")}>
                        Browse sources
                    </button>
                </div>
                <p class="muted disc-empty-hint">Or look up any title in the search box above.</p>
            </div>
        {/if}
    {:else}
        <div class="picks-head" data-picks-head>
            <div>
                <h2 class="picks-heading">Picks for you</h2>
                <p class="muted">Based on the genres and authors you read.</p>
            </div>
            <div class="disc-head-actions">
                <button
                    type="button"
                    class="btn-sm btn-outline sug-mix-btn"
                    class:on={settings?.discoverDiversify ?? true}
                    aria-pressed={settings?.discoverDiversify ?? true}
                    title="Reorder picks to break up runs of the same genre"
                    onclick={() => void toggleDiversify()}>Mix it up</button>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    disabled={suggestionsLoading}
                    onclick={() => void loadSuggestions(true)}>
                    {suggestionsLoading ? "Refreshing…" : "Refresh"}
                </button>
            </div>
        </div>
        <div class="sug-filters">
            <input
                class="sug-search"
                type="search"
                placeholder="Filter by title…"
                bind:value={sugQuery}
                oninput={() => (suggestionsStore.shown = SUGGESTIONS_PAGE)} />
            <label class="sug-control">
                <span>Sort</span>
                <select bind:value={sugSort} onchange={() => (suggestionsStore.shown = SUGGESTIONS_PAGE)}>
                    <option value="score">Best match</option>
                    <option value="frequency">Most recommended</option>
                    <option value="title">Title A-Z</option>
                </select>
            </label>
            <label class="sug-control sug-toggle">
                <input
                    type="checkbox"
                    bind:checked={sugCommunityOnly}
                    onchange={() => (suggestionsStore.shown = SUGGESTIONS_PAGE)} />
                <span>Community picks</span>
            </label>
            {#if sugFiltersActive}
                <button type="button" class="btn-sm" onclick={clearSugFilters}>
                    Clear ({filteredSuggestions.length})
                </button>
            {/if}
        </div>
        {#if suggestionGenreOptions.length > 0}
            <div class="sug-genre-chips">
                {#each suggestionGenreOptions as g (g.name)}
                    {@const key = g.name.toLocaleLowerCase("en")}
                    <button
                        type="button"
                        class="genre-chip genre-chip-btn"
                        class:genre-chip-on={sugGenres.includes(key)}
                        aria-pressed={sugGenres.includes(key)}
                        onclick={() => toggleSugGenre(key)}>
                        {g.name} <span class="genre-chip-count">{g.count}</span>
                    </button>
                {/each}
            </div>
        {/if}
        {#if filteredSuggestions.length === 0}
            <p class="muted">
                No suggestions match these filters.
                <button type="button" class="link-btn" onclick={clearSugFilters}>Clear filters</button>
            </p>
        {:else}
            <div class="podium">
                {#each filteredSuggestions.slice(0, 3) as s, i (s.anilistId)}
                    {@const matched = matchedGenres(s)}
                    <article class="podium-item" class:podium-first={i === 0}>
                        <div class="poster-wrap">
                            <button
                                type="button"
                                class="poster"
                                onclick={() => findSuggestion(s.title, s.searchTitles)}>
                                {#if s.coverUrl}<img
                                        src={proxiedCoverUrl(s.coverUrl)}
                                        alt={s.title}
                                        loading="lazy"
                                        decoding="async" />{:else}<span
                                        class="cover-initial"
                                        style="--ph-hue:{coverHue(s.title)}">{s.title[0]}</span
                                    >{/if}
                                <span class="podium-rank podium-rank-{i + 1}"
                                    >{i === 0 ? "1st" : i === 1 ? "2nd" : "3rd"}</span>
                                {#if s.community}
                                    <div class="poster-badges">
                                        <span class="updated-chip">Readers also read</span>
                                    </div>
                                {/if}
                            </button>
                        </div>
                        <p class="poster-title">{s.title}</p>
                        {#if s.reasons.length > 0}
                            <p class="poster-sub muted">
                                Because you read {s.reasons.slice(0, 2).join(", ")}
                            </p>
                        {:else if matched.length === 0}
                            <p class="poster-sub muted">Popular with readers like you</p>
                        {/if}
                        {#if matched.length > 0}
                            <div class="podium-chips">
                                {#each matched as g}<span class="genre-chip">{g}</span>{/each}
                            </div>
                        {/if}
                        {@render sugActions(s)}
                    </article>
                {/each}
            </div>
            {#if restSuggestionsCount > 0}
                <div class="poster-grid">
                    {#each filteredSuggestions.slice(3, 3 + suggestionsStore.shown) as s (s.anilistId)}
                        {@render sugCard(s)}
                    {/each}
                </div>
                {#if suggestionsStore.shown < restSuggestionsCount}
                    <div bind:this={suggestionsSentinel} class="suggestions-sentinel">
                        <button
                            type="button"
                            class="btn-sm"
                            onclick={() =>
                                (suggestionsStore.shown = Math.min(
                                    suggestionsStore.shown + SUGGESTIONS_PAGE,
                                    restSuggestionsCount
                                ))}>
                            Load more ({restSuggestionsCount - suggestionsStore.shown} remaining)
                        </button>
                    </div>
                {/if}
            {/if}
        {/if}
        {#if !sugFiltersActive && communitySuggestions.length > 0}
            <h2 style="margin-top:8px">Readers also read</h2>
            <p class="muted">Popular with readers who share your library.</p>
            <div class="poster-grid">
                {#each communitySuggestions as s (s.anilistId)}
                    {@render sugCard(s)}
                {/each}
            </div>
        {/if}
        {#if !sugFiltersActive}
            <!-- Supplementary discovery rails, below the main picks so the familiar
             top-3 + genre-filter layout leads. Hidden while a filter is active. -->
            {#if hiddenGems.length > 0}
                {@render rail("Hidden gems", hiddenGems)}
            {/if}
            {#if visibleTrending.length > 0}
                <section class="disc-rail">
                    <h2 class="disc-rail-head">Trending in the community</h2>
                    <div class="disc-rail-track">
                        {#each visibleTrending as t (t.title)}
                            <article class="disc-card trend-card">
                                <p class="poster-title">{t.title}</p>
                                <p class="poster-sub muted">
                                    {t.count}
                                    {t.count === 1 ? "reader" : "readers"}
                                </p>
                                <div class="sug-actions">
                                    <button
                                        type="button"
                                        class="btn-sm sug-find-btn"
                                        onclick={() => findSuggestion(t.title)}>Find</button>
                                </div>
                            </article>
                        {/each}
                    </div>
                </section>
            {/if}
            {#each becauseYouReadRails as r (r.title)}
                {@render rail(`Because you read ${r.title}`, r.items)}
            {/each}
            {#each byGenreRails as r (r.genre)}
                {@render rail(`More ${r.genre}`, r.items)}
            {/each}
        {/if}
    {/if}
    {#if !discoverFocus && weebRails.length > 0}
        <p class="muted weeb-credit">
            Rails powered by <button type="button" class="link-btn" onclick={openWeebSite}>weeb.ltd</button>.
            {#if visibleNextInSeries.length > 0}Sequels to series you read are in Library, under Next in your series.{/if}
        </p>
    {/if}
{/if}
