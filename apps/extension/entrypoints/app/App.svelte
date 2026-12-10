<script lang="ts">
    import type { ImportConflict, ImportResolution, LibraryManga } from "../../src/database"
    import { AMR_KOFI_URL } from "../../src/support"
    import { isStillSample } from "../../src/sample-rows"
    import { LabSampleRow } from "../../src/lab-ui"
    import { selfUpdateAllowed } from "../../src/self-update"
    import { firefoxUpdateWaiting } from "../../src/firefox-store-update"
    import {
        neverRead,
        hasNewerChapters,
        hasKnownLatest,
        statusOf,
        readChapterLabel,
        effectiveReadingStatus,
        isOngoing,
        unreadChapterCount
    } from "../../src/reading-status"
    import type { AppSettings } from "../../src/settings"
    import { SITE_BASE, type AccountProfile } from "../../src/account"
    import { IMPORT_FORMATS } from "../../src/import"
    import { onDestroy, onMount, tick, untrack } from "svelte"
    import { sendRuntimeMessage } from "../../src/runtime"
    import { labelFromMap, MAX_SOURCE_NAME_LENGTH, type SourceLabelInfo } from "../../src/source-labels"
    import { runSettled } from "../../src/bulk"
    import { allSitesPermission, patternCoversUrl, sourceOrigins, syncOrigins } from "../../src/permissions"
    import {
        libraryAccessGap,
        libraryAccessMessage,
        type LibraryAccessGap,
        type SiteAccessState
    } from "../../src/library-site-access"
    import { migrateLegacyImport } from "../../src/legacy-import"
    import { encryptBackup, decryptBackup } from "../../src/backup-crypto"
    import { getCachedCovers } from "../../src/database"
    import {
        FIXIT_HIDDEN_KEY,
        countFixProblems,
        groupUpdateProblems,
        hasFixItWork,
        relinkCandidates
    } from "../../src/fix-it-groups"
    import { PROFILE_HEALTH_KEY, sanitizeProfileHealth, type ProfileHealth } from "../../src/profile-health"
    import { dataSafety, whenText } from "../../src/data-safety"
    import { groupSearchResultsIntoWorks } from "../../src/search-grouping"
    import {
        catalogKey,
        type CatalogSearchResult,
        type CatalogMediaType,
        type CatalogTitle,
        type OfficialOffer
    } from "../../src/catalog-search"
    import {
        indexLibrary,
        matchNames,
        ownedEntry,
        resultIsTitle,
        siteSearchHosts,
        siteSearchUrl,
        titleFacts
    } from "../../src/search-view"
    import {
        OFFICIAL_SITES_DEFAULT,
        getCachedOfficialSites,
        isVerifiedOfficialHost,
        type OfficialSite
    } from "../../src/official-sources"
    import type { Suggestion } from "../../src/suggestions"
    import {
        discoverItemAsTitle,
        isColdStartLibrary,
        planToReadRequest,
        withoutOwned,
        type WeebDiscover,
        type WeebDiscoverItem,
        type WeebDiscoverRail
    } from "../../src/weeb-discover"
    import { WEB_SEARCH_PERMISSION, runWebSearch, webSearchAvailable, webSearchText } from "../../src/web-search"
    import { coverCrossOrigin, proxiedCoverUrl } from "../../src/cover-crossorigin"
    import { repairMangahubChapterNumbers } from "../../src/handlers/updates-sources"
    import { formatUpdateFailureLog } from "../../src/updates-failure-log"
    import {
        COMMUNITY_DATA_PERMISSION,
        communityConfigured,
        communityOptedIn,
        CONSENT_VERSION,
        heldCommunityData,
        noteCommunityDataAdded,
        releaseCommunityData
    } from "../../src/community"
    import {
        analyticsConfigured,
        chooseUsageData,
        finishUsageNotice,
        firefoxDataGranted,
        USAGE_DATA_PERMISSION
    } from "../../src/analytics-usage"
    import { requestSyncData, syncDataAllowed } from "../../src/sync-data-permission"
    import {
        PRIVACY_POLICY,
        DATA_COLLECTED,
        CONSENT_SUMMARY,
        POLICY_URL,
        USAGE_ANALYTICS_LINE
    } from "../../src/privacy-policy"
    import { pruneSelectionToVisible } from "../../src/library-selection"
    import {
        LIBRARY_SORTS,
        LIBRARY_STATUSES,
        MORE_STATUSES,
        TAB_STATUSES,
        filterTokens,
        moveMenuFocus,
        nextTabIndex,
        sortLabel,
        statusLabel,
        type FilterTokenKey,
        type LibraryStatus
    } from "../../src/library-controls"
    import { subscribeLiveWhenVisible } from "../../src/live"
    import { isValidUrl, openExternal } from "../../src/open-external"
    import ActivityHeatmap from "./ActivityHeatmap.svelte"
    import ImportReconcile from "./ImportReconcile.svelte"
    import FindSource from "./FindSource.svelte"
    import FixIt from "./FixIt.svelte"
    import TitleSources from "./TitleSources.svelte"
    import ChangeSourceDialog from "./ChangeSourceDialog.svelte"
    import { stripSlugHash } from "@amr/source-engine"
    import CoverLoader from "./CoverLoader.svelte"
    import UsageNotice from "./UsageNotice.svelte"
    import NavIcon from "./NavIcon.svelte"
    import {
        isNarrowWindow,
        isSidebarCollapsed,
        primedSidebarCollapsed,
        saveSidebarCollapsed,
        toggleSidebar
    } from "../../src/sidebar-pref"
    import { primedStartSection } from "../../src/start-page"
    import { keepFocusIn } from "../../src/focus-trap"
    import { uniqueBy } from "../../src/unique"
    import { normalizeTitle } from "@amr/normalize"
    import type { SourceCandidate } from "../../src/title-sources"
    import { entryNeedsSource, hasNoSite, isCatalogAdd, isFlaggedForRelink } from "../../src/find-source"

    type SyncStatus = {
        hasToken: boolean
        gistId?: string
        autoSync: boolean
        lastPushedAt?: number
        lastPulledAt?: number
    }

    type AniListStatus = {
        hasToken: boolean
        autoSync: boolean
        syncMembership: boolean
        statusPush?: boolean
        statusPull?: boolean
        lastSyncAt?: number
        viewerName?: string
    }

    const sections = ["Discover", "Library", "Activity", "Stats", "Sources", "Data", "Settings"] as const
    let activeSection = $state<(typeof sections)[number]>(primedStartSection())
    let sidebarRemembered = $state(primedSidebarCollapsed())
    let windowWidth = $state(window.innerWidth)
    let sidebarNarrowExpanded = $state(false)
    const sidebarNarrow = $derived(isNarrowWindow(windowWidth))
    const sidebarCollapsed = $derived(
        isSidebarCollapsed({
            remembered: sidebarRemembered,
            narrow: sidebarNarrow,
            narrowExpanded: sidebarNarrowExpanded
        })
    )
    $effect(() => {
        if (!sidebarNarrow) sidebarNarrowExpanded = false
    })
    function onSidebarToggle() {
        const next = toggleSidebar({
            remembered: sidebarRemembered,
            narrow: sidebarNarrow,
            narrowExpanded: sidebarNarrowExpanded
        })
        sidebarNarrowExpanded = next.narrowExpanded
        if (next.remembered !== sidebarRemembered) {
            sidebarRemembered = next.remembered
            void saveSidebarCollapsed(next.remembered)
        }
    }
    // Updates + History are folded into one "Activity" tab with these sub-tabs.
    let activityTab = $state<"Updates" | "History">("Updates")
    let sourcesPage = $state<"sites" | "fix" | "relink">("sites")
    function openSourcesPage(page: "sites" | "fix" | "relink") {
        sourcesPage = page
        activeSection = "Sources"
    }

    // weeb.ltd companion site. The Community nav entry + footer link only show when the user
    // hasn't turned them off AND the site actually answered a reachability probe - so if the
    // site is ever down or retired (the project changes, no one maintains it), the links simply
    // disappear rather than dangling.
    // Prefer VITE_WEEB_SITE_ORIGIN (the SAME var wxt.config adds to host_permissions), stripped of a
    // trailing "/*" match-pattern suffix, so the probe/link target is always a granted origin. A dev
    // pointing at a staging origin sets that one var and both the manifest grant and this agree.
    const WEEB_SITE_URL =
        (import.meta.env.VITE_WEEB_SITE_ORIGIN as string | undefined)?.replace(/\/\*$/, "") ||
        (import.meta.env.VITE_WEEB_SITE_URL as string | undefined) ||
        "https://weeb.ltd"
    let siteReachable = $state(false)
    function openWeebSite() {
        void browser.tabs.create({ url: WEEB_SITE_URL })
    }
    function openWeebSignUp() {
        void browser.tabs.create({ url: `${WEEB_SITE_URL}/join` })
    }

    // Settings page: rail + filter + scroll-spy. Sections are literal markup below; this
    // index only drives the rail and the "find a setting" filter.
    const SETTINGS_SECTIONS = [
        {
            id: "library",
            label: "Library & updates",
            labels: [
                "Auto-add manga",
                "Track reading on the source site",
                "Update schedule",
                "Auto-pause after N days",
                "New-chapter notifications",
                "Daily automatic backup",
                "Extension updates"
            ]
        },
        {
            id: "reader",
            label: "Reader",
            labels: [
                "Default view",
                "Reading direction",
                "Page fit",
                "Page width",
                "Show page number",
                "Double-page gap",
                "Remove gaps between pages (continuous mode)",
                "Preload pages",
                "Open chapters in",
                "Chapter language"
            ]
        },
        {
            id: "appearance",
            label: "Appearance & habits",
            labels: ["Theme", "Start page", "Community link", "Daily reading goal", "Blur NSFW covers"]
        },
        { id: "account", label: "weeb.ltd account", labels: ["weeb.ltd account", "Link this device"] },
        {
            id: "community",
            label: "Privacy & community",
            labels: ["Community features", "What we collect", "Community username", "Delete my community data"]
        },
        { id: "danger", label: "Danger zone", labels: ["Clear reading history", "Clear entire library"] }
    ] as const
    type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"]
    let settingsQuery = $state("")
    let settingsActive = $state<SettingsSectionId>("library")
    function settingMatches(label: string): boolean {
        const q = settingsQuery.trim().toLowerCase()
        return !q || label.toLowerCase().includes(q)
    }
    function sectionVisible(id: string): boolean {
        const s = SETTINGS_SECTIONS.find(x => x.id === id)
        return !s || s.labels.some(settingMatches)
    }
    function jumpToSettings(id: SettingsSectionId): void {
        settingsActive = id
        document.getElementById("settings-" + id)?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    function settingsScrollSpy(node: HTMLElement): { destroy(): void } {
        const io = new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue
                    const id = (entry.target as HTMLElement).dataset.settingsSection
                    if (id) settingsActive = id as SettingsSectionId
                }
            },
            { rootMargin: "-15% 0px -70% 0px" }
        )
        for (const el of node.querySelectorAll("[data-settings-section]")) io.observe(el)
        return { destroy: () => io.disconnect() }
    }
    let library = $state.raw<LibraryManga[]>([])
    let settings = $state<AppSettings | undefined>()
    const showCommunityLink = $derived((settings?.showCommunity ?? true) && siteReachable)
    // Local optimistic mirrors of specific settings controls - driven synchronously by
    // user interaction rather than by the settings:update round trip, so the displayed
    // value never appears to "go blank" or reset on any timing hiccup while it saves.
    let updateIntervalSelection = $state<number>(720)
    let updateIntervalSaved = $state(false)
    let updateIntervalSavedTimer: ReturnType<typeof setTimeout> | undefined
    let noGapSelection = $state(false)

    // The user's own source order and names. A source is only ever shown by this label.
    let sourceInfos = $state<SourceLabelInfo[]>([])
    const sourceLabelMap = $derived(new Map(sourceInfos.map(i => [i.id, i.label])))
    const sourceOfficialIds = $derived(new Set(sourceInfos.filter(i => i.official).map(i => i.id)))
    const orderedSourceInfos = $derived(sourceInfos.filter(i => i.used))
    let renamingSourceId = $state<string | null>(null)
    let renameDraft = $state("")
    let sourceOrderNote = $state("")
    function sourceName(sourceId: string): string {
        return labelFromMap(sourceLabelMap, sourceId)
    }
    async function loadSourceLabels() {
        try {
            sourceInfos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:labels" })
        } catch {
            // labels are cosmetic; keep the last known set
        }
    }
    async function moveSourceTo(id: string, to: number) {
        try {
            sourceInfos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:move", id, to })
            const moved = sourceInfos.find(i => i.id === id)
            sourceOrderNote = `${moved?.label ?? "Source"} is now number ${moved?.position ?? ""} in your order.`
        } catch (cause) {
            sourceOrderNote = describeError(cause, "Could not change the order.")
        }
    }
    async function moveSourceBy(info: SourceLabelInfo, delta: -1 | 1) {
        const list = orderedSourceInfos
        const neighbour = list[list.findIndex(i => i.id === info.id) + delta]
        if (neighbour) await moveSourceTo(info.id, neighbour.position)
    }
    let draggingSourceId = $state<string | null>(null)
    let dropSourceId = $state<string | null>(null)
    const draggingSourceIndex = $derived(orderedSourceInfos.findIndex(i => i.id === draggingSourceId))
    function endSourceDrag() {
        draggingSourceId = null
        dropSourceId = null
    }
    function onSourceDragStart(event: DragEvent, info: SourceLabelInfo) {
        if (!event.dataTransfer) return
        event.dataTransfer.effectAllowed = "move"
        event.dataTransfer.setData("text/plain", info.id)
        draggingSourceId = info.id
        sourceMenuId = null
    }
    function onSourceDragOver(event: DragEvent, info: SourceLabelInfo) {
        if (!draggingSourceId) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
        dropSourceId = info.id
    }
    function onSourceDrop(event: DragEvent, info: SourceLabelInfo) {
        event.preventDefault()
        const id = draggingSourceId
        endSourceDrag()
        if (id && id !== info.id) void moveSourceTo(id, info.position)
    }
    function startRename(info: SourceLabelInfo) {
        renamingSourceId = info.id
        renameDraft = info.name ?? info.suggestion ?? ""
    }
    async function saveSourceName(info: SourceLabelInfo, name: string | null) {
        try {
            sourceInfos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:rename", id: info.id, name })
            renamingSourceId = null
            sourceOrderNote = name === null || name.trim() === "" ? "Name cleared." : "Name saved."
        } catch (cause) {
            sourceOrderNote = describeError(cause, "Could not save the name.")
        }
    }

    // Sites added from a reader page via the toolbar popup's "Add this site".
    type AddedSource = { id: string; name: string; domains: string[] }
    let addedSources = $state<AddedSource[]>([])
    let removingSourceId = $state<string | null>(null)
    // "Find my titles here": look for the rest of the library on one site, then add the titles the user picks.
    type FoundTitle = { mangaId: string; title: string; sourceMangaId: string; url: string; noSiteYet: boolean }
    type FindRun = {
        found: FoundTitle[]
        checked: number
        failed: number
        total: number
        next?: string
        stopped?: "batch" | "time" | "cancelled" | "site-error" | "failed"
    }
    type FindPanel = {
        sourceId: string
        phase: "looking" | "unavailable" | "done"
        message?: string
        found: FoundTitle[]
        checked: number
        failed: number
        next?: string
        stopped?: FindRun["stopped"]
        picked: string[]
        note?: string
    }
    let findPanel = $state<FindPanel | null>(null)
    let addingFound = $state(false)
    const FIND_UNAVAILABLE: Record<string, string> = {
        "no-address":
            "The app can't work out this site's addresses from a title's name. Add titles from the site's own pages.",
        "on-visit":
            "This site is only read from your own tab, so the app can't look through it. Add titles from the site's own pages.",
        "no-access": "This site needs to be turned on first.",
        unknown: "The app can't look through this site for your titles."
    }
    // Each open, "check the rest" and close starts a new run; an answer for an older run is dropped, so a
    // closed or reopened panel never gets results, or starts a search, it did not ask for.
    let findRun = 0
    const isCurrentRun = (token: number, sourceId: string) => token === findRun && findPanel?.sourceId === sourceId
    const cancelFindOn = (sourceId: string) =>
        void sendRuntimeMessage({ type: "source:find-cancel", sourceId }).catch(() => undefined)
    async function findTitlesHere(sourceId: string) {
        sourceMenuId = null
        const token = ++findRun
        const previous = findPanel?.sourceId
        if (previous && previous !== sourceId) cancelFindOn(previous)
        findPanel = { sourceId, phase: "looking", found: [], checked: 0, failed: 0, picked: [] }
        try {
            const { availability } = await sendRuntimeMessage<{ availability: string }>({
                type: "source:find-availability",
                sourceId
            })
            if (!isCurrentRun(token, sourceId)) return
            if (availability !== "ok") {
                findPanel = { ...findPanel!, phase: "unavailable", message: FIND_UNAVAILABLE[availability] ?? "" }
                return
            }
            await runFind(sourceId, undefined, token)
        } catch (cause) {
            if (isCurrentRun(token, sourceId)) {
                findPanel = {
                    ...findPanel,
                    phase: "unavailable",
                    message: describeError(cause, "Could not look through this site.")
                }
            }
        }
    }
    async function runFind(sourceId: string, after: string | undefined, token: number) {
        // A search still going on this site, from this tab or one that was closed, is stopped by this one.
        const run = await sendRuntimeMessage<FindRun>({
            type: "source:find-titles",
            sourceId,
            ...(after !== undefined ? { after } : {})
        })
        const panel = findPanel
        if (!isCurrentRun(token, sourceId) || !panel) return
        const fresh = run.found.filter(f => !panel.found.some(g => g.mangaId === f.mangaId))
        findPanel = {
            sourceId,
            phase: "done",
            found: [...panel.found, ...fresh],
            checked: panel.checked + run.checked,
            failed: panel.failed + run.failed,
            picked: [...panel.picked, ...fresh.map(f => f.mangaId)],
            ...(run.next !== undefined ? { next: run.next } : {}),
            ...(run.stopped ? { stopped: run.stopped } : {})
        }
    }
    async function findMore() {
        if (!findPanel || findPanel.next === undefined) return
        const { sourceId, next } = findPanel
        const token = ++findRun
        findPanel = { ...findPanel, phase: "looking" }
        try {
            await runFind(sourceId, next, token)
        } catch (cause) {
            if (isCurrentRun(token, sourceId)) {
                findPanel = { ...findPanel, phase: "done", note: describeError(cause, "Could not look any further.") }
            }
        }
    }
    function closeFindPanel() {
        const sourceId = findPanel?.sourceId
        findRun++
        findPanel = null
        if (sourceId) cancelFindOn(sourceId)
    }
    // Closing or reloading the tab ends the panel too; the search it started would otherwise run on unseen.
    $effect(() => {
        const onPageHide = () => {
            if (findPanel?.phase === "looking") cancelFindOn(findPanel.sourceId)
        }
        window.addEventListener("pagehide", onPageHide)
        return () => window.removeEventListener("pagehide", onPageHide)
    })
    function toggleFoundPick(mangaId: string) {
        if (!findPanel) return
        const picked = findPanel.picked.includes(mangaId)
            ? findPanel.picked.filter(id => id !== mangaId)
            : [...findPanel.picked, mangaId]
        findPanel = { ...findPanel, picked }
    }
    async function addFoundTitles() {
        if (!findPanel || findPanel.picked.length === 0) return
        const panel = findPanel
        const picks = panel.found
            .filter(f => panel.picked.includes(f.mangaId))
            .map(f => ({ mangaId: f.mangaId, sourceMangaId: f.sourceMangaId, url: f.url }))
        const token = findRun
        addingFound = true
        try {
            const { added, already, failed } = await sendRuntimeMessage<{
                added: number
                already: number
                failed: number
            }>({
                type: "source:add-found",
                sourceId: panel.sourceId,
                picks
            })
            await loadSourceLabels()
            if (!isCurrentRun(token, panel.sourceId)) return
            const addedIds = new Set(picks.map(p => p.mangaId))
            findPanel = {
                ...panel,
                found: failed === 0 ? panel.found.filter(f => !addedIds.has(f.mangaId)) : panel.found,
                picked: [],
                note: addFoundNote(sourceName(panel.sourceId), added, already, failed)
            }
        } catch (cause) {
            if (isCurrentRun(token, panel.sourceId)) {
                findPanel = { ...panel, note: describeError(cause, "Could not add those titles.") }
            }
        } finally {
            addingFound = false
        }
    }
    function addFoundNote(site: string, added: number, already: number, failed: number): string {
        const titles = (n: number) => `${n} title${n === 1 ? "" : "s"}`
        return [
            added > 0 || (already === 0 && failed === 0) ? `Added ${titles(added)} to ${site}.` : "",
            already > 0 ? `${titles(already)} ${already === 1 ? "was" : "were"} already on ${site}.` : "",
            failed > 0 ? `${failed} could not be added.` : ""
        ]
            .filter(Boolean)
            .join(" ")
    }
    function findStoppedNote(panel: FindPanel): string {
        if (panel.stopped === "site-error") return "The site stopped answering, so the rest weren't checked."
        if (panel.stopped === "failed") return "Something went wrong, so the rest weren't checked."
        return `Checked ${panel.checked} of your titles so far.`
    }
    function findFailedNote(failed: number): string {
        return failed === 1
            ? "The site wouldn't show its page for 1 title, so it was skipped."
            : `The site wouldn't show its page for ${failed} titles, so they were skipped.`
    }

    async function loadSourcesList() {
        try {
            sourcesList = await sendRuntimeMessage<typeof sourcesList>({ type: "sources:list" })
        } catch {
            // keep the last known list
        }
    }
    async function loadAddedSources() {
        try {
            addedSources = await sendRuntimeMessage<AddedSource[]>({ type: "source:list" })
        } catch {
            addedSources = []
        }
    }
    async function removeAddedSource(source: AddedSource) {
        if (!confirm(`Remove ${sourceName(source.id)}? Titles you already track from it stay in your library.`)) return
        removingSourceId = source.id
        try {
            await sendRuntimeMessage({ type: "source:remove", id: source.id })
        } finally {
            removingSourceId = null
            await loadAddedSources()
            await loadSourceLabels()
        }
    }

    let noGapSelectionSaved = $state(false)
    let noGapSelectionSavedTimer: ReturnType<typeof setTimeout> | undefined
    // Local mirror of the auto-pause window (days of no reading before a title reads as
    // paused). 0 disables it. Drives both the settings input and the effective-status
    // filtering, so keep it in sync with settings on every load/refresh.
    let autoPauseDays = $state(0)
    let loading = $state(true)
    // Set once the first library load has answered, so nothing that depends on the library's size paints
    // a guess first.
    let libraryLoaded = $state(false)
    let query = $state("")
    let librarySort = $state<
        "updates-first" | "recent-read" | "recent-added" | "recently-updated" | "title" | "latest-chapter"
    >("updates-first")
    // Persist the chosen sort so the library reopens the same way. Saved on change only
    // (never via an effect) so the default can't clobber the stored value on startup.
    function persistLibrarySort() {
        void browser.storage.local.set({ librarySort })
    }
    let categoryFilter = $state("")
    // Reveals the rename/delete tag manager inline in the Library (replaces the old
    // dedicated Tags tab, which was mostly a redundant filtered-library view).
    let manageTags = $state(false)
    let genreFilter = $state("")
    let sourceFilter = $state("")
    let ratingFilter = $state(0)
    let updatedSinceFilter = $state(0)
    let showFiltersPanel = $state(false)
    let selectMode = $state(false)
    let selectedIds = $state<Set<string>>(new Set())
    let bulkCategory = $state("")
    let bulkMessage = $state("")
    let bulkWorking = $state(false)

    function toggleSelect(id: string) {
        const next = new Set(selectedIds)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        selectedIds = next
        disarmBulkRemove()
    }

    function clearSelection() {
        selectedIds = new Set()
        selectMode = false
        bulkMessage = ""
        disarmBulkRemove()
    }

    // Select (or, if they're all already selected, deselect) every title on the current
    // page - the rows actually rendered (pagedLibrary), not the whole filtered set. Bulk
    // actions must never reach a title the user can't see, so a selection can only ever
    // contain rendered rows; use "Load more" to bring more into range, then select again.
    function toggleSelectAllVisible() {
        const allSelected = pagedLibrary.length > 0 && pagedLibrary.every(m => selectedIds.has(m.id))
        const next = new Set(selectedIds)
        for (const m of pagedLibrary) {
            if (allSelected) next.delete(m.id)
            else next.add(m.id)
        }
        selectedIds = next
        disarmBulkRemove()
    }

    // Remove is irreversible and acts on a whole selection, so it takes two clicks: the
    // first arms it (showing exactly how many titles are about to go), the second runs
    // it. Arming lapses on a timer, on Cancel, and whenever the selection or the visible
    // set changes underneath it - so a count the user read can never be the count that
    // actually gets deleted.
    let bulkRemoveArmed = $state(false)
    let bulkRemoveArmTimer: ReturnType<typeof setTimeout> | undefined
    // The exact id set the confirm was armed against. The second click only deletes if
    // the current on-screen selection still equals this - so ANY change between arm and
    // confirm (a filter change, a partial-failure re-selection from another bulk action,
    // a background refresh) forces a fresh arm instead of deleting a set the user never
    // confirmed. This content check is the authoritative guard; the explicit disarm calls
    // elsewhere are just for immediate visual feedback.
    let bulkRemoveArmedKey = ""
    const BULK_REMOVE_ARM_MS = 5000

    function selectionKey(ids: string[]): string {
        return [...ids].sort().join("\n")
    }

    function disarmBulkRemove() {
        bulkRemoveArmed = false
        bulkRemoveArmedKey = ""
        if (bulkRemoveArmTimer) clearTimeout(bulkRemoveArmTimer)
        bulkRemoveArmTimer = undefined
    }

    function requestBulkRemove() {
        if (bulkWorking) return
        const current = selectedVisibleIds()
        if (!bulkRemoveArmed || selectionKey(current) !== bulkRemoveArmedKey) {
            // First click, or the selection changed under an existing arm: (re-)arm.
            if (current.length === 0) {
                disarmBulkRemove()
                return
            }
            bulkRemoveArmed = true
            bulkRemoveArmedKey = selectionKey(current)
            if (bulkRemoveArmTimer) clearTimeout(bulkRemoveArmTimer)
            bulkRemoveArmTimer = setTimeout(disarmBulkRemove, BULK_REMOVE_ARM_MS)
            return
        }
        disarmBulkRemove()
        void bulkRemove()
    }

    // Bulk actions act only on titles the user can currently see. The view-change effect
    // further down already prunes the selection, so this is the hard guard at the moment
    // of action - Remove is destructive and has no confirmation step, so it must never be
    // able to reach an id that isn't on screen.
    function selectedVisibleIds(): string[] {
        return [
            ...pruneSelectionToVisible(
                selectedIds,
                pagedLibrary.map(m => m.id)
            )
        ]
    }

    // Each id is removed independently - a mid-loop failure (SW restart, transient
    // error, one bad id) must not leave the local library out of sync with what was
    // actually deleted. Only the ids that actually succeeded are dropped from
    // `library` and cleared from the selection; failed ids stay selected so the
    // user can see what didn't go through and retry just those.
    async function bulkRemove() {
        const ids = selectedVisibleIds()
        bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                await sendRuntimeMessage({ type: "library:remove", mangaId: id })
            }))
        } finally {
            bulkWorking = false
        }
        const removedIds = new Set(succeeded)
        library = library.filter(m => !removedIds.has(m.id))
        if (failed.length > 0) {
            selectedIds = new Set([...selectedIds].filter(id => !removedIds.has(id)))
            bulkMessage = `Removed ${removedIds.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            clearSelection()
        }
    }

    async function bulkAddCategory() {
        const tags = bulkCategory
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
        if (tags.length === 0 || bulkWorking) return
        const ids = selectedVisibleIds()
        bulkMessage = ""
        // Hold bulkWorking like bulkRemove/bulkManual so a concurrent Remove can't run
        // against the same selection while this loop is mid-flight, and use runSettled so
        // one failing id neither throws out of the loop (aborting the rest) nor claims the
        // tag was applied when the write never landed - only succeeded ids are patched
        // locally and cleared from the selection.
        bulkWorking = true
        const pending = new Map(
            ids.map(id => [id, [...new Set([...(library.find(x => x.id === id)?.categories ?? []), ...tags])]])
        )
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                await sendRuntimeMessage({ type: "library:categories", mangaId: id, categories: pending.get(id)! })
            }))
        } finally {
            bulkWorking = false
        }
        const done = new Set(succeeded)
        library = library.map(x => (done.has(x.id) ? applyCategories(x, x.id, pending.get(x.id)!) : x))
        if (failed.length > 0) {
            selectedIds = new Set([...selectedIds].filter(id => !done.has(id)))
            bulkMessage = `Tagged ${done.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            bulkCategory = ""
            clearSelection()
        }
    }

    // Same per-id success/failure tracking as bulkRemove: only the ids that
    // actually succeeded get their local manualTracking flag flipped and cleared
    // from the selection, so a mid-loop failure can't make the dashboard claim a
    // manga is manual (or not) when the write never landed.
    async function bulkManual(on: boolean) {
        const ids = selectedVisibleIds()
        bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                await sendRuntimeMessage({ type: "library:manual", mangaId: id, manual: on })
            }))
        } finally {
            bulkWorking = false
        }
        const updatedIds = new Set(succeeded)
        library = library.map(m => (updatedIds.has(m.id) ? { ...m, manualTracking: on } : m))
        if (failed.length > 0) {
            selectedIds = new Set([...selectedIds].filter(id => !updatedIds.has(id)))
            bulkMessage = `Updated ${updatedIds.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            clearSelection()
        }
    }

    // Bulk "Caught up": set every selected title's last-read to its own latest chapter, so
    // a batch of titles clears their New-ch badge at once. Same per-id success/failure
    // tracking as bulkManual - only ids whose write landed get their local numbers moved.
    // Titles with no known latest chapter can't be caught up and are skipped, not failed.
    async function bulkCaughtUp() {
        const ids = selectedVisibleIds()
        const byId = new Map(library.map(m => [m.id, m]))
        const actionable = ids.filter(id => byId.get(id)?.latestChapterNumber !== undefined)
        bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(actionable, async id => {
                const m = byId.get(id)!
                await sendRuntimeMessage({
                    type: "library:numbers",
                    mangaId: id,
                    lastReadChapterNumber: m.latestChapterNumber,
                    ...(m.latestChapterId ? { lastReadChapterId: m.latestChapterId } : {})
                })
            }))
        } finally {
            bulkWorking = false
        }
        const done = new Set(succeeded)
        library = library.map(m => {
            if (!done.has(m.id) || m.latestChapterNumber === undefined) return m
            return {
                ...m,
                lastReadChapterNumber: m.latestChapterNumber,
                ...(m.latestChapterId ? { lastReadChapterId: m.latestChapterId } : {})
            }
        })
        if (failed.length > 0) {
            selectedIds = new Set([...selectedIds].filter(id => !done.has(id)))
            bulkMessage = `Marked ${done.size} caught up. ${failed.length} failed - still selected, try again.`
        } else {
            clearSelection()
        }
    }

    // Bulk-set a reading status (or On Hold, or clear both) across the selection - the multi-
    // select equivalent of the detail modal's status buttons.
    async function bulkStatus(kind: "on-hold" | "planning" | "dropped" | "clear") {
        const ids = selectedVisibleIds()
        bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                if (kind === "on-hold") {
                    await sendRuntimeMessage({ type: "library:hold", mangaId: id, onHold: true })
                } else if (kind === "clear") {
                    await sendRuntimeMessage({ type: "library:status", mangaId: id, status: null })
                    await sendRuntimeMessage({ type: "library:hold", mangaId: id, onHold: false })
                } else {
                    await sendRuntimeMessage({ type: "library:status", mangaId: id, status: kind })
                }
            }))
        } finally {
            bulkWorking = false
        }
        const done = new Set(succeeded)
        library = library.map(m => {
            if (!done.has(m.id)) return m
            if (kind === "on-hold") return { ...m, onHold: true }
            if (kind === "clear") {
                const { readingStatus: _drop, ...rest } = m
                return { ...rest, onHold: false }
            }
            return { ...m, readingStatus: kind }
        })
        if (failed.length > 0) {
            selectedIds = new Set([...selectedIds].filter(id => !done.has(id)))
            bulkMessage = `Updated ${done.size}. ${failed.length} failed - still selected, try again.`
        } else {
            clearSelection()
        }
    }

    let showDuplicates = $state(false)
    // A group's stable key = its lexicographically-smallest member id (independent of which
    // copy is chosen to keep). Tracks which group's "keep which copy?" menu is open, and
    // which groups have a merge in flight so the button disables + shows progress.
    function groupKeyOf(group: LibraryManga[]): string {
        return [...group].map(m => m.id).sort()[0] ?? ""
    }
    let dupMenuFor = $state<string | null>(null)
    let mergingGroups = $state<Set<string>>(new Set())

    // Group duplicates by title AND by source + rotation-stable slug, unioned. The slug key
    // catches the Asura class where a rotated per-series hash forks a second entry whose title
    // may also have drifted (a stale "... Chapter N" or a hash-in-slug) - the title key alone
    // misses those. Cross-source same-title entries still group as before.
    const duplicateGroups = $derived.by(() => {
        const items = library.filter(m => !isSeedData(m))
        const parent = new Map<string, string>()
        const find = (x: string): string => {
            const p = parent.get(x)
            if (p === undefined || p === x) return x
            const root = find(p)
            parent.set(x, root)
            return root
        }
        const union = (a: string, b: string) => parent.set(find(a), find(b))
        for (const m of items) parent.set(m.id, m.id)
        // Strip a legacy numeric prefix and a trailing hex hash so a rotated slug collapses to
        // its stable base. Mirrors asurascans baseSlug EXACTLY (6+ digit prefix; an 8-char hex
        // suffix only when it is a real hash - a mix of a letter and a digit) so the tool never
        // groups slugs the rotation matcher itself would treat as distinct. Every other source uses the
        // engine's rule (a trailing hash only after a real word), the one its on-visit matcher uses.
        const baseSlug = (s: string) =>
            s
                .replace(/^\d{6,}-/, "")
                .replace(/-([0-9a-f]{8})$/i, (whole, hash: string) =>
                    /[a-f]/i.test(hash) && /[0-9]/.test(hash) ? "" : whole
                )
        const repByKey = new Map<string, string>()
        for (const m of items) {
            const keys = [`t:${(m.normalizedTitle || m.title).trim().toLowerCase()}`]
            if (m.sourceMangaId) {
                const stable =
                    m.sourceId === "asurascans"
                        ? baseSlug(m.sourceMangaId)
                        : stripSlugHash(m.sourceMangaId).toLocaleLowerCase("en")
                keys.push(`s:${m.sourceId}:${stable}`)
            }
            for (const key of keys) {
                const rep = repByKey.get(key)
                if (rep) union(m.id, rep)
                else repByKey.set(key, m.id)
            }
        }
        const groups = new Map<string, LibraryManga[]>()
        for (const m of items) {
            const root = find(m.id)
            const arr = groups.get(root) ?? []
            arr.push(m)
            groups.set(root, arr)
        }
        return [...groups.values()].filter(group => group.length > 1)
    })

    // Deterministic primary pick, shared by mergeDuplicates and the merge-suggestion UI
    // so the badge shown before confirming always matches who actually wins the merge.
    // Deterministic hue (0-359) from a title, so each placeholder cover gets its own colour.
    function coverHue(title: string): number {
        let h = 0
        for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) >>> 0
        return h % 360
    }

    function primaryOfGroup(group: LibraryManga[]): LibraryManga | undefined {
        return [...group].sort(
            (a, b) => (b.lastReadChapterNumber ?? 0) - (a.lastReadChapterNumber ?? 0) || b.updatedAt - a.updatedAt
        )[0]
    }

    // A title added from Discover as "already read" is a synthetic catalog entry with read
    // progress and no live source. The user logged it as read, so it does NOT need a source and
    // must not appear in the "needs a source" reconcile panel - if they want to re-read it they
    // can add a source from the library. Planning/unread synthetic entries still get offered a
    // source (neverRead is true for those).
    function isReadOnlyDiscoverAdd(m: LibraryManga): boolean {
        return isCatalogAdd(m) && !neverRead(m)
    }

    // Merging duplicates is a single backend transaction (library:merge - see
    // mergeMangaRecords in src/database.ts) that re-points progress/historyEvents/
    // downloads/pageBookmarks onto the chosen primary and folds every field-merge
    // rule (numbers, categories, rating, notes, nsfw, etc.) into one atomic write,
    // instead of the multi-message replay this used to do.
    async function mergeDuplicates(group: LibraryManga[], keepId?: string) {
        dupMenuFor = null
        // keepId lets the user override the suggested primary via the dropdown.
        const primary = keepId ? group.find(m => m.id === keepId) : primaryOfGroup(group)
        if (!primary) return
        // loserIds is a fresh plain string[] (map over the $derived group), not a $state proxy,
        // so it structured-clones across the message boundary cleanly.
        const loserIds = group.filter(m => m.id !== primary.id).map(m => m.id)
        if (loserIds.length === 0) return
        const key = groupKeyOf(group)
        if (mergingGroups.has(key)) return
        mergingGroups = new Set(mergingGroups).add(key)
        try {
            await sendRuntimeMessage({ type: "library:merge", primaryId: primary.id, loserIds })
            // Optimistically drop the merged-away copies so the row disappears immediately,
            // instead of waiting on the full refresh() round-trip (the old code left the row
            // sitting there for a beat and made Merge feel like it did nothing).
            const gone = new Set(loserIds)
            library = library.filter(m => !gone.has(m.id))
            clearSelection()
        } catch (error) {
            showSugToast(`Merge failed: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
            mergingGroups = new Set([...mergingGroups].filter(k => k !== key))
        }
        // Reconcile merged numbers/progress/covers in the background - never block the click.
        void refresh()
    }
    let failedCovers = $state<Set<string>>(new Set())
    let coverSrcs = $state.raw<Record<string, string>>({})
    // cachedAt of the covers-table row each entry in coverSrcs was created from -
    // lets loadCachedCovers detect that a blob was re-cached (capture.ts rewrites
    // the cover on every successful capture) and revoke+recreate just that one
    // object URL instead of keeping a stale image forever. Plain object, not
    // $state: only read/written inside loadCachedCovers, never rendered.
    let coverCachedAt: Record<string, number> = {}
    let refreshingCovers = $state(false)
    // Set at the start of each backfillCovers() run once the first batch response
    // establishes a total, cleared at the start of the NEXT run (component-level
    // $state, not module-scope, so it can't leak across separate invocations).
    let coverProgress = $state<{ done: number; total: number } | undefined>()

    let syncStatus = $state<SyncStatus | undefined>()
    let syncToken = $state("")
    let syncGistId = $state("")
    let syncMessage = $state("")
    let syncing = $state(false)
    let restoreBannerDismissed = $state(false)

    let anilistStatus = $state<AniListStatus | undefined>()
    let anilistToken = $state("")
    let anilistMessage = $state("")
    let anilistSyncing = $state(false)
    let anilistImporting = $state(false)
    // AniList setup helper: the user pastes their Client ID and we build the
    // implicit-grant authorize link for them, so they don't have to hand-assemble the URL.
    const ANILIST_PIN_REDIRECT = "https://anilist.co/api/v2/oauth/pin"
    let anilistClientId = $state("")
    let anilistRedirectCopied = $state(false)
    let anilistAuthorizeCopied = $state(false)
    const anilistAuthorizeUrl = $derived(
        anilistClientId.trim()
            ? `https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(anilistClientId.trim())}&response_type=token`
            : ""
    )
    async function copyText(value: string, mark: (copied: boolean) => void) {
        try {
            await navigator.clipboard.writeText(value)
            mark(true)
            setTimeout(() => mark(false), 1500)
        } catch {
            // Clipboard can be denied; the value is visible for manual copy anyway.
        }
    }
    const copyAniListRedirect = () => copyText(ANILIST_PIN_REDIRECT, v => (anilistRedirectCopied = v))
    const copyAniListAuthorize = () => copyText(anilistAuthorizeUrl, v => (anilistAuthorizeCopied = v))

    function coverFailed(id: string) {
        const next = new Set(failedCovers)
        next.add(id)
        failedCovers = next
    }
    let addUrl = $state("")
    let addMessage = $state("")
    let adding = $state(false)
    let stats = $state<{
        mangaCount: number
        completedChapters: number
        readingDays: number
        currentStreak: number
        longestStreak: number
        chaptersThisWeek: number
        chaptersToday: number
        ratedCount?: number
        categoriesCount?: number
        downloadedChapters?: number
        sourcesUsed?: number
        completedSeries?: number
        estimatedMinutes?: number
        minutesThisWeek?: number
        achievements: Array<{
            id: string
            title: string
            description: string
            unlocked: boolean
            progress: number
            target: number
            category?: string
        }>
    }>()
    // stats:get scans the progress and history tables, so it runs only while the Stats tab is open. A load or
    // refresh marks it stale and the tab fetches it again when it is next opened.
    let statsStale = $state(false)
    $effect(() => {
        if (activeSection === "Stats" && statsStale) {
            statsStale = false
            void sendRuntimeMessage<typeof stats>({ type: "stats:get" }).then(result => {
                stats = result
            })
        }
    })

    let dataMessage = $state("")
    let importConflicts = $state<ImportConflict[]>([])
    let importEnvelope = $state<unknown>(null)
    let importMigrationMeta = $state<{
        migrated: boolean
        converted: number
        skipped: number
        needsAttention: string[]
    } | null>(null)
    let importResolutions = $state<Record<string, ImportResolution>>({})
    let importWorking = $state(false)
    let importError = $state("")
    // Encrypted-backup passphrases (optional AES-GCM envelope via backup-crypto). Export
    // encrypts only when a passphrase is set; import holds the ciphertext until the user
    // supplies the passphrase to decrypt.
    let exportPassphrase = $state("")
    let importPassphrase = $state("")
    let pendingEncryptedText = $state<string | null>(null)

    // --- Repair auto-tracked entries (library:cleanup:scan / library:cleanup:apply) ---
    type CleanupMatchedBy = "adapter" | "pathname" | "scrape"
    type CleanupCandidateRecord = {
        mangaId: string
        title: string
        sourceUrl: string
        matchedChapterNumbers: number[]
        matchedBy: CleanupMatchedBy
    }
    type CleanupGroup = {
        canonicalId: string
        canonicalTitle: string
        canonicalCoverUrl?: string
        sourceId: string
        sourceMangaId: string
        mangaUrl: string
        representativeChapterUrl: string
        inLibrary: boolean
        selfHeal: boolean
        records: CleanupCandidateRecord[]
        overflowCount?: number
    }
    type CleanupUnresolved = { mangaId: string; title: string; sourceId: string; sourceUrl: string; reason: string }
    type CleanupScanResult = { groups: CleanupGroup[]; unresolved: CleanupUnresolved[]; candidateCount: number }
    type CleanupApplyResponse = {
        merged: number
        groups: number
        enriched: number
        skippedStale: number
        skippedUnverified: number
        failed: Array<{ canonicalId: string; reason: string }>
        backupId: number
    }

    let cleanupScanning = $state(false)
    let cleanupResult = $state<CleanupScanResult | null>(null)
    let cleanupSelected = $state<Record<string, boolean>>({})
    let cleanupExpanded = $state<Record<string, boolean>>({})
    let cleanupApplying = $state(false)
    let cleanupMessage = $state("")
    let cleanupBackupId = $state<number | null>(null)

    const cleanupSelectedGroups = $derived(
        cleanupResult ? cleanupResult.groups.filter(g => cleanupSelected[g.canonicalId] !== false) : []
    )
    const cleanupSelectedEntryCount = $derived(cleanupSelectedGroups.reduce((sum, g) => sum + g.records.length, 0))

    async function runCleanupScan() {
        cleanupScanning = true
        cleanupMessage = ""
        cleanupBackupId = null
        try {
            cleanupResult = await sendRuntimeMessage<CleanupScanResult>({ type: "library:cleanup:scan" })
            cleanupSelected = Object.fromEntries(cleanupResult.groups.map(g => [g.canonicalId, true]))
            cleanupExpanded = {}
        } catch (cause) {
            cleanupMessage = cause instanceof Error ? cause.message : "Scan failed."
        } finally {
            cleanupScanning = false
        }
    }

    function cancelCleanup() {
        cleanupResult = null
        cleanupSelected = {}
        cleanupExpanded = {}
    }

    async function applyCleanup() {
        if (!cleanupResult || cleanupSelectedGroups.length === 0) return
        cleanupApplying = true
        try {
            const payload = cleanupSelectedGroups.map(g => ({
                canonicalId: g.canonicalId,
                sourceId: g.sourceId,
                sourceMangaId: g.sourceMangaId,
                mangaUrl: g.mangaUrl,
                representativeChapterUrl: g.representativeChapterUrl,
                losers: g.records
                    .filter(r => r.mangaId !== g.canonicalId)
                    .map(r => ({ mangaId: r.mangaId, matchedBy: r.matchedBy }))
            }))
            const result = await sendRuntimeMessage<CleanupApplyResponse>({
                type: "library:cleanup:apply",
                groups: payload
            })
            cleanupBackupId = result.backupId
            cleanupMessage =
                `Merged ${result.merged} entries into ${result.groups} titles. ${result.enriched} enriched in place.` +
                ` ${result.skippedStale} skipped (stale). ${result.skippedUnverified} skipped (unverified).`
            cleanupResult = null
            cleanupSelected = {}
            cleanupExpanded = {}
            await load()
            await loadBackups()
        } catch (cause) {
            cleanupMessage = cause instanceof Error ? cause.message : "Cleanup apply failed."
        } finally {
            cleanupApplying = false
        }
    }

    // --- Backups list + restore (Data section) ---
    type BackupSummary = { id: number; createdAt: number; reason: string }
    let backupsList = $state<BackupSummary[]>([])
    let backupRestoreConfirm = $state<number | null>(null)
    let backupRestoring = $state(false)
    let backupMessage = $state("")

    async function loadBackups() {
        try {
            backupsList = await sendRuntimeMessage<BackupSummary[]>({ type: "data:backup:list" })
        } catch {
            // best-effort
        }
    }

    async function restoreBackupById(id: number): Promise<boolean> {
        backupRestoring = true
        try {
            const result = await sendRuntimeMessage<{ skipped?: unknown[] }>({ type: "data:backup:restore", id })
            const skipped = result?.skipped?.length ?? 0
            backupMessage = skipped > 0 ? `Backup restored. ${skipped} skipped (invalid records).` : "Backup restored."
            backupRestoreConfirm = null
            await load()
            await loadBackups()
            // The restored library may no longer match a cleanup preview computed
            // against the pre-restore snapshot - drop it so a stale preview can
            // never survive past a restore. Also clear the cleanup backup id and
            // message so a stale "Merged N entries... Undo" banner from an earlier
            // cleanup can never point at the wrong backup after a manual restore.
            cancelCleanup()
            cleanupBackupId = null
            cleanupMessage = ""
            return true
        } catch (cause) {
            backupMessage = cause instanceof Error ? cause.message : "Restore failed."
            return false
        } finally {
            backupRestoring = false
        }
    }

    async function undoCleanup() {
        if (cleanupBackupId === null) return
        const id = cleanupBackupId
        cleanupBackupId = null
        const restored = await restoreBackupById(id)
        cleanupMessage = restored
            ? "Cleanup undone - backup restored."
            : "Undo failed - the backup could not be restored. See the Backups panel for details."
    }

    const showRestoreBanner = $derived(
        !loading && !restoreBannerDismissed && library.length === 0 && Boolean(syncStatus?.hasToken) && !importWorking
    )

    let clearConfirm = $state<"" | "history" | "all">("")
    let clearWorking = $state(false)
    let reconcileIds = $state<string[]>([])
    let libScanIds = $state<string[]>([])
    const currentVersion = browser.runtime.getManifest().version
    // Build marker (git commit of this build) so a local dev build is identifiable next to the
    // release-please-owned version, which only bumps on an actual release.
    const buildId = __BUILD_ID__
    // Owner broadcast messages (fetched on mount, dismissible; dismissed ids persisted).
    type AppAnnouncement = { id: string; title: string; body: string; level: string }
    let announcements = $state<AppAnnouncement[]>([])
    let dismissedAnnouncements = $state<Set<string>>(new Set())
    const visibleAnnouncements = $derived(announcements.filter(a => !dismissedAnnouncements.has(a.id)))
    async function dismissAnnouncement(id: string) {
        dismissedAnnouncements = new Set(dismissedAnnouncements).add(id)
        try {
            await browser.storage.local.set({ dismissedAnnouncements: [...dismissedAnnouncements] })
        } catch {
            /* best-effort */
        }
    }
    async function loadAnnouncements() {
        try {
            const stored = await browser.storage.local.get("dismissedAnnouncements")
            const ids = stored["dismissedAnnouncements"]
            if (Array.isArray(ids)) dismissedAnnouncements = new Set(ids as string[])
            announcements = await sendRuntimeMessage<AppAnnouncement[]>({ type: "community:announcements" })
        } catch {
            announcements = []
        }
    }
    let extensionUpdate = $state<{
        available: boolean
        latestVersion: string
        releaseUrl: string
        downloadUrl?: string
        downloadName?: string
        store?: "amo"
        publishedAt?: number
    } | null>(null)
    let updateDownloadHint = $state<string | null>(null)
    const canSelfUpdate = selfUpdateAllowed()

    // Firefox holds an update that asks for more until the user approves it; the AMO listing
    // shows that same prompt in one click. Dismissing hides it until the next version.
    const FIREFOX_UPDATE_DISMISSED_KEY = "firefoxUpdateDismissedVersion"
    let firefoxUpdateDismissedVersion = $state<string | null>(null)
    const firefoxUpdateNudge = $derived(
        extensionUpdate?.store === "amo" &&
            typeof extensionUpdate.publishedAt === "number" &&
            firefoxUpdateDismissedVersion !== extensionUpdate.latestVersion &&
            firefoxUpdateWaiting(
                {
                    available: extensionUpdate.available,
                    latestVersion: extensionUpdate.latestVersion,
                    publishedAt: extensionUpdate.publishedAt
                },
                currentVersion,
                Date.now()
            )
    )
    void browser.storage.local
        .get(FIREFOX_UPDATE_DISMISSED_KEY)
        .then(stored => {
            const value = stored[FIREFOX_UPDATE_DISMISSED_KEY]
            if (typeof value === "string") firefoxUpdateDismissedVersion = value
        })
        .catch(() => {})

    function dismissFirefoxUpdate() {
        const version = extensionUpdate?.latestVersion
        if (!version) return
        firefoxUpdateDismissedVersion = version
        void browser.storage.local.set({ [FIREFOX_UPDATE_DISMISSED_KEY]: version }).catch(() => {})
    }

    async function downloadUpdate() {
        const permitted = browser.permissions.request({ permissions: ["downloads"] }).catch(() => false)
        try {
            if (!(await permitted)) {
                updateDownloadHint = "Downloading needs your permission - use View release instead."
                return
            }
            const res = await sendRuntimeMessage<{ started: boolean; filename: string }>({
                type: "extension-update:download"
            })
            updateDownloadHint = res.started
                ? `Downloaded ${res.filename}. Open chrome://extensions, enable Developer mode, and drag the unzipped folder in.`
                : "No matching download found for this release - use View release."
        } catch {
            updateDownloadHint = "Download failed - use View release instead."
        }
    }
    let updateBannerDismissed = $state(false)
    let checkingExtUpdate = $state(false)
    let updateStatus = $state<{
        checked: number
        updated: number
        failed: number
        checkedAt: number
        scheduled?: boolean
        eligible?: number
        errors?: Array<{ mangaId: string; title: string; message: string }>
        failuresBySource?: Record<string, number>
        skippedSources?: Record<string, number>
        needsVerify?: Array<{
            origin: string
            sourceId: string
            count: number
            openUrl: string
            sampleTitle: string
        }>
        causesBySource?: Record<string, Record<string, number>>
        needsRelink?: Record<string, number>
        relinkTitles?: Array<{
            mangaId: string
            title: string
            sourceId: string
            reason?: "no-link" | "site-off" | "bad-link"
        }>
        trackingOnly?: Record<string, number>
        emptyLists?: Record<string, number>
        shortLists?: Record<string, number>
    } | null>(null)
    // Added sites that keep a title tracked but cannot list chapters. Their titles are flagged
    // "tracking only" in the title detail, because new chapters are never auto-detected for them.
    let trackingOnlySourceIds = $state<string[]>([])
    onMount(() => {
        void sendRuntimeMessage<string[]>({ type: "source:tracking-only" })
            .then(ids => (trackingOnlySourceIds = ids))
            .catch(() => undefined)
    })

    // Titles whose site is waiting to be turned back on, which every reader site is after the update that
    // stopped bundling them. One calm notice points at the fix-it page; it can be put away for the session.
    const reconnectTitleCount = $derived(
        (updateStatus?.relinkTitles ?? []).filter(title => title.reason === "site-off").length
    )
    let reconnectNoticeDismissed = $state(false)
    let fixHidden = $state<Record<string, true>>({})
    // Each added site's list health, kept by the update checks apart from the status; Fix-it lists the bad ones.
    let profileHealth = $state<Record<string, ProfileHealth>>({})

    // The per-site "use my browser session for checks" choice. Rows carry an origin only to address the
    // choice: the UI identifies a site by one of the user's own titles and never shows the origin.
    let siteSessions = $state<Array<{ origin: string; enabled: boolean; sampleTitle: string; openUrl: string }>>([])
    let siteSessionError = $state("")
    const enabledSiteSessions = $derived(siteSessions.filter(site => site.enabled))
    async function loadSiteSessions() {
        try {
            siteSessions = await sendRuntimeMessage<typeof siteSessions>({ type: "site-session:list" })
        } catch {
            siteSessions = []
        }
    }
    async function setSiteSession(origin: string, enabled: boolean) {
        siteSessionError = ""
        try {
            const { applied } = await sendRuntimeMessage<{ applied: boolean }>({
                type: "site-session:set",
                origin,
                enabled
            })
            if (!applied) siteSessionError = "Could not change that. Run the update check again and retry."
        } catch {
            siteSessionError = "Could not change that. Run the update check again and retry."
        }
        await loadSiteSessions()
    }
    onMount(() => {
        void loadSiteSessions()
        return subscribeLiveWhenVisible(["siteSessions"], () => void loadSiteSessions())
    })

    // H34 link-handoff confirm. After the welcome flow hands a code over, the background stages the
    // device token (not linked yet) and opens this page with ?confirmLink. The user sees whose
    // account (by handle) and only then is the token stored - so a wrong or attacker account (shared
    // computer, stray sign-in) can be declined before anything is linked.
    let confirmLinkHandle = $state<string | null>(null)
    let confirmLinkBusy = $state(false)
    let confirmLinkOutcome = $state<"linked" | "failed" | "cancelled" | null>(null)
    onMount(() => {
        try {
            if (!new URLSearchParams(location.search).has("confirmLink")) return
        } catch {
            return
        }
        void sendRuntimeMessage<{ handle: string | null }>({ type: "handoff:pending" })
            .then(res => {
                if (res?.handle !== null && res?.handle !== undefined) confirmLinkHandle = res.handle
            })
            .catch(() => undefined)
    })
    async function confirmLink() {
        if (confirmLinkBusy) return
        confirmLinkBusy = true
        try {
            const res = await sendRuntimeMessage<{ linked: boolean; handle: string }>({
                type: "handoff:confirm",
                ...(confirmLinkHandle !== null ? { handle: confirmLinkHandle } : {})
            })
            // Another sign-in replaced the account on screen: show the new one and let the user decide again.
            if (res && !res.linked && res.handle && res.handle !== confirmLinkHandle) {
                confirmLinkHandle = res.handle
                return
            }
            confirmLinkOutcome = res?.linked ? "linked" : "failed"
            if (res?.linked) await load()
        } catch {
            confirmLinkOutcome = "failed"
        } finally {
            confirmLinkBusy = false
        }
    }
    async function cancelLink() {
        if (confirmLinkBusy) return
        confirmLinkBusy = true
        try {
            await sendRuntimeMessage({ type: "handoff:cancel" })
        } catch {
            // best-effort; the staged token also expires on its own
        } finally {
            confirmLinkOutcome = "cancelled"
            confirmLinkBusy = false
        }
    }
    let updateProgress = $state<{
        running: boolean
        done: number
        total: number
        currentTitle?: string
        sourceId?: string
        startedAt: number
    } | null>(null)
    // Must match STALE_PROGRESS_TIMEOUT_MS in src/handlers/updates-sources.ts - a
    // running=true progress record older than this is treated as a crashed check
    // rather than a real one still in flight.
    const UPDATE_PROGRESS_STALE_MS = 15 * 60 * 1000

    let updateLogCopyState = $state<"idle" | "ok" | "fail">("idle")
    let updateLogCopyTimer: ReturnType<typeof setTimeout> | undefined
    // Two clipboard writes started moments apart settle in no guaranteed order, so
    // without this guard an earlier click could land last and silently overwrite the
    // clipboard with a stale log (and flip the status text) after a later one.
    let updateLogCopying = false
    let componentAlive = true
    async function copyUpdateFailureLog() {
        if (updateLogCopying) return
        const hasErrors = (updateStatus?.errors?.length ?? 0) > 0
        const hasSkips = Object.keys(updateStatus?.skippedSources ?? {}).length > 0
        const hasVerify = (updateStatus?.needsVerify?.length ?? 0) > 0
        const hasRelink = Object.keys(updateStatus?.needsRelink ?? {}).length > 0
        const hasTrackingOnly = Object.keys(updateStatus?.trackingOnly ?? {}).length > 0
        const hasEmptyLists = Object.keys(updateStatus?.emptyLists ?? {}).length > 0
        const hasShortLists = Object.keys(updateStatus?.shortLists ?? {}).length > 0
        if (
            !updateStatus ||
            (!hasErrors &&
                !hasSkips &&
                !hasVerify &&
                !hasRelink &&
                !hasTrackingOnly &&
                !hasEmptyLists &&
                !hasShortLists)
        )
            return
        const text = formatUpdateFailureLog(updateStatus.errors ?? [], {
            version: browser.runtime.getManifest().version,
            checkedAt: updateStatus.checkedAt,
            checked: updateStatus.checked,
            updated: updateStatus.updated,
            failed: updateStatus.failed,
            ...(updateStatus.failuresBySource ? { failuresBySource: updateStatus.failuresBySource } : {}),
            ...(updateStatus.skippedSources ? { skippedSources: updateStatus.skippedSources } : {}),
            ...(updateStatus.needsVerify
                ? { needsVerify: updateStatus.needsVerify.map(v => ({ sourceId: v.sourceId, count: v.count })) }
                : {}),
            ...(updateStatus.causesBySource ? { causesBySource: updateStatus.causesBySource } : {}),
            ...(updateStatus.needsRelink ? { needsRelink: updateStatus.needsRelink } : {}),
            ...(updateStatus.relinkTitles ? { relinkTitles: updateStatus.relinkTitles } : {}),
            ...(updateStatus.trackingOnly ? { trackingOnly: updateStatus.trackingOnly } : {}),
            ...(updateStatus.emptyLists ? { emptyLists: updateStatus.emptyLists } : {}),
            ...(updateStatus.shortLists ? { shortLists: updateStatus.shortLists } : {})
        })
        updateLogCopying = true
        let outcome: "ok" | "fail"
        try {
            await navigator.clipboard.writeText(text)
            outcome = "ok"
        } catch {
            // Surface the failure rather than silently no-op: a user who sees nothing
            // happen might paste stale clipboard contents into a bug report as "the log".
            outcome = "fail"
        } finally {
            updateLogCopying = false
        }
        // Torn down mid-copy: don't write state or arm a timer onDestroy can't clear.
        if (!componentAlive) return
        updateLogCopyState = outcome
        if (updateLogCopyTimer) clearTimeout(updateLogCopyTimer)
        updateLogCopyTimer = setTimeout(() => {
            updateLogCopyState = "idle"
        }, 1500)
    }
    let sourcesList = $state<
        Array<{
            id: string
            label: string
            position: number
            official: boolean
            domains: string[]
            capabilities: string[]
            canSearch: boolean
            homepage?: string
        }>
    >([])
    // Sources excluded from aggregate search (Home search + mirror finder). Mirrors
    // settings.searchDisabledSourceIds and is updated optimistically on toggle.
    let searchDisabledSourceIds = $state<string[]>([])
    let checkingUpdates = $state(false)
    let detailManga = $state<LibraryManga | null>(null)
    let detailCommunityStats = $state<{ avgRating: number | null; ratingCount: number; readerCount: number } | null>(
        null
    )
    let changeDialog = $state<{ mangaId: string; title: string; candidate: SourceCandidate | null } | null>(null)

    // Fold this title into another library title: its reading history, progress and chapters move onto the
    // one picked, which keeps its own id. Used when a site moved a series and a visit started a second copy.
    let mergeIntoFor = $state<string | null>(null)
    let mergeIntoQuery = $state("")
    let mergeIntoBusy = $state(false)
    let mergeIntoError = $state("")
    const mergeIntoCandidates = $derived.by(() => {
        const self = mergeIntoFor ? library.find(m => m.id === mergeIntoFor) : undefined
        if (!self) return []
        const query = mergeIntoQuery.trim().toLocaleLowerCase("en")
        const others = library.filter(m => m.id !== self.id && !isSeedData(m))
        const matches = query
            ? others.filter(m => m.title.toLocaleLowerCase("en").includes(query))
            : others.filter(m => m.sourceId === self.sourceId)
        return matches.sort((a, b) => a.title.localeCompare(b.title)).slice(0, 8)
    })

    function openMergeInto(manga: LibraryManga) {
        mergeIntoFor = manga.id
        mergeIntoQuery = ""
        mergeIntoError = ""
    }

    async function mergeInto(source: LibraryManga, target: LibraryManga) {
        if (
            !confirm(
                `Merge "${source.title}" into "${target.title}"? Its reading history and progress move to "${target.title}" and this copy is removed. A restore point is saved first.`
            )
        )
            return
        mergeIntoBusy = true
        mergeIntoError = ""
        try {
            await sendRuntimeMessage({ type: "library:merge", primaryId: target.id, loserIds: [source.id] })
            mergeIntoFor = null
            await load()
            if (detailManga?.id === source.id) detailManga = library.find(m => m.id === target.id) ?? null
        } catch (error) {
            mergeIntoError = `Merge failed: ${error instanceof Error ? error.message : String(error)}`
        } finally {
            mergeIntoBusy = false
        }
    }
    let sourcesRefresh = $state(0)
    let unresolvedIds = $state<Set<string>>(new Set())
    let mirrorResults = $state<SearchResult[]>([])
    let mirrorChecking = $state(false)
    let mirrorCheckedFor = $state("")
    // openInReader awaits chapter:resume before opening the tab; without a guard a
    // fast double-click resolves twice and opens two reader tabs.
    let openingReader = false

    // Re-point detailManga at the freshly-fetched record so an open detail
    // overlay reflects the latest library data (e.g. another tab's edit, a
    // backup restore, or a cleanup merge) - if the manga was deleted in the
    // process, leave the existing (now-dangling) reference alone rather than
    // clearing it out from under the user. Shared by both load() and refresh().
    function reconcileDetailManga() {
        const openDetailId = detailManga?.id
        if (openDetailId) {
            const updated = library.find(m => m.id === openDetailId)
            if (updated) detailManga = updated
        }
    }

    function closeDetail() {
        // A merge in flight finishes on the open title; closing now would let Remove or a reopen race it.
        if (mergeIntoBusy) return
        detailManga = null
        mergeIntoFor = null
        mergeIntoQuery = ""
        mergeIntoError = ""
        openSourceError = ""
        mirrorResults = []
        mirrorCheckedFor = ""
    }

    function normTitle(s: string): string {
        return s
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
    }

    // sendRuntimeMessage() rejects with whatever message the background dispatcher
    // forwarded verbatim (see src/background/handler-types.ts's failure()) - for
    // network-layer failures (a source timing out, 403ing, etc.) that's raw debug
    // text like "Request failed with status 403 [https://kagane.to/series/…]",
    // never meant for a user to read as-is. Curated SourceError messages have no
    // such bracketed/status-coded suffix and pass through unchanged; only the raw,
    // technical-looking ones get swapped for a friendly fallback. The raw message
    // is still logged for our own debugging.
    const RAW_ERROR_PATTERN = /\[https?:\/\/|\brequest (failed|timed out)\b|\bstatus \d{3}\b/i
    function describeError(cause: unknown, fallback: string): string {
        console.warn("[AMR] mirror action failed:", cause)
        const raw = cause instanceof Error ? cause.message : ""
        if (!raw || RAW_ERROR_PATTERN.test(raw)) return fallback
        return raw
    }

    // Same-source search endpoints can return duplicate/near-duplicate entries for
    // one underlying series - different sourceMangaIds under slightly different
    // title variants or translations (a catalog-data issue on the source's end).
    // Collapse those per-source so the mirror list doesn't show the same series
    // twice; entries from DIFFERENT sources are never merged even when titles
    // match closely, since that's a legitimate multi-mirror scenario. When a pair
    // differs on chapter count, keep whichever result has a real number.
    function dedupeMirrors(results: SearchResult[]): SearchResult[] {
        const kept: SearchResult[] = []
        for (const result of results) {
            const norm = normTitle(result.title)
            const dupIdx = kept.findIndex(k => {
                if (k.sourceId !== result.sourceId) return false
                const kNorm = normTitle(k.title)
                return kNorm === norm || kNorm.includes(norm) || norm.includes(kNorm)
            })
            if (dupIdx === -1) {
                kept.push(result)
                continue
            }
            const existing = kept[dupIdx]!
            const existingHasChapter = !!existing.latestChapter
            const candidateHasChapter = !!result.latestChapter
            if (!existingHasChapter && candidateHasChapter) {
                kept[dupIdx] = result
            } else if (existingHasChapter && candidateHasChapter) {
                const existingNum = parseFloat(existing.latestChapter ?? "0") || 0
                const candidateNum = parseFloat(result.latestChapter ?? "0") || 0
                if (candidateNum > existingNum) kept[dupIdx] = result
            }
        }
        return kept
    }

    // Search every supported source for this title and show which mirrors carry
    // it, sorted by the latest hosted chapter so the freshest mirror is on top.
    async function checkMirrors(manga: LibraryManga) {
        mirrorChecking = true
        mirrorResults = []
        mirrorCheckedFor = manga.id
        try {
            const all = await sendRuntimeMessage<SearchResult[]>({ type: "manga:search", query: manga.title })
            const want = normTitle(manga.title)
            mirrorResults = dedupeMirrors(
                all.filter(r => {
                    const t = normTitle(r.title)
                    return t === want || t.includes(want) || want.includes(t)
                })
            ).sort((a, b) => (parseFloat(b.latestChapter ?? "0") || 0) - (parseFloat(a.latestChapter ?? "0") || 0))
            // Record these as cross-source versions so the best-version ranker + on-site hint have
            // real alternatives for this title. Fire-and-forget; failure never blocks the UI.
            if (mirrorResults.length > 0) {
                void sendRuntimeMessage({
                    type: "work:record-mirrors",
                    mangaId: manga.id,
                    mirrors: mirrorResults.map(r => ({
                        sourceId: r.sourceId,
                        ...(r.sourceMangaId ? { sourceMangaId: r.sourceMangaId } : {}),
                        url: r.url,
                        ...(r.latestChapter ? { latestChapter: r.latestChapter } : {})
                    }))
                }).catch(() => {})
            }
        } catch {
            mirrorResults = []
        } finally {
            mirrorChecking = false
        }
    }

    function switchToMirror(manga: LibraryManga, result: SearchResult) {
        openChangeSource(manga, {
            sourceId: result.sourceId,
            sourceMangaId: result.sourceMangaId,
            mangaUrl: result.url
        })
    }

    function openChangeSource(manga: LibraryManga, candidate: SourceCandidate | null) {
        changeDialog = { mangaId: manga.id, title: manga.title, candidate }
    }

    // A source change (or its undo) keeps the title's id, so the library is refreshed and the open title
    // page is pointed at the same row. Labels are re-read because a new source can take a new number.
    async function onSourceChanged(mangaId: string) {
        await load()
        detailManga = library.find(m => m.id === mangaId) ?? null
        reconcileIds = reconcileIds.filter(rid => rid !== mangaId)
        sourcesRefresh += 1
        void sendRuntimeMessage({ type: "library:covers:backfill", mangaId }).catch(() => {})
        await loadSourceLabels()
        void loadUnresolved()
    }

    async function loadUnresolved() {
        try {
            const list = await sendRuntimeMessage<Array<{ mangaId: string }>>({ type: "title:unresolved" })
            unresolvedIds = new Set(list.map(entry => entry.mangaId))
        } catch {
            // the badge is cosmetic; keep the last known set
        }
    }

    // Open a needs-relink title straight into its detail (where Re-link / Check mirrors live), from
    // the update-check summary's per-title list.
    function openRelinkTitle(mangaId: string) {
        const manga = library.find(m => m.id === mangaId)
        if (manga) detailManga = manga
    }

    let hasPermission = $state(false)
    let onboardingDismissed = $state(true)
    let browseQuery = $state("")

    async function dismissOnboarding() {
        onboardingDismissed = true
        await browser.storage.local.set({ onboardingDismissed: true })
    }

    async function onboardGrant() {
        await grantPermission()
        if (hasPermission) void backfillCovers()
    }
    type SearchResult = {
        sourceId: string
        sourceMangaId: string
        title: string
        url: string
        coverUrl?: string
        latestChapter?: string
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
            if (query && siteResultsFor !== query) siteSearch(query)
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
        selectedTitle = title
        titleOpener = opener
        void tick().then(() => titleBack?.focus())
        // The stored title is a state proxy of a fresh object (a rail item), so the offer check compares to it.
        const shown = selectedTitle
        selectedTitleOffer = null
        webSearchMessage = ""
        showAllSiteResults = false
        // A leftover search for a suggestion's other names must not take over this title's page.
        suggestionSearchQueue = []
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
                  .filter(result => resultIsTitle(result.title, selectedTitleNames))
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

    const ownedIndex = $derived(indexLibrary(library))
    const selectedTitleLibraryEntry = $derived(selectedTitle ? ownedEntry(selectedTitle, ownedIndex) : undefined)
    // A title added with no site yet points at its catalog page, which is not a site the user reads on.
    let officialSites = $state<readonly OfficialSite[]>(OFFICIAL_SITES_DEFAULT)
    onMount(async () => {
        officialSites = await getCachedOfficialSites()
    })
    const readingHosts = $derived.by(() => {
        const searchable = new Set(sourcesList.filter(s => s.canSearch).map(s => s.id))
        return siteSearchHosts(
            library.filter(entry => !hasNoSite(entry)).map(entry => entry.mangaUrl ?? entry.sourceUrl),
            orderedSourceInfos.filter(info => !searchable.has(info.id)).flatMap(info => info.domains.slice(0, 1)),
            officialSites
        )
    })
    // If the title being browsed in the chapters panel is already in the library,
    // match it by normalized title so the last-read chapter can be highlighted.
    const selectedMangaLibraryEntry = $derived.by(() => {
        if (!selectedManga) return undefined
        const want = normTitle(selectedManga.title)
        return library.find(m => normTitle(m.title) === want)
    })
    type HistoryEntry = {
        mangaId: string
        title: string
        type: "started" | "completed"
        occurredAt: number
        chapterNumber?: number | null
        chapterTitle?: string | null
        chapterUrl?: string | null
        mangaUrl?: string | null
    }
    let history = $state.raw<HistoryEntry[]>([])
    let historyLoaded = $state(false)
    let expandedHistory = $state<Set<string>>(new Set())

    function toggleHistoryGroup(mangaId: string) {
        const next = new Set(expandedHistory)
        if (next.has(mangaId)) next.delete(mangaId)
        else next.add(mangaId)
        expandedHistory = next
    }

    // Group history events by manga, newest activity first; each group keeps its
    // events sorted newest-first for the expandable chapter list.
    const historyGroups = $derived.by(() => {
        const byManga = new Map<string, { mangaId: string; title: string; events: HistoryEntry[]; latest: number }>()
        for (const event of history) {
            const group = byManga.get(event.mangaId) ?? {
                mangaId: event.mangaId,
                title: event.title,
                events: [],
                latest: 0
            }
            group.events.push(event)
            group.latest = Math.max(group.latest, event.occurredAt)
            byManga.set(event.mangaId, group)
        }
        const groups = [...byManga.values()]
        for (const g of groups) g.events.sort((a, b) => b.occurredAt - a.occurredAt)
        return groups.sort((a, b) => b.latest - a.latest)
    })

    async function loadHistory() {
        try {
            history = await sendRuntimeMessage<HistoryEntry[]>({ type: "history:list" })
        } catch {
            history = []
        } finally {
            historyLoaded = true
        }
    }

    // Auto-refresh history every time the tab is opened.
    $effect(() => {
        if (activeSection === "Activity" && activityTab === "History") void loadHistory()
    })

    $effect(() => {
        document.documentElement.dataset["theme"] = settings?.theme ?? "dark"
    })

    // A kept sample is the user's title: no Sample chip, and counted like any other title.
    function isSeedData(manga: Pick<LibraryManga, "id" | "coverUrl">): boolean {
        return isStillSample(manga)
    }

    // The card-face label: what the reader cares about (their own progress/state), shown
    // in place of the source name. Source is tracker-first now - a swappable provider, not
    // an identity - so it lives in the detail panel, not on every card. "Reading" splits
    // into New chapter / Up to date / Reading so a caught-up ongoing title reads as caught
    // up without needing the chapter numbers.
    function faceStatus(manga: LibraryManga): string {
        switch (effectiveReadingStatus(manga, { autoPauseDays, now: Date.now() })) {
            case "completed":
                return "Completed"
            case "dropped":
                return "Dropped"
            case "on-hold":
                return "On hold"
            case "planning":
                return "Planning"
            case "unread":
                return "Unread"
            default:
                return hasNewerChapters(manga) ? "New chapter" : hasKnownLatest(manga) ? "Up to date" : "Reading"
        }
    }

    const DAY_MS = 86_400_000

    function isRecentlyAdded(manga: LibraryManga): boolean {
        return manga.addedAt > Date.now() - DAY_MS
    }

    // Updates-list / "Updated"-chip membership: newer chapters, OR a never-opened title
    // that has any chapter to read. Kept distinct from hasNewerChapters so the badge and
    // the Updates list can disagree on the never-read case exactly as they did before.
    function hasUpdates(manga: LibraryManga): boolean {
        return (
            hasNewerChapters(manga) ||
            (neverRead(manga) && (manga.latestChapterId !== undefined || manga.latestChapterNumber !== undefined))
        )
    }

    let unsubscribeLive: (() => void) | undefined

    onMount(async () => {
        void loadAddedSources()
        void loadSourceLabels()
        // A hidden tab skips live refreshes. When a dashboard tab that's already open regains focus (e.g. the
        // reader's "back to dashboard" refocuses it rather than opening a fresh one), it picks up the reading
        // session's changes with one cheap indexed re-query, without re-triggering the cover backfill cascade.
        unsubscribeLive = subscribeLiveWhenVisible(["library", "chapters", "progress", "all"], () => void refresh(), {
            everyShow: true
        })
        // Probe the companion site once. A no-cors HEAD resolves (opaquely) when the site
        // answers and rejects when it's unreachable, gating the Community links either way.
        void fetch(WEEB_SITE_URL, { method: "HEAD", mode: "no-cors", credentials: "omit" })
            .then(() => (siteReachable = true))
            .catch(() => {})
        void loadAnnouncements()
        await load()
        // Deep-link from the weeb.ltd site ("Open in StoryHoard"): the bridge opens
        // /app.html?open=<library-id> after adding + resolving the title, so land the
        // user on that title's page. Cleared from the URL so a reload doesn't reopen it.
        try {
            const params = new URLSearchParams(window.location.search)
            const openId = params.get("open")
            if (openId) {
                const target = library.find(m => m.id === openId)
                if (target) openSeriesPage(target)
                window.history.replaceState(null, "", window.location.pathname)
            }
            // The toolbar popup's "Find my other titles here", right after a site is added.
            const findOn = params.get("findOn")
            if (findOn) {
                activeSection = "Sources"
                window.history.replaceState(null, "", window.location.pathname)
                void findTitlesHere(findOn)
            }
        } catch {
            // no-op: a malformed URL just skips the deep-link focus
        }
        hasPermission = await sendRuntimeMessage<boolean>({ type: "source:permission:check" })
        if (hasPermission) {
            void maybeBackfillCovers()
            // Invisible, one-time maintenance: fixes already-poisoned MangaHub badges
            // (see repairMangahubChapterNumbers) within a normal app session - no UI,
            // no progress bar. The function itself guards against re-running via a
            // persisted storage flag, so this call is safe on every mount.
            void repairMangahubChapterNumbers()
        }
        try {
            const stored = await browser.storage.local.get("onboardingDismissed")
            onboardingDismissed = Boolean(stored["onboardingDismissed"])
        } catch {
            onboardingDismissed = false
        }
        try {
            const v = (await browser.storage.local.get("librarySort"))["librarySort"]
            if (
                v === "updates-first" ||
                v === "recent-read" ||
                v === "recent-added" ||
                v === "recently-updated" ||
                v === "title" ||
                v === "latest-chapter"
            ) {
                librarySort = v
            }
        } catch {
            // keep the default sort
        }
        await loadSyncStatus()
        await loadAniListStatus()
        await loadAccountStatus()
        await loadSourcesList()
        try {
            const stored = (await browser.storage.local.get("updateProgress"))["updateProgress"] as
                | typeof updateProgress
                | undefined
            if (stored) {
                updateProgress = stored
                // A running=true left over from a check that never finished (e.g. the
                // service worker died mid-loop) would otherwise disable "Check all"
                // forever if automatic interval checks are off - mirrors the same
                // STALE_PROGRESS_TIMEOUT_MS threshold the updates:check handler uses to
                // self-heal server-side (src/handlers/updates-sources.ts).
                const isStale = stored.running && Date.now() - stored.startedAt > UPDATE_PROGRESS_STALE_MS
                checkingUpdates = stored.running && !isStale
            }
        } catch {
            // optional
        }
        // An update check (this popup's own, or the background alarm's) writes its
        // live progress to storage as it goes - reflect it here instead of awaiting
        // the `updates:check` message, which is now fire-and-forget (see checkForUpdates).
        browser.storage.onChanged.addListener((changes, area) => {
            if (area !== "local") return
            if (changes["updateProgress"]) {
                const next = (changes["updateProgress"].newValue as typeof updateProgress) ?? null
                const wasRunning = (changes["updateProgress"].oldValue as typeof updateProgress | undefined)?.running
                updateProgress = next
                if (wasRunning && !next?.running) {
                    checkingUpdates = false
                    // The check just finished - the library data it touched (latest
                    // chapter ids/numbers) needs a refresh to show up in the UI.
                    void refresh()
                }
            }
            if (changes["updateStatus"]) {
                updateStatus = (changes["updateStatus"].newValue as typeof updateStatus) ?? null
            }
            if (changes[FIXIT_HIDDEN_KEY]) {
                fixHidden = (changes[FIXIT_HIDDEN_KEY].newValue as Record<string, true> | undefined) ?? {}
            }
            if (changes[PROFILE_HEALTH_KEY]) {
                profileHealth = sanitizeProfileHealth(changes[PROFILE_HEALTH_KEY].newValue)
            }
        })
        void browser.storage.local
            .get(FIXIT_HIDDEN_KEY)
            .then(stored => (fixHidden = (stored[FIXIT_HIDDEN_KEY] as Record<string, true> | undefined) ?? {}))
            .catch(() => undefined)
        void browser.storage.local
            .get(PROFILE_HEALTH_KEY)
            .then(stored => (profileHealth = sanitizeProfileHealth(stored[PROFILE_HEALTH_KEY])))
            .catch(() => undefined)
    })

    onDestroy(() => {
        unsubscribeLive?.()
        componentAlive = false
        if (updateLogCopyTimer) clearTimeout(updateLogCopyTimer)
        if (bulkRemoveArmTimer) clearTimeout(bulkRemoveArmTimer)
        // Full revoke-everything sweep so nothing leaks when the tab closes -
        // loadCachedCovers only revokes URLs for ids that drop out of the library
        // between refreshes, not the ones still current when the component unmounts.
        for (const url of Object.values(coverSrcs)) URL.revokeObjectURL(url)
    })

    // Diffs by mangaId instead of rebuilding coverSrcs from scratch: an id that
    // already has an object URL keeps it (no revoke+recreate), a genuinely new id
    // gets a fresh object URL, and an id no longer present (manga removed) gets
    // its URL revoked and dropped. Rebuilding from scratch on every call (the
    // prior behavior) meant a live-triggered refresh() revoked every cover's
    // object URL right as it reassigned coverSrcs, blanking the whole grid for a
    // frame even though nothing about the covers actually changed.
    // Also compares cachedAt per id: capture.ts re-caches a manga's cover blob on
    // every successful chapter capture (not just when uncached), so an unchanged
    // mangaId can still point at stale image bytes. When cachedAt has moved, the
    // existing object URL is revoked and recreated from the fresh blob; ids whose
    // cachedAt is unchanged keep their existing URL untouched, same as before.
    async function loadCachedCovers() {
        // A saved image is the source's, so it must not hide a cover the account has fixed.
        const records = await getCachedCovers(library.filter(m => !m.displayCoverUrl).map(m => m.id))
        const next: Record<string, string> = {}
        const nextCachedAt: Record<string, number> = {}
        // Revoke only after coverSrcs points at the replacement URLs, so no
        // in-between render can hold a revoked URL as an img src.
        const toRevoke: string[] = []
        for (const [mangaId, record] of records) {
            const existing = coverSrcs[mangaId]
            if (existing !== undefined && coverCachedAt[mangaId] === record.cachedAt) {
                next[mangaId] = existing
            } else {
                if (existing !== undefined) toRevoke.push(existing)
                next[mangaId] = URL.createObjectURL(record.blob)
            }
            nextCachedAt[mangaId] = record.cachedAt
        }
        for (const [mangaId, url] of Object.entries(coverSrcs)) {
            if (!(mangaId in next)) toRevoke.push(url)
        }
        coverSrcs = next
        coverCachedAt = nextCachedAt
        for (const url of toRevoke) URL.revokeObjectURL(url)
        // A cached blob now exists for these ids - clear any stale "failed to load"
        // flag so a previously-broken remote cover doesn't stay permanently blanked
        // once a cached blob has been backfilled (or, now, re-cached with a working
        // image after previously failing).
        if (failedCovers.size > 0) {
            const cleared = new Set(failedCovers)
            let changed = false
            for (const mangaId of Object.keys(next)) {
                if (cleared.delete(mangaId)) changed = true
            }
            if (changed) failedCovers = cleared
        }
    }

    // keepGistId: leave the Gist ID field alone (a background refresh while the user may be typing in it).
    async function loadSyncStatus(keepGistId = false) {
        try {
            syncStatus = await sendRuntimeMessage<SyncStatus>({ type: "sync:status" })
            if (!keepGistId) syncGistId = syncStatus.gistId ?? ""
        } catch {
            // sync optional
        }
    }

    async function saveSyncToken() {
        const token = syncToken.trim()
        if (!token) return
        const granted = await requestSyncData(syncOrigins())
        if (!granted) {
            syncMessage = import.meta.env.FIREFOX
                ? "Firefox did not allow GitHub access and sending your library."
                : "GitHub access was not granted."
            return
        }
        syncDataGranted = true
        syncStatus = await sendRuntimeMessage<SyncStatus>({ type: "sync:config", config: { token } })
        syncToken = ""
        syncMessage = "Token saved."
    }

    async function saveGistId() {
        syncStatus = await sendRuntimeMessage<SyncStatus>({
            type: "sync:config",
            config: { gistId: syncGistId.trim() }
        })
    }

    async function toggleAutoSync(on: boolean) {
        if (on) syncDataGranted = await requestSyncData()
        try {
            syncStatus = await sendRuntimeMessage<SyncStatus>({ type: "sync:config", config: { autoSync: on } })
        } catch {
            if (syncStatus) syncStatus = { ...syncStatus }
        }
    }

    // weeb.ltd account link: a device token pasted from the site's Account page. Sync runs
    // on link, on demand, and every 30 minutes via the account alarm.
    let accountProfile = $state<AccountProfile | undefined>()
    let accountToken = $state("")
    let accountBusy = $state(false)
    let accountMessage = $state("")
    const accountLinked = $derived(Boolean(accountProfile?.token))
    // On Firefox, account sync, the GitHub backup and AniList list sync send nothing until Firefox's
    // browsingActivity data permission is granted. Every click that turns one on asks for it first.
    let syncDataGranted = $state(!import.meta.env.FIREFOX)
    const syncInUse = $derived(accountLinked || Boolean(syncStatus?.hasToken) || Boolean(anilistStatus?.hasToken))
    const showSyncDataPrompt = $derived(import.meta.env.FIREFOX && syncInUse && !syncDataGranted)

    // --- Data page: safety band, service cards, one open settings panel ---
    let dataOpen = $state<"weeb" | "anilist" | "gist" | null>(null)
    let snapshotsOpen = $state(false)
    let dataNow = $state(Date.now())
    let dataStatusEl = $state<HTMLElement | undefined>()
    // The band judges freshness against the clock, so the state it reads is reloaded on every visit
    // and every minute while Data is open: background alarms sync, snapshot and fail on their own.
    function refreshDataState(): void {
        dataNow = Date.now()
        void loadBackups()
        void loadSyncStatus(dataOpen === "gist")
        void loadAniListStatus()
        void loadAccountStatus()
    }
    $effect(() => {
        if (activeSection !== "Data") return
        untrack(refreshDataState)
        const timer = setInterval(refreshDataState, 60_000)
        return () => clearInterval(timer)
    })
    const safetyReport = $derived(
        dataSafety(
            {
                titles: library.length,
                snapshots: { count: backupsList.length, newestAt: backupsList[0]?.createdAt },
                autoBackup: settings?.autoBackup !== false,
                account: {
                    linked: accountLinked,
                    invalid: accountProfile?.invalid,
                    problem: accountProfile?.syncProblem,
                    lastSyncAt: accountProfile?.lastSyncAt
                },
                gist: {
                    hasToken: Boolean(syncStatus?.hasToken),
                    autoSync: Boolean(syncStatus?.autoSync),
                    lastPushedAt: syncStatus?.lastPushedAt
                },
                anilist: {
                    hasToken: Boolean(anilistStatus?.hasToken),
                    autoSync: Boolean(anilistStatus?.autoSync),
                    lastSyncAt: anilistStatus?.lastSyncAt
                },
                syncBlocked: showSyncDataPrompt
            },
            dataNow
        )
    )
    async function showSnapshots(): Promise<void> {
        snapshotsOpen = true
        await tick()
        document.getElementById("data-snapshots")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    function toggleDataPanel(id: "weeb" | "anilist" | "gist"): void {
        dataOpen = dataOpen === id ? null : id
    }
    function shortGistId(id: string): string {
        return id.length > 12 ? `${id.slice(0, 4)}...${id.slice(-4)}` : id
    }
    // Import, restore and export results all land in one status area under the band, which may
    // be off screen when the action started from the Files list. Bring it into view when it fills.
    const dataStatusShown = $derived(
        Boolean(pendingEncryptedText) ||
            importWorking ||
            importConflicts.length > 0 ||
            Boolean(dataMessage) ||
            reconcileIds.length > 0 ||
            libScanIds.length > 0
    )
    $effect(() => {
        if (dataStatusShown && activeSection === "Data") {
            void tick().then(() => dataStatusEl?.scrollIntoView({ behavior: "smooth", block: "nearest" }))
        }
    })
    async function allowSyncData() {
        syncDataGranted = await requestSyncData()
        if (!syncDataGranted) return
        if (accountLinked) {
            accountProfile = await sendRuntimeMessage<AccountProfile>({ type: "account:sync" }).catch(
                () => accountProfile
            )
        }
    }
    // Scales = weeb.ltd reward coins. The footer shows the live balance when an account is linked,
    // and a plain 0 otherwise. The effect re-fetches whenever the link state flips (link/unlink/sync).
    let scalesBalance = $state(0)
    $effect(() => {
        if (!accountLinked) {
            scalesBalance = 0
            return
        }
        void (async () => {
            try {
                const res = await sendRuntimeMessage<{ linked: boolean; balance: number }>({
                    type: "account:wallet"
                })
                scalesBalance = res.balance ?? 0
            } catch {
                scalesBalance = 0
            }
        })()
    })
    // The Settings sign-in nudge is shown until the user links an account or dismisses it.
    // Dismissal persists so it never nags on every visit; the sidebar Sign-in button stays.
    let accountNudgeDismissed = $state(false)
    const showAccountNudge = $derived(!accountLinked && !accountNudgeDismissed)
    // A one-off "make an account to auto-back-up" hint shown right after a manual import - the
    // highest-intent moment to convert. Not persisted; clears when they act or leave Data.
    let showImportBackupHint = $state(false)

    function dismissAccountNudge() {
        accountNudgeDismissed = true
        void browser.storage.local.set({ accountNudgeDismissed: true })
    }
    // Jump to the account section in Settings (token paste + link-device + site link live there).
    async function openAccount() {
        activeSection = "Settings"
        await tick()
        jumpToSettings("account")
    }
    // Start sign-up: open the weeb.ltd sign-up page (where they create an account and get their
    // link code) in a focused new tab, and ready the paste field in the extension underneath so
    // it's waiting for them the moment they come back with the code.
    function startSignIn() {
        openWeebSignUp()
        void openAccount()
    }

    async function loadAccountStatus() {
        try {
            accountProfile = await sendRuntimeMessage<AccountProfile>({ type: "account:status" })
        } catch {
            // account link optional
        }
        try {
            const stored = await browser.storage.local.get("accountNudgeDismissed")
            accountNudgeDismissed = stored["accountNudgeDismissed"] === true
        } catch {
            // default to showing the nudge
        }
    }

    async function linkAccount() {
        const token = accountToken.trim()
        if (!token) return
        syncDataGranted = await requestSyncData()
        accountBusy = true
        accountMessage = ""
        try {
            accountProfile = await sendRuntimeMessage<AccountProfile>({ type: "account:link", token })
            accountToken = ""
            accountMessage =
                accountProfile.syncProblem === "permission"
                    ? `Linked as ${accountProfile.name ?? "your account"}. Sync waits until Firefox allows it.`
                    : `Linked as ${accountProfile.name ?? "your account"}. First sync done.`
        } catch (cause) {
            accountMessage = cause instanceof Error ? cause.message : "Link failed."
        } finally {
            accountBusy = false
        }
    }

    async function unlinkAccount() {
        if (!confirm("Unlink this device from your weeb.ltd account? Your local library stays as it is.")) return
        accountProfile = await sendRuntimeMessage<AccountProfile>({ type: "account:unlink" })
        accountMessage = "Unlinked."
    }

    async function syncAccountNow() {
        syncDataGranted = await requestSyncData()
        accountBusy = true
        accountMessage = ""
        try {
            accountProfile = await sendRuntimeMessage<AccountProfile>({ type: "account:sync" })
            accountMessage = accountProfile.invalid
                ? "This link token was revoked on the site. Create a new one to re-link."
                : accountProfile.syncProblem === "permission"
                  ? "Firefox has not allowed StoryHoard to send your reading history, so nothing was synced."
                  : accountProfile.syncProblem === "suspended"
                    ? "Your weeb.ltd account is suspended, so sync is paused. Your library here is safe."
                    : accountProfile.syncProblem === "failed"
                      ? "Sync failed. It will try again on its own."
                      : `Synced ${accountProfile.itemCount ?? 0} titles.`
            await load()
        } catch (cause) {
            accountMessage = cause instanceof Error ? cause.message : "Sync failed."
        } finally {
            accountBusy = false
        }
    }

    async function pushSync() {
        syncDataGranted = await requestSyncData()
        syncing = true
        syncMessage = ""
        try {
            const res = await sendRuntimeMessage<{ gistId: string }>({ type: "sync:push" })
            syncMessage = `Pushed to gist ${res.gistId}.`
            await loadSyncStatus()
        } catch (cause) {
            syncMessage = cause instanceof Error ? cause.message : "Push failed."
        } finally {
            syncing = false
        }
    }

    async function pullSync() {
        syncing = true
        syncMessage = ""
        try {
            const res = await sendRuntimeMessage<{ manga: number; chapters: number }>({ type: "sync:pull" })
            syncMessage = `Pulled ${res.manga} manga and ${res.chapters} chapters.`
            failedCovers = new Set()
            await load()
            await loadSyncStatus()
            await loadBackups()
        } catch (cause) {
            syncMessage = cause instanceof Error ? cause.message : "Pull failed."
        } finally {
            syncing = false
        }
    }

    async function loadAniListStatus() {
        try {
            anilistStatus = await sendRuntimeMessage<AniListStatus>({ type: "anilist:status" })
        } catch {
            // AniList sync optional
        }
    }

    async function saveAniListToken() {
        const token = anilistToken.trim()
        if (!token) return
        syncDataGranted = await requestSyncData()
        anilistMessage = ""
        try {
            // graphql.anilist.co is a required host permission, so no runtime grant needed.
            anilistStatus = await sendRuntimeMessage<AniListStatus>({ type: "anilist:config", config: { token } })
            anilistToken = ""
            anilistMessage = anilistStatus.viewerName ? `Connected as ${anilistStatus.viewerName}.` : "Token saved."
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "That token was not accepted."
        }
    }

    async function disconnectAniList() {
        anilistStatus = await sendRuntimeMessage<AniListStatus>({ type: "anilist:config", config: { token: "" } })
        anilistMessage = "Disconnected."
    }

    // On a failed config write, reassign anilistStatus (unchanged values) so Svelte
    // re-asserts the checkbox to its true state instead of leaving it visually flipped
    // from the user's click.
    async function toggleAniListAutoSync(on: boolean) {
        if (on) syncDataGranted = await requestSyncData()
        try {
            anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { autoSync: on }
            })
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "Could not update auto-sync."
            if (anilistStatus) anilistStatus = { ...anilistStatus }
        }
    }

    async function toggleAniListMembership(on: boolean) {
        if (on) syncDataGranted = await requestSyncData()
        try {
            anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { syncMembership: on }
            })
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "Could not update membership sync."
            if (anilistStatus) anilistStatus = { ...anilistStatus }
        }
    }

    async function toggleAniListStatusSync(dir: "statusPush" | "statusPull", on: boolean) {
        if (on && dir === "statusPush") syncDataGranted = await requestSyncData()
        try {
            anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { [dir]: on }
            })
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "Could not update status sync."
            if (anilistStatus) anilistStatus = { ...anilistStatus }
        }
    }

    async function syncAniListNow() {
        syncDataGranted = await requestSyncData()
        anilistSyncing = true
        anilistMessage = ""
        try {
            await sendRuntimeMessage<{ started: boolean }>({ type: "anilist:sync" })
            anilistMessage = "Sync started - chapter progress is pushed in the background."
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "Sync failed."
        } finally {
            anilistSyncing = false
        }
    }

    async function importAniListNow() {
        anilistImporting = true
        anilistMessage = ""
        try {
            const result = await sendRuntimeMessage<{ imported: number; skipped: number; total: number }>({
                type: "anilist:import"
            })
            anilistMessage = `Imported ${result.imported}, skipped ${result.skipped}.`
            await refresh()
        } catch (cause) {
            anilistMessage = cause instanceof Error ? cause.message : "Import failed."
        } finally {
            anilistImporting = false
        }
    }

    // Background cover-freshness sweep shouldn't re-run its full network cascade
    // on every single dashboard open - the MV3 service worker is essentially always
    // killed and restarted between reading sessions, so an in-memory dedup set alone
    // doesn't prevent that. Gate the automatic onMount trigger behind this TTL; the
    // manual "Refresh covers" button and post-import call still bypass it below.
    const COVER_BACKFILL_TTL_MS = 8 * 60 * 60 * 1000

    async function maybeBackfillCovers() {
        try {
            const stored = await browser.storage.local.get("lastCoverBackfillAt")
            const last = stored["lastCoverBackfillAt"] as number | undefined
            if (last && Date.now() - last < COVER_BACKFILL_TTL_MS) return
        } catch {
            // storage read failed - fall through and attempt the backfill anyway
        }
        void backfillCovers()
    }

    // Manually kick the metadata enrichment pass (genres/cover/status) over the whole library.
    async function backfillMetadata() {
        toolsOpen = false
        try {
            await sendRuntimeMessage({ type: "library:metadata:backfill" })
            showSugToast("Filling in genres, covers & status in the background…")
        } catch {
            showSugToast("Couldn't start the metadata refresh")
        }
    }

    async function backfillCovers() {
        if (refreshingCovers) return
        refreshingCovers = true
        // Reset at the start of THIS run - must not carry a stale done/total from a
        // previous invocation into a fresh one.
        coverProgress = undefined
        void browser.storage.local.set({ lastCoverBackfillAt: Date.now() }).catch(() => {})
        try {
            let anyUpdated = false
            // `total` reflects the handler's remaining target-set size at the start of
            // that batch, which can shrink between batches as attempted ids drop out of
            // the target set (see library:covers:backfill) - track the largest total
            // seen so the progress bar doesn't appear to shrink mid-run.
            let maxTotal = 0
            for (;;) {
                const res = await sendRuntimeMessage<{ updated: number; remaining: number; total: number }>({
                    type: "library:covers:backfill"
                })
                if (res.updated > 0) anyUpdated = true
                if (typeof res.total === "number") {
                    maxTotal = Math.max(maxTotal, res.total)
                    coverProgress = { done: Math.max(0, maxTotal - res.remaining), total: maxTotal }
                }
                if (res.remaining === 0) break
                // Brief pause between batches so the service worker doesn't timeout
                await new Promise<void>(r => setTimeout(r, 300))
            }
            // Refresh once at the end instead of after every batch - a backfill can span
            // many batches, and reloading the whole library (stats/settings/updates +
            // every cached cover) after each one was the actual bottleneck, not the
            // backfill itself.
            if (anyUpdated) {
                failedCovers = new Set()
                void load()
            }
        } catch {
            // covers are best-effort
        } finally {
            refreshingCovers = false
        }
    }

    // A "Search all"/"Find better sources" reconcile sweep can auto-link dozens of
    // titles in quick succession - each onLinked() call firing a synchronous load()
    // (a full library-list + every cached cover re-read from IndexedDB) would flood
    // the dashboard with ~1 full reload per link, competing with the sweep's own
    // network traffic. Trailing-debounce collapses a burst of onLinked() calls into
    // one load() 1s after the last one. The live-update-bus refresh() subscription
    // (subscribeLive, see onMount) already covers incremental freshness in the
    // meantime, so this doesn't lose reactivity between the last link and the
    // debounced load().
    let scheduledLoadTimer: ReturnType<typeof setTimeout> | undefined
    function scheduleLoad() {
        if (scheduledLoadTimer !== undefined) clearTimeout(scheduledLoadTimer)
        scheduledLoadTimer = setTimeout(() => {
            scheduledLoadTimer = undefined
            void load()
        }, 1000)
    }

    async function load() {
        loading = true
        try {
            ;[library, settings] = await Promise.all([
                sendRuntimeMessage<LibraryManga[]>({ type: "library:list" }),
                sendRuntimeMessage<AppSettings>({ type: "settings:get" })
            ])
            updateIntervalSelection = settings.updateIntervalMinutes
            noGapSelection = settings.noGapContinuous
            autoPauseDays = settings.autoPauseDays ?? 0
            searchDisabledSourceIds = settings.searchDisabledSourceIds ?? []

            void loadUnresolved()
            statsStale = true
            void sendRuntimeMessage<typeof updateStatus>({ type: "updates:get" }).then(result => {
                updateStatus = result
            })
            const stored = (await browser.storage.local.get("extensionUpdate"))["extensionUpdate"] as
                | typeof extensionUpdate
                | undefined
            if (stored?.available) extensionUpdate = stored
            // Fire a non-blocking check on every popup open (24h throttle in background).
            // Ensures the banner appears promptly after a release even without a browser restart.
            void sendRuntimeMessage<typeof extensionUpdate>({ type: "extension-update:check" }).then(result => {
                if (result) extensionUpdate = result
            })
            // Persist broken-link panel across page opens. Entries with manualTracking
            // and a hostname-style sourceId (contains ".") were imported from an unknown
            // source. Adapter IDs like "madara"/"mangadex" never contain dots, so this
            // correctly skips titles the user deliberately marked manual.
            const libraryNeedsAttention = library
                .filter(m => m.manualTracking && m.sourceId.includes(".") && !isReadOnlyDiscoverAdd(m))
                .map(m => m.id)
            if (libraryNeedsAttention.length > 0) {
                reconcileIds = [...new Set([...reconcileIds, ...libraryNeedsAttention])]
            }
        } finally {
            loading = false
            libraryLoaded = true
        }
        reconcileDetailManga()
        void loadCachedCovers()
    }

    // Same data-fetching as load(), but for a tab that's already showing the
    // library - never flips `loading` (which would blank the whole page behind a
    // spinner), and is generation-guarded against out-of-order responses: a fast
    // refocus-triggered refresh() racing a live-event-triggered one could
    // otherwise let the slower response's stale library data land last and
    // clobber the newer one.
    let refreshGeneration = 0

    async function refresh() {
        refreshGeneration += 1
        const generation = refreshGeneration
        const [nextLibrary, nextSettings] = await Promise.all([
            sendRuntimeMessage<LibraryManga[]>({ type: "library:list" }),
            sendRuntimeMessage<AppSettings>({ type: "settings:get" })
        ])
        // A newer refresh() call started while this one was in flight - let it win.
        if (generation !== refreshGeneration) return

        library = nextLibrary
        libraryLoaded = true
        settings = nextSettings
        updateIntervalSelection = settings.updateIntervalMinutes
        noGapSelection = settings.noGapContinuous
        autoPauseDays = settings.autoPauseDays ?? 0
        void loadSourceLabels()
        void loadSourcesList()
        void loadAddedSources()
        searchDisabledSourceIds = settings.searchDisabledSourceIds ?? []
        statsStale = true
        void sendRuntimeMessage<typeof updateStatus>({ type: "updates:get" }).then(result => {
            updateStatus = result
        })
        const stored = (await browser.storage.local.get("extensionUpdate"))["extensionUpdate"] as
            | typeof extensionUpdate
            | undefined
        if (stored?.available) extensionUpdate = stored
        void sendRuntimeMessage<typeof extensionUpdate>({ type: "extension-update:check" }).then(result => {
            if (result) extensionUpdate = result
        })
        const libraryNeedsAttention = library
            .filter(m => m.manualTracking && m.sourceId.includes(".") && !isReadOnlyDiscoverAdd(m))
            .map(m => m.id)
        if (libraryNeedsAttention.length > 0) {
            reconcileIds = [...new Set([...reconcileIds, ...libraryNeedsAttention])]
        }
        reconcileDetailManga()
        void loadCachedCovers()
    }

    // Best-effort link for a manga: the series/detail page is more durable than
    // a last-captured chapter URL, which can 404 once a site reslugs chapters.
    // Falls back to the adapter's homepage/domain if neither stored URL is usable.
    function resolveSourceLink(manga: LibraryManga): string | undefined {
        if (isValidUrl(manga.mangaUrl)) return manga.mangaUrl
        if (isValidUrl(manga.sourceUrl)) return manga.sourceUrl
        const meta = sourceMeta.get(manga.sourceId)
        const homepage = meta?.homepage ?? (meta?.domains[0] ? `https://${meta.domains[0]}` : undefined)
        return isValidUrl(homepage) ? homepage : undefined
    }

    let openSourceError = $state("")

    function openInBrowser(manga: LibraryManga, active = true, opts: { fallback?: boolean } = {}) {
        openSourceError = ""
        if (!opts.fallback) {
            if (!openExternal(manga.sourceUrl, active)) {
                openSourceError = "Couldn't open - no working link found for this source."
            }
            return
        }
        const url = resolveSourceLink(manga)
        if (!openExternal(url, active)) {
            openSourceError = "Couldn't open - no working link found for this source."
        }
    }

    function openSeriesPage(manga: LibraryManga, e?: MouseEvent) {
        // auxclick fires for right-click too - don't hijack the context menu.
        if (e?.button === 2) return
        if (selectMode) {
            toggleSelect(manga.id)
            return
        }
        openExternal(manga.mangaUrl ?? manga.sourceUrl, e?.button !== 1)
    }

    async function openInReader(manga: LibraryManga) {
        if (openingReader) return
        openingReader = true
        // chapter:resume picks the next unread chapter, else the last-read one, else the first.
        // Fall back to sourceUrl if the resolver can't find a chapter.
        let target: string | undefined = manga.sourceUrl
        try {
            const resumed = await sendRuntimeMessage<{ url?: string }>({ type: "chapter:resume", mangaId: manga.id })
            if (resumed?.url) target = resumed.url
        } catch {
            // ignore - fall back to sourceUrl
        } finally {
            openingReader = false
        }
        // On-site reading: open the resume chapter on the source itself, not the retired in-app reader.
        // Imported rows can carry a non-web sourceUrl (amr:import placeholder or worse), so this goes
        // through the http(s) gate and falls back to the series link.
        openSourceError = ""
        if (!openExternal(target) && !openExternal(resolveSourceLink(manga))) {
            openSourceError = "Couldn't open - no working link found for this source."
        }
    }

    // Primary click honors the openChapterIn setting. Ctrl/middle-click always
    // opens the source page directly in a background tab (G11).
    function read(manga: LibraryManga, event?: MouseEvent) {
        // auxclick fires for right-click too - don't hijack the context menu.
        if (event?.button === 2) return
        if (selectMode) {
            toggleSelect(manga.id)
            return
        }
        if (event && (event.ctrlKey || event.metaKey || event.button === 1)) {
            openInBrowser(manga, false)
            return
        }
        if (settings?.openChapterIn === "browser") openInBrowser(manga)
        else void openInReader(manga)
    }

    async function remove(mangaId: string) {
        await sendRuntimeMessage({ type: "library:remove", mangaId })
        library = library.filter(m => m.id !== mangaId)
    }

    // The "open the site first" notice: a site the user closed it for stays closed; a different site asking
    // brings it back. The full list stays on Activity either way.
    const SITE_GATE_HIDDEN_KEY = "siteGateNoticeHidden"
    let siteGateHidden = $state<string[]>([])
    $effect(() => {
        void browser.storage.local
            .get(SITE_GATE_HIDDEN_KEY)
            .then(stored => {
                const value = stored[SITE_GATE_HIDDEN_KEY]
                siteGateHidden = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
            })
            .catch(() => undefined)
    })
    const siteGateNotice = $derived(
        (updateStatus?.needsVerify ?? []).filter(row => !siteGateHidden.includes(row.origin))
    )
    function hideSiteGateNotice(origins: string[]) {
        const next = [...new Set([...siteGateHidden, ...origins])]
        siteGateHidden = next
        // The plain array, not the state proxy: storage cannot clone a proxy and would drop the write.
        void browser.storage.local.set({ [SITE_GATE_HIDDEN_KEY]: next }).catch(() => undefined)
    }

    const libraryTitleById = $derived(new Map(library.map(m => [m.id, m.title])))

    // What the Activity shelf offers to pick up: titles being read that have chapters past the read one,
    // most recently read first. A title the reader is caught up on has nothing to continue.
    const continueShelf = $derived(
        library
            .filter(
                m =>
                    !isStillSample(m) &&
                    m.lastReadAt !== undefined &&
                    unreadChapterCount(m) > 0 &&
                    effectiveReadingStatus(m, { autoPauseDays, now: Date.now() }) === "reading"
            )
            .sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0))
            .slice(0, 10)
    )

    async function stopChecking(mangaId: string) {
        await sendRuntimeMessage({ type: "library:manual", mangaId, manual: true })
        library = library.map(m => (m.id === mangaId ? { ...m, manualTracking: true } : m))
    }

    async function removeFromFixIt(mangaId: string) {
        const title = libraryTitleById.get(mangaId) || "this title"
        if (!confirm(`Remove "${title}" from your library? Its reading history goes with it.`)) return
        await remove(mangaId)
    }

    function applyCategories<T extends { id: string; categories?: string[] }>(item: T, id: string, next?: string[]): T {
        if (item.id !== id) return item
        const copy = { ...item }
        if (next && next.length > 0) copy.categories = next
        else delete copy.categories
        return copy
    }

    async function commitCategories(manga: LibraryManga, categories: string[]) {
        const deduped = [...new Set(categories.map(c => c.trim()).filter(Boolean))]
        await sendRuntimeMessage({ type: "library:categories", mangaId: manga.id, categories: deduped })
        const next = deduped.length > 0 ? deduped : undefined
        library = library.map(m => applyCategories(m, manga.id, next))
        if (detailManga && detailManga.id === manga.id) detailManga = applyCategories(detailManga, manga.id, next)
    }

    // Tags == categories. Add/remove individual tags and bulk-add comma lists.
    function tagsOf(manga: LibraryManga): string[] {
        return manga.categories ?? []
    }
    async function addTags(manga: LibraryManga, incoming: string[]) {
        await commitCategories(manga, [...tagsOf(manga), ...incoming])
    }
    async function removeTag(manga: LibraryManga, tag: string) {
        await commitCategories(
            manga,
            tagsOf(manga).filter(t => t !== tag)
        )
    }

    let tagDraft = $state("")
    async function addTagDraft(manga: LibraryManga) {
        const parts = tagDraft
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
        if (parts.length === 0) return
        await addTags(manga, parts)
        tagDraft = ""
    }

    // Suggested tags pulled from the source's genre list (best-effort).
    let genreSuggestions = $state<string[]>([])
    let genresLoading = $state(false)
    let genresForId = $state<string | null>(null)
    async function loadGenres(manga: LibraryManga) {
        genresForId = manga.id
        genresLoading = true
        genreSuggestions = []
        try {
            const result = await sendRuntimeMessage<string[]>({ type: "manga:genres", mangaId: manga.id })
            // Guard against a stale response landing after the user already switched
            // to a different title - don't overwrite what's now on screen.
            if (detailManga?.id === manga.id) genreSuggestions = result
        } catch {
            if (detailManga?.id === manga.id) genreSuggestions = []
        } finally {
            if (detailManga?.id === manga.id) genresLoading = false
        }
    }
    $effect(() => {
        const id = detailManga?.id
        if (id && genresForId !== id) {
            genresForId = id
            if (detailManga) void loadGenres(detailManga)
        }
    })

    // Same previous-id-guard pattern as the genres effect above: without it, a
    // live-triggered refresh() reassigning detailManga to a new object reference
    // for the SAME id would re-run this effect (Svelte 5 effects re-run on
    // reference changes even when the id is unchanged), clearing and re-fetching
    // community stats on every refresh and causing a visible flicker.
    let communityStatsForId = $state<string | null>(null)
    $effect(() => {
        const id = detailManga?.id
        const title = detailManga?.title
        if (!id || communityStatsForId === id) return
        communityStatsForId = id
        detailCommunityStats = null
        if (title) {
            void sendRuntimeMessage<{ avgRating: number | null; ratingCount: number; readerCount: number }>({
                type: "community:manga-stats",
                mangaTitle: title
            })
                .then(s => {
                    // Guard against a stale response landing after the user switched titles.
                    if (detailManga?.id === id) detailCommunityStats = s
                })
                .catch(() => {})
        }
    })

    // Genres shown read-only in the detail modal: the stored (auto-enriched) genres unioned
    // with any freshly fetched from the source. Genres are enrichment data, distinct from the
    // user's own tags - no longer offered as "tags to add".
    function detailGenres(dm: LibraryManga): string[] {
        return [...new Set([...(dm.genres ?? []), ...genreSuggestions])]
    }

    // Effective status of the title open in the detail modal, for the Status button row.
    const detailEff = $derived(
        detailManga ? effectiveReadingStatus(detailManga, { autoPauseDays, now: Date.now() }) : "reading"
    )
    let detailRightEl: HTMLDivElement | undefined = $state()

    function showDetailSources() {
        detailRightEl?.querySelector("#detail-sources")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }

    async function rate(manga: LibraryManga, value: number) {
        const next = manga.rating === value ? 0 : value
        await sendRuntimeMessage({ type: "library:rate", mangaId: manga.id, rating: next })
        const nextRating = next === 0 ? undefined : next
        library = library.map(m => (m.id === manga.id ? { ...m, rating: nextRating } : m))
        if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, rating: nextRating }
        if (next > 0) {
            void sendRuntimeMessage({ type: "community:rate", mangaTitle: manga.title, rating: next }).catch(() => {})
        }
    }

    // Each of these one-way-bound (checked/value={state}) controls updates state only
    // after the write resolves. On a failed write, revertControls() reassigns the backing
    // state to a fresh reference so Svelte snaps the control back to its true value instead
    // of leaving it showing the user's change for a setting that was never applied.
    function revertControls() {
        if (detailManga) detailManga = { ...detailManga }
        library = [...library]
    }

    async function setNsfw(manga: LibraryManga, nsfw: boolean) {
        try {
            await sendRuntimeMessage({ type: "library:nsfw", mangaId: manga.id, nsfw })
            library = library.map(m => (m.id === manga.id ? { ...m, nsfw } : m))
            if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, nsfw }
        } catch {
            revertControls()
        }
    }

    async function setManual(manga: LibraryManga, manual: boolean) {
        try {
            await sendRuntimeMessage({ type: "library:manual", mangaId: manga.id, manual })
            library = library.map(m => (m.id === manga.id ? { ...m, manualTracking: manual } : m))
            if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, manualTracking: manual }
        } catch {
            revertControls()
        }
    }

    // The detail-modal Status buttons, kept mutually exclusive: On Hold sets the onHold flag and
    // clears any stored override; the others clear onHold and set (or clear, for Reading) the
    // readingStatus. Reading = the default derived state.
    async function detailSetStatus(manga: LibraryManga, kind: "reading" | "on-hold" | "dropped" | "planning") {
        try {
            if (kind === "on-hold") {
                await sendRuntimeMessage({ type: "library:status", mangaId: manga.id, status: null })
                await sendRuntimeMessage({ type: "library:hold", mangaId: manga.id, onHold: true })
            } else {
                await sendRuntimeMessage({ type: "library:hold", mangaId: manga.id, onHold: false })
                await sendRuntimeMessage({
                    type: "library:status",
                    mangaId: manga.id,
                    status: kind === "reading" ? null : kind
                })
            }
            await load()
        } catch {
            revertControls()
        }
    }

    async function setNumber(manga: LibraryManga, field: "lastReadChapterNumber" | "latestChapterNumber", raw: string) {
        const trimmed = raw.trim()
        const value = trimmed === "" ? null : Math.max(0, Number(trimmed))
        if (value !== null && !Number.isFinite(value)) return
        try {
            await sendRuntimeMessage({ type: "library:numbers", mangaId: manga.id, [field]: value })
            const applyNumber = (m: LibraryManga): LibraryManga => {
                const next = { ...m }
                if (value === null) delete next[field]
                else next[field] = value
                return next
            }
            library = library.map(m => (m.id === manga.id ? applyNumber(m) : m))
            if (detailManga && detailManga.id === manga.id) detailManga = applyNumber(detailManga)
        } catch {
            revertControls()
        }
    }

    async function resetProgress(manga: LibraryManga) {
        if (!confirm(`Reset your progress on "${manga.title}"? This also applies on your other devices.`)) return
        try {
            await sendRuntimeMessage({ type: "library:numbers", mangaId: manga.id, lastReadChapterNumber: null })
            await load()
            if (detailManga?.id === manga.id) detailManga = library.find(m => m.id === manga.id) ?? null
        } catch {
            revertControls()
        }
    }

    async function setReadingDirection(manga: LibraryManga, raw: string) {
        const value = raw === "" ? null : (raw as "ltr" | "rtl" | "vertical")
        try {
            await sendRuntimeMessage({ type: "library:reading-prefs", mangaId: manga.id, readingDirection: value })
            const apply = (m: LibraryManga): LibraryManga => {
                const next = { ...m }
                if (value === null) delete next.readingDirection
                else next.readingDirection = value
                return next
            }
            library = library.map(m => (m.id === manga.id ? apply(m) : m))
            if (detailManga && detailManga.id === manga.id) detailManga = apply(detailManga)
        } catch {
            revertControls()
        }
    }

    async function setReadingPageFit(manga: LibraryManga, raw: string) {
        const value = raw === "" ? null : (raw as "width" | "height" | "contain" | "original" | "actual")
        try {
            await sendRuntimeMessage({ type: "library:reading-prefs", mangaId: manga.id, pageFit: value })
            const apply = (m: LibraryManga): LibraryManga => {
                const next = { ...m }
                if (value === null) delete next.pageFit
                else next.pageFit = value
                return next
            }
            library = library.map(m => (m.id === manga.id ? apply(m) : m))
            if (detailManga && detailManga.id === manga.id) detailManga = apply(detailManga)
        } catch {
            revertControls()
        }
    }

    async function setReadingPageWidth(manga: LibraryManga, raw: string) {
        const n = raw === "" ? null : Number(raw)
        const value = n === null || !Number.isFinite(n) ? null : Math.max(30, Math.min(100, Math.round(n)))
        try {
            await sendRuntimeMessage({ type: "library:reading-prefs", mangaId: manga.id, pageWidthPct: value })
            const apply = (m: LibraryManga): LibraryManga => {
                const next = { ...m }
                if (value === null) delete next.pageWidthPct
                else next.pageWidthPct = value
                return next
            }
            library = library.map(m => (m.id === manga.id ? apply(m) : m))
            if (detailManga && detailManga.id === manga.id) detailManga = apply(detailManga)
        } catch {
            revertControls()
        }
    }

    async function changeAutoAdd(enabled: boolean) {
        try {
            settings = await sendRuntimeMessage<AppSettings>({
                type: "settings:update",
                settings: { autoAdd: enabled }
            })
        } catch {
            if (settings) settings = { ...settings }
        }
    }

    async function updateSetting(patch: Partial<AppSettings>) {
        try {
            settings = await sendRuntimeMessage<AppSettings>({ type: "settings:update", settings: patch })
        } catch {
            if (settings) settings = { ...settings }
        }
    }

    // On Firefox the browser's data permission decides too, and asking for it has to happen in the click.
    let usageDataGranted = $state(!import.meta.env.FIREFOX)
    onMount(() => {
        if (import.meta.env.FIREFOX) void firefoxDataGranted().then(granted => (usageDataGranted = granted))
    })

    async function setUsageAnalytics(input: HTMLInputElement) {
        const on = input.checked
        if (import.meta.env.FIREFOX) {
            const permission = on
                ? browser.permissions.request(USAGE_DATA_PERMISSION).then(async granted => {
                      if (granted) await chooseUsageData(true)
                      return granted
                  })
                : chooseUsageData(false).then(() => false)
            usageDataGranted = await permission.catch(() => false)
            input.checked = usageDataGranted
            if (on && !usageDataGranted) return
        }
        await updateSetting({ usageAnalytics: on })
        await finishUsageNotice().catch(() => {})
    }

    let allSitesGranted = $state(false)
    let followedSitesLost = $state(false)
    let followedSiteOrigins: string[] = []

    // Host patterns the extension holds, read from the manifest first so covers need not wait for the grants.
    let permittedOrigins = $state<readonly string[]>(browser.runtime.getManifest().host_permissions ?? [])
    const coverMode = (src: string) => coverCrossOrigin(proxiedCoverUrl(src), permittedOrigins)

    async function refreshAllSites() {
        allSitesGranted = await browser.permissions.contains(allSitesPermission()).catch(() => false)
        permittedOrigins = (await browser.permissions.getAll().catch(() => undefined))?.origins ?? permittedOrigins
        followedSiteOrigins = await sendRuntimeMessage<string[]>({ type: "source:host-origins" }).catch(() => [])
    }

    // Sites the library's titles use that hold no access, so the reading panel and update checks skip them.
    // A missed browser prompt or a sync onto a new device leaves them this way.
    // Raw, not a deep proxy: its origins go straight to the permissions API, which cannot clone a proxy.
    let libraryAccess = $state.raw<LibraryAccessGap>({ sourceIds: [], origins: [] })
    let libraryAccessHidden = $state(false)
    let libraryAccessBusy = $state(false)
    let libraryAccessNote = $state("")
    let libraryAccessRun = 0
    // On the Library page this banner asks for the sites itself, so the general "turn your sites back on"
    // notice steps aside while it shows.
    const libraryAccessShown = $derived(
        activeSection === "Library" && libraryAccess.origins.length > 0 && !libraryAccessHidden
    )
    const libraryAccessText = $derived(libraryAccessMessage(libraryAccess.sourceIds.length))
    const librarySourceKey = $derived([...new Set(library.map(manga => manga.sourceId))].sort().join("\n"))

    async function refreshLibraryAccess() {
        const run = ++libraryAccessRun
        const sites = await sendRuntimeMessage<SiteAccessState[]>({ type: "fixit:library-sites" }).catch(
            () => undefined
        )
        if (!sites || run !== libraryAccessRun) return
        libraryAccess = libraryAccessGap(sites, browser.runtime.getManifest().host_permissions ?? [])
    }

    $effect(() => {
        void librarySourceKey
        void untrack(refreshLibraryAccess)
    })

    // The request is the first await so the click still counts as the user's gesture in Firefox.
    async function allowLibraryAccess() {
        const { sourceIds, origins } = libraryAccess
        if (origins.length === 0) return
        const granted = await browser.permissions.request({ origins }).catch(() => false)
        if (!granted) {
            libraryAccessNote = "Access wasn't given, so nothing changed."
            return
        }
        libraryAccessNote = ""
        libraryAccessBusy = true
        const enabled: string[] = []
        for (const sourceId of sourceIds) {
            const result = await sendRuntimeMessage<{ enabled: boolean }>({
                type: "fixit:enable-site",
                sourceId
            }).catch(() => ({ enabled: false }))
            if (result.enabled) enabled.push(sourceId)
        }
        if (enabled.length > 0) {
            void sendRuntimeMessage({ type: "updates:check", sourceIds: enabled }).catch(() => undefined)
        }
        await refreshLibraryAccess()
        libraryAccessBusy = false
    }

    onMount(() => {
        void refreshAllSites()
        void syncDataAllowed().then(allowed => (syncDataGranted = allowed))
        const onPermissionsChanged = () => {
            void refreshAllSites()
            void refreshLibraryAccess()
            void syncDataAllowed().then(allowed => (syncDataGranted = allowed))
        }
        browser.permissions.onAdded.addListener(onPermissionsChanged)
        browser.permissions.onRemoved.addListener(onPermissionsChanged)
        return () => {
            browser.permissions.onAdded.removeListener(onPermissionsChanged)
            browser.permissions.onRemoved.removeListener(onPermissionsChanged)
        }
    })

    // Each permissions.request is the first await of its click so Firefox still sees the gesture.
    // Turning off asks for the followed sites' own patterns before the broad grant goes; both
    // browsers grant an already-covered pattern without a prompt, and the check after the removal
    // shows whether the browser kept them.
    async function setDetectAllSites(input: HTMLInputElement) {
        followedSitesLost = false
        if (input.checked) {
            allSitesGranted = await browser.permissions.request(allSitesPermission()).catch(() => false)
            input.checked = allSitesGranted
            return
        }
        const keep = followedSiteOrigins
        if (keep.length > 0) await browser.permissions.request({ origins: keep }).catch(() => false)
        await browser.permissions.remove(allSitesPermission()).catch(() => false)
        allSitesGranted = await browser.permissions.contains(allSitesPermission()).catch(() => false)
        input.checked = allSitesGranted
        // The list pinned above can be stale (a site followed since this page opened, or a list that had
        // not loaded yet), so check against a fresh one now that no prompt is needed.
        const followed = await sendRuntimeMessage<string[]>({ type: "source:host-origins" }).catch(() => keep)
        followedSiteOrigins = followed
        followedSitesLost =
            followed.length > 0 && !(await browser.permissions.contains({ origins: followed }).catch(() => false))
    }

    async function regrantFollowedSites() {
        const granted = await browser.permissions.request({ origins: followedSiteOrigins }).catch(() => false)
        if (granted) followedSitesLost = false
    }

    // An explicit add from the extension's own page, so it keeps the title whatever automatic adding is set to.
    // It asks only for the pasted site, and only when that site is one the extension knows, so an unknown
    // address never brings up a prompt for a site that cannot be added anyway.
    async function addByUrl() {
        addMessage = ""
        let parsed: URL
        try {
            parsed = new URL(addUrl.trim())
        } catch {
            addMessage = "That is not a link. Paste the address of a chapter."
            return
        }
        if (parsed.protocol === "http:") parsed.protocol = "https:"
        if (parsed.protocol !== "https:") {
            addMessage = "That is not a web link. Paste the address of a chapter."
            return
        }
        parsed.hostname = parsed.hostname.replace(/\.$/, "")
        parsed.username = ""
        parsed.password = ""
        const known = [...sourceOrigins(), ...followedSiteOrigins].some(pattern => patternCoversUrl(pattern, parsed))
        adding = true
        try {
            if (known) {
                const granted = await browser.permissions
                    .request({ origins: [`https://${parsed.hostname}/*`] })
                    .catch(() => false)
                if (!granted) {
                    addMessage = "Site access is required to add this title."
                    return
                }
            }
            const result = await sendRuntimeMessage<{ supported?: boolean; tracked?: boolean; created?: boolean }>({
                type: "chapter:track",
                url: parsed.toString()
            })
            if (result.supported === false) {
                addMessage = known
                    ? "StoryHoard can't add a title from this link. Paste the address of a chapter page, not the series page."
                    : "StoryHoard does not know this site yet. Open the chapter in this browser, then use the StoryHoard button in the toolbar to add the site."
                return
            }
            if (!result.tracked) {
                addMessage = "This title could not be added from this link."
                return
            }
            addMessage = result.created
                ? "Added to your library. This chapter is marked read."
                : "Already in your library. This chapter is marked read."
            addUrl = ""
            await load()
        } catch (cause) {
            addMessage = cause instanceof Error ? cause.message : "The link could not be added."
        } finally {
            adding = false
        }
    }

    async function exportData() {
        dataMessage = ""
        try {
            const envelope = await sendRuntimeMessage<unknown>({ type: "data:export" })
            const pass = exportPassphrase.trim()
            const stamp = new Date().toISOString().slice(0, 10)
            let text: string
            let filename: string
            if (pass) {
                text = await encryptBackup(JSON.stringify(envelope), pass)
                filename = `amr-backup-${stamp}.amrenc.json`
            } else {
                text = JSON.stringify(envelope, null, 2)
                filename = `amr-backup-${stamp}.json`
            }
            const blob = new Blob([text], { type: "application/json" })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = filename
            a.click()
            URL.revokeObjectURL(url)
            exportPassphrase = ""
            dataMessage = pass ? "Encrypted backup exported." : "Backup exported."
        } catch (cause) {
            dataMessage = cause instanceof Error ? cause.message : "Backup export failed."
        }
    }

    async function exportLog() {
        dataMessage = ""
        try {
            const { text } = await sendRuntimeMessage<{ text: string }>({ type: "log:export" })
            const blob = new Blob([text], { type: "text/plain" })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = `amr-diagnostic-log-${new Date().toISOString().slice(0, 10)}.txt`
            a.click()
            URL.revokeObjectURL(url)
            dataMessage = "Diagnostic log exported."
        } catch (cause) {
            dataMessage = cause instanceof Error ? cause.message : "Log export failed."
        }
    }

    // An AMR encrypted backup is the self-describing backup-crypto envelope, distinct from a
    // plaintext export (which carries `format: "all-mangas-reader"` + `data`).
    function isEncryptedEnvelope(v: unknown): boolean {
        return (
            typeof v === "object" &&
            v !== null &&
            (v as { kdf?: unknown }).kdf === "PBKDF2" &&
            typeof (v as { ct?: unknown }).ct === "string"
        )
    }

    async function importData(file: File) {
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        dataMessage = ""
        importError = ""
        pendingEncryptedText = null
        importWorking = true
        try {
            const text = await file.text()
            let raw: unknown
            try {
                raw = JSON.parse(text)
            } catch {
                throw new Error("The backup could not be read.")
            }
            if (isEncryptedEnvelope(raw)) {
                // Hold the ciphertext and wait for the passphrase; don't touch the DB yet.
                pendingEncryptedText = text
                importWorking = false
                return
            }
            await processImport(raw)
        } catch (cause) {
            dataMessage = cause instanceof Error ? cause.message : "The backup could not be imported."
        } finally {
            importWorking = false
        }
    }

    async function decryptAndImport() {
        if (!pendingEncryptedText) return
        importError = ""
        importWorking = true
        try {
            // decryptBackup tries the trimmed passphrase (what export uses) and then the raw one.
            const json = await decryptBackup(pendingEncryptedText, importPassphrase)
            let raw: unknown
            try {
                raw = JSON.parse(json)
            } catch {
                throw new Error("Decrypted data is not a valid backup.")
            }
            pendingEncryptedText = null
            importPassphrase = ""
            await processImport(raw)
        } catch (cause) {
            importError = cause instanceof Error ? cause.message : "Could not decrypt this backup."
        } finally {
            importWorking = false
        }
    }

    async function processImport(raw: unknown) {
        const { envelope, migrated, converted, skipped, needsAttention } = migrateLegacyImport(raw)
        const conflicts = await sendRuntimeMessage<ImportConflict[]>({
            type: "data:import:preview",
            envelope
        })
        importEnvelope = envelope
        importMigrationMeta = { migrated, converted, skipped, needsAttention }
        if (conflicts.length > 0) {
            importConflicts = conflicts
            // Merge keeps the further read progress on both sides; overwrite would silently lose it.
            importResolutions = Object.fromEntries(conflicts.map(c => [c.mangaId, "merge" as ImportResolution]))
        } else {
            await applyImport(envelope, {}, { migrated, converted, skipped, needsAttention })
        }
    }

    async function applyImport(
        envelope: unknown,
        resolutions: Record<string, ImportResolution>,
        meta: { migrated: boolean; converted: number; skipped: number; needsAttention: string[] }
    ) {
        const result = await sendRuntimeMessage<{ manga: number; chapters: number; skipped?: unknown[] }>({
            type: "data:import",
            // envelope/resolutions can be $state proxies (importEnvelope/importResolutions) when
            // called from confirmImport() - extension messaging structurally clones the payload,
            // which throws on a Proxy ("Proxy object could not be cloned"). Snapshot to plain data.
            envelope: $state.snapshot(envelope),
            resolutions: $state.snapshot(resolutions)
        })
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        await load()
        await loadBackups()
        const invalidSkipped = result.skipped?.length ?? 0
        const invalidNote = invalidSkipped > 0 ? ` ${invalidSkipped} skipped (invalid records).` : ""
        if (meta.migrated) {
            reconcileIds = meta.needsAttention
            dataMessage =
                `Imported ${meta.converted} manga from old AMR backup.` +
                (meta.skipped > 0 ? ` ${meta.skipped} entries skipped (no title or URL).` : "") +
                invalidNote +
                (meta.needsAttention.length > 0
                    ? ` ${meta.needsAttention.length} titles need a live source - see below.`
                    : "")
            if (meta.needsAttention.length > 0) activeSection = "Data"
        } else {
            dataMessage = `Imported ${result.manga} manga and ${result.chapters} chapters.${invalidNote}`
        }
        // Highest-intent moment to convert: they just showed they care about their list. Nudge a
        // free account for automatic cloud backup - only if they aren't already linked.
        if (!accountLinked) showImportBackupHint = true
        void backfillCovers()
    }

    async function confirmImport() {
        if (!importEnvelope || !importMigrationMeta) return
        importWorking = true
        importError = ""
        try {
            await applyImport(importEnvelope, importResolutions, importMigrationMeta)
        } catch (cause) {
            importError = cause instanceof Error ? cause.message : "Import failed."
        } finally {
            importWorking = false
        }
    }

    // --- Import from another reader (Mihon/Tachiyomi/...) ---
    type ReaderImportGroup = "new" | "progress" | "updated" | "unchanged" | "possible" | "invalid"
    type ReaderImportRow = { title: string; group: ReaderImportGroup; from?: number; to?: number }
    type ReaderImportPreview = {
        total: number
        notInLibrary: number
        withAniList: number
        withProgress: number
        counts: Record<ReaderImportGroup, number>
        samples: Partial<Record<ReaderImportGroup, ReaderImportRow[]>>
        snapshotId?: number
    }
    const READER_IMPORT_GROUPS: ReadonlyArray<{ group: ReaderImportGroup; label: string }> = [
        { group: "new", label: "New to your library (tracked until you link a source)" },
        { group: "progress", label: "Already in your library, progress moves up" },
        { group: "updated", label: "Already in your library, gets categories or notes" },
        { group: "unchanged", label: "Already in your library, nothing to change" },
        { group: "possible", label: "Possible match with a short name, left alone" },
        { group: "invalid", label: "Could not be read, skipped" }
    ]
    let readerImportRaiseProgress = $state(true)
    let readerImportFile = $state<File | null>(null)
    let readerImportUndoId = $state<number | null>(null)
    let readerImportFormat = $state<string>(IMPORT_FORMATS[0]?.id ?? "")
    let readerImportPreview = $state<ReaderImportPreview | null>(null)
    let readerImportB64 = $state<string | null>(null)
    let readerImportWorking = $state(false)
    let readerImportMessage = $state("")
    const readerImportAccept = $derived(IMPORT_FORMATS.find(f => f.id === readerImportFormat)?.accept ?? "")

    async function fileToBase64(file: File): Promise<string> {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ""
        const CHUNK = 0x8000
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
        }
        return btoa(binary)
    }

    async function previewReaderImport(file: File) {
        readerImportPreview = null
        readerImportB64 = null
        readerImportMessage = ""
        readerImportUndoId = null
        readerImportFile = file
        readerImportWorking = true
        try {
            const dataB64 = await fileToBase64(file)
            const preview = await sendRuntimeMessage<ReaderImportPreview>({
                type: "import:reader",
                format: readerImportFormat,
                dataB64,
                preview: true,
                raiseProgress: readerImportRaiseProgress
            })
            if (preview.total === 0) {
                readerImportMessage =
                    preview.notInLibrary > 0
                        ? `That backup only holds ${preview.notInLibrary} titles that were not in your library there, so there is nothing to import.`
                        : "No titles found in that file. Is it the right backup and format?"
                return
            }
            readerImportB64 = dataB64
            readerImportPreview = preview
        } catch (cause) {
            readerImportMessage = cause instanceof Error ? cause.message : "That file could not be read."
        } finally {
            readerImportWorking = false
        }
    }

    async function confirmReaderImport() {
        if (!readerImportB64) return
        readerImportWorking = true
        try {
            const result = await sendRuntimeMessage<ReaderImportPreview>({
                type: "import:reader",
                format: readerImportFormat,
                dataB64: readerImportB64,
                preview: false,
                raiseProgress: readerImportRaiseProgress
            })
            readerImportPreview = null
            readerImportB64 = null
            readerImportFile = null
            readerImportUndoId = result.snapshotId ?? null
            await load()
            await loadBackups()
            const c = result.counts
            const parts = [
                `Added ${c.new} titles`,
                ...(c.progress > 0 ? [`moved progress up on ${c.progress}`] : []),
                ...(c.updated > 0 ? [`updated ${c.updated}`] : []),
                ...(c.unchanged > 0 ? [`${c.unchanged} already up to date`] : []),
                ...(c.possible > 0 ? [`${c.possible} possible matches left alone`] : []),
                ...(c.invalid > 0 ? [`${c.invalid} could not be read`] : [])
            ]
            const importedMsg = `${parts.join(", ")}.`
            readerImportMessage = importedMsg
            // High-intent moment (they just brought a whole library across) - nudge a free account
            // for automatic cloud backup, same as a normal import.
            if (!accountLinked) showImportBackupHint = true
            void backfillCovers()
            // Auto-resolve sources in the background: adopt a live reader source for the
            // tracking-only rows the import left behind, but only on a high-confidence
            // exact match (the handler enforces this). Best-effort - failures are silent,
            // the titles are already tracked either way. Refresh + note how many linked.
            void (async () => {
                try {
                    const auto = await sendRuntimeMessage<{ scanned: number; resolved: number; remaining: number }>({
                        type: "import:resolve"
                    })
                    if (auto.resolved > 0) await load()
                    const linked = auto.resolved > 0 ? ` Linked ${auto.resolved} to one of your sources.` : ""
                    const left =
                        auto.remaining > 0
                            ? ` ${auto.remaining} titles still need a source: use Find source on each, or open one on a site you read it on.`
                            : ""
                    if (linked || left) readerImportMessage = `${importedMsg}${linked}${left}`
                } catch {
                    // leave the plain imported message; the titles are still tracked
                }
            })()
        } catch (cause) {
            readerImportMessage = cause instanceof Error ? cause.message : "Import failed."
        } finally {
            readerImportWorking = false
        }
    }

    function cancelReaderImport() {
        readerImportPreview = null
        readerImportB64 = null
        readerImportFile = null
        readerImportMessage = ""
    }

    async function undoReaderImport() {
        if (readerImportUndoId === null) return
        if (await restoreBackupById(readerImportUndoId)) {
            readerImportUndoId = null
            readerImportMessage = "Import undone. Your library is back to how it was before."
        }
    }

    function setReaderImportRaiseProgress(on: boolean) {
        readerImportRaiseProgress = on
        if (readerImportFile && readerImportPreview) void previewReaderImport(readerImportFile)
    }

    function cancelImport() {
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        importError = ""
    }

    function setAllResolutions(resolution: ImportResolution) {
        importResolutions = Object.fromEntries(importConflicts.map(c => [c.mangaId, resolution]))
    }

    async function checkForUpdates(sourceId?: string) {
        checkingUpdates = true
        try {
            // Fire-and-forget: a full library check can run for minutes, longer than an
            // MV3 message channel survives. The background handler starts the check and
            // acks immediately; progress/completion are picked up via the
            // browser.storage.onChanged listener registered in onMount.
            const ack = await sendRuntimeMessage<{ started: boolean; alreadyRunning?: boolean }>({
                type: "updates:check",
                ...(sourceId ? { sourceId } : {})
            })
            if (!ack.started) {
                // A check is already running (this popup's own alarm-triggered check, or
                // one started elsewhere) - leave checkingUpdates on, the storage listener
                // will clear it when that check completes.
                return
            }
        } catch (cause) {
            console.error("[AMR] Update check failed", cause)
            checkingUpdates = false
        }
    }

    const updateProgressPct = $derived(
        updateProgress && updateProgress.total > 0 ? Math.round((updateProgress.done / updateProgress.total) * 100) : 0
    )

    const librarySources = $derived([...new Set(library.filter(m => !isSeedData(m)).map(m => m.sourceId))].sort())

    const sourceTitleCounts = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const m of library) {
            if (isSeedData(m)) continue
            counts.set(m.sourceId, (counts.get(m.sourceId) ?? 0) + 1)
        }
        return counts
    })

    async function checkForExtensionUpdate() {
        checkingExtUpdate = true
        try {
            const result = await sendRuntimeMessage<typeof extensionUpdate>({
                type: "extension-update:check",
                force: true
            })
            extensionUpdate = result
            updateBannerDismissed = false
        } catch (cause) {
            console.error("[AMR] Extension update check failed", cause)
        } finally {
            checkingExtUpdate = false
        }
    }

    async function changeUpdateInterval(value: string) {
        const next = Number(value) as AppSettings["updateIntervalMinutes"]
        // Update the local selection synchronously, before the await, so the <select>
        // never appears to reset/go blank while the round trip is in flight.
        updateIntervalSelection = next
        settings = await sendRuntimeMessage<AppSettings>({
            type: "settings:update",
            settings: { updateIntervalMinutes: next }
        })
        updateIntervalSaved = true
        if (updateIntervalSavedTimer) clearTimeout(updateIntervalSavedTimer)
        updateIntervalSavedTimer = setTimeout(() => {
            updateIntervalSaved = false
        }, 1500)
    }

    async function changeNoGapContinuous(enabled: boolean) {
        noGapSelection = enabled
        settings = await sendRuntimeMessage<AppSettings>({
            type: "settings:update",
            settings: { noGapContinuous: enabled }
        })
        noGapSelectionSaved = true
        if (noGapSelectionSavedTimer) clearTimeout(noGapSelectionSavedTimer)
        noGapSelectionSavedTimer = setTimeout(() => {
            noGapSelectionSaved = false
        }, 1500)
    }

    async function changeAutoPauseDays(raw: string) {
        const next = Math.max(0, Math.floor(Number(raw) || 0))
        autoPauseDays = next
        await updateSetting({ autoPauseDays: next })
    }

    async function sampleDataLoaded(message: string) {
        await load()
        dataMessage = message
    }

    async function grantPermission() {
        hasPermission = await browser.permissions.request({ origins: sourceOrigins() })
    }

    // Only one search-stream port should ever be in flight - a new search (typed or
    // submitted) disconnects whatever the previous one started so rapid typing doesn't
    // pile up concurrent streaming searches.
    let searchPort: ReturnType<typeof browser.runtime.connect> | null = null
    let searchDebounceHandle: ReturnType<typeof setTimeout> | null = null
    const SEARCH_DEBOUNCE_MS = 450
    const SEARCH_MIN_LENGTH = 3

    // The same series under its other names (Demon Slayer, Kimetsu no Yaiba). Sites index one or the
    // other, so a search that finds nothing tries them in turn, and one that finds something offers them.
    let otherNames = $state<string[]>([])
    let otherNamesFor = ""
    async function offerOtherNames(term: string) {
        if (otherNamesFor === term) return
        otherNamesFor = term
        const names = await sendRuntimeMessage<string[]>({ type: "search:other-names", term }).catch(
            () => [] as string[]
        )
        if (browseQuery.trim() !== term) return
        otherNames = [...new Set(names)]
        // Searching again under another name restarts the popover, so never while the user is on a title.
        if (selectedTitle) return
        if (searchResults.length === 0 && !searchLoading && suggestionSearchQueue.length === 0 && names.length > 0) {
            suggestionSearchQueue = names.slice(1)
            searchOtherName(names[0]!)
        }
    }
    function searchOtherName(name: string) {
        otherNamesFor = name
        browseQuery = name
        doSearch()
    }

    function doSearch() {
        const query = browseQuery.trim()
        if (!query) return
        if (searchDebounceHandle) {
            clearTimeout(searchDebounceHandle)
            searchDebounceHandle = null
        }
        // A new term has its own names. A click on one of these names keeps the list up.
        if (!otherNames.includes(query)) {
            otherNames = []
            if (otherNamesFor !== query) otherNamesFor = ""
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
    function siteSearch(query: string) {
        if (searchPort) {
            searchPort.disconnect()
            searchPort = null
        }
        siteResultsFor = query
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
                    if (searchPort === port) searchPort = null
                    if (selectedTitle && selectedTitleSiteResults.length === 0 && titleNameQueue.length > 0) {
                        siteSearch(titleNameQueue.shift()!)
                        return
                    }
                    void offerOtherNames(query)
                    // Suggestion search found nothing under this title - try the next variant
                    // (english/romaji/synonym) so a romaji-only Korean/Chinese title still resolves.
                    if (!selectedTitle && searchResults.length === 0 && suggestionSearchQueue.length > 0) {
                        const next = suggestionSearchQueue.shift()
                        if (next) searchOtherName(next)
                    }
                }
            }
        )

        port.onDisconnect.addListener(() => {
            searchLoading = false
            if (searchPort === port) searchPort = null
        })

        port.postMessage({ type: "manga:search", query })
    }

    // Close the search popover and return to the normal Discover page: stop any in-flight
    // search, drop the query and every result, so nothing lingers underneath the suggestions.
    function clearSearch() {
        if (searchDebounceHandle) {
            clearTimeout(searchDebounceHandle)
            searchDebounceHandle = null
        }
        if (searchPort) {
            searchPort.disconnect()
            searchPort = null
        }
        browseQuery = ""
        otherNames = []
        otherNamesFor = ""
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
        suggestionSearchQueue = []
        searchTotal = 0
        searchSettled = 0
        selectedManga = null
        mangaChapters = []
        searchAddMessage = ""
        autoExpandSourceId = null
        expandedSourceGroups = new Set()
    }

    $effect(() => {
        if (!searchActive) return
        const closeOnEscape = (event: KeyboardEvent) => {
            const dialog =
                event.target instanceof Element
                    ? event.target.closest('[role="dialog"], [role="alertdialog"], dialog')
                    : null
            if (paletteOpen || confirmLinkHandle !== null || (dialog && dialog !== titleDialog)) return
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

    // Jump from the Library filter to a full source search for the same term: switch to
    // Discover, seed the query, and run it so the results popover opens. Lets the Library
    // filter double as "find something new" when a title isn't in the list yet.
    function searchSourcesFor(term: string) {
        const q = term.trim()
        if (!q) return
        activeSection = "Discover"
        browseQuery = q
        doSearch()
    }

    // Debounced type-to-search: fires ~450ms after the user stops typing, once the
    // query is at least 3 characters. Enter/submit (doSearch called directly) always
    // fires immediately regardless of this timer or the minimum length. Emptying the
    // field closes the popover straight away rather than leaving stale results behind.
    function scheduleAutoSearch() {
        if (searchDebounceHandle) clearTimeout(searchDebounceHandle)
        // The user is typing their own query - drop any suggestion fallback chain so we don't
        // hijack their search by retrying a suggestion's alternate titles.
        suggestionSearchQueue = []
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

    async function readChapter(chapterUrl: string) {
        // On-site reading: open the chapter on the source itself, not the retired in-app reader.
        openExternal(chapterUrl)
    }

    let addingResultKey = $state<string | null>(null)
    let searchAddMessage = $state("")
    // The "Added to your library." (and error) notice clears itself after 10s so it doesn't
    // sit on screen indefinitely. Re-arms on each new message; cleared if the message is reset.
    $effect(() => {
        if (!searchAddMessage) return
        const t = setTimeout(() => (searchAddMessage = ""), 10000)
        return () => clearTimeout(t)
    })

    function resultKey(result: SearchResult): string {
        return `${result.sourceId}:${result.sourceMangaId}`
    }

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
            searchAddMessage = cause instanceof Error ? cause.message : "This title could not be added."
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

    const allCategories = $derived(
        [...new Set(library.flatMap(m => m.categories ?? []))].sort((a, b) => a.localeCompare(b))
    )

    // Genres come from the source (backfilled per-title), unlike tags which are user-created.
    const allGenres = $derived([...new Set(library.flatMap(m => m.genres ?? []))].sort((a, b) => a.localeCompare(b)))

    // Tag organisation: counts per tag, plus rename/delete across the whole library.
    const tagCounts = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const m of library) for (const tag of m.categories ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1)
        return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    })
    let tagBusy = $state(false)
    async function renameTag(oldTag: string, rawNew: string) {
        const newTag = rawNew.trim()
        if (!newTag || newTag === oldTag) return
        tagBusy = true
        try {
            for (const m of library.filter(x => (x.categories ?? []).includes(oldTag))) {
                await commitCategories(
                    m,
                    (m.categories ?? []).map(t => (t === oldTag ? newTag : t))
                )
            }
            // A tag currently used as the active filter no longer matches anything once
            // renamed away - follow the rename so the view doesn't silently go empty.
            if (categoryFilter === oldTag) categoryFilter = newTag
        } finally {
            tagBusy = false
        }
    }
    async function deleteTag(tag: string) {
        tagBusy = true
        try {
            for (const m of library.filter(x => (x.categories ?? []).includes(tag))) await removeTag(m, tag)
            // Same reasoning as renameTag - a deleted tag can't stay the active filter,
            // or the library view is stuck on "no titles match" with no way to clear it
            // (the category dropdown itself disappears once no tags remain).
            if (categoryFilter === tag) categoryFilter = ""
        } finally {
            tagBusy = false
        }
    }
    function filterByTag(tag: string) {
        categoryFilter = tag
        activeSection = "Library"
    }

    // The status-chip predicate for a given filter value, independent of the active chip and of
    // the search/tag/advanced filters - so it can drive both the current filter and the per-chip
    // counts shown next to each status.
    function matchesStatus(m: LibraryManga, f: string): boolean {
        if (f === "all") return true
        if (f === "manual") return Boolean(m.manualTracking) && !hasNoSite(m)
        if (f === "no-site") return hasNoSite(m)
        const effective = effectiveReadingStatus(m, { autoPauseDays, now: Date.now() })
        if (f === "updates") {
            return hasUpdates(m) && effective !== "on-hold" && effective !== "dropped" && effective !== "completed"
        }
        if (f === "ongoing") return isOngoing(effective)
        // "unread" | "reading" | "completed" | "on-hold" | "dropped" map 1:1 to the effective status.
        return effective === f
    }

    function matchesFilter(m: LibraryManga): boolean {
        if (sourceFilter && m.sourceId !== sourceFilter) return false
        if (ratingFilter > 0 && (m.rating ?? 0) < ratingFilter) return false
        if (updatedSinceFilter > 0 && m.updatedAt < Date.now() - updatedSinceFilter * 86_400_000) return false
        return matchesStatus(m, libraryFilter)
    }

    const advancedFilterCount = $derived(
        (sourceFilter ? 1 : 0) + (ratingFilter > 0 ? 1 : 0) + (updatedSinceFilter > 0 ? 1 : 0)
    )

    function clearAdvancedFilters() {
        sourceFilter = ""
        ratingFilter = 0
        updatedSinceFilter = 0
        categoryFilter = ""
        genreFilter = ""
    }

    const visibleLibrary = $derived.by(() => {
        const q = query.trim().toLowerCase()
        const filtered = library.filter(
            m =>
                m.normalizedTitle.includes(q) &&
                (!categoryFilter || (m.categories ?? []).includes(categoryFilter)) &&
                (!genreFilter || (m.genres ?? []).includes(genreFilter)) &&
                matchesFilter(m)
        )
        const sorted = [...filtered]
        switch (librarySort) {
            case "updates-first":
                // Titles with a new/unread chapter first, then by freshest update - the default,
                // so what needs reading floats to the top.
                sorted.sort(
                    (a, b) =>
                        Number(hasNewerChapters(b)) - Number(hasNewerChapters(a)) ||
                        (b.latestChapterAt ?? b.updatedAt) - (a.latestChapterAt ?? a.updatedAt)
                )
                break
            case "recent-read":
                sorted.sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0) || b.updatedAt - a.updatedAt)
                break
            case "recent-added":
                sorted.sort((a, b) => b.addedAt - a.addedAt)
                break
            case "title":
                sorted.sort((a, b) => a.title.localeCompare(b.title))
                break
            case "latest-chapter":
                sorted.sort((a, b) => (b.latestChapterNumber ?? 0) - (a.latestChapterNumber ?? 0))
                break
            case "recently-updated":
                // Freshest new chapter first; fall back to updatedAt for titles not yet
                // re-checked since this field was added.
                sorted.sort((a, b) => (b.latestChapterAt ?? b.updatedAt) - (a.latestChapterAt ?? a.updatedAt))
                break
        }
        return sorted
    })

    // "Find better sources" scope: an explicit Select-mode selection when there is one,
    // otherwise the currently visible (filtered) library minus manually-tracked titles.
    const relinkScopeIds = $derived(
        selectedIds.size > 0 ? [...selectedIds] : visibleLibrary.filter(m => !m.manualTracking).map(m => m.id)
    )

    // Library view: grid (covers) or list (rows), with a user-set page size so
    // large libraries don't render everything at once.
    let libraryView = $state<"grid" | "list">("grid")
    // Collapsible "Tools" menu in the library toolbar (Manage tags / covers / Find sources / etc).
    let toolsOpen = $state(false)
    const missingCoverCount = $derived(
        library.filter(m => !isSeedData(m) && ((!coverSrcs[m.id] && !m.coverUrl) || failedCovers.has(m.id))).length
    )
    let libraryFilter = $state<LibraryStatus>("updates")
    // People open the library to read what is new. With nothing new, opening on an empty list would look
    // like a lost library, so the first load falls back. After that the filter is left alone.
    let libraryFilterSettled = false
    $effect(() => {
        if (libraryFilterSettled || library.length === 0) return
        libraryFilterSettled = true
        if (libraryFilter === "updates" && (statusCounts["updates"] ?? 0) === 0) libraryFilter = "ongoing"
    })
    const LIBRARY_FILTERS = LIBRARY_STATUSES
    // Per-chip counts shown next to each status. Counted over the library narrowed by the
    // search + tag/genre + advanced filters (but NOT the active status chip), so each number is
    // "how many you'd see if you clicked this chip".
    const statusCountBase = $derived.by(() => {
        const q = query.trim().toLowerCase()
        const now = Date.now()
        return library.filter(
            m =>
                m.normalizedTitle.includes(q) &&
                (!categoryFilter || (m.categories ?? []).includes(categoryFilter)) &&
                (!genreFilter || (m.genres ?? []).includes(genreFilter)) &&
                (!sourceFilter || m.sourceId === sourceFilter) &&
                (ratingFilter === 0 || (m.rating ?? 0) >= ratingFilter) &&
                (updatedSinceFilter === 0 || m.updatedAt >= now - updatedSinceFilter * 86_400_000)
        )
    })
    const statusCounts = $derived.by(() => {
        const counts: Record<string, number> = {}
        for (const f of LIBRARY_FILTERS) counts[f] = 0
        for (const m of statusCountBase) {
            for (const f of LIBRARY_FILTERS) if (matchesStatus(m, f)) counts[f] = (counts[f] ?? 0) + 1
        }
        return counts
    })

    // Library toolbar: one calm bar, four status tabs plus More, one Filter sheet, one tools menu.
    let moreStatusOpen = $state(false)
    let filterSheetEl = $state<HTMLElement>()
    let filterButtonEl = $state<HTMLButtonElement>()
    let toolsButtonEl = $state<HTMLButtonElement>()
    let moreButtonEl = $state<HTMLButtonElement>()
    let showAddUrl = $state(false)
    let showAllGenres = $state(false)
    const GENRES_SHOWN = 12
    const libraryFilterCount = $derived(advancedFilterCount + (categoryFilter ? 1 : 0) + (genreFilter ? 1 : 0))
    const libraryTokens = $derived(
        filterTokens({
            tag: categoryFilter,
            genre: genreFilter,
            source: sourceFilter,
            sourceLabel: sourceFilter ? sourceName(sourceFilter) : "",
            rating: ratingFilter,
            updatedDays: updatedSinceFilter
        })
    )
    function clearFilterToken(key: FilterTokenKey) {
        if (key === "tag") categoryFilter = ""
        else if (key === "genre") genreFilter = ""
        else if (key === "source") sourceFilter = ""
        else if (key === "rating") ratingFilter = 0
        else updatedSinceFilter = 0
    }
    // Counts inside the Filter sheet: how many titles each option would show, given every other active
    // filter and the current status. Only read while the sheet is open.
    const facetBase = $derived.by(() => {
        const q = query.trim().toLowerCase()
        return library.filter(m => m.normalizedTitle.includes(q) && matchesStatus(m, libraryFilter))
    })
    function facetCount(skip: FilterTokenKey, test: (m: LibraryManga) => boolean): number {
        const now = Date.now()
        let n = 0
        for (const m of facetBase) {
            if (skip !== "tag" && categoryFilter && !(m.categories ?? []).includes(categoryFilter)) continue
            if (skip !== "genre" && genreFilter && !(m.genres ?? []).includes(genreFilter)) continue
            if (skip !== "source" && sourceFilter && m.sourceId !== sourceFilter) continue
            if (skip !== "rating" && ratingFilter > 0 && (m.rating ?? 0) < ratingFilter) continue
            if (skip !== "updated" && updatedSinceFilter > 0 && m.updatedAt < now - updatedSinceFilter * 86_400_000)
                continue
            if (test(m)) n++
        }
        return n
    }
    const tagFacetCounts = $derived(
        Object.fromEntries(allCategories.map(t => [t, facetCount("tag", m => (m.categories ?? []).includes(t))]))
    )
    const genreFacetCounts = $derived(
        Object.fromEntries(allGenres.map(g => [g, facetCount("genre", m => (m.genres ?? []).includes(g))]))
    )
    const sourceFacetCounts = $derived(
        Object.fromEntries(librarySources.map(s => [s, facetCount("source", m => m.sourceId === s)]))
    )
    const shownGenres = $derived(
        showAllGenres || allGenres.length <= GENRES_SHOWN
            ? allGenres
            : [
                  ...allGenres.slice(0, GENRES_SHOWN),
                  ...(genreFilter && allGenres.indexOf(genreFilter) >= GENRES_SHOWN ? [genreFilter] : [])
              ]
    )
    const moreStatusActive = $derived(MORE_STATUSES.includes(libraryFilter))

    function closeFilterSheet(returnFocus = true) {
        showFiltersPanel = false
        if (returnFocus) void tick().then(() => filterButtonEl?.focus())
    }
    function closeToolsMenu(returnFocus = true) {
        toolsOpen = false
        if (returnFocus) void tick().then(() => toolsButtonEl?.focus())
    }
    function closeMoreMenu(returnFocus = true) {
        moreStatusOpen = false
        if (returnFocus) void tick().then(() => moreButtonEl?.focus())
    }
    function focusFirstItem(node: HTMLElement) {
        void tick().then(() =>
            (
                node.querySelector<HTMLElement>('[aria-checked="true"]') ??
                node.querySelector<HTMLElement>(
                    '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), button:not(:disabled)'
                )
            )?.focus()
        )
    }
    function menuKeydown(e: KeyboardEvent, close: (returnFocus?: boolean) => void) {
        if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            close()
        } else if (e.key === "Tab") {
            close(false)
        } else if (moveMenuFocus(e.currentTarget as HTMLElement, e.key)) {
            e.preventDefault()
        }
    }
    function sheetKeydown(e: KeyboardEvent) {
        if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            closeFilterSheet()
        } else if (e.key === "Tab" && filterSheetEl && sheetIsModal) {
            keepFocusIn(filterSheetEl, e)
        }
    }
    // On a wide window the sheet is a popover under the bar, not a modal: moving focus out of it closes it.
    const sheetIsModal = $derived(windowWidth <= 680)
    function sheetFocusOut(e: FocusEvent) {
        if (sheetIsModal) return
        const next = e.relatedTarget instanceof Element ? e.relatedTarget : null
        if (next && !next.closest(".lib-sheet, .lib-filter-btn, .palette-overlay")) closeFilterSheet(false)
    }
    function tabKeydown(e: KeyboardEvent, index: number) {
        const next = nextTabIndex(index, TAB_STATUSES.length, e.key)
        if (next === null) return
        e.preventDefault()
        const status = TAB_STATUSES[next]
        if (!status) return
        libraryFilter = status
        const list = (e.currentTarget as HTMLElement).closest('[role="tablist"]')
        void tick().then(() => list?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus())
    }
    function startSelecting() {
        selectMode = true
        toolsOpen = false
    }
    // A click anywhere outside an open Library menu or the sheet closes it.
    $effect(() => {
        if (!toolsOpen && !moreStatusOpen && !showFiltersPanel) return
        const close = (event: Event) => {
            const t = event.target instanceof Element ? event.target : null
            if (toolsOpen && !t?.closest(".lib-tools")) toolsOpen = false
            if (moreStatusOpen && !t?.closest(".lib-more")) moreStatusOpen = false
            if (showFiltersPanel && !t?.closest(".lib-sheet, .lib-filter-btn, .palette-overlay"))
                showFiltersPanel = false
        }
        document.addEventListener("pointerdown", close)
        return () => document.removeEventListener("pointerdown", close)
    })
    $effect(() => {
        if (activeSection !== "Library") {
            untrack(() => {
                toolsOpen = false
                moreStatusOpen = false
                showFiltersPanel = false
            })
        }
    })
    const SHOW_ALL_PER_PAGE = Number.MAX_SAFE_INTEGER
    let libraryPageSize = $state(50)
    let libraryLimit = $state(50)
    const pagedLibrary = $derived(visibleLibrary.slice(0, libraryLimit))
    const allVisibleSelected = $derived(pagedLibrary.length > 0 && pagedLibrary.every(m => selectedIds.has(m.id)))
    $effect(() => {
        // Reset paging whenever the FILTERED VIEW changes. Deliberately depends only on
        // the filter/search/sort inputs - not selectedIds - so selecting a title doesn't
        // collapse a "Load more" back to the first page.
        void query
        void categoryFilter
        void genreFilter
        void librarySort
        void libraryFilter
        void sourceFilter
        void ratingFilter
        void updatedSinceFilter
        libraryLimit = libraryPageSize
    })

    $effect(() => {
        // Drop any selected id the current page no longer renders. Without this, selecting
        // under one filter and then changing it left off-screen ids armed, and Remove
        // deleted titles that were nowhere on screen. Disarm the remove confirm ONLY when
        // this actually changed the selection - the view-derived reads here recompute a
        // fresh array on any unrelated background refresh (a capture/update elsewhere), so
        // disarming unconditionally would silently cancel an active confirm mid-window.
        // pruneSelectionToVisible returns a subset, so a size match means an exact match.
        if (selectedIds.size > 0) {
            const pruned = pruneSelectionToVisible(
                selectedIds,
                pagedLibrary.map(m => m.id)
            )
            if (pruned.size !== selectedIds.size) {
                selectedIds = pruned
                disarmBulkRemove()
            }
        }
    })

    // Per-row chapter navigation (resolved on demand from the source).
    let rowBusy = $state<string | null>(null)
    let rowMessage = $state<{ id: string; text: string } | null>(null)

    async function openAdjacent(manga: LibraryManga, which: "next" | "prev") {
        rowBusy = manga.id
        rowMessage = null
        try {
            const adj = await sendRuntimeMessage<{
                current: number | null
                next: { url: string; title: string; number: number } | null
                prev: { url: string; title: string; number: number } | null
            }>({ type: "chapter:adjacent", mangaId: manga.id })
            const target = which === "next" ? adj.next : adj.prev
            if (!target) {
                rowMessage = {
                    id: manga.id,
                    text: which === "next" ? "No next chapter found." : "No previous chapter."
                }
                return
            }
            // Both paths now open on the source itself; the in-app reader is retired.
            openExternal(target.url)
        } catch {
            rowMessage = { id: manga.id, text: "Could not resolve chapters." }
        } finally {
            rowBusy = null
        }
    }

    async function markCaughtUp(manga: LibraryManga) {
        const latest = manga.latestChapterNumber
        if (latest === undefined) return
        await sendRuntimeMessage({
            type: "library:numbers",
            mangaId: manga.id,
            lastReadChapterNumber: latest,
            ...(manga.latestChapterId ? { lastReadChapterId: manga.latestChapterId } : {})
        })
        const caughtUp = (m: LibraryManga): LibraryManga => ({
            ...m,
            lastReadChapterNumber: latest,
            ...(manga.latestChapterId ? { lastReadChapterId: manga.latestChapterId } : {})
        })
        library = library.map(m => (m.id === manga.id ? caughtUp(m) : m))
        if (detailManga?.id === manga.id) detailManga = caughtUp(detailManga)
    }

    const isBehindLatest = (manga: LibraryManga) =>
        manga.latestChapterNumber !== undefined &&
        Number.isFinite(manga.latestChapterNumber) &&
        (manga.lastReadChapterNumber === undefined || manga.lastReadChapterNumber < manga.latestChapterNumber)

    const unreadPool = $derived(
        library.filter(m => {
            const status = effectiveReadingStatus(m, { autoPauseDays, now: Date.now() })
            return status !== "completed" && status !== "on-hold" && status !== "dropped"
        })
    )
    function surpriseMe() {
        const pool = unreadPool.length > 0 ? unreadPool : library
        if (pool.length === 0) return
        const pick = pool[Math.floor(Math.random() * pool.length)]
        // Surprise Me is a navigation action, not a card click - it should always
        // open the pick, even if select mode happens to be active.
        if (selectMode) clearSelection()
        if (pick) read(pick)
    }

    // Command palette (Ctrl/Cmd-K): jump to a tab or a library title.
    type PaletteItem =
        | { kind: "tab"; label: string; section: (typeof sections)[number] }
        | { kind: "manga"; label: string; manga: LibraryManga }
    let paletteOpen = $state(false)
    let mainNav = $state<HTMLElement>()
    let paletteQuery = $state("")
    const paletteResults = $derived.by<PaletteItem[]>(() => {
        const q = paletteQuery.trim().toLowerCase()
        const tabs: PaletteItem[] = sections
            .filter(s => !q || s.toLowerCase().includes(q))
            .map(s => ({ kind: "tab", label: s, section: s }))
        if (!q) return tabs
        const titles: PaletteItem[] = library
            .filter(m => m.title.toLowerCase().includes(q))
            .slice(0, 8)
            .map(m => ({ kind: "manga", label: m.title, manga: m }))
        return [...tabs, ...titles]
    })
    function runPalette(item: PaletteItem) {
        if (item.kind === "tab") activeSection = item.section
        else {
            // The palette is a navigation shortcut - jumping to a title should always
            // open it, even if select mode happens to be active in the library view.
            if (selectMode) clearSelection()
            read(item.manga)
        }
        paletteOpen = false
        // The palette's field held focus and is gone now, so it moves to the section the palette opened.
        void tick().then(() => mainNav?.querySelector<HTMLElement>('[aria-current="page"]')?.focus())
    }
    function onGlobalKey(e: KeyboardEvent) {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
            e.preventDefault()
            paletteOpen = !paletteOpen
            paletteQuery = ""
        } else if (e.key === "Escape" && paletteOpen) {
            paletteOpen = false
        }
    }
    function autofocus(node: HTMLInputElement) {
        node.focus()
    }

    // Per-manga freeform notes (saved from the detail overlay). $state, not a
    // writable $derived: a writable derived resets on ANY detailManga
    // reassignment, including a same-id reassignment from a live-triggered
    // refresh(), which would clobber in-progress typing. Reset only via the
    // previous-id-guard effect below, mirroring the genresForId pattern.
    let noteDraft = $state("")
    let noteDraftForId = $state<string | null>(null)
    $effect(() => {
        const id = detailManga?.id ?? null
        if (id === noteDraftForId) return
        noteDraftForId = id
        noteDraft = detailManga?.notes ?? ""
    })
    function applyNote<T extends { id: string; notes?: string }>(item: T, id: string, note: string): T {
        if (item.id !== id) return item
        const copy = { ...item }
        if (note) copy.notes = note
        else delete copy.notes
        return copy
    }

    async function saveNote(manga: LibraryManga) {
        const note = noteDraft.trim()
        await sendRuntimeMessage({ type: "library:note", mangaId: manga.id, note })
        library = library.map(m => applyNote(m, manga.id, note))
        if (detailManga && detailManga.id === manga.id) detailManga = applyNote(detailManga, manga.id, note)
    }

    // Reading-activity heatmap (Stats tab).
    let activity = $state<Array<{ date: string; count: number }>>([])
    let activityLoaded = $state(false)
    $effect(() => {
        if (activeSection === "Stats" && !activityLoaded) {
            activityLoaded = true
            void sendRuntimeMessage<Array<{ date: string; count: number }>>({ type: "activity:get" })
                .then(d => (activity = d))
                .catch(() => (activity = []))
        }
    })

    type AnalyticsSummary = {
        days: number
        captureOk: number
        captureErrors: number
        readerOpened: number
        onSiteTrack: number
        directResolves: number
        tabResolves: number
        readerRate: number
        errorRate: number
        topSources: Array<{ sourceId: string; count: number }>
        topErrors: Array<{ sourceId: string; count: number }>
        errorTypes: Array<{ type: string; count: number }>
        panelActions: Array<{ action: string; count: number }>
        topGenres: Array<{ genre: string; count: number }>
        topAuthors: Array<{ author: string; count: number }>
        statusBreakdown: Array<{ status: string; count: number }>
    }
    let analyticsSummary = $state<AnalyticsSummary | null>(null)
    let analyticsLoaded = $state(false)
    $effect(() => {
        if (activeSection === "Stats" && !analyticsLoaded) {
            analyticsLoaded = true
            void sendRuntimeMessage<AnalyticsSummary>({ type: "analytics:summary" })
                .then(d => (analyticsSummary = d))
                .catch(() => {})
        }
    })

    type CommunityProfile = {
        enabled: boolean
        username: string
        userId: string
        lastSyncAt: number
        communityRank: number | null
        recommendations: Array<{ title: string; sourceId: string }>
        newAchievements: string[]
        communityStats: {
            leaderboard: Array<{ rank: number; username: string; chaptersWeek: number }>
            trendingManga: Array<{ title: string; sourceId: string; count: number }>
            topGenres: Array<{ genre: string; count: number }>
            totalUsers: number
        } | null
        consentVersion: number
        consentAt: number
        declined: boolean
        // Whether community data is actually sent; on Firefox an opt-in from an older build can lack a
        // category this build needs, and then `enabled` reads false and `needsPermission` is set. An opt-in
        // that predates the current consent card reads false with `needsConsent` until the card is accepted.
        allowed: boolean
        needsPermission: boolean
        needsConsent: boolean
    }
    let communityProfile = $state<CommunityProfile | null>(null)
    let communityLoaded = $state(false)
    let communityUsernameInput = $state("")
    let communityRegisterError = $state("")
    let showPolicy = $state(false)
    let deleteDataConfirm = $state(false)
    let deleteDataWorking = $state(false)
    // The community consent card shows on Stats and Settings until answered: community features are
    // configured (a base URL is baked in), the user has never agreed to the current policy version, AND they
    // have not already said No thanks. Never on the page that shows the usage notice, so the two are not read
    // as one question. Dismissed for the session once acted on.
    let consentCardDismissed = $state(false)
    let consentExpand = $state(false)
    let usageNoticeShown = $state<boolean | undefined>(undefined)
    // Switching community on in Settings asks with the same card rather than turning it on: only Turn on does.
    let consentRequested = $state(false)
    let consentCard = $state<HTMLElement>()
    const showConsentCard = $derived(
        (activeSection === "Stats" || activeSection === "Settings") &&
            communityProfile !== null &&
            (consentRequested ||
                (communityConfigured &&
                    usageNoticeShown === false &&
                    !consentCardDismissed &&
                    !communityProfile.declined &&
                    communityProfile.consentVersion < CONSENT_VERSION))
    )
    $effect(() => {
        if ((activeSection === "Stats" || activeSection === "Settings") && !communityLoaded) {
            communityLoaded = true
            void sendRuntimeMessage<CommunityProfile>({ type: "community:status" })
                .then(p => (communityProfile = p))
                .catch(() => {})
        }
    })
    // On Firefox the browser's data permission has to allow community data too, asked for in the click (the
    // request is the first call there). What Firefox held before is read ahead of the click, so turning
    // community off later gives back exactly what turning it on added.
    let heldBeforeCommunity: string[] = []
    function refreshHeldCommunityData() {
        if (import.meta.env.FIREFOX) void heldCommunityData().then(held => (heldBeforeCommunity = held))
    }
    onMount(() => {
        refreshHeldCommunityData()
        window.addEventListener("focus", refreshHeldCommunityData)
        return () => window.removeEventListener("focus", refreshHeldCommunityData)
    })
    function allowCommunityData(enabled: boolean): Promise<boolean> {
        if (!import.meta.env.FIREFOX) return Promise.resolve(true)
        if (!enabled) {
            return releaseCommunityData(syncInUse).then(
                () => true,
                () => true
            )
        }
        const heldBefore = heldBeforeCommunity
        const olderOptIn = communityProfile?.needsPermission === true || communityProfile?.needsConsent === true
        return browser.permissions
            .request(COMMUNITY_DATA_PERMISSION)
            .then(async granted => {
                if (granted) await noteCommunityDataAdded(heldBefore, olderOptIn)
                return granted
            })
            .catch(() => false)
            .finally(refreshHeldCommunityData)
    }
    async function toggleCommunity(enabled: boolean, input?: HTMLInputElement) {
        if (!(await allowCommunityData(enabled))) {
            if (input) input.checked = false
            return
        }
        communityProfile = await sendRuntimeMessage<CommunityProfile>({ type: "community:toggle", enabled })
    }
    async function requestCommunityConsent(input: HTMLInputElement) {
        input.checked = false
        consentRequested = true
        await tick()
        consentCard?.scrollIntoView({ block: "nearest" })
        consentCard?.querySelector<HTMLButtonElement>(".consent-accept")?.focus()
    }
    // Consent card: Accept turns community on (the handler stamps the consent version and
    // auto-registers a random username), and a toast names the username it was given.
    async function acceptConsent() {
        consentCardDismissed = true
        consentRequested = false
        await toggleCommunity(true)
        if (!communityProfile?.enabled) return
        showSugToast(
            communityProfile.username
                ? `Community features are on. Your username is ${communityProfile.username}.`
                : "Community features are on."
        )
    }
    // Decline records the explicit choice so the card never nags again; nothing is sent. On Firefox an older
    // opt-in gives back the grants it held, as turning community off does.
    async function declineConsent() {
        consentCardDismissed = true
        consentRequested = false
        const wasOn = communityOptedIn(communityProfile)
        communityProfile = await sendRuntimeMessage<CommunityProfile>({ type: "community:decline" })
        if (import.meta.env.FIREFOX && wasOn) await releaseCommunityData(syncInUse).catch(() => {})
    }
    async function deleteCommunityData() {
        deleteDataWorking = true
        try {
            const wasOn = communityOptedIn(communityProfile)
            communityProfile = await sendRuntimeMessage<CommunityProfile>({ type: "community:delete-data" })
            if (import.meta.env.FIREFOX && wasOn) await releaseCommunityData(syncInUse).catch(() => {})
            deleteDataConfirm = false
        } finally {
            deleteDataWorking = false
        }
    }

    // Suggestions tab. Content-based (AniList co-recommendations + local genre/author
    // overlap) computed in the background handler; community "readers also read" picks
    // arrive folded into the same list with a `community` marker. Empty/unreachable
    // AniList degrades to an empty state, never an error.
    let suggestions = $state<Suggestion[]>([])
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
    // anilistId of the suggestion whose "More" menu is open (null = none).
    let sugMenuFor = $state<number | null>(null)
    // anilist ids the user quick-added this session; filtered out of every suggestions fetch
    // so a stale cache can't re-surface a title they've already logged.
    const quickAddedIds = new Set<number>()
    // Transient confirmation after a quick-add (mark-read / plan-to-read). An optional
    // action (label + handler) renders as a button in the toast, used for "Undo" after
    // hiding a suggestion.
    let sugToast = $state("")
    let sugToastAction = $state<{ label: string; run: () => void } | null>(null)
    let sugToastTimer: ReturnType<typeof setTimeout> | undefined
    function showSugToast(msg: string, action: { label: string; run: () => void } | null = null) {
        sugToast = msg
        sugToastAction = action
        clearTimeout(sugToastTimer)
        sugToastTimer = setTimeout(
            () => {
                sugToast = ""
                sugToastAction = null
            },
            action ? 6000 : 2800
        )
    }
    let suggestionsRequestedForVisit = $state(false)
    let suggestionsLoading = $state(false)
    let suggestionsFailed = $state(false)
    // "Continue the series": sequels of read titles the user doesn't own. Loaded once per
    // Discover visit alongside the main suggestions; filtered of anything just quick-added.
    let nextInSeries = $state<Suggestion[]>([])
    const visibleNextInSeries = $derived(nextInSeries.filter(s => !quickAddedIds.has(s.anilistId)))
    // "Trending in the community": most-read titles across all opted-in users (public
    // aggregate). Owned titles are filtered out so it stays a discovery rail.
    let trending = $state<{ title: string; sourceId: string; count: number }[]>([])
    const visibleTrending = $derived.by(() => {
        const owned = new Set(library.map(m => normalizeTitle(m.title)))
        return uniqueBy(trending, t => t.title)
            .filter(t => !owned.has(normalizeTitle(t.title)))
            .slice(0, 15)
    })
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
        suggestionsShown = SUGGESTIONS_PAGE
    }
    function clearSugFilters() {
        sugQuery = ""
        sugGenres = []
        sugCommunityOnly = false
        suggestionsShown = SUGGESTIONS_PAGE
    }
    // The cached handler hands back up to ~60 items at once; rendering every card (and
    // firing every cover fetch) up front makes the tab feel slow. Grow a visible slice
    // instead, one page at a time as the user scrolls to the end.
    const SUGGESTIONS_PAGE = 12
    let suggestionsShown = $state(SUGGESTIONS_PAGE)
    let suggestionsSentinel = $state<HTMLElement>()
    async function loadSuggestions(force: boolean) {
        suggestionsLoading = true
        suggestionsFailed = false
        suggestionsShown = SUGGESTIONS_PAGE
        try {
            const fetched = await sendRuntimeMessage<Suggestion[]>({
                type: "suggestions:get",
                ...(force ? { force: true } : {})
            })
            // Keep just-added titles out even if the (stale-while-revalidate) cache still
            // carries them - the user logged them as read/planning, so they must not reappear.
            suggestions = uniqueBy(fetched, s => s.anilistId).filter(s => !quickAddedIds.has(s.anilistId))
            suggestionsFailed = false
        } catch {
            // A failed refresh (AniList unreachable / rate-limited) must NOT blank the page -
            // keep whatever we already have. The empty-state error only shows on a genuine
            // cold start (no suggestions at all). A manual Refresh gets a toast so the user
            // knows it didn't take.
            suggestionsFailed = true
            if (force && suggestions.length > 0) showSugToast("Couldn't refresh right now - showing your last picks")
        } finally {
            suggestionsLoading = false
        }
    }
    async function loadNextInSeries() {
        try {
            nextInSeries = uniqueBy(
                await sendRuntimeMessage<Suggestion[]>({ type: "suggestions:continue" }),
                s => s.anilistId
            )
        } catch {
            // A failed load just means no rail this visit - never blocks the rest of Discover.
        }
    }
    // weeb.ltd's public rails (trending, this season, staff and community picks) lead Discover; the personal
    // picks follow below them.
    let weebDiscover = $state<WeebDiscover | null>(null)
    let weebDiscoverLoading = $state(false)
    const discoverColdStart = $derived(libraryLoaded && isColdStartLibrary(library.length))
    const weebRails = $derived(weebDiscover ? withoutOwned(weebDiscover.rails, library) : [])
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
            if (anilistId !== undefined) {
                quickAddedIds.add(anilistId)
                suggestions = suggestions.filter(s => s.anilistId !== anilistId)
            }
            showSugToast(
                res.added ? `Added “${title.title}” to plan-to-read` : `“${title.title}” is already in your library`
            )
            const generation = ++refreshGeneration
            const nextLibrary = await sendRuntimeMessage<LibraryManga[]>({ type: "library:list" })
            if (generation === refreshGeneration) library = nextLibrary
        } catch (cause) {
            showSugToast(`Add failed: ${cause instanceof Error ? cause.message : String(cause)}`)
        } finally {
            addingTitle = false
            // The focused Add button is gone or disabled now; keep focus in the title view.
            void tick().then(() => {
                if (titleDialog && !titleDialog.contains(document.activeElement)) titleHeading?.focus()
            })
        }
    }
    // The browser's own default search engine, in a new tab. The permission request is the first call so
    // the browser still sees the click.
    function searchTheWeb(title: { title: string; mediaType: CatalogMediaType | null }) {
        const granted = browser.permissions.request(WEB_SEARCH_PERMISSION).catch(() => false)
        webSearchMessage = ""
        void granted.then(async ok => {
            if (!ok) {
                webSearchMessage = "Web search needs the browser's search permission, which was not given."
                return
            }
            const api = (browser as unknown as { search?: Parameters<typeof runWebSearch>[0] }).search
            const done = await runWebSearch(api, webSearchText(title), import.meta.env.BROWSER)
            if (!done) webSearchMessage = "Couldn't open a web search in this browser."
        })
    }
    onMount(() => {
        void browser.runtime
            .getPlatformInfo()
            .then(info => (webSearchShown = webSearchAvailable(info.os)))
            .catch(() => {})
    })
    async function loadTrending() {
        try {
            trending = await sendRuntimeMessage<{ title: string; sourceId: string; count: number }[]>({
                type: "community:trending"
            })
        } catch {
            // Community offline / not configured - just no trending rail this visit.
        }
    }
    $effect(() => {
        // One load attempt per visit to the tab: the flag guards against re-firing while
        // we stay on the tab, and resets when we leave, so a failed first load retries on
        // the next visit (and a success revalidates cheaply via the cached handler).
        if (activeSection === "Discover") {
            if (!suggestionsRequestedForVisit) {
                suggestionsRequestedForVisit = true
                void loadSuggestions(false)
                void loadNextInSeries()
                void loadTrending()
                void loadWeebDiscover()
            }
        } else {
            suggestionsRequestedForVisit = false
            // Leaving Discover clears any "More like X" focus so returning shows the full
            // page, not a stale focused view from a "Find similar" click.
            discoverFocus = null
        }
    })
    // "Next in your series" lives in the Library header: load it once per Library visit.
    let seriesRequestedForVisit = $state(false)
    let seriesPopOpen = $state(false)
    $effect(() => {
        if (activeSection === "Library") {
            if (!seriesRequestedForVisit) {
                seriesRequestedForVisit = true
                void loadNextInSeries()
            }
        } else {
            seriesRequestedForVisit = false
            seriesPopOpen = false
        }
    })
    $effect(() => {
        // Reveal the next page when the end-of-list sentinel scrolls into view. The effect
        // re-runs whenever the sentinel is (re)mounted; once every item is shown the
        // sentinel is removed from the DOM and this cleanup tears the observer down.
        const el = suggestionsSentinel
        if (!el) return
        const observer = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting) && suggestionsShown < restSuggestionsCount) {
                suggestionsShown = Math.min(suggestionsShown + SUGGESTIONS_PAGE, restSuggestionsCount)
            }
        })
        observer.observe(el)
        return () => observer.disconnect()
    })
    // Send the user to the global search prefilled with a suggestion's title so they can
    // add it from whichever mirror carries it.
    // Remaining fallback titles for the active suggestion search. A suggestion's AniList title
    // (often romaji for a Korean/Chinese series) frequently doesn't match how scanlation sites
    // index it, so we try english/romaji/synonyms in turn until a search returns results.
    let suggestionSearchQueue: string[] = []
    function findSuggestion(title: string, searchTitles?: string[]) {
        const list = (searchTitles && searchTitles.length > 0 ? searchTitles : [title])
            .map(t => t.trim())
            .filter(Boolean)
        const uniq = [...new Set(list)]
        activeSection = "Discover"
        suggestionSearchQueue = uniq.slice(1)
        browseQuery = uniq[0] ?? title
        doSearch()
    }
    // Quick-add a suggestion to the library as already-read/completed or plan-to-read, without
    // needing a source. Removes it from the on-screen list (now owned) and refreshes the
    // suggestions so the recommendation engine reweights against the updated taste profile.
    async function quickAddSuggestion(s: Suggestion, mode: "read" | "planning") {
        sugMenuFor = null
        try {
            const res = await sendRuntimeMessage<{ added: boolean }>({
                type: "library:quick-add",
                anilistId: s.anilistId,
                title: s.title,
                ...(s.coverUrl ? { coverUrl: s.coverUrl } : {}),
                // s.genres is a Svelte $state proxy array; spread to a plain array so
                // runtime.sendMessage can structured-clone it ("Proxy could not be cloned").
                ...(s.genres ? { genres: [...s.genres] } : {}),
                mode
            })
            const label = mode === "read" ? "already read" : "plan-to-read"
            showSugToast(res.added ? `Added “${s.title}” to ${label}` : `“${s.title}” is already in your library`)
            quickAddedIds.add(s.anilistId)
            suggestions = suggestions.filter(x => x.anilistId !== s.anilistId)
            void loadSuggestions(true)
        } catch (cause) {
            showSugToast(`Add failed: ${cause instanceof Error ? cause.message : String(cause)}`)
        }
    }
    // "Not interested": hide a suggestion so the engine never surfaces it again. Remove it
    // from the on-screen list immediately and offer an Undo - a mis-click shouldn't cost the
    // pick permanently. Undo re-shows it on the next refresh.
    async function hideSuggestion(s: Suggestion) {
        sugMenuFor = null
        suggestions = suggestions.filter(x => x.anilistId !== s.anilistId)
        try {
            await sendRuntimeMessage<{ hidden: number }>({ type: "suggestions:hide", anilistId: s.anilistId })
            showSugToast(`Hidden “${s.title}”`, {
                label: "Undo",
                run: () => {
                    void sendRuntimeMessage({ type: "suggestions:unhide", anilistId: s.anilistId })
                        .then(() => loadSuggestions(false))
                        .catch(() => {})
                }
            })
        } catch (cause) {
            showSugToast(`Couldn't hide: ${cause instanceof Error ? cause.message : String(cause)}`)
        }
    }
    // Flip the "mix it up" ordering and re-render from the (cheap, cached) handler so the
    // change is visible immediately without a fresh AniList fetch.
    async function toggleDiversify() {
        await updateSetting({ discoverDiversify: !(settings?.discoverDiversify ?? true) })
        void loadSuggestions(false)
    }
    function suggestionWhy(s: Suggestion): string {
        if (s.reasons.length > 0) return `Recommended because you read ${s.reasons.slice(0, 2).join(", ")}`
        if (s.genres && s.genres.length > 0) return `Matches genres you read: ${s.genres.slice(0, 2).join(", ")}`
        return "Recommended for you"
    }
    // Library-derived genre profile for the Stats tab and the Suggestions podium. Each
    // title contributes once per distinct genre (case-insensitive); the first-seen casing
    // is kept for display, and up to three owning titles are collected as examples.
    const genreBreakdown = $derived.by(() => {
        const counts = new Map<string, { name: string; count: number; titles: string[] }>()
        for (const m of library) {
            const seen = new Set<string>()
            for (const genre of m.genres ?? []) {
                const key = genre.toLocaleLowerCase("en")
                if (seen.has(key)) continue
                seen.add(key)
                const entry = counts.get(key)
                if (entry) {
                    entry.count += 1
                    if (entry.titles.length < 3) entry.titles.push(m.title)
                } else {
                    counts.set(key, { name: genre, count: 1, titles: [m.title] })
                }
            }
        }
        return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    })
    // The user's strongest genres, used to highlight matched-genre chips on the podium.
    const topGenreKeys = $derived(new Set(genreBreakdown.slice(0, 10).map(g => g.name.toLocaleLowerCase("en"))))
    function matchedGenres(s: Suggestion): string[] {
        if (!s.genres) return []
        return s.genres.filter(g => topGenreKeys.has(g.toLocaleLowerCase("en"))).slice(0, 3)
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
    // Focus mode: "Find similar" on a library title opens Discover scoped to that title's
    // picks (the suggestions whose `reasons` cite it). Null = the full Discover page.
    let discoverFocus = $state<string | null>(null)
    const focusedSuggestions = $derived(
        discoverFocus ? suggestions.filter(s => s.reasons.includes(discoverFocus as string)) : []
    )
    function discoverSimilarTo(title: string) {
        discoverFocus = title
        activeSection = "Discover"
        suggestionsShown = SUGGESTIONS_PAGE
        if (!suggestionsRequestedForVisit && suggestions.length === 0) void loadSuggestions(false)
    }
    function clearDiscoverFocus() {
        discoverFocus = null
    }
    async function executeClear(scope: "history" | "all") {
        clearWorking = true
        try {
            await sendRuntimeMessage({ type: scope === "all" ? "library:clear" : "library:clear-history" })
            if (scope === "all") {
                library = []
            }
            clearConfirm = ""
        } finally {
            clearWorking = false
        }
    }

    async function reloadCommunityProfile() {
        communityProfile = await sendRuntimeMessage<CommunityProfile>({ type: "community:status" }).catch(
            () => communityProfile
        )
    }

    let communitySyncing = $state(false)
    async function syncNow() {
        communitySyncing = true
        try {
            await sendRuntimeMessage({ type: "community:sync" })
            await reloadCommunityProfile()
        } catch {
        } finally {
            communitySyncing = false
        }
    }

    async function registerCommunity() {
        const name = communityUsernameInput.trim()
        if (!name) return
        communityRegisterError = ""
        const allowed = allowCommunityData(true)
        try {
            if (!(await allowed)) return
            communityProfile = await sendRuntimeMessage<CommunityProfile>({
                type: "community:register",
                username: name
            })
            communityUsernameInput = ""
            // Sync fires immediately on registration; re-fetch after a short delay to pick up stats
            setTimeout(() => void reloadCommunityProfile(), 4000)
        } catch (e) {
            communityRegisterError = e instanceof Error ? e.message : "Registration failed"
        }
    }

    const UPDATES_INITIAL = 50
    let updatesLimit = $state(UPDATES_INITIAL)
    const updatedManga = $derived(library.filter(m => !isSeedData(m) && hasUpdates(m)))
    const pagedUpdates = $derived(updatedManga.slice(0, updatesLimit))
    let expandedUpdates = $state(new Set<string>())
    let updatesNewChapters = $state<Record<string, Array<{ id: string; title: string; sortKey: number; url: string }>>>(
        {}
    )

    async function loadNewChapters(mangaId: string) {
        if (updatesNewChapters[mangaId]) return
        try {
            const chapters = await sendRuntimeMessage<
                Array<{ id: string; title: string; sortKey: number; url: string }>
            >({
                type: "updates:new-chapters",
                mangaId
            })
            updatesNewChapters[mangaId] = chapters
        } catch {
            updatesNewChapters[mangaId] = []
        }
    }

    function toggleUpdate(mangaId: string) {
        const next = new Set(expandedUpdates)
        if (next.has(mangaId)) {
            next.delete(mangaId)
            // Clear cached chapters so re-opening always fetches fresh data
            const { [mangaId]: _dropped, ...rest } = updatesNewChapters
            updatesNewChapters = rest
        } else {
            next.add(mangaId)
            void loadNewChapters(mangaId)
        }
        expandedUpdates = next
    }

    // Search results grouped by source, with display name + homepage from the registry.
    const sourceMeta = $derived(new Map(sourcesList.map(s => [s.id, s])))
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

    // Labels a verified official site, never by name. Uses the baked allowlist - fine for labeling, and
    // avoids pulling the background's merged list into the app.
    function isOfficialUrl(url: string): boolean {
        try {
            return isVerifiedOfficialHost(new URL(url).hostname, OFFICIAL_SITES_DEFAULT)
        } catch {
            return false
        }
    }
    const achievementsByCategory = $derived.by(() => {
        const groups = new Map<string, NonNullable<typeof stats>["achievements"]>()
        for (const a of stats?.achievements ?? []) {
            const key = a.category ?? "General"
            const arr = groups.get(key) ?? []
            arr.push(a)
            groups.set(key, arr)
        }
        return [...groups.entries()]
    })

    function openSourceSite(src: { homepage?: string; domains: string[] }) {
        openExternal(src.homepage ?? (src.domains[0] ? `https://${src.domains[0]}` : undefined))
    }

    const searchDisabledSet = $derived(new Set(searchDisabledSourceIds))
    const searchCapableSources = $derived(sourcesList.filter(s => s.canSearch))
    const searchEnabledCount = $derived(searchCapableSources.filter(s => !searchDisabledSet.has(s.id)).length)

    async function toggleSourceSearch(src: { id: string }) {
        const next = searchDisabledSet.has(src.id)
            ? searchDisabledSourceIds.filter(id => id !== src.id)
            : [...searchDisabledSourceIds, src.id]
        searchDisabledSourceIds = next
        await updateSetting({ searchDisabledSourceIds: next })
    }

    async function enableAllSearch() {
        searchDisabledSourceIds = []
        await updateSetting({ searchDisabledSourceIds: [] })
    }

    async function disableAllSearch() {
        const next = searchCapableSources.map(s => s.id)
        searchDisabledSourceIds = next
        await updateSetting({ searchDisabledSourceIds: next })
    }

    // Display-only ordering for the Sources page - registration order in
    // packages/sources/src/index.ts stays untouched for anything that depends on it.
    const sourcesListOrdered = $derived([...sourcesList].sort((a, b) => a.position - b.position))

    type SourcePing = "live" | "gated" | "dead" | "moved" | "unknown"
    let pingState = $state<Map<string, SourcePing>>(new Map())
    let pinging = $state(false)
    // Set once the first check settles, success or not, so opening Sources checks once and a failing check
    // waits for "Re-check all" instead of running again.
    let pingedOnce = $state(false)

    async function pingSources() {
        if (untrack(() => pinging)) return
        pinging = true
        try {
            const res = await sendRuntimeMessage<Array<{ id: string; status: SourcePing }>>({
                type: "sources:ping"
            })
            pingState = new Map(res.map(r => [r.id, r.status]))
        } catch {
            // reachability is best-effort
        } finally {
            pinging = false
            pingedOnce = true
        }
    }

    $effect(() => {
        if (activeSection === "Sources" && !pingedOnce && (sourcesList.length > 0 || orderedSourceInfos.length > 0))
            untrack(() => void pingSources())
    })

    let sourceMenuId = $state<string | null>(null)
    let showAddSiteHelp = $state(false)
    const sourceMetaById = $derived(new Map(sourcesList.map(s => [s.id, s])))
    const unusedSources = $derived.by(() => {
        const used = new Set(orderedSourceInfos.map(i => i.id))
        return sourcesListOrdered.filter(s => !used.has(s.id))
    })
    const relinkBySource = $derived(new Map(Object.entries(updateStatus?.needsRelink ?? {})))
    const relinkTotal = $derived([...relinkBySource.values()].reduce((sum, n) => sum + n, 0))
    const updateProblems = $derived(groupUpdateProblems(updateStatus, profileHealth))
    const updatesNeedFixing = $derived(hasFixItWork(updateProblems))
    const fixProblemCount = $derived(countFixProblems(updateProblems, fixHidden))
    const relinkTitleRows = $derived(relinkCandidates(updateProblems))
    const relinkCount = $derived(Math.max(relinkTitleRows.length, relinkTotal))
    const sourcesProblemCount = $derived(Math.max(fixProblemCount, relinkTotal))
    const onFixUpdates = $derived(activeSection === "Sources" && sourcesPage === "fix")
    const lastCheckLine = $derived(
        updateStatus?.checkedAt
            ? updateStatus.scheduled
                ? `Last scheduled run ${new Date(updateStatus.checkedAt).toLocaleString()} - ${updateStatus.checked} of ${updateStatus.eligible ?? updateStatus.checked} titles checked, ${updateStatus.updated} updated, ${updateStatus.failed} failed`
                : `Last checked ${new Date(updateStatus.checkedAt).toLocaleString()} - ${updateStatus.updated} updated, ${updateStatus.failed} failed`
            : ""
    )
    const unreachableSourceLabels = $derived(
        orderedSourceInfos.filter(i => pingState.get(i.id) === "dead").map(i => i.label)
    )
    const UPDATE_INTERVAL_WORDS: Record<number, string> = {
        5: "every 5 min",
        10: "every 10 min",
        15: "every 15 min",
        30: "every 30 min",
        60: "every hour",
        180: "every 3 h",
        360: "every 6 h",
        720: "every 12 h",
        1440: "once a day"
    }
    const scheduleSummary = $derived(
        updateIntervalSelection === 0
            ? "New chapters are only checked when you press Check all."
            : `Titles you're reading are checked for new chapters ${UPDATE_INTERVAL_WORDS[updateIntervalSelection] ?? "on a schedule"}.`
    )
    function sourceHealthLabel(status: SourcePing | undefined): string {
        if (status === "live") return "Reachable"
        if (status === "gated") return "Loads in a tab"
        if (status === "dead") return "Not reachable"
        if (status === "moved") return "Moved elsewhere"
        if (status === "unknown") return "No address to check"
        return "Not checked yet"
    }
    function showSourceTitles(id: string) {
        sourceMenuId = null
        sourceFilter = id
        activeSection = "Library"
    }
    $effect(() => {
        if (!sourceMenuId) return
        const close = (event: Event) => {
            if (!(event.target instanceof Element && event.target.closest(".source-menu-wrap"))) sourceMenuId = null
        }
        const escape = (event: KeyboardEvent) => {
            if (event.key === "Escape") sourceMenuId = null
        }
        document.addEventListener("click", close)
        document.addEventListener("keydown", escape)
        return () => {
            document.removeEventListener("click", close)
            document.removeEventListener("keydown", escape)
        }
    })
</script>

<svelte:window onkeydown={onGlobalKey} bind:innerWidth={windowWidth} />

{#if confirmLinkHandle !== null}
    <div class="confirm-link-overlay" role="dialog" aria-modal="true" aria-label="Confirm account link">
        <div class="confirm-link-card">
            {#if confirmLinkOutcome === null}
                <h2>Link this account?</h2>
                <p>
                    Link StoryHoard to <strong>{confirmLinkHandle || "this account"}</strong>? Your library will sync to
                    it. Only continue if this is your account.
                </p>
                <div class="confirm-link-actions">
                    <button type="button" disabled={confirmLinkBusy} onclick={() => void confirmLink()}>
                        {confirmLinkBusy ? "Linking…" : "Link account"}
                    </button>
                    <button
                        type="button"
                        class="btn-outline"
                        disabled={confirmLinkBusy}
                        onclick={() => void cancelLink()}>
                        Not me / cancel
                    </button>
                </div>
            {:else if confirmLinkOutcome === "linked"}
                <h2>Account linked</h2>
                <p>StoryHoard is now linked to <strong>{confirmLinkHandle}</strong>.</p>
                <div class="confirm-link-actions">
                    <button type="button" onclick={() => (confirmLinkHandle = null)}>Done</button>
                </div>
            {:else if confirmLinkOutcome === "cancelled"}
                <h2>Not linked</h2>
                <p>No account was linked. You can link one any time from Settings.</p>
                <div class="confirm-link-actions">
                    <button type="button" onclick={() => (confirmLinkHandle = null)}>Close</button>
                </div>
            {:else}
                <h2>Link failed</h2>
                <p>That link could not be completed. Please try again from the welcome page.</p>
                <div class="confirm-link-actions">
                    <button type="button" onclick={() => (confirmLinkHandle = null)}>Close</button>
                </div>
            {/if}
        </div>
    </div>
{/if}

<div class="shell" class:sidebar-collapsed={sidebarCollapsed}>
    <aside class="app-sidebar">
        <div class="brand">
            <img src="/icons/icon_48.png" alt="" />
            <span class="brand-name">Story<strong>Hoard</strong></span>
            <button
                type="button"
                class="sidebar-toggle"
                aria-expanded={!sidebarCollapsed}
                aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                onclick={onSidebarToggle}>
                <NavIcon name={sidebarCollapsed ? "Expand" : "Collapse"} />
            </button>
        </div>
        <nav aria-label="Main navigation" bind:this={mainNav}>
            {#each sections as section}
                <button
                    type="button"
                    class:active={activeSection === section}
                    aria-current={activeSection === section ? "page" : undefined}
                    onclick={() => (activeSection = section)}>
                    <NavIcon name={section} />
                    <span class="rail-label">{section}</span>
                    {#if section === "Sources" && sourcesProblemCount > 0}
                        <span
                            class="nav-badge"
                            data-sources-badge
                            title={sourcesProblemCount === 1
                                ? "1 title needs a fix"
                                : `${sourcesProblemCount} titles need a fix`}
                            >{sourcesProblemCount > 99 ? "99+" : sourcesProblemCount}</span>
                    {/if}
                </button>
                {#if section === "Activity" && showCommunityLink}
                    <button
                        type="button"
                        class="nav-external"
                        onclick={openWeebSite}
                        title={sidebarCollapsed ? undefined : "Open weeb.ltd"}>
                        <NavIcon name="Community" />
                        <span class="rail-label">Community</span>
                        <span class="nav-ext-arrow" aria-hidden="true">↗</span>
                    </button>
                {/if}
            {/each}
        </nav>
        <div class="sidebar-footer">
            <div class="scales-indicator" class:unlinked={!accountLinked}>
                <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                    style="flex-shrink:0"
                    ><circle cx="8" cy="8" r="6" /><path d="M18.09 10.37A6 6 0 1 1 10.34 18" /><path
                        d="M7 6h1v4" /><path d="m16.71 13.88.7.71-2.82 2.82" /></svg>
                <span class="scales-count">{accountLinked ? scalesBalance : 0}</span>
                {#if !accountLinked}<span class="scales-state">not linked</span>{/if}
                <span class="scales-tip" role="tooltip">
                    <strong>Scales</strong> are weeb.ltd reward coins. Earn them by reading and tracking your manga,
                    then spend them in the Scales shop.
                    {#if !accountLinked}
                        Join weeb.ltd and link your account below to collect and see your balance.
                    {/if}
                </span>
            </div>
            <span class="sidebar-version">v{currentVersion}{buildId ? ` · ${buildId}` : ""}</span>
            <button
                type="button"
                class="signin-btn signin-footer"
                class:linked={accountLinked}
                onclick={() => (accountLinked ? void openAccount() : startSignIn())}>
                <NavIcon name={accountLinked ? "Account" : "SignIn"} size={16} />
                <span class="rail-label"
                    >{#if accountLinked}{accountProfile?.name ?? "Account"}{:else}Sign in{/if}</span>
            </button>
            <button
                type="button"
                class="discord-btn"
                onclick={() => void browser.tabs.create({ url: "https://discord.gg/VKTvvg2sVJ" })}>
                <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    aria-hidden="true"
                    style="flex-shrink:0"
                    ><path
                        d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z" /></svg>
                <span class="rail-label">Join Discord</span>
            </button>
            <button type="button" class="kofi-btn" onclick={() => void browser.tabs.create({ url: AMR_KOFI_URL })}>
                <span aria-hidden="true">☕</span>
                <span class="rail-label">Support on Ko-fi</span>
            </button>
            {#if showCommunityLink}
                <button type="button" class="weeb-btn" onclick={openWeebSite}>
                    <span aria-hidden="true">🌐</span>
                    <span class="rail-label">weeb.ltd</span>
                </button>
            {/if}
        </div>
    </aside>

    <main class:full={activeSection === "Discover" || activeSection === "Settings"}>
        {#if !onFixUpdates && siteGateNotice.length > 0}
            {@const waiting = siteGateNotice.reduce((n, row) => n + row.count, 0)}
            <div class="slim-notice" role="status" data-site-gate-notice>
                <span class="slim-notice-dot" aria-hidden="true"></span>
                <span class="slim-notice-text"
                    >{waiting} title{waiting === 1 ? "" : "s"} update once you open {siteGateNotice.length === 1
                        ? "their site"
                        : "their sites"}.</span>
                {#if siteGateNotice.length === 1}
                    <button type="button" class="btn-sm" onclick={() => openExternal(siteGateNotice[0]!.openUrl)}
                        >Open site</button>
                {/if}
                <button type="button" class="btn-sm btn-outline" onclick={() => openSourcesPage("fix")}>Details</button>
                <button
                    type="button"
                    class="slim-notice-close"
                    aria-label="Close this notice"
                    onclick={() => hideSiteGateNotice(siteGateNotice.map(row => row.origin))}>×</button>
            </div>
        {/if}
        {#if !onFixUpdates && reconnectTitleCount > 0 && !reconnectNoticeDismissed && !libraryAccessShown}
            <div class="announce announce-info" role="status" data-reconnect-notice>
                <div class="announce-body">
                    <strong>Turn your sites back on</strong>
                    <span
                        >{reconnectTitleCount} title{reconnectTitleCount === 1 ? " is" : "s are"} waiting for {reconnectTitleCount ===
                        1
                            ? "its"
                            : "their"} site. One click on the next page turns each site back on.</span>
                </div>
                <div class="announce-actions">
                    <button type="button" class="btn-sm" onclick={() => openSourcesPage("fix")}>Show me</button>
                    <button type="button" class="btn-sm btn-outline" onclick={() => (reconnectNoticeDismissed = true)}
                        >Later</button>
                </div>
            </div>
        {/if}
        {#if showSyncDataPrompt}
            <div class="announce announce-warning" role="status">
                <div class="announce-body">
                    <strong>Firefox needs your permission to sync</strong>
                    <span
                        >Your weeb.ltd account sync, GitHub backup and AniList list sync send your reading history
                        (titles, chapter links and progress). Nothing is sent until you allow it.</span>
                </div>
                <button type="button" class="btn-sm" onclick={() => void allowSyncData()}>Allow</button>
            </div>
        {/if}
        <UsageNotice onsettings={next => (settings = next)} onsettled={shown => (usageNoticeShown = shown)} />
        {#if showConsentCard}
            <div class="consent-card" role="region" aria-label="Community features" bind:this={consentCard}>
                <div class="consent-body">
                    <p class="consent-title">Community features</p>
                    <p class="muted">{CONSENT_SUMMARY}</p>
                    <button type="button" class="link-btn" onclick={() => (consentExpand = !consentExpand)}>
                        {consentExpand ? "Hide details" : "Details"}
                    </button>
                    {#if consentExpand}
                        <ul class="policy-list">
                            {#each DATA_COLLECTED as item}<li>{item}</li>{/each}
                        </ul>
                        <p class="muted">
                            Full policy in Settings, or at
                            <a href={POLICY_URL} target="_blank" rel="noopener noreferrer">{POLICY_URL}</a>.
                        </p>
                    {/if}
                </div>
                <div class="consent-actions">
                    <button type="button" class="consent-accept" onclick={() => void acceptConsent()}>Turn on</button>
                    <button type="button" class="btn-sm btn-outline" onclick={() => void declineConsent()}
                        >No thanks</button>
                </div>
            </div>
        {/if}
        {#each visibleAnnouncements as a (a.id)}
            <div class="announce announce-{a.level}" role="status">
                <div class="announce-body">
                    <strong>{a.title}</strong>
                    <span>{a.body}</span>
                </div>
                <button
                    type="button"
                    class="announce-dismiss"
                    aria-label="Dismiss"
                    onclick={() => void dismissAnnouncement(a.id)}>✕</button>
            </div>
        {/each}
        {#if canSelfUpdate && extensionUpdate?.available && !updateBannerDismissed}
            <div class="update-banner" role="alert">
                <span>StoryHoard <strong>v{extensionUpdate.latestVersion}</strong> is available.</span>
                {#if extensionUpdate.downloadUrl}
                    <button type="button" class="btn-sm" onclick={() => void downloadUpdate()}>
                        Download Chrome build
                    </button>
                {/if}
                <button
                    type="button"
                    class="btn-outline btn-sm"
                    onclick={() => openExternal(extensionUpdate!.releaseUrl)}>
                    View release ↗
                </button>
                <button type="button" class="btn-outline btn-sm" onclick={() => (updateBannerDismissed = true)}>
                    Dismiss
                </button>
                {#if updateDownloadHint}
                    <span class="update-hint">{updateDownloadHint}</span>
                {/if}
            </div>
        {/if}
        {#if firefoxUpdateNudge && extensionUpdate}
            <div class="update-banner" role="alert" data-testid="firefox-update-nudge">
                <span>
                    StoryHoard <strong>v{extensionUpdate.latestVersion}</strong> is ready, but Firefox is waiting for you
                    to approve it.
                </span>
                <button type="button" class="btn-sm" onclick={() => openExternal(extensionUpdate!.releaseUrl)}>
                    Finish update
                </button>
                <button type="button" class="btn-outline btn-sm" onclick={dismissFirefoxUpdate}>Not now</button>
                <span class="update-hint">
                    Firefox shows what the new version needs and asks you to approve it. On a computer you can also
                    accept it from the Firefox menu (≡).
                </span>
            </div>
        {/if}

        {#if showRestoreBanner}
            <div class="restore-banner" role="alert">
                <span>
                    <strong>Your library appears empty.</strong> You have a Gist backup configured - restore it now?
                    {#if syncMessage && !syncing}<br /><span class="muted">{syncMessage}</span>{/if}
                </span>
                <button type="button" class="btn-sm" disabled={syncing} onclick={() => void pullSync()}>
                    {syncing ? "Restoring…" : "Restore from Gist"}
                </button>
                <button type="button" class="btn-outline btn-sm" onclick={() => (restoreBannerDismissed = true)}>
                    Dismiss
                </button>
            </div>
        {/if}

        <!-- StoryHoard does not search reading sites. This hands the name to the browser instead: its own search
             engine where it has a search API, and a copy to paste into its search bar where it has none
             (Firefox for Android). -->
        {#snippet webSearchRow(item: { title: string; mediaType: CatalogMediaType | null })}
            {@const text = webSearchText(item)}
            {#if text}
                <div class="where-web">
                    {#if webSearchShown}
                        <button type="button" class="btn-sm btn-quiet" onclick={() => searchTheWeb(item)}
                            >Search the web ↗</button>
                        <span class="where-web-hint">Your browser's own search engine, for “{text}”</span>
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
                {#if webSearchMessage}<p class="where-empty">{webSearchMessage}</p>{/if}
            {/if}
        {/snippet}
        {#snippet sugActions(s: Suggestion)}
            <div class="sug-actions">
                <button
                    type="button"
                    class="btn-sm sug-find-btn"
                    onclick={() => findSuggestion(s.title, s.searchTitles)}>Find</button>
                <button
                    type="button"
                    class="btn-sm sug-more-btn"
                    aria-haspopup="menu"
                    aria-expanded={sugMenuFor === s.anilistId}
                    onclick={() => (sugMenuFor = sugMenuFor === s.anilistId ? null : s.anilistId)}>More ▾</button>
                {#if sugMenuFor === s.anilistId}
                    <div class="sug-menu" role="menu">
                        <button
                            type="button"
                            role="menuitem"
                            onclick={() => {
                                sugMenuFor = null
                                findSuggestion(s.title, s.searchTitles)
                            }}>Find on a source</button>
                        <button type="button" role="menuitem" onclick={() => void quickAddSuggestion(s, "read")}
                            >Mark as already read</button>
                        <button type="button" role="menuitem" onclick={() => void quickAddSuggestion(s, "planning")}
                            >Add to plan-to-read</button>
                        <button
                            type="button"
                            role="menuitem"
                            class="sug-menu-danger"
                            onclick={() => void hideSuggestion(s)}>Not interested</button>
                    </div>
                {/if}
            </div>
        {/snippet}
        {#snippet sugCard(s: Suggestion)}
            <article class="disc-card">
                <div class="poster-wrap">
                    <button type="button" class="poster" onclick={() => findSuggestion(s.title, s.searchTitles)}>
                        {#if s.coverUrl}<img
                                src={proxiedCoverUrl(s.coverUrl)}
                                alt={s.title}
                                loading="lazy"
                                decoding="async" />{:else}<span
                                class="cover-initial"
                                style="--ph-hue:{coverHue(s.title)}">{s.title[0]}</span
                            >{/if}
                        {#if s.community}
                            <div class="poster-badges"><span class="updated-chip">Readers also read</span></div>
                        {/if}
                    </button>
                </div>
                <p class="poster-title">{s.title}</p>
                <p class="poster-sub muted">{suggestionWhy(s)}</p>
                {@render sugActions(s)}
            </article>
        {/snippet}
        {#if activeSection === "Discover"}
            {#if !hasPermission && !onboardingDismissed}
                <div class="onboarding">
                    <h2>Welcome to StoryHoard</h2>
                    <p class="muted">
                        Track and read manga from many sources - everything stays local in your browser.
                    </p>
                    <ol class="onboarding-steps">
                        <li>Grant access to the manga sites you use.</li>
                        <li>Open a chapter and click “Read in StoryHoard”, or paste a chapter URL below.</li>
                        <li>Search across every source, or set up Gist sync under Data.</li>
                    </ol>
                    <div class="onboarding-actions">
                        <button type="button" onclick={() => void onboardGrant()}>Grant source access</button>
                        <button type="button" class="btn-outline" onclick={() => void dismissOnboarding()}>
                            Maybe later
                        </button>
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
                    placeholder="Search every source for a title…"
                    aria-label="Search all sources" />
                <button type="submit" disabled={searchLoading || !browseQuery.trim()}>
                    {searchLoading ? "Searching…" : "Search"}
                </button>
            </form>
            {#if searchActive}
                <!-- Results live in a popover over the page, not inline, so a long result list
                     no longer shoves the Discover shelves down. Clicking the dim backdrop or the
                     close button (or emptying the field) returns to the normal Discover page. -->
                <div class="search-overlay">
                    <button type="button" class="search-backdrop" aria-label="Close search" onclick={clearSearch}
                    ></button>
                    <div class="search-popover" aria-label="Search results">
                        <button type="button" class="search-close" aria-label="Close search" onclick={clearSearch}
                            >×</button>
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
                                                    {#if isLastRead}<span class="chapter-lastread-badge">Last read</span
                                                        >{/if}
                                                </p>
                                                <button type="button" onclick={() => void readChapter(ch.url)}
                                                    >Read</button>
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
                                        <h2
                                            class="title-hero-name"
                                            id="title-view-name"
                                            tabindex="-1"
                                            bind:this={titleHeading}>
                                            {title.title}
                                        </h2>
                                        {#if title.altTitles.length > 0}
                                            <p class="title-hero-alt">{title.altTitles.slice(0, 3).join(" · ")}</p>
                                        {/if}
                                        <div class="title-add">
                                            {#if owned}
                                                <button type="button" class="btn-sm btn-quiet" disabled
                                                    >✓ In your library</button>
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
                                            {#each titleFacts(title) as fact (fact)}<span class="title-chip"
                                                    >{fact}</span
                                                >{/each}
                                            {#each title.genres.slice(0, 5) as genre (genre)}<span
                                                    class="title-chip title-chip-soft">{genre}</span
                                                >{/each}
                                        </div>
                                    </div>
                                </div>

                                <h3 class="where-heading">Where to read</h3>
                                {#if selectedTitleOffer}
                                    {@const offer = selectedTitleOffer}
                                    <div class="where-row where-official">
                                        <span class="where-badge">Official</span>
                                        <span class="where-site"
                                            >{offer.name}{offer.format ? ` · ${offer.format}` : ""}</span>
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
                                    On your sites
                                    {#if searchLoading}<span class="where-progress"
                                            >checking {searchSettled}/{searchTotal}…</span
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
                                            >{siteChaptersText(
                                                siteChapters[resultKey(result)],
                                                result.latestChapter
                                            )}</span>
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
                                {:else}
                                    {#if !searchLoading}
                                        <p class="where-empty">Not found on your sites under this name.</p>
                                    {/if}
                                {/each}

                                {#if readingHosts.length > 0}
                                    <p class="where-label">Search a site yourself</p>
                                    <div class="title-chips" data-site-search-chips>
                                        {#each allSiteChips ? readingHosts : readingHosts.slice(0, SITE_CHIPS_SHOWN) as host (host)}
                                            <button
                                                type="button"
                                                class="title-chip title-chip-link"
                                                onclick={() => openExternal(siteSearchUrl(host, title.title))}
                                                >{host} ↗</button>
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
                                {@render webSearchRow(title)}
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
                                        Title search is unavailable right now. Try again in a moment, or see what your
                                        sites have below.
                                        <button
                                            type="button"
                                            class="link-btn"
                                            onclick={() => void runCatalogSearch(browseQuery.trim())}>Try again</button>
                                    </p>
                                {:else if !catalogLoading}
                                    <p class="where-empty">No titles found for “{browseQuery.trim()}”.</p>
                                    {@render webSearchRow({ title: browseQuery.trim(), mediaType: null })}
                                {/if}
                                <button
                                    type="button"
                                    class="search-all-sites"
                                    onclick={() => (showAllSiteResults = true)}>
                                    Not here? See every result from your sites
                                    <span class="search-all-count"
                                        >{searchLoading ? `${searchResults.length}…` : searchResults.length}</span>
                                </button>
                            </div>
                        {:else}
                            <button type="button" class="search-back" onclick={() => (showAllSiteResults = false)}
                                >← Titles</button>
                            {#if otherNames.length > 0}
                                <p class="search-other-names">
                                    <span class="muted">Also known as:</span>
                                    {#each otherNames as name (name)}
                                        <button type="button" class="link-btn" onclick={() => searchOtherName(name)}
                                            >{name}</button>
                                    {/each}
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
                                                            disabled={bestInLibrary ||
                                                                addingResultKey === resultKey(work.best)}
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
                                                            <div
                                                                style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">
                                                                {#each work.members as member, i (member.sourceId + ":" + member.sourceMangaId)}
                                                                    {@const inLibrary = resultInLibrary(member)}
                                                                    {@const official = isOfficialUrl(member.url)}
                                                                    <span
                                                                        style="display:inline-flex;align-items:center;gap:2px">
                                                                        <button
                                                                            type="button"
                                                                            class="btn-sm"
                                                                            disabled={inLibrary ||
                                                                                addingResultKey === resultKey(member)}
                                                                            title={inLibrary
                                                                                ? "Already in your library"
                                                                                : "Add this version (Ctrl-click or middle-click to open on site)"}
                                                                            onclick={e => activateResult(e, member)}
                                                                            onauxclick={e =>
                                                                                auxActivateResult(e, member)}>
                                                                            {inLibrary ? "✓ " : ""}{official
                                                                                ? "Official"
                                                                                : "Version " + (i + 1)}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            class="btn-sm"
                                                                            title="Open on site"
                                                                            aria-label="Open this version on site"
                                                                            onclick={() => void openResult(member)}
                                                                            >↗</button>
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
                                                <span class="muted"
                                                    >{results.length} result{results.length === 1 ? "" : "s"}</span>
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
                                                                        alt={result.title} />{:else}<span
                                                                        >{result.title[0]}</span
                                                                    >{/if}
                                                            </div>
                                                            <div class="result-info">
                                                                <p class="result-title">{result.title}</p>
                                                                <p class="muted">
                                                                    {#if result.latestChapter}latest ch {result.latestChapter}{:else}-{/if}
                                                                </p>
                                                            </div>
                                                            <div
                                                                style="display:flex;gap:6px;align-items:center;flex-shrink:0">
                                                                <button
                                                                    type="button"
                                                                    disabled={inLibrary ||
                                                                        addingResultKey === resultKey(result)}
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
                                <p class="muted">No results across any source.</p>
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
                                        Open any title to add it to your library or see where to read or buy it. Once
                                        your library has a few titles, Discover picks for you.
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
                        <p class="muted">
                            Couldn't reach AniList for recommendations right now. Try Refresh again later.
                        </p>
                    {:else}
                        <div class="disc-empty">
                            {#if !accountLinked}
                                <div class="disc-signup">
                                    <p class="disc-signup-title">Never lose your library</p>
                                    <p class="muted">
                                        A free weeb.ltd account syncs your list across devices and keeps an automatic
                                        cloud backup, so a reinstall or new browser never loses your progress.
                                    </p>
                                    <button type="button" onclick={startSignIn}>Create a free account</button>
                                </div>
                            {/if}
                            {#if discoverColdStart && weebRails.length > 0}
                                <h2>Bring a list you already have</h2>
                                <p class="muted">
                                    Recommendations grow from what you read. Import your list, or add a few titles from
                                    above.
                                </p>
                            {:else if !discoverColdStart}
                                <h2>No picks for you yet</h2>
                                <p class="muted">
                                    Discover picks from your titles once they are matched on AniList. That happens in
                                    the background; connecting your AniList list matches them faster.
                                </p>
                            {:else}
                                <h2>Start your library</h2>
                                <p class="muted">
                                    Recommendations grow from what you read. Add one of these editor picks to get going,
                                    or bring a list you already have.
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
                                <button type="button" class="btn-sm" onclick={() => (activeSection = "Data")}>
                                    Import a backup (JSON)
                                </button>
                                <button type="button" class="btn-sm" onclick={() => (activeSection = "Data")}>
                                    Connect an AniList list
                                </button>
                                <button type="button" class="btn-sm" onclick={() => (activeSection = "Sources")}>
                                    Browse sources
                                </button>
                            </div>
                            <p class="muted disc-empty-hint">
                                Or use the search box above to find any title across every source.
                            </p>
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
                            oninput={() => (suggestionsShown = SUGGESTIONS_PAGE)} />
                        <label class="sug-control">
                            <span>Sort</span>
                            <select bind:value={sugSort} onchange={() => (suggestionsShown = SUGGESTIONS_PAGE)}>
                                <option value="score">Best match</option>
                                <option value="frequency">Most recommended</option>
                                <option value="title">Title A-Z</option>
                            </select>
                        </label>
                        <label class="sug-control sug-toggle">
                            <input
                                type="checkbox"
                                bind:checked={sugCommunityOnly}
                                onchange={() => (suggestionsShown = SUGGESTIONS_PAGE)} />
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
                                {#each filteredSuggestions.slice(3, 3 + suggestionsShown) as s (s.anilistId)}
                                    {@render sugCard(s)}
                                {/each}
                            </div>
                            {#if suggestionsShown < restSuggestionsCount}
                                <div bind:this={suggestionsSentinel} class="suggestions-sentinel">
                                    <button
                                        type="button"
                                        class="btn-sm"
                                        onclick={() =>
                                            (suggestionsShown = Math.min(
                                                suggestionsShown + SUGGESTIONS_PAGE,
                                                restSuggestionsCount
                                            ))}>
                                        Load more ({restSuggestionsCount - suggestionsShown} remaining)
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
                        Rails powered by <button type="button" class="link-btn" onclick={openWeebSite}>weeb.ltd</button
                        >.
                        {#if visibleNextInSeries.length > 0}Sequels to series you read are in Library, under Next in
                            your series.{/if}
                    </p>
                {/if}
            {/if}
        {:else if activeSection === "Library"}
            {#if libraryAccessShown}
                <div class="update-banner" role="status" data-library-site-access>
                    <span>{libraryAccessText}</span>
                    <button
                        type="button"
                        class="btn-sm"
                        disabled={libraryAccessBusy}
                        onclick={() => void allowLibraryAccess()}>
                        {libraryAccessBusy ? "Turning on…" : "Allow access"}
                    </button>
                    <button type="button" class="btn-outline btn-sm" onclick={() => (libraryAccessHidden = true)}>
                        Not now
                    </button>
                    {#if libraryAccessNote}<span class="update-hint">{libraryAccessNote}</span>{/if}
                </div>
            {/if}
            {#if selectMode}
                <div class="lib-ctxbar" role="group" aria-label="Selected titles">
                    <span class="lib-ctx-n" aria-live="polite">{selectedIds.size} selected</span>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={visibleLibrary.length === 0}
                        onclick={toggleSelectAllVisible}>
                        {allVisibleSelected ? "Deselect all" : `Select all ${pagedLibrary.length}`}
                    </button>
                    <input
                        class="lib-ctx-tags"
                        bind:value={bulkCategory}
                        placeholder="Tags (comma-separated)…"
                        aria-label="Bulk tags" />
                    <button
                        type="button"
                        class="btn-sm"
                        disabled={selectedIds.size === 0 || !bulkCategory.trim() || bulkWorking}
                        onclick={() => void bulkAddCategory()}>Add tags</button>
                    <select
                        class="lib-ctx-select"
                        aria-label="Set status for selected"
                        disabled={selectedIds.size === 0 || bulkWorking}
                        onchange={e => {
                            const v = e.currentTarget.value
                            e.currentTarget.value = ""
                            if (v) void bulkStatus(v as "on-hold" | "planning" | "dropped" | "clear")
                        }}>
                        <option value="">Set status…</option>
                        <option value="on-hold">On Hold</option>
                        <option value="planning">Plan to read</option>
                        <option value="dropped">Dropped</option>
                        <option value="clear">Clear status</option>
                    </select>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={selectedIds.size === 0 || bulkWorking}
                        title="Set each selected title's progress to its latest chapter"
                        onclick={() => void bulkCaughtUp()}>{bulkWorking ? "Working…" : "Mark caught up"}</button>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={selectedIds.size === 0 || bulkWorking}
                        onclick={() => void bulkManual(true)}>{bulkWorking ? "Working…" : "Mark manual"}</button>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={selectedIds.size === 0 || bulkWorking}
                        onclick={() => void bulkManual(false)}>{bulkWorking ? "Working…" : "Unmark manual"}</button>
                    <button
                        type="button"
                        class="btn-sm lib-ctx-remove confirm-remove-btn"
                        class:armed={bulkRemoveArmed}
                        disabled={selectedIds.size === 0 || bulkWorking}
                        onclick={requestBulkRemove}
                        >{bulkWorking
                            ? "Working…"
                            : bulkRemoveArmed
                              ? `Confirm remove ${selectedIds.size}`
                              : "Remove"}</button>
                    {#if bulkRemoveArmed && !bulkWorking}
                        <button type="button" class="btn-sm btn-outline" onclick={disarmBulkRemove}>Cancel</button>
                    {/if}
                    <span class="lib-ctx-gap"></span>
                    <button type="button" class="btn-sm btn-quiet lib-ctx-done" onclick={clearSelection}>Done</button>
                    {#if selectedIds.size === 0}<p class="muted lib-ctx-note">Click titles to pick them.</p>{/if}
                    {#if bulkMessage}<p class="notice lib-ctx-note" role="status" aria-live="polite">
                            {bulkMessage}
                        </p>{/if}
                </div>
            {:else}
                <div class="lib-bar">
                    <div class="lib-search">
                        <svg class="lib-ic" viewBox="0 0 24 24" aria-hidden="true"
                            ><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
                        <input
                            class="lib-search-input"
                            type="search"
                            bind:value={query}
                            onkeydown={e => {
                                if (e.key === "Enter") {
                                    e.preventDefault()
                                    searchSourcesFor(query)
                                }
                            }}
                            aria-label="Search library"
                            aria-describedby="lib-search-hint"
                            placeholder="Search your library" />
                        <span id="lib-search-hint" class="lib-search-hint" class:typing={query.length > 0}
                            ><kbd>Enter</kbd> searches all sources</span>
                    </div>
                    <div class="lib-seg" role="group" aria-label="View">
                        <button
                            type="button"
                            class:on={libraryView === "grid"}
                            aria-pressed={libraryView === "grid"}
                            onclick={() => (libraryView = "grid")}
                            ><svg class="lib-ic sm" viewBox="0 0 24 24" aria-hidden="true"
                                ><rect x="4" y="4" width="7" height="7" rx="1"></rect><rect
                                    x="13"
                                    y="4"
                                    width="7"
                                    height="7"
                                    rx="1"></rect
                                ><rect x="4" y="13" width="7" height="7" rx="1"></rect><rect
                                    x="13"
                                    y="13"
                                    width="7"
                                    height="7"
                                    rx="1"></rect
                                ></svg
                            >Grid</button>
                        <button
                            type="button"
                            class:on={libraryView === "list"}
                            aria-pressed={libraryView === "list"}
                            onclick={() => (libraryView = "list")}
                            ><svg class="lib-ic sm" viewBox="0 0 24 24" aria-hidden="true"
                                ><path d="M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1"></path></svg
                            >List</button>
                    </div>
                    <select
                        class="lib-sort"
                        aria-label="Sort library"
                        bind:value={librarySort}
                        onchange={persistLibrarySort}>
                        {#each LIBRARY_SORTS as [value, label] (value)}
                            <option {value}>{label}</option>
                        {/each}
                    </select>
                    <button
                        type="button"
                        class="lib-filter-btn"
                        class:active={showFiltersPanel || libraryFilterCount > 0}
                        bind:this={filterButtonEl}
                        aria-haspopup="dialog"
                        aria-expanded={showFiltersPanel}
                        onclick={() => (showFiltersPanel ? closeFilterSheet(false) : (showFiltersPanel = true))}>
                        <svg class="lib-ic" viewBox="0 0 24 24" aria-hidden="true"
                            ><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"></path><circle cx="16" cy="6" r="2"
                            ></circle
                            ><circle cx="10" cy="12" r="2"></circle><circle cx="18" cy="18" r="2"></circle></svg>
                        Filter{#if libraryFilterCount > 0}<span class="count-pill"
                                ><span class="visually-hidden">, </span>{libraryFilterCount}<span
                                    class="visually-hidden">
                                    active</span
                                ></span
                            >{/if}
                    </button>
                    <div class="lib-tools">
                        <button
                            type="button"
                            class="lib-iconbtn"
                            bind:this={toolsButtonEl}
                            aria-label="Library tools"
                            aria-haspopup="menu"
                            aria-expanded={toolsOpen}
                            onclick={() => (toolsOpen = !toolsOpen)}
                            ><svg class="lib-ic" viewBox="0 0 24 24" aria-hidden="true"
                                ><circle cx="5" cy="12" r="1.2"></circle><circle cx="12" cy="12" r="1.2"></circle
                                ><circle cx="19" cy="12" r="1.2"></circle></svg
                            ></button>
                        {#if toolsOpen}
                            <div
                                class="lib-menu lib-tools-menu"
                                role="menu"
                                tabindex="-1"
                                aria-label="Library tools"
                                use:focusFirstItem
                                onkeydown={e => menuKeydown(e, closeToolsMenu)}>
                                <button type="button" role="menuitem" onclick={startSelecting}>Select titles</button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onclick={() => {
                                        showAddUrl = true
                                        toolsOpen = false
                                        void refreshAllSites()
                                    }}>Add chapter by URL</button>
                                {#if allCategories.length > 0}
                                    <button
                                        type="button"
                                        role="menuitem"
                                        onclick={() => {
                                            manageTags = !manageTags
                                            toolsOpen = false
                                        }}>{manageTags ? "Hide tag manager" : "Manage tags"}</button>
                                {/if}
                                <span class="lib-menu-sep" role="separator"></span>
                                <button
                                    type="button"
                                    role="menuitem"
                                    disabled={refreshingCovers || !hasPermission}
                                    title={hasPermission ? "Fetch missing covers" : "Grant source access first"}
                                    onclick={() => {
                                        void backfillCovers()
                                        closeToolsMenu()
                                    }}>
                                    {refreshingCovers
                                        ? coverProgress
                                            ? `Fetching… ${coverProgress.done}/${coverProgress.total}`
                                            : "Fetching…"
                                        : missingCoverCount > 0
                                          ? `Missing covers (${missingCoverCount})`
                                          : "Refresh covers"}
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    title="Fetch genres, covers and publication status for titles missing them"
                                    onclick={() => {
                                        void backfillMetadata()
                                        closeToolsMenu()
                                    }}>Fill genres &amp; metadata</button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    disabled={relinkScopeIds.length === 0}
                                    onclick={() => {
                                        libScanIds = relinkScopeIds
                                        activeSection = "Data"
                                        toolsOpen = false
                                    }}>
                                    Find better sources ({relinkScopeIds.length})
                                </button>
                                {#if duplicateGroups.length > 0}
                                    <button
                                        type="button"
                                        role="menuitem"
                                        onclick={() => {
                                            showDuplicates = !showDuplicates
                                            toolsOpen = false
                                        }}>Duplicates ({duplicateGroups.length})</button>
                                {/if}
                                <span class="lib-menu-sep" role="separator"></span>
                                <button
                                    type="button"
                                    role="menuitem"
                                    disabled={library.length === 0}
                                    onclick={() => {
                                        surpriseMe()
                                        toolsOpen = false
                                    }}>🎲 Surprise me</button>
                            </div>
                        {/if}
                    </div>
                    {#if showFiltersPanel}
                        <div class="lib-sheet-scrim" aria-hidden="true"></div>
                        <div
                            class="lib-sheet"
                            role="dialog"
                            aria-modal={sheetIsModal}
                            aria-labelledby="lib-sheet-h"
                            tabindex="-1"
                            bind:this={filterSheetEl}
                            use:focusFirstItem
                            onkeydown={sheetKeydown}
                            onfocusout={sheetFocusOut}>
                            <div class="lib-sheet-h">
                                <h2 id="lib-sheet-h">Filter</h2>
                                <button
                                    type="button"
                                    class="lib-iconbtn"
                                    aria-label="Close filters"
                                    onclick={() => closeFilterSheet()}
                                    ><svg class="lib-ic" viewBox="0 0 24 24" aria-hidden="true"
                                        ><path d="M6 6l12 12M18 6L6 18"></path></svg
                                    ></button>
                            </div>
                            <div class="lib-sheet-b">
                                <div class="lib-grp" role="group" aria-labelledby="lib-grp-status">
                                    <p class="lib-gh" id="lib-grp-status">Status</p>
                                    <div class="lib-opts">
                                        {#each [...TAB_STATUSES, ...MORE_STATUSES] as f (f)}
                                            <button
                                                type="button"
                                                class="chip"
                                                class:active={libraryFilter === f}
                                                aria-pressed={libraryFilter === f}
                                                onclick={() => (libraryFilter = f)}
                                                >{statusLabel(f)}<span class="chip-count">{statusCounts[f] ?? 0}</span
                                                ></button>
                                        {/each}
                                    </div>
                                </div>
                                {#if allCategories.length > 0}
                                    <div class="lib-grp" role="group" aria-labelledby="lib-grp-tags">
                                        <p class="lib-gh">
                                            <span id="lib-grp-tags">Tags</span>
                                            <button
                                                type="button"
                                                class="btn-sm btn-quiet lib-gh-act"
                                                onclick={() => {
                                                    manageTags = true
                                                    closeFilterSheet()
                                                }}>Manage</button>
                                        </p>
                                        <div class="lib-opts">
                                            {#each allCategories as cat (cat)}
                                                <button
                                                    type="button"
                                                    class="chip"
                                                    class:active={categoryFilter === cat}
                                                    aria-pressed={categoryFilter === cat}
                                                    onclick={() => (categoryFilter = categoryFilter === cat ? "" : cat)}
                                                    >{cat}<span class="chip-count">{tagFacetCounts[cat] ?? 0}</span
                                                    ></button>
                                            {/each}
                                        </div>
                                    </div>
                                {/if}
                                {#if allGenres.length > 0}
                                    <div class="lib-grp" role="group" aria-labelledby="lib-grp-genre">
                                        <p class="lib-gh" id="lib-grp-genre">Genre</p>
                                        <div class="lib-opts">
                                            {#each shownGenres as genre (genre)}
                                                <button
                                                    type="button"
                                                    class="chip"
                                                    class:active={genreFilter === genre}
                                                    aria-pressed={genreFilter === genre}
                                                    onclick={() => (genreFilter = genreFilter === genre ? "" : genre)}
                                                    >{genre}<span class="chip-count"
                                                        >{genreFacetCounts[genre] ?? 0}</span
                                                    ></button>
                                            {/each}
                                            {#if allGenres.length > GENRES_SHOWN}
                                                <button
                                                    type="button"
                                                    class="chip lib-chip-more"
                                                    aria-expanded={showAllGenres}
                                                    onclick={() => (showAllGenres = !showAllGenres)}
                                                    >{showAllGenres
                                                        ? "Fewer"
                                                        : `+${allGenres.length - GENRES_SHOWN} more`}</button>
                                            {/if}
                                        </div>
                                    </div>
                                {/if}
                                <div class="lib-grp" role="group" aria-labelledby="lib-grp-rating">
                                    <p class="lib-gh" id="lib-grp-rating">Rating and freshness</p>
                                    <div class="lib-opts" role="group" aria-label="Minimum rating">
                                        {#each [0, 1, 2, 3, 4, 5] as r (r)}
                                            <button
                                                type="button"
                                                class="chip"
                                                class:active={ratingFilter === r}
                                                aria-pressed={ratingFilter === r}
                                                onclick={() => (ratingFilter = r)}
                                                >{r === 0 ? "Any rating" : r === 5 ? "5" : `${r}+`}</button>
                                        {/each}
                                    </div>
                                    <div class="lib-opts" role="group" aria-label="Updated since">
                                        {#each [0, 7, 30, 90] as d (d)}
                                            <button
                                                type="button"
                                                class="chip"
                                                class:active={updatedSinceFilter === d}
                                                aria-pressed={updatedSinceFilter === d}
                                                onclick={() => (updatedSinceFilter = d)}
                                                >{d === 0 ? "Updated any time" : `${d} days`}</button>
                                        {/each}
                                    </div>
                                </div>
                                {#if librarySources.length > 0}
                                    <div class="lib-grp" role="group" aria-labelledby="lib-grp-source">
                                        <p class="lib-gh" id="lib-grp-source">Source</p>
                                        <div class="lib-opts">
                                            <button
                                                type="button"
                                                class="chip"
                                                class:active={!sourceFilter}
                                                aria-pressed={!sourceFilter}
                                                onclick={() => (sourceFilter = "")}>Any</button>
                                            {#each librarySources as sid (sid)}
                                                <button
                                                    type="button"
                                                    class="chip"
                                                    class:active={sourceFilter === sid}
                                                    aria-pressed={sourceFilter === sid}
                                                    onclick={() => (sourceFilter = sourceFilter === sid ? "" : sid)}
                                                    >{sourceName(sid)}<span class="chip-count"
                                                        >{sourceFacetCounts[sid] ?? 0}</span
                                                    ></button>
                                            {/each}
                                        </div>
                                    </div>
                                {/if}
                                <div class="lib-grp lib-grp-last" role="group" aria-labelledby="lib-grp-display">
                                    <p class="lib-gh" id="lib-grp-display">Display</p>
                                    <div class="lib-display">
                                        <label class="lib-field">
                                            <span class="muted">Sort</span>
                                            <select bind:value={librarySort} onchange={persistLibrarySort}>
                                                {#each LIBRARY_SORTS as [value, label] (value)}
                                                    <option {value}>{label}</option>
                                                {/each}
                                            </select>
                                        </label>
                                        <label class="lib-field">
                                            <span class="muted">Per page</span>
                                            <select aria-label="Items per page" bind:value={libraryPageSize}>
                                                {#each [10, 15, 20, 50, 100] as n (n)}
                                                    <option value={n}>{n}</option>
                                                {/each}
                                                <option value={SHOW_ALL_PER_PAGE}>All</option>
                                            </select>
                                        </label>
                                        <div class="lib-field">
                                            <span class="muted" id="lib-view-l">View</span>
                                            <div class="lib-seg" role="group" aria-labelledby="lib-view-l">
                                                <button
                                                    type="button"
                                                    class:on={libraryView === "grid"}
                                                    aria-pressed={libraryView === "grid"}
                                                    onclick={() => (libraryView = "grid")}>Grid</button>
                                                <button
                                                    type="button"
                                                    class:on={libraryView === "list"}
                                                    aria-pressed={libraryView === "list"}
                                                    onclick={() => (libraryView = "list")}>List</button>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            <div class="lib-sheet-f">
                                <button
                                    type="button"
                                    class="btn-outline"
                                    disabled={libraryFilterCount === 0}
                                    onclick={clearAdvancedFilters}>Clear all</button>
                                <button type="button" onclick={() => closeFilterSheet()}>
                                    Show {visibleLibrary.length} title{visibleLibrary.length === 1 ? "" : "s"}
                                </button>
                            </div>
                        </div>
                    {/if}
                </div>
            {/if}
            <div class="lib-tabs">
                <div class="lib-tablist" role="tablist" aria-label="Status">
                    {#each TAB_STATUSES as f, i (f)}
                        <button
                            type="button"
                            role="tab"
                            class="lib-tab"
                            class:on={libraryFilter === f}
                            aria-selected={libraryFilter === f}
                            tabindex={libraryFilter === f || (moreStatusActive && i === 0) ? 0 : -1}
                            onclick={() => (libraryFilter = f)}
                            onkeydown={e => tabKeydown(e, i)}
                            >{statusLabel(f)} <span class="lib-count">{statusCounts[f] ?? 0}</span></button>
                    {/each}
                </div>
                <div class="lib-more">
                    <button
                        type="button"
                        class="lib-tab"
                        class:on={moreStatusActive}
                        bind:this={moreButtonEl}
                        aria-haspopup="menu"
                        aria-expanded={moreStatusOpen}
                        onclick={() => (moreStatusOpen = !moreStatusOpen)}>
                        {#if moreStatusActive}{statusLabel(libraryFilter)}
                            <span class="lib-count">{statusCounts[libraryFilter] ?? 0}</span>{:else}More{/if}<svg
                            class="lib-ic sm"
                            viewBox="0 0 24 24"
                            aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>
                    </button>
                    {#if moreStatusOpen}
                        <div
                            class="lib-menu lib-more-menu"
                            role="menu"
                            tabindex="-1"
                            aria-label="More statuses"
                            use:focusFirstItem
                            onkeydown={e => menuKeydown(e, closeMoreMenu)}>
                            {#each MORE_STATUSES as f (f)}
                                <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={libraryFilter === f}
                                    onclick={() => {
                                        libraryFilter = f
                                        closeMoreMenu()
                                    }}
                                    ><span>{statusLabel(f)}</span><span class="lib-count">{statusCounts[f] ?? 0}</span
                                    ></button>
                            {/each}
                        </div>
                    {/if}
                </div>
            </div>
            <div class="lib-tokens">
                {#if selectMode && query.trim()}
                    <button
                        type="button"
                        class="lib-token"
                        aria-label={`Clear search ${query.trim()}`}
                        onclick={() => {
                            query = ""
                            void tick().then(() =>
                                (
                                    document.querySelector<HTMLElement>(".lib-token") ??
                                    document.querySelector<HTMLElement>(".lib-ctx-done")
                                )?.focus()
                            )
                        }}
                        >Search:{query.trim()}<svg class="lib-ic xs" viewBox="0 0 24 24" aria-hidden="true"
                            ><path d="M6 6l12 12M18 6L6 18"></path></svg
                        ></button>
                {/if}
                {#each libraryTokens as t (t.key)}
                    <button
                        type="button"
                        class="lib-token"
                        aria-label={`Remove filter ${t.label}`}
                        onclick={() => {
                            clearFilterToken(t.key)
                            void tick().then(() =>
                                (document.querySelector<HTMLElement>(".lib-token") ?? filterButtonEl)?.focus()
                            )
                        }}
                        >{t.label}<svg class="lib-ic xs" viewBox="0 0 24 24" aria-hidden="true"
                            ><path d="M6 6l12 12M18 6L6 18"></path></svg
                        ></button>
                {/each}
                {#if libraryTokens.length > 0}
                    <button
                        type="button"
                        class="btn-sm btn-quiet lib-clear"
                        onclick={() => {
                            clearAdvancedFilters()
                            void tick().then(() => filterButtonEl?.focus())
                        }}>Clear all</button>
                {/if}
                <span class="lib-summary muted" aria-live="polite"
                    >{visibleLibrary.length} title{visibleLibrary.length === 1 ? "" : "s"} · {sortLabel(
                        librarySort
                    ).toLowerCase()}</span>
                {#if visibleNextInSeries.length > 0}
                    <div class="series-pop-wrap">
                        <button
                            type="button"
                            class="btn-sm btn-outline series-pop-btn"
                            aria-expanded={seriesPopOpen}
                            data-next-in-series
                            onclick={() => (seriesPopOpen = !seriesPopOpen)}>
                            Next in your series <span class="count-pill">{visibleNextInSeries.length}</span>
                        </button>
                        {#if seriesPopOpen}
                            <div class="series-pop" role="dialog" aria-label="Next in your series">
                                <div class="series-pop-head">
                                    <p class="muted">Other parts of series you read.</p>
                                    <button
                                        type="button"
                                        class="btn-sm btn-outline"
                                        onclick={() => (seriesPopOpen = false)}>Close</button>
                                </div>
                                <div class="series-pop-grid">
                                    {#each visibleNextInSeries as s (s.anilistId)}
                                        {@render sugCard(s)}
                                    {/each}
                                </div>
                            </div>
                        {/if}
                    </div>
                {/if}
            </div>
            {#if showAddUrl}
                <div class="lib-panel">
                    <div class="lib-panel-h">
                        <p class="row-label">Add chapter by URL</p>
                        <button
                            type="button"
                            class="btn-sm btn-quiet"
                            onclick={() => {
                                showAddUrl = false
                                addMessage = ""
                            }}>Close</button>
                    </div>
                    <form
                        class="url-form"
                        onsubmit={e => {
                            e.preventDefault()
                            void addByUrl()
                        }}>
                        <!-- svelte-ignore a11y_autofocus -->
                        <input
                            bind:value={addUrl}
                            type="url"
                            required
                            autofocus
                            aria-label="Chapter URL"
                            placeholder="Paste a chapter link..." />
                        <button type="submit" disabled={adding}>{adding ? "Adding..." : "Add"}</button>
                    </form>
                    {#if addMessage}<p class="notice">{addMessage}</p>{/if}
                </div>
            {/if}
            {#if manageTags}
                <div class="tag-manage">
                    <p class="muted search-hint">
                        Rename or delete a tag to update every title at once. Add tags per title from the ⋯ details
                        panel.
                    </p>
                    {#if tagCounts.length === 0}
                        <p class="muted">No tags yet. Open a title's details to add some.</p>
                    {:else}
                        <div class="tag-table">
                            {#each tagCounts as [tag, count] (tag)}
                                <div class="tag-row">
                                    <button
                                        type="button"
                                        class="tag-name"
                                        onclick={() => filterByTag(tag)}
                                        title="Filter library">{tag}</button>
                                    <span class="tag-count muted">{count} title{count === 1 ? "" : "s"}</span>
                                    <input
                                        class="tag-rename"
                                        value={tag}
                                        disabled={tagBusy}
                                        aria-label={`Rename ${tag}`}
                                        onchange={e => void renameTag(tag, e.currentTarget.value)} />
                                    <button
                                        type="button"
                                        class="btn-sm confirm-remove-btn"
                                        disabled={tagBusy}
                                        onclick={() => void deleteTag(tag)}>Delete</button>
                                </div>
                            {/each}
                        </div>
                    {/if}
                </div>
            {/if}
            {#if showDuplicates && duplicateGroups.length > 0}
                <div class="dup-panel">
                    <p class="row-label">Possible duplicates</p>
                    {#each duplicateGroups as group}
                        {@const primary = primaryOfGroup(group)}
                        {@const distinctTitles = [...new Set(group.map(m => m.title.trim()))]}
                        {@const groupKey = groupKeyOf(group)}
                        <div class="dup-group">
                            <span class="dup-title">{distinctTitles.join("  ·  ")}</span>
                            {#if distinctTitles.length > 1}
                                <span
                                    class="list-badge badge-warn"
                                    title="This group holds more than one distinct title - check before merging, they may be different series">
                                    {distinctTitles.length} titles
                                </span>
                            {/if}
                            <span class="muted">{group.map(m => sourceName(m.sourceId)).join(", ")}</span>
                            {#if primary}
                                <span
                                    class="list-badge badge-keep"
                                    title="This copy is kept; the rest are merged into it">
                                    Keeps: {sourceName(primary.sourceId)}
                                </span>
                            {/if}
                            <div class="dup-actions">
                                <button
                                    type="button"
                                    class="btn-sm"
                                    disabled={mergingGroups.has(groupKey)}
                                    aria-haspopup="menu"
                                    aria-expanded={dupMenuFor === groupKey}
                                    onclick={() => (dupMenuFor = dupMenuFor === groupKey ? null : groupKey)}>
                                    {mergingGroups.has(groupKey) ? "Merging…" : `Merge ${group.length} ▾`}
                                </button>
                                {#if dupMenuFor === groupKey}
                                    <div class="dup-menu" role="menu">
                                        <p class="dup-menu-head">Keep which copy?</p>
                                        {#each group as m (m.id)}
                                            <button
                                                type="button"
                                                role="menuitem"
                                                onclick={() => void mergeDuplicates(group, m.id)}>
                                                <span class="dup-menu-src">{sourceName(m.sourceId)}</span>
                                                {#if distinctTitles.length > 1}<span class="dup-menu-t">{m.title}</span
                                                    >{/if}
                                                {#if m.id === primary?.id}<span class="muted">suggested</span>{/if}
                                            </button>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        </div>
                    {/each}
                </div>
            {/if}
            {#if visibleLibrary.length === 0}
                <p class="muted" style="margin-top:16px">
                    {query || libraryFilter !== "all" ? "No titles match." : "Your library is empty."}
                </p>
                {#if query.trim()}
                    <button type="button" class="btn-sm" style="margin-top:8px" onclick={() => searchSourcesFor(query)}>
                        Search all sources for “{query.trim()}”
                    </button>
                {/if}
            {:else if libraryView === "grid"}
                <div class="poster-grid">
                    {#each pagedLibrary as manga (manga.id)}
                        <article class:selected={selectMode && selectedIds.has(manga.id)}>
                            <div class="poster-wrap">
                                <button
                                    type="button"
                                    class="poster"
                                    class:sample={isSeedData(manga)}
                                    onclick={e => read(manga, e)}
                                    onauxclick={e => read(manga, e)}>
                                    {#if (coverSrcs[manga.id] ?? manga.coverUrl) && !failedCovers.has(manga.id)}<img
                                            src={proxiedCoverUrl(coverSrcs[manga.id] ?? manga.coverUrl)}
                                            alt={manga.title}
                                            loading="lazy"
                                            decoding="async"
                                            data-source={manga.sourceId}
                                            class:nsfw-blur={manga.nsfw && (settings?.blurNsfw ?? true)}
                                            onerror={() => coverFailed(manga.id)} />{:else}<span
                                            class="cover-initial"
                                            class:loading={refreshingCovers}
                                            style="--ph-hue:{coverHue(manga.title)}"
                                            >{#if refreshingCovers}<CoverLoader />{:else}{manga.title[0]}{/if}</span
                                        >{/if}
                                    {#if isSeedData(manga)}<span class="sample-chip">Sample</span>{/if}
                                    <div class="poster-badges">
                                        {#if hasNoSite(manga)}<span class="nosite-chip">No site yet</span
                                            >{:else if manga.manualTracking}<span class="manual-chip">Manual</span>{/if}
                                        {#if !isSeedData(manga) && hasNewerChapters(manga)}
                                            <span class="new-chip">New ch</span>
                                        {:else if isRecentlyAdded(manga)}
                                            <span class="added-chip">New</span>
                                        {/if}
                                    </div>
                                </button>
                                <button
                                    type="button"
                                    class="poster-menu-btn"
                                    aria-label="Options"
                                    onclick={e => {
                                        e.stopPropagation()
                                        detailManga = manga
                                    }}>⋯</button>
                                {#if !isSeedData(manga)}
                                    <button
                                        type="button"
                                        class="poster-similar-btn"
                                        aria-label={`Find titles similar to ${manga.title}`}
                                        title="Find similar"
                                        onclick={e => {
                                            e.stopPropagation()
                                            discoverSimilarTo(manga.title)
                                        }}>≈</button>
                                {/if}
                                {#if selectMode}
                                    <span class="select-check" class:on={selectedIds.has(manga.id)} aria-hidden="true"
                                        >{selectedIds.has(manga.id) ? "✓" : ""}</span>
                                {/if}
                            </div>
                            <p class="poster-title">{manga.title}</p>
                            <p class="poster-sub muted">{faceStatus(manga)}</p>
                            {#if !neverRead(manga) || manga.latestChapterNumber !== undefined}
                                <p class="poster-chapter">
                                    {readChapterLabel(manga)}{#if manga.latestChapterNumber !== undefined}<span
                                            class="muted">
                                            / {manga.latestChapterNumber}</span
                                        >{/if}
                                </p>
                            {/if}
                            <div class="poster-rating" role="group" aria-label={`Rate ${manga.title}`}>
                                {#each [1, 2, 3, 4, 5] as star}
                                    <button
                                        type="button"
                                        class="star"
                                        class:filled={(manga.rating ?? 0) >= star}
                                        aria-label={`${star} star${star > 1 ? "s" : ""}`}
                                        aria-pressed={(manga.rating ?? 0) >= star}
                                        onclick={() => void rate(manga, star)}>★</button>
                                {/each}
                            </div>
                        </article>
                    {/each}
                </div>
            {:else}
                <div class="list-view">
                    {#each pagedLibrary as manga (manga.id)}
                        {@const status = effectiveReadingStatus(manga, { autoPauseDays, now: Date.now() })}
                        <div class="list-row" class:selected={selectMode && selectedIds.has(manga.id)}>
                            {#if selectMode}
                                <span
                                    class="select-check list-select-check"
                                    class:on={selectedIds.has(manga.id)}
                                    aria-hidden="true">{selectedIds.has(manga.id) ? "✓" : ""}</span>
                            {/if}
                            <button
                                type="button"
                                class="list-cover"
                                class:sample={isSeedData(manga)}
                                onclick={e => openSeriesPage(manga, e)}
                                onauxclick={e => openSeriesPage(manga, e)}
                                aria-label={`Open ${manga.title}`}>
                                {#if (coverSrcs[manga.id] ?? manga.coverUrl) && !failedCovers.has(manga.id)}<img
                                        src={proxiedCoverUrl(coverSrcs[manga.id] ?? manga.coverUrl)}
                                        alt=""
                                        loading="lazy"
                                        decoding="async"
                                        data-source={manga.sourceId}
                                        class:nsfw-blur={manga.nsfw && (settings?.blurNsfw ?? true)}
                                        onerror={() => coverFailed(manga.id)} />{:else}<span
                                        class="cover-initial"
                                        class:loading={refreshingCovers}
                                        style="--ph-hue:{coverHue(manga.title)}"
                                        >{#if refreshingCovers}<CoverLoader />{:else}{manga.title[0]}{/if}</span
                                    >{/if}
                            </button>
                            <div class="list-main">
                                <button type="button" class="list-title" onclick={() => openSeriesPage(manga)}
                                    >{manga.title}</button>
                                <p class="muted list-meta">
                                    {faceStatus(manga)}
                                    {#if hasNoSite(manga)}· no site yet{:else if manga.manualTracking}· manual{/if}
                                    {#if manga.notes}· 📝{/if}
                                </p>
                                {#if unresolvedIds.has(manga.id) || (!isSeedData(manga) && hasNewerChapters(manga)) || isRecentlyAdded(manga)}
                                    <div class="list-badges">
                                        {#if unresolvedIds.has(manga.id)}
                                            <span class="list-badge badge-unread">Needs relink</span>
                                        {/if}
                                        {#if !isSeedData(manga) && hasNewerChapters(manga)}
                                            <span class="list-badge badge-unread">New ch</span>
                                        {:else if isRecentlyAdded(manga)}
                                            <span class="list-badge badge-added">New</span>
                                        {/if}
                                    </div>
                                {/if}
                                {#if rowMessage && rowMessage.id === manga.id}
                                    <p class="muted list-rowmsg">{rowMessage.text}</p>
                                {/if}
                            </div>
                            <span class="list-status status-{status}">{status}</span>
                            <span class="list-progress">
                                {readChapterLabel(manga)}{#if manga.latestChapterNumber !== undefined}<span
                                        class="muted">
                                        / {manga.latestChapterNumber}</span
                                    >{/if}
                            </span>
                            <div class="list-actions">
                                <button
                                    type="button"
                                    class="btn-sm"
                                    disabled={rowBusy === manga.id || hasNoSite(manga)}
                                    title="Previous chapter"
                                    onclick={() => void openAdjacent(manga, "prev")}>‹ Prev</button>
                                <button
                                    type="button"
                                    class="btn-sm"
                                    disabled={rowBusy === manga.id || hasNoSite(manga)}
                                    title="Next chapter"
                                    onclick={() => void openAdjacent(manga, "next")}>
                                    {rowBusy === manga.id ? "…" : "Next ›"}
                                </button>
                                <button
                                    type="button"
                                    class="btn-sm"
                                    disabled={manga.latestChapterNumber === undefined ||
                                        statusOf(manga) === "completed"}
                                    title="Mark caught up to the latest chapter"
                                    onclick={() => void markCaughtUp(manga)}>Caught up</button>
                                <button type="button" class="btn-sm" onclick={() => (detailManga = manga)}>⋯</button>
                            </div>
                        </div>
                    {/each}
                </div>
            {/if}
            {#if visibleLibrary.length > libraryLimit}
                <div class="load-more">
                    <button type="button" class="btn-sm" onclick={() => (libraryLimit += libraryPageSize)}>
                        Load more ({visibleLibrary.length - libraryLimit} left)
                    </button>
                </div>
            {/if}
        {:else if activeSection === "Activity"}
            <div class="activity-tabs">
                <button type="button" class:active={activityTab === "Updates"} onclick={() => (activityTab = "Updates")}
                    >Reading</button>
                <button type="button" class:active={activityTab === "History"} onclick={() => (activityTab = "History")}
                    >History</button>
            </div>
            {#if activityTab === "Updates"}
                <div class="page-head no-title">
                    <button
                        type="button"
                        onclick={() => void checkForUpdates()}
                        disabled={checkingUpdates}
                        aria-busy={checkingUpdates}>
                        {checkingUpdates ? "Checking..." : "Check all"}
                    </button>
                </div>
                {#if librarySources.length > 1}
                    <div class="source-refresh">
                        <span class="muted">Refresh one source:</span>
                        {#each librarySources as src}
                            <button
                                type="button"
                                class="btn-sm"
                                disabled={checkingUpdates}
                                onclick={() => void checkForUpdates(src)}>
                                {sourceName(src)}
                            </button>
                        {/each}
                    </div>
                {/if}
                {#if updateProgress && (updateProgress.running || updateProgress.done > 0)}
                    <div class="update-progress-wrap">
                        <div class="progress-track">
                            <div class="progress-fill" style="width: {updateProgressPct}%"></div>
                        </div>
                        <div class="progress-meta">
                            <span class="progress-count">
                                {updateProgress.done} / {updateProgress.total} checked
                                {#if updateProgress.sourceId}
                                    <span class="muted">({sourceName(updateProgress.sourceId)})</span>
                                {/if}
                            </span>
                            {#if updateProgress.running && updateProgress.currentTitle}
                                <span class="progress-current muted"
                                    >- currently checking {updateProgress.currentTitle}</span>
                            {:else if !updateProgress.running}
                                <span class="progress-done">Done ✓</span>
                            {/if}
                        </div>
                    </div>
                {/if}
                <p class="muted" style="margin-bottom:20px">
                    {lastCheckLine || "No update check has run yet. Click Check all to scan for new chapters."}
                </p>
                {#if continueShelf.length > 0}
                    <section class="continue-shelf" aria-labelledby="continue-head" data-continue-shelf>
                        <h2 id="continue-head" class="activity-section-head">Continue reading</h2>
                        <div class="continue-grid">
                            {#each continueShelf as manga (manga.id)}
                                {@const latest = manga.latestChapterNumber}
                                {@const readTo = manga.lastReadChapterNumber}
                                {@const unread = unreadChapterCount(manga)}
                                <article class="continue-card">
                                    <button
                                        type="button"
                                        class="continue-cover"
                                        aria-label="Open {manga.title}"
                                        onclick={() => openRelinkTitle(manga.id)}>
                                        {#if coverSrcs[manga.id] ?? manga.coverUrl}
                                            <img src={proxiedCoverUrl(coverSrcs[manga.id] ?? manga.coverUrl)} alt="" />
                                        {:else}
                                            <span class="cover-initial" style="--ph-hue:{coverHue(manga.title)}"
                                                >{manga.title[0]}</span>
                                        {/if}
                                        <span class="continue-badge">{unread} new</span>
                                        {#if latest != null && readTo != null && latest > 0}
                                            <span class="continue-progress" aria-hidden="true"
                                                ><span style="width: {Math.min(100, (readTo / latest) * 100)}%"></span
                                                ></span>
                                        {/if}
                                    </button>
                                    <h3 class="continue-title" title={manga.title}>{manga.title}</h3>
                                    <p class="muted continue-meta">
                                        {#if readTo != null}
                                            Ch {readTo}{latest != null ? ` of ${latest}` : ""}
                                        {:else}
                                            Started{latest != null ? ` · ${latest} ch` : ""}
                                        {/if}
                                    </p>
                                    <button type="button" class="btn-sm continue-btn" onclick={() => read(manga)}>
                                        Continue
                                    </button>
                                </article>
                            {/each}
                        </div>
                    </section>
                {/if}
                <h2 class="activity-section-head">New chapters</h2>
                {#if library.length === 0}
                    <p class="muted">No manga in library to check.</p>
                {:else if updatedManga.length === 0}
                    {#if updateStatus?.checkedAt}
                        <p class="muted">
                            {updatesNeedFixing ? "Everything else is up to date." : "Everything is up to date."}
                        </p>
                    {/if}
                {:else}
                    <div class="update-groups">
                        {#each pagedUpdates as manga (manga.id)}
                            {@const open = expandedUpdates.has(manga.id)}
                            {@const titleNeverRead = neverRead(manga)}
                            {@const chapters = updatesNewChapters[manga.id]}
                            <div class="update-group" class:open>
                                <button type="button" class="update-group-head" onclick={() => toggleUpdate(manga.id)}>
                                    <div class="update-cover">
                                        {#if coverSrcs[manga.id] ?? manga.coverUrl}
                                            <img
                                                src={proxiedCoverUrl(coverSrcs[manga.id] ?? manga.coverUrl)}
                                                alt={manga.title} />
                                        {:else}
                                            <span class="cover-initial" style="--ph-hue:{coverHue(manga.title)}"
                                                >{manga.title[0]}</span>
                                        {/if}
                                    </div>
                                    <div class="update-info">
                                        <span class="update-title">{manga.title}</span>
                                        <span class="muted update-when"
                                            >{new Date(manga.updatedAt).toLocaleDateString()}</span>
                                    </div>
                                    {#if titleNeverRead}
                                        <span class="badge-unread">Unread</span>
                                    {:else if manga.latestChapterNumber != null && manga.lastReadChapterNumber != null}
                                        <span class="badge-new">
                                            +{Math.max(
                                                1,
                                                Math.round(manga.latestChapterNumber - manga.lastReadChapterNumber)
                                            )} ch
                                        </span>
                                    {:else}
                                        <span class="badge-new">New</span>
                                    {/if}
                                    <span class="update-caret">{open ? "▾" : "▸"}</span>
                                </button>
                                {#if open}
                                    <div class="update-chapters">
                                        {#if !chapters}
                                            <p class="muted update-loading">Loading…</p>
                                        {:else if chapters.length === 0}
                                            <p class="muted update-loading">
                                                No cached chapters - open the manga page to load them.
                                            </p>
                                        {:else}
                                            {#each chapters.slice().reverse() as ch (ch.id)}
                                                <div
                                                    class="update-chapter-row clickable"
                                                    role="button"
                                                    tabindex="0"
                                                    onclick={() => void readChapter(ch.url)}
                                                    onkeydown={e => e.key === "Enter" && void readChapter(ch.url)}>
                                                    <span class="update-ch-title">{ch.title}</span>
                                                    <span class="badge-new-sm">Read ›</span>
                                                </div>
                                            {/each}
                                        {/if}
                                    </div>
                                {/if}
                            </div>
                        {/each}
                    </div>
                    {#if updatedManga.length > updatesLimit}
                        <div class="load-more">
                            <button type="button" class="btn-sm" onclick={() => (updatesLimit += UPDATES_INITIAL)}>
                                Load more ({updatedManga.length - updatesLimit} left)
                            </button>
                        </div>
                    {/if}
                {/if}
                {#if fixProblemCount > 0}
                    <p class="muted activity-fix-link" data-activity-fix-link>
                        {fixProblemCount} title{fixProblemCount === 1 ? "" : "s"} couldn't update.
                        <button type="button" class="link-btn" onclick={() => openSourcesPage("fix")}
                            >Fix updates</button>
                    </p>
                {/if}
            {:else if activityTab === "History"}
                <div class="page-head no-title">
                    <button type="button" class="btn-sm" onclick={() => void loadHistory()}>Refresh</button>
                </div>
                {#if !historyLoaded}
                    <p class="muted">Loading…</p>
                {:else if historyGroups.length === 0}
                    <p class="muted">No reading activity yet. Open a chapter to start tracking.</p>
                {:else}
                    <div class="history-groups">
                        {#each historyGroups as group (group.mangaId)}
                            {@const open = expandedHistory.has(group.mangaId)}
                            {@const last = group.events[0]}
                            {@const siteUrl = last?.chapterUrl ?? last?.mangaUrl}
                            <div class="history-group" class:open>
                                <div class="history-group-head">
                                    <button
                                        type="button"
                                        class="history-caret"
                                        aria-label={open ? "Hide chapters" : "Show chapters"}
                                        aria-expanded={open}
                                        onclick={() => toggleHistoryGroup(group.mangaId)}>{open ? "▾" : "▸"}</button>
                                    {#if siteUrl}
                                        <button
                                            type="button"
                                            class="history-title history-open"
                                            title="Open on the site"
                                            onclick={() => void readChapter(siteUrl)}>{group.title}</button>
                                    {:else}
                                        <span class="history-title">{group.title}</span>
                                    {/if}
                                    <span class="muted history-count">{group.events.length}</span>
                                    <span class="muted history-when">
                                        {last
                                            ? `${last.type === "completed" ? "read" : "started"} ${last.chapterNumber != null ? `ch ${last.chapterNumber} · ` : ""}${new Date(group.latest).toLocaleDateString()}`
                                            : ""}
                                    </span>
                                </div>
                                {#if open}
                                    <div class="history-events">
                                        {#each group.events as event}
                                            {@const eventUrl = event.chapterUrl ?? event.mangaUrl}
                                            <div
                                                class="history-row"
                                                class:clickable={!!eventUrl}
                                                role={eventUrl ? "button" : undefined}
                                                tabindex={eventUrl ? 0 : undefined}
                                                onclick={() => eventUrl && void readChapter(eventUrl)}
                                                onkeydown={e =>
                                                    e.key === "Enter" && eventUrl && void readChapter(eventUrl)}>
                                                <span class="history-dot" class:done={event.type === "completed"}
                                                ></span>
                                                <span class="history-ev-title">
                                                    {event.chapterNumber != null
                                                        ? `Chapter ${event.chapterNumber}`
                                                        : (event.chapterTitle ?? "Chapter")}
                                                </span>
                                                <span class="muted">
                                                    {event.type === "completed" ? "Completed" : "Started"}
                                                </span>
                                                <span class="muted history-when">
                                                    {new Date(event.occurredAt).toLocaleString()}
                                                </span>
                                            </div>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        {/each}
                    </div>
                {/if}
            {/if}
        {:else if activeSection === "Stats"}
            <div class="stat-row">
                <div class="stat-box"><strong>{stats?.completedChapters ?? 0}</strong><span>Completed</span></div>
                <div class="stat-box"><strong>{stats?.mangaCount ?? 0}</strong><span>Saved</span></div>
                <div class="stat-box">
                    <strong>{stats?.readingDays ?? 0}</strong><span>Active days (all-time)</span>
                </div>
            </div>
            <div class="stat-row">
                <div class="stat-box"><strong>{stats?.currentStreak ?? 0}</strong><span>Day streak</span></div>
                <div class="stat-box"><strong>{stats?.longestStreak ?? 0}</strong><span>Longest streak</span></div>
                <div class="stat-box"><strong>{stats?.chaptersThisWeek ?? 0}</strong><span>This week</span></div>
            </div>
            <div class="stat-row">
                <div class="stat-box"><strong>{stats?.completedSeries ?? 0}</strong><span>Series done</span></div>
                <div class="stat-box"><strong>{stats?.sourcesUsed ?? 0}</strong><span>Sources</span></div>
                <div class="stat-box"><strong>{stats?.downloadedChapters ?? 0}</strong><span>Offline</span></div>
                <div class="stat-box"><strong>{stats?.ratedCount ?? 0}</strong><span>Rated</span></div>
            </div>
            <div class="stat-row">
                <div class="stat-box">
                    <strong>
                        {#if (stats?.estimatedMinutes ?? 0) >= 60}
                            {Math.round((stats?.estimatedMinutes ?? 0) / 60)}h
                        {:else}
                            {stats?.estimatedMinutes ?? 0}m
                        {/if}
                    </strong>
                    <span>Time read</span>
                </div>
                <div class="stat-box"><strong>{stats?.minutesThisWeek ?? 0}m</strong><span>This week</span></div>
            </div>
            {#if settings && settings.dailyGoal > 0}
                {@const today = stats?.chaptersToday ?? 0}
                {@const pct = Math.min(100, Math.round((today / settings.dailyGoal) * 100))}
                <div class="goal-card">
                    <div class="goal-head">
                        <span class="row-label">Today's goal</span>
                        <span class="muted"
                            >{today} / {settings.dailyGoal} chapters{today >= settings.dailyGoal ? " ✓" : ""}</span>
                    </div>
                    <div class="goal-bar"><div class="goal-fill" style="width:{pct}%"></div></div>
                </div>
            {/if}
            <p class="shelf-label" style="margin-top:24px">Top genres</p>
            {#if genreBreakdown.length === 0}
                <p class="muted">Genres fill in as titles are enriched.</p>
            {:else}
                {@const topCount = genreBreakdown[0]?.count ?? 1}
                <div class="insights-genre-grid">
                    {#each genreBreakdown.slice(0, 10) as g, i}
                        <div class="genre-entry">
                            <div class="genre-bar-row">
                                <span class="genre-label">{g.name}</span>
                                <div class="genre-bar-track">
                                    <div
                                        class="genre-bar-fill"
                                        style="width:{topCount > 0 ? Math.round((g.count / topCount) * 100) : 0}%">
                                    </div>
                                </div>
                                <span class="genre-count muted">{g.count}</span>
                            </div>
                            {#if i < 5}
                                <p class="genre-examples muted">{g.titles.join(", ")}</p>
                            {/if}
                        </div>
                    {/each}
                </div>
            {/if}

            <p class="shelf-label" style="margin-top:24px">Reading activity</p>
            <ActivityHeatmap data={activity} />

            <p class="muted" style="margin-top:24px">
                {stats?.achievements.filter(a => a.unlocked).length ?? 0} / {stats?.achievements.length ?? 0} unlocked
            </p>
            {#each achievementsByCategory as [category, items]}
                <p class="shelf-label ach-category">
                    {category}
                    <span class="muted">{items.filter(a => a.unlocked).length}/{items.length}</span>
                </p>
                <div class="achievement-list">
                    {#each items as a}
                        <div class="achievement" class:unlocked={a.unlocked}>
                            <span class="ach-icon">{a.unlocked ? "★" : "☆"}</span>
                            <div class="ach-body">
                                <p class="ach-title">{a.title}</p>
                                <p class="muted">{a.description}</p>
                                {#if !a.unlocked}
                                    <div class="progress-track">
                                        <div
                                            class="progress-fill"
                                            style="width:{a.target > 0
                                                ? Math.min(100, (a.progress / a.target) * 100)
                                                : 0}%">
                                        </div>
                                    </div>
                                    <span class="ach-progress muted">{a.progress} / {a.target}</span>
                                {/if}
                            </div>
                        </div>
                    {/each}
                </div>
            {/each}

            {#if analyticsSummary}
                <p class="shelf-label" style="margin-top:32px">
                    Usage insights <span class="muted">(last {analyticsSummary.days} days)</span>
                </p>
                <div class="stat-row">
                    <div class="stat-box">
                        <strong>{analyticsSummary.captureOk}</strong><span>Chapters captured</span>
                    </div>
                    <div class="stat-box">
                        <strong>{analyticsSummary.readerRate}%</strong><span>Opened to read</span>
                    </div>
                    <div class="stat-box">
                        <strong>{analyticsSummary.onSiteTrack}</strong><span>Marked on-site</span>
                    </div>
                    <div class="stat-box" class:stat-warn={analyticsSummary.errorRate > 10}>
                        <strong>{analyticsSummary.errorRate}%</strong><span>Capture error rate</span>
                    </div>
                </div>
                <div class="stat-row">
                    <div class="stat-box">
                        <strong>{analyticsSummary.directResolves}</strong><span>Direct resolves</span>
                    </div>
                    <div class="stat-box" class:stat-warn={analyticsSummary.tabResolves > 0}>
                        <strong>{analyticsSummary.tabResolves}</strong><span>Tab fallbacks (CF)</span>
                    </div>
                </div>
                {#if analyticsSummary.topSources.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Top sources</p>
                    <div class="insights-list">
                        {#each analyticsSummary.topSources as s}
                            <div class="insights-row">
                                <span class="insights-label">{sourceName(s.sourceId)}</span>
                                <span class="insights-count">{s.count}</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.topErrors.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Sources with errors</p>
                    <div class="insights-list">
                        {#each analyticsSummary.topErrors as s}
                            <div class="insights-row insights-row-warn">
                                <span class="insights-label">{sourceName(s.sourceId)}</span>
                                <span class="insights-count">{s.count} errors</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.errorTypes.length > 0}
                    <p class="shelf-label" style="margin-top:12px">Error breakdown</p>
                    <div class="insights-list">
                        {#each analyticsSummary.errorTypes as e}
                            <div class="insights-row insights-row-warn">
                                <span class="insights-label"
                                    >{e.type === "bot-block"
                                        ? "CF / bot block"
                                        : e.type === "not-found"
                                          ? "404 not found"
                                          : e.type === "network"
                                            ? "Network / timeout"
                                            : e.type}</span>
                                <span class="insights-count">{e.count}</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.panelActions.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Panel button usage</p>
                    <div class="insights-list">
                        {#each analyticsSummary.panelActions as a}
                            <div class="insights-row">
                                <span class="insights-label">{a.action}</span>
                                <span class="insights-count">{a.count}</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.topGenres.length > 0}
                    <p class="shelf-label" style="margin-top:16px">
                        Top genres <span class="muted">(from library titles with fetched genres)</span>
                    </p>
                    <div class="insights-genre-grid">
                        {#each analyticsSummary.topGenres as g}
                            {@const max = analyticsSummary.topGenres[0]?.count ?? 1}
                            <div class="genre-bar-row">
                                <span class="genre-label">{g.genre}</span>
                                <div class="genre-bar-track">
                                    <div class="genre-bar-fill" style="width:{Math.round((g.count / max) * 100)}%">
                                    </div>
                                </div>
                                <span class="genre-count muted">{g.count}</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.topAuthors.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Top authors</p>
                    <div class="insights-list">
                        {#each analyticsSummary.topAuthors as a}
                            <div class="insights-row">
                                <span class="insights-label">{a.author}</span>
                                <span class="insights-count">{a.count} titles</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if analyticsSummary.statusBreakdown.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Library by status</p>
                    <div class="insights-list">
                        {#each [...analyticsSummary.statusBreakdown].sort((a, b) => b.count - a.count) as s}
                            <div class="insights-row">
                                <span class="insights-label" style="text-transform:capitalize">{s.status}</span>
                                <span class="insights-count">{s.count} titles</span>
                            </div>
                        {/each}
                    </div>
                {/if}
            {/if}

            {#if communityProfile?.communityStats}
                <p class="shelf-label" style="margin-top:36px">Community</p>
                {#if communityProfile.communityRank}
                    <div class="stat-row">
                        <div class="stat-box">
                            <strong>#{communityProfile.communityRank}</strong><span>Your rank this week</span>
                        </div>
                        <div class="stat-box">
                            <strong>{communityProfile.communityStats.totalUsers}</strong><span>Total readers</span>
                        </div>
                    </div>
                {:else if communityProfile.userId}
                    <p class="muted">Read more chapters to appear on the leaderboard.</p>
                {:else if communityProfile.enabled}
                    <p class="muted">Set a username in Settings to join the community.</p>
                {/if}
                {#if communityProfile.communityStats.leaderboard.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Weekly leaderboard</p>
                    <div class="insights-list">
                        {#each communityProfile.communityStats.leaderboard.slice(0, 10) as entry}
                            <div
                                class="insights-row"
                                class:insights-row-highlight={entry.username === communityProfile.username}>
                                <span class="insights-label">#{entry.rank} {entry.username}</span>
                                <span class="insights-count">{entry.chaptersWeek} ch</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if communityProfile.communityStats.trendingManga.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Trending this week</p>
                    <div class="insights-list">
                        {#each communityProfile.communityStats.trendingManga.slice(0, 5) as manga}
                            <div class="insights-row">
                                <span class="insights-label">{manga.title}</span>
                                <span class="insights-count">{manga.count} readers</span>
                            </div>
                        {/each}
                    </div>
                {/if}
                {#if communityProfile.recommendations.length > 0}
                    <p class="shelf-label" style="margin-top:16px">Recommended for you</p>
                    <div class="insights-list">
                        {#each communityProfile.recommendations as rec}
                            <div class="insights-row">
                                <span class="insights-label">{rec.title}</span>
                                <span class="insights-count muted">{sourceName(rec.sourceId)}</span>
                            </div>
                        {/each}
                    </div>
                {/if}
            {:else if communityProfile?.enabled && communityProfile.userId}
                <p class="shelf-label" style="margin-top:36px">Community</p>
                <p class="muted">Syncing your reading history… stats appear after the first sync completes.</p>
                <button
                    class="btn-outline btn-sm"
                    style="margin-top:8px"
                    disabled={communitySyncing}
                    onclick={() => void syncNow()}>
                    {communitySyncing ? "Syncing…" : "Sync now"}
                </button>
            {:else if !communityProfile?.userId}
                <p class="shelf-label" style="margin-top:36px">Community</p>
                <p class="muted">
                    Set a community username in <button class="link-btn" onclick={() => (activeSection = "Settings")}
                        >Settings</button> to join the leaderboard.
                </p>
            {/if}
        {:else if activeSection === "Sources"}
            <div class="settings-shell sources-shell">
                <aside class="settings-rail">
                    <nav aria-label="Sources pages">
                        <button
                            type="button"
                            class:active={sourcesPage === "sites"}
                            aria-current={sourcesPage === "sites" ? "page" : undefined}
                            onclick={() => (sourcesPage = "sites")}>Sites</button>
                        <button
                            type="button"
                            class:active={sourcesPage === "fix"}
                            aria-current={sourcesPage === "fix" ? "page" : undefined}
                            onclick={() => (sourcesPage = "fix")}
                            >Fix updates{#if fixProblemCount > 0}<span class="source-tag source-tag-warn rail-count"
                                    >{fixProblemCount}</span
                                >{/if}</button>
                        <button
                            type="button"
                            class:active={sourcesPage === "relink"}
                            aria-current={sourcesPage === "relink" ? "page" : undefined}
                            onclick={() => (sourcesPage = "relink")}
                            >Relink{#if relinkCount > 0}<span class="source-tag source-tag-warn rail-count"
                                    >{relinkCount}</span
                                >{/if}</button>
                    </nav>
                </aside>
                <div class="settings-body">
                    {#if sourcesPage === "fix"}
                        <section class="settings-section" data-sources-page="fix">
                            <header>
                                <h2>Fix updates</h2>
                                <p class="muted" data-fix-last-check>
                                    {lastCheckLine || "No update check has run yet. Run Check all on Activity first."}
                                </p>
                            </header>
                            {#if updateStatus}
                                <FixIt
                                    status={updateStatus}
                                    health={profileHealth}
                                    {sourceName}
                                    {siteSessions}
                                    onSetSiteSession={(origin, enabled) => void setSiteSession(origin, enabled)}
                                    onOpenTitle={openRelinkTitle}
                                    onCopyLog={() => void copyUpdateFailureLog()}
                                    copyLabel={updateLogCopyState === "ok"
                                        ? "Copied ✓"
                                        : updateLogCopyState === "fail"
                                          ? "Copy failed"
                                          : "Copy for support"}
                                    titleOf={id => libraryTitleById.get(id)}
                                    onStopChecking={stopChecking}
                                    onRemove={removeFromFixIt} />
                                {#if siteSessionError}<p class="muted">{siteSessionError}</p>{/if}
                            {/if}
                            {#if enabledSiteSessions.length > 0}
                                <div class="site-session-list" data-site-sessions>
                                    <p class="row-label">Using your browser session for checks</p>
                                    {#each enabledSiteSessions as site (site.origin)}
                                        <div class="error-row">
                                            <span class="muted">The site for titles like "{site.sampleTitle}"</span>
                                            <button
                                                type="button"
                                                class="btn-sm"
                                                onclick={() => void setSiteSession(site.origin, false)}>
                                                Turn off
                                            </button>
                                        </div>
                                    {/each}
                                </div>
                            {/if}
                        </section>
                    {:else if sourcesPage === "relink"}
                        <section class="settings-section" data-sources-page="relink">
                            <header>
                                <h2>Relink</h2>
                                <p class="muted">
                                    These titles lost their link to a site, or their site is off. Open one to pick its
                                    page again or choose another source.
                                </p>
                            </header>
                            {#if relinkTitleRows.length === 0}
                                <p class="muted">
                                    {relinkTotal > 0
                                        ? `${relinkTotal} title${relinkTotal === 1 ? "" : "s"} need${relinkTotal === 1 ? "s" : ""} relinking. Run Check all on Activity to list them here.`
                                        : "No titles need relinking."}
                                </p>
                            {:else}
                                <div class="fixit-card" data-relink-list>
                                    {#each relinkTitleRows as row (row.mangaId)}
                                        {@const name = (libraryTitleById.get(row.mangaId) ?? row.title ?? "").trim()}
                                        <div class="fixit-row">
                                            <button
                                                type="button"
                                                class="fixit-title"
                                                onclick={() => openRelinkTitle(row.mangaId)}
                                                >{name || "Untitled"}</button>
                                            <span class="muted"
                                                >{row.sourceId
                                                    ? `${sourceName(row.sourceId)} · `
                                                    : ""}{row.detail}</span>
                                            <button
                                                type="button"
                                                class="btn-sm btn-outline"
                                                aria-label="Relink {name || 'this title'}"
                                                onclick={() => openRelinkTitle(row.mangaId)}>Relink</button>
                                        </div>
                                    {/each}
                                </div>
                                {#if relinkTotal > relinkTitleRows.length}
                                    <p class="muted fixit-note">
                                        {relinkTotal - relinkTitleRows.length} more need relinking. They show here once these
                                        are done and the next check has run.
                                    </p>
                                {/if}
                                <p class="muted fixit-note">
                                    Fix updates can search your sites for titles that lost their page.
                                    <button type="button" class="link-btn" onclick={() => (sourcesPage = "fix")}
                                        >Open Fix updates</button>
                                </p>
                            {/if}
                        </section>
                    {:else}
                        <div class="sources-page" data-sources-page="sites">
                            {#if !hasPermission}
                                <div class="permission-banner">
                                    <div>
                                        <p class="row-label">Site access required</p>
                                        <p class="muted">
                                            Grant permissions to browse and read chapters from all supported sites.
                                        </p>
                                    </div>
                                    <button type="button" onclick={grantPermission}>Grant access</button>
                                </div>
                            {/if}

                            <div class="page-head sources-head">
                                <div>
                                    <p class="shelf-label" style="margin-bottom:0">
                                        Your sources ({orderedSourceInfos.length})
                                    </p>
                                    <p class="muted sources-sub">
                                        Drag to set your order. Number 1 opens first when a title is on several.
                                    </p>
                                </div>
                                <div class="sources-head-actions">
                                    <button
                                        type="button"
                                        class="btn-outline btn-sm"
                                        onclick={() => void pingSources()}
                                        disabled={pinging}
                                        aria-busy={pinging}>
                                        {pinging ? "Checking…" : "Re-check all"}
                                    </button>
                                    <button
                                        type="button"
                                        class="btn-sm"
                                        aria-expanded={showAddSiteHelp}
                                        onclick={() => (showAddSiteHelp = !showAddSiteHelp)}>
                                        + Add a site
                                    </button>
                                </div>
                            </div>
                            <p class="muted sources-schedule">
                                {scheduleSummary}
                                <button type="button" class="link-btn" onclick={() => (activeSection = "Settings")}
                                    >Change</button>
                            </p>
                            {#if showAddSiteHelp}
                                <div class="sources-panel">
                                    <p>
                                        Open a chapter page on the site, then choose "Add this site" in the toolbar
                                        popup.
                                    </p>
                                    <p class="muted">
                                        Or let the app spot and follow reader pages for you: choose "Turn on" when the
                                        toolbar popup asks to track every reader site, or turn on Detect on all sites
                                        and Follow recognised sites automatically.
                                        <button
                                            type="button"
                                            class="link-btn"
                                            onclick={() => (activeSection = "Settings")}>
                                            Open Settings
                                        </button>
                                    </p>
                                </div>
                            {/if}
                            {#if relinkTotal > 0 || unreachableSourceLabels.length > 0}
                                <div class="sources-attention" role="status">
                                    <span>
                                        {#if relinkTotal > 0}{relinkTotal} title{relinkTotal === 1 ? "" : "s"} need{relinkTotal ===
                                            1
                                                ? "s"
                                                : ""} relinking.{/if}
                                        {#if unreachableSourceLabels.length > 0}
                                            {unreachableSourceLabels.join(", ")}
                                            {unreachableSourceLabels.length === 1 ? "isn't" : "aren't"} answering right now.
                                        {/if}
                                    </span>
                                    {#if relinkTotal > 0}
                                        <button
                                            type="button"
                                            class="btn-outline btn-sm"
                                            onclick={() => (sourcesPage = "relink")}>
                                            Review
                                        </button>
                                    {/if}
                                </div>
                            {/if}
                            <p class="visually-hidden" role="status" aria-live="polite">{sourceOrderNote}</p>
                            {#if findPanel}
                                {@const panel = findPanel}
                                <section class="find-titles" aria-labelledby="find-titles-heading">
                                    <div class="find-titles-head">
                                        <h3 id="find-titles-heading">Your titles on {sourceName(panel.sourceId)}</h3>
                                        <button type="button" class="btn-sm btn-quiet" onclick={closeFindPanel}
                                            >Close</button>
                                    </div>
                                    {#if panel.phase === "looking"}
                                        <p class="muted" role="status">
                                            Looking for your titles on this site. This can take a minute.
                                        </p>
                                    {:else if panel.phase === "unavailable"}
                                        <p class="muted" role="status">{panel.message}</p>
                                    {:else}
                                        {#if panel.found.length === 0}
                                            <p class="muted" role="status">
                                                {panel.next === undefined
                                                    ? "None of your other titles were found here."
                                                    : "None found yet."}
                                                Titles this site lists under a different name can still be added from the
                                                site's own pages.
                                            </p>
                                        {:else}
                                            <p role="status">
                                                Found {panel.found.length} of your titles here. A title already on a site
                                                gets this one as another source; a title on no site yet is tracked here.
                                            </p>
                                            <ul class="find-titles-list">
                                                {#each panel.found as found (found.mangaId)}
                                                    <li>
                                                        <label>
                                                            <input
                                                                type="checkbox"
                                                                checked={panel.picked.includes(found.mangaId)}
                                                                onchange={() => toggleFoundPick(found.mangaId)} />
                                                            <span class="find-titles-name">{found.title}</span>
                                                            <span class="muted"
                                                                >{found.noSiteYet
                                                                    ? "Track here"
                                                                    : "Add as another source"}</span>
                                                        </label>
                                                        <button
                                                            type="button"
                                                            class="btn-sm btn-quiet"
                                                            aria-label={`Open ${found.title} on the site`}
                                                            onclick={() => openExternal(found.url)}>Open</button>
                                                    </li>
                                                {/each}
                                            </ul>
                                            <button
                                                type="button"
                                                class="btn-sm"
                                                disabled={panel.picked.length === 0 || addingFound}
                                                onclick={() => void addFoundTitles()}>
                                                Add {panel.picked.length} title{panel.picked.length === 1 ? "" : "s"}
                                            </button>
                                        {/if}
                                        {#if panel.failed > 0}<p class="muted">{findFailedNote(panel.failed)}</p>{/if}
                                        {#if panel.next !== undefined}
                                            <p class="muted">
                                                {findStoppedNote(panel)}
                                                <button type="button" class="link-btn" onclick={() => void findMore()}
                                                    >Check the rest</button>
                                            </p>
                                        {/if}
                                    {/if}
                                    {#if panel.note}<p class="notice" role="status">{panel.note}</p>{/if}
                                </section>
                            {/if}
                            {#if orderedSourceInfos.length === 0}
                                <p class="muted">
                                    No sources yet. They appear here once you track a title or add a site.
                                </p>
                            {:else}
                                <ol class="source-list">
                                    {#each orderedSourceInfos as info, index (info.id)}
                                        {@const meta = sourceMetaById.get(info.id)}
                                        {@const added = addedSources.find(a => a.id === info.id)}
                                        {@const site = meta ?? added}
                                        {@const ping = pingState.get(info.id)}
                                        {@const count = sourceTitleCounts.get(info.id) ?? 0}
                                        {@const relink = relinkBySource.get(info.id) ?? 0}
                                        {@const searchOn = !searchDisabledSet.has(info.id)}
                                        <li
                                            class="source-row"
                                            class:dragging={draggingSourceId === info.id}
                                            class:drop-before={dropSourceId === info.id && draggingSourceIndex > index}
                                            class:drop-after={dropSourceId === info.id &&
                                                draggingSourceIndex !== -1 &&
                                                draggingSourceIndex < index}
                                            draggable={renamingSourceId !== info.id}
                                            ondragstart={e => onSourceDragStart(e, info)}
                                            ondragover={e => onSourceDragOver(e, info)}
                                            ondragleave={() => dropSourceId === info.id && (dropSourceId = null)}
                                            ondrop={e => onSourceDrop(e, info)}
                                            ondragend={endSourceDrag}>
                                            <span class="source-grip" aria-hidden="true" title="Drag to reorder"
                                                >⠿</span>
                                            <span class="source-num">{info.position}</span>
                                            <div class="source-main">
                                                {#if renamingSourceId === info.id}
                                                    <form
                                                        class="source-rename"
                                                        onsubmit={e => {
                                                            e.preventDefault()
                                                            void saveSourceName(info, renameDraft)
                                                        }}>
                                                        <input
                                                            type="text"
                                                            maxlength={MAX_SOURCE_NAME_LENGTH}
                                                            aria-label={`Name for source ${info.position}`}
                                                            placeholder={`Source ${info.position}`}
                                                            bind:value={renameDraft} />
                                                        {#if info.suggestion && info.suggestion !== renameDraft}
                                                            <button
                                                                type="button"
                                                                class="btn-sm btn-outline"
                                                                onclick={() => (renameDraft = info.suggestion ?? "")}>
                                                                {info.suggestion === info.host
                                                                    ? "Use the address"
                                                                    : "Use the site's own name"}
                                                            </button>
                                                        {/if}
                                                        <button type="submit" class="btn-sm">Save</button>
                                                        <button
                                                            type="button"
                                                            class="btn-sm btn-outline"
                                                            onclick={() => void saveSourceName(info, null)}>
                                                            Clear
                                                        </button>
                                                        <button
                                                            type="button"
                                                            class="btn-sm btn-outline"
                                                            onclick={() => (renamingSourceId = null)}>
                                                            Cancel
                                                        </button>
                                                    </form>
                                                {:else}
                                                    <div class="source-name-line">
                                                        <button
                                                            type="button"
                                                            class="source-name"
                                                            title="Click to rename"
                                                            aria-label={`Rename ${info.label}`}
                                                            onclick={() => startRename(info)}>
                                                            {info.label}
                                                        </button>
                                                        {#if info.official}<span class="where-badge">Official</span
                                                            >{/if}
                                                        {#if added}<span class="where-badge where-badge-library"
                                                                >Added</span
                                                            >{/if}
                                                        {#if index === 0 && orderedSourceInfos.length > 1}
                                                            <span class="source-tag">Opens first</span>
                                                        {/if}
                                                        {#if relink > 0}<span class="source-tag source-tag-warn"
                                                                >{relink} need relink</span
                                                            >{/if}
                                                        {#if added && !info.registered}
                                                            <span class="source-tag source-tag-warn">Needs access</span>
                                                        {/if}
                                                    </div>
                                                    <p class="source-meta">
                                                        {#if info.host}<span class="source-host" title={info.host}
                                                                >{info.host}</span
                                                            ><span class="source-sep" aria-hidden="true">·</span
                                                            >{/if}{count} title{count === 1 ? "" : "s"}
                                                    </p>
                                                {/if}
                                            </div>
                                            <span class="source-health">
                                                <span
                                                    class="status-dot"
                                                    class:alive={ping === "live"}
                                                    class:gated={ping === "gated" || ping === "moved"}
                                                    class:dead={ping === "dead"}></span>
                                                {sourceHealthLabel(ping)}
                                            </span>
                                            {#if meta?.canSearch}
                                                <button
                                                    type="button"
                                                    role="switch"
                                                    class="search-toggle"
                                                    class:on={searchOn}
                                                    aria-checked={searchOn}
                                                    aria-label={`Search ${info.label}`}
                                                    onclick={() => void toggleSourceSearch(info)}>
                                                    <span class="search-toggle-track"
                                                        ><span class="search-toggle-thumb"></span></span>
                                                    <span class="search-toggle-label">Search</span>
                                                </button>
                                            {:else}
                                                <span
                                                    class="source-nosearch muted"
                                                    title="Title search can't read this site's results, so a title's search links to a search on the site itself."
                                                    >Search on site</span>
                                            {/if}
                                            <div class="source-menu-wrap">
                                                <button
                                                    type="button"
                                                    class="source-menu-btn"
                                                    aria-haspopup="menu"
                                                    aria-expanded={sourceMenuId === info.id}
                                                    aria-label={`More for ${info.label}`}
                                                    onclick={() =>
                                                        (sourceMenuId = sourceMenuId === info.id ? null : info.id)}>
                                                    ⋯
                                                </button>
                                                {#if sourceMenuId === info.id}
                                                    <div class="source-menu" role="menu">
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            onclick={() => {
                                                                sourceMenuId = null
                                                                startRename(info)
                                                            }}>
                                                            Rename
                                                        </button>
                                                        {#if site}
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                onclick={() => {
                                                                    sourceMenuId = null
                                                                    openSourceSite(site)
                                                                }}>
                                                                Open site ↗
                                                            </button>
                                                        {/if}
                                                        {#if count > 0}
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                onclick={() => showSourceTitles(info.id)}>
                                                                Show its titles
                                                            </button>
                                                        {/if}
                                                        {#if added}
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                onclick={() => void findTitlesHere(info.id)}>
                                                                Find my titles here
                                                            </button>
                                                        {/if}
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            disabled={index === 0}
                                                            onclick={() => {
                                                                sourceMenuId = null
                                                                void moveSourceBy(info, -1)
                                                            }}>
                                                            Move up
                                                        </button>
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            disabled={index === orderedSourceInfos.length - 1}
                                                            onclick={() => {
                                                                sourceMenuId = null
                                                                void moveSourceBy(info, 1)
                                                            }}>
                                                            Move down
                                                        </button>
                                                        {#if added}
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                class="source-menu-danger"
                                                                disabled={removingSourceId === added.id}
                                                                onclick={() => {
                                                                    sourceMenuId = null
                                                                    void removeAddedSource(added)
                                                                }}>
                                                                Remove site
                                                            </button>
                                                        {/if}
                                                    </div>
                                                {/if}
                                            </div>
                                        </li>
                                    {/each}
                                </ol>
                            {/if}
                            {#if searchCapableSources.length > 0}
                                <p class="muted sources-search-all">
                                    Title search covers {searchEnabledCount} of {searchCapableSources.length} sources.
                                    <button type="button" class="link-btn" onclick={() => void enableAllSearch()}
                                        >Turn all on</button>
                                    ·
                                    <button type="button" class="link-btn" onclick={() => void disableAllSearch()}
                                        >Turn all off</button>
                                </p>
                            {/if}

                            {#if unusedSources.length > 0}
                                <details class="sources-more">
                                    <summary>More sources you can browse ({unusedSources.length})</summary>
                                    <p class="muted sources-more-hint">
                                        Open one to look around. It joins your list once you track a title from it.
                                    </p>
                                    <div class="sources-more-grid">
                                        {#each unusedSources as src (src.id)}
                                            {@const ping = pingState.get(src.id)}
                                            {@const searchOn = !searchDisabledSet.has(src.id)}
                                            <div class="sources-more-item">
                                                <span
                                                    class="status-dot"
                                                    class:alive={ping === "live"}
                                                    class:gated={ping === "gated"}
                                                    class:dead={ping === "dead"}
                                                    title={sourceHealthLabel(ping)}></span>
                                                <span class="sources-more-name">{src.label}</span>
                                                <button
                                                    type="button"
                                                    class="adapter-open"
                                                    onclick={() => openSourceSite(src)}
                                                    title={`Open ${src.label}`}>
                                                    Open ↗
                                                </button>
                                                {#if src.canSearch}
                                                    <button
                                                        type="button"
                                                        role="switch"
                                                        class="search-toggle search-toggle-compact"
                                                        class:on={searchOn}
                                                        aria-checked={searchOn}
                                                        aria-label={`Search ${src.label}`}
                                                        onclick={() => void toggleSourceSearch(src)}>
                                                        <span class="search-toggle-track"
                                                            ><span class="search-toggle-thumb"></span></span>
                                                    </button>
                                                {/if}
                                            </div>
                                        {/each}
                                    </div>
                                </details>
                            {/if}
                            <p class="muted sources-legend">
                                <span><span class="status-dot alive"></span> Reachable</span>
                                <span><span class="status-dot gated"></span> Bot check, loads in a tab</span>
                                <span><span class="status-dot dead"></span> Not reachable</span>
                                <span><span class="status-dot"></span> Not checked yet, or no address to check</span>
                            </p>
                        </div>
                    {/if}
                </div>
            </div>
        {:else if activeSection === "Data"}
            <h1>Data</h1>
            <section class="dc-band" aria-label="Library safety">
                <div class="dc-verdict">
                    <p class="eyebrow">Library safety</p>
                    <h2>{safetyReport.headline}</h2>
                    <p class="muted">{safetyReport.summary}</p>
                    <div class="dc-band-acts">
                        {#if showSyncDataPrompt}
                            <button type="button" onclick={() => void allowSyncData()}>Allow sending</button>
                        {/if}
                        <button
                            type="button"
                            class={showSyncDataPrompt ? "btn-outline" : ""}
                            onclick={() => void exportData()}>
                            <svg class="dc-ic" viewBox="0 0 24 24" aria-hidden="true"
                                ><path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path></svg>
                            Back up to a file
                        </button>
                        <label class="file-label">
                            Restore
                            <input
                                type="file"
                                accept="application/json,.json"
                                aria-label="Restore from a backup file"
                                onchange={e => {
                                    const input = e.currentTarget
                                    const f = input.files?.[0]
                                    input.value = ""
                                    if (f) void importData(f)
                                }} />
                        </label>
                    </div>
                </div>
                <div class="dc-places">
                    {#each [{ key: "device", label: "This device", place: safetyReport.device }, { key: "cloud", label: "Cloud copy", place: safetyReport.cloud }, { key: "sync", label: "Sync", place: safetyReport.sync }] as p (p.key)}
                        <div class="dc-place {p.place.tone}" data-place={p.key} data-tone={p.place.tone}>
                            <p class="pl"><span class="dot"></span>{p.label}</p>
                            <p class="pv">{p.place.value}</p>
                            <p class="muted tiny">
                                {p.place.detail}
                                {#if p.key === "device" && backupsList.length > 0}
                                    <button type="button" class="link-btn" onclick={showSnapshots}>See all</button>
                                {/if}
                            </p>
                        </div>
                    {/each}
                </div>
            </section>

            <div class="dc-status" bind:this={dataStatusEl}>
                {#if pendingEncryptedText}
                    <div class="dc-panel">
                        <div>
                            <p class="row-label">Encrypted backup</p>
                            <p class="muted">This file is encrypted. Enter its passphrase to restore.</p>
                        </div>
                        <div style="display:flex;gap:8px;align-items:center;width:100%;flex-wrap:wrap">
                            <input
                                type="password"
                                class="passphrase-input"
                                style="flex:1;margin-top:0"
                                placeholder="Passphrase"
                                autocomplete="off"
                                bind:value={importPassphrase}
                                onkeydown={e => {
                                    if (e.key === "Enter") void decryptAndImport()
                                }} />
                            <button
                                type="button"
                                disabled={importWorking || !importPassphrase}
                                onclick={() => void decryptAndImport()}>
                                {importWorking ? "Decrypting…" : "Decrypt & import"}
                            </button>
                            <button
                                type="button"
                                class="btn-outline"
                                onclick={() => {
                                    pendingEncryptedText = null
                                    importPassphrase = ""
                                    importError = ""
                                }}>Cancel</button>
                        </div>
                        {#if importError}<p class="muted" style="color:var(--color-warn)">{importError}</p>{/if}
                    </div>
                {/if}
                {#if importWorking && importConflicts.length === 0}
                    <p class="notice muted" role="status" aria-live="polite">Working…</p>
                {:else if importConflicts.length > 0}
                    <div class="conflict-panel">
                        <p class="conflict-title">
                            {importConflicts.length} conflict{importConflicts.length !== 1 ? "s" : ""} - {importConflicts.length}
                            title{importConflicts.length !== 1 ? "s" : ""} already exist in your library.
                        </p>
                        <div class="conflict-bulk">
                            <span class="muted">Apply to all:</span>
                            <button type="button" class="btn-sm" onclick={() => setAllResolutions("overwrite")}
                                >Overwrite all</button>
                            <button type="button" class="btn-sm" onclick={() => setAllResolutions("merge")}
                                >Merge all</button>
                            <button type="button" class="btn-sm" onclick={() => setAllResolutions("skip")}
                                >Skip all</button>
                        </div>
                        <div class="conflict-list">
                            {#each importConflicts as conflict}
                                <div class="conflict-row">
                                    <span class="conflict-name" title={conflict.mangaId}>{conflict.existingTitle}</span>
                                    <span class="conflict-hint muted">
                                        {#if conflict.importedTitle !== conflict.existingTitle}
                                            "{conflict.importedTitle}" in backup ·
                                        {/if}
                                        {new Date(conflict.importedUpdatedAt).toLocaleDateString()} in backup
                                    </span>
                                    <select class="conflict-select" bind:value={importResolutions[conflict.mangaId]}>
                                        <option value="overwrite">Overwrite</option>
                                        <option value="merge">Merge</option>
                                        <option value="skip">Skip</option>
                                    </select>
                                </div>
                            {/each}
                        </div>
                        {#if importError}
                            <p class="notice" role="alert" style="color:var(--error,#f87171);margin:0">{importError}</p>
                        {/if}
                        <div class="conflict-actions">
                            <button type="button" class="btn-outline" onclick={cancelImport}>Cancel</button>
                            <button type="button" disabled={importWorking} onclick={() => void confirmImport()}>
                                {importWorking ? "Importing…" : "Import"}
                            </button>
                        </div>
                    </div>
                {:else if dataMessage}
                    <p class="notice" role="status" aria-live="polite">{dataMessage}</p>
                {/if}
                {#if showImportBackupHint && !accountLinked}
                    <div class="import-backup-hint">
                        <span
                            >Keep this safe: a free weeb.ltd account backs your library up automatically and syncs it
                            across devices.</span>
                        <div class="account-nudge-actions">
                            <button type="button" onclick={startSignIn}>Create a free account</button>
                            <button type="button" class="btn-outline" onclick={() => (showImportBackupHint = false)}>
                                Not now
                            </button>
                        </div>
                    </div>
                {/if}

                <ImportReconcile
                    mangas={library.filter(m => reconcileIds.includes(m.id) && !isReadOnlyDiscoverAdd(m))}
                    onLinked={id => {
                        reconcileIds = reconcileIds.filter(rid => rid !== id)
                        if (reconcileIds.length === 0 && dataMessage.includes("need a live source")) {
                            dataMessage = dataMessage.replace(/\s*\d+ titles? need a live source[^.]*\.?/i, "").trim()
                        }
                        scheduleLoad()
                    }} />

                <ImportReconcile
                    mangas={library.filter(m => libScanIds.includes(m.id))}
                    heading="Find better sources - {libScanIds.length} {libScanIds.length === 1 ? 'title' : 'titles'}"
                    hint="Search all sources for each manga in your library. Use this to find a source with more chapters or better availability."
                    isLibraryScan={true}
                    onLinked={id => {
                        libScanIds = libScanIds.filter(lid => lid !== id)
                        scheduleLoad()
                    }} />
            </div>

            <div class="dc-h">
                <h2>Connected services</h2>
                <p class="muted">Each one keeps its token on this device only.</p>
            </div>
            <div class="dc-services">
                <article class="dc-svc" class:open={dataOpen === "weeb"} data-service="weeb">
                    <div class="top">
                        <span class="logo" aria-hidden="true">w</span>
                        <span class="name">weeb.ltd account</span>
                        {#if safetyReport.services.account === "off"}
                            <span class="dc-pill warn">Not linked</span>
                        {:else if safetyReport.services.account === "warn"}
                            <span class="dc-pill warn"><span class="dot"></span>Needs a look</span>
                        {:else}
                            <span class="dc-pill ok"><span class="dot"></span>Linked</span>
                        {/if}
                    </div>
                    {#if accountLinked && accountProfile}
                        <dl class="dc-facts">
                            <dt>Account</dt>
                            <dd>{accountProfile.name ?? "Linked"}</dd>
                            <dt>On the account</dt>
                            <dd>{accountProfile.itemCount ?? 0} titles</dd>
                            <dt>Last sync</dt>
                            <dd>
                                {accountProfile.lastSyncAt ? whenText(accountProfile.lastSyncAt, dataNow) : "Not yet"}
                            </dd>
                        </dl>
                        <div class="acts">
                            <button
                                type="button"
                                class="btn-sm"
                                onclick={() => void syncAccountNow()}
                                disabled={accountBusy || accountProfile.invalid}>
                                {accountBusy ? "Syncing…" : "Sync now"}
                            </button>
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                aria-expanded={dataOpen === "weeb"}
                                onclick={() => toggleDataPanel("weeb")}>
                                {dataOpen === "weeb" ? "Close settings" : "Settings"}
                            </button>
                        </div>
                    {:else}
                        <p class="muted pitch">
                            Backs your library up automatically and syncs it across your devices. Free.
                        </p>
                        <div class="acts">
                            <button type="button" class="btn-sm" onclick={startSignIn}>Create a free account</button>
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                aria-expanded={dataOpen === "weeb"}
                                onclick={() => toggleDataPanel("weeb")}>
                                {dataOpen === "weeb" ? "Close" : "I have a code"}
                            </button>
                        </div>
                    {/if}
                </article>

                <article class="dc-svc" class:open={dataOpen === "anilist"} data-service="anilist">
                    <div class="top">
                        <span class="logo" aria-hidden="true">A</span>
                        <span class="name">AniList</span>
                        {#if safetyReport.services.anilist === "off"}
                            <span class="dc-pill idle">Not connected</span>
                        {:else if safetyReport.services.anilist === "warn"}
                            <span class="dc-pill warn"><span class="dot"></span>Connected</span>
                        {:else}
                            <span class="dc-pill ok"><span class="dot"></span>Connected</span>
                        {/if}
                    </div>
                    {#if anilistStatus?.hasToken}
                        <dl class="dc-facts">
                            <dt>Account</dt>
                            <dd>{anilistStatus.viewerName ?? "Connected"}</dd>
                            <dt>Progress</dt>
                            <dd>{anilistStatus.autoSync ? "Auto, every few hours" : "When you sync"}</dd>
                            <dt>Status</dt>
                            <dd>
                                Push {anilistStatus.statusPush ? "on" : "off"}, pull {anilistStatus.statusPull
                                    ? "on"
                                    : "off"}
                            </dd>
                            <dt>Last sync</dt>
                            <dd>
                                {anilistStatus.lastSyncAt ? whenText(anilistStatus.lastSyncAt, dataNow) : "Not yet"}
                            </dd>
                        </dl>
                        <div class="acts">
                            <button
                                type="button"
                                class="btn-sm"
                                onclick={() => void syncAniListNow()}
                                disabled={anilistSyncing}>
                                {anilistSyncing ? "Syncing…" : "Sync now"}
                            </button>
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                aria-expanded={dataOpen === "anilist"}
                                onclick={() => toggleDataPanel("anilist")}>
                                {dataOpen === "anilist" ? "Close settings" : "Settings"}
                            </button>
                        </div>
                    {:else}
                        <p class="muted pitch">
                            Connect AniList to sync your read progress. Your token is stored locally on this device only
                            and never sent anywhere but AniList.
                        </p>
                        <div class="acts">
                            <button
                                type="button"
                                class="btn-sm"
                                aria-expanded={dataOpen === "anilist"}
                                onclick={() => toggleDataPanel("anilist")}>
                                {dataOpen === "anilist" ? "Close" : "Connect"}
                            </button>
                        </div>
                    {/if}
                </article>

                <article class="dc-svc" class:open={dataOpen === "gist"} data-service="gist">
                    <div class="top">
                        <span class="logo" aria-hidden="true">G</span>
                        <span class="name">GitHub Gist</span>
                        {#if safetyReport.services.gist === "off"}
                            <span class="dc-pill idle">Not set up</span>
                        {:else if safetyReport.services.gist === "warn"}
                            <span class="dc-pill warn"
                                ><span class="dot"></span>{syncStatus?.autoSync ? "Auto-sync" : "Manual"}</span>
                        {:else if syncStatus?.autoSync}
                            <span class="dc-pill ok"><span class="dot"></span>Auto-sync</span>
                        {:else}
                            <span class="dc-pill idle">Manual</span>
                        {/if}
                    </div>
                    {#if syncStatus?.hasToken}
                        <dl class="dc-facts">
                            <dt>Gist</dt>
                            <dd>{syncStatus.gistId ? shortGistId(syncStatus.gistId) : "New on first push"}</dd>
                            <dt>Auto-sync</dt>
                            <dd>{syncStatus.autoSync ? "Hourly" : "Off"}</dd>
                            <dt>Last push</dt>
                            <dd>{syncStatus.lastPushedAt ? whenText(syncStatus.lastPushedAt, dataNow) : "Not yet"}</dd>
                        </dl>
                        <div class="acts">
                            <button type="button" class="btn-sm" onclick={pushSync} disabled={syncing}>Push</button>
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                aria-expanded={dataOpen === "gist"}
                                onclick={() => toggleDataPanel("gist")}>
                                {dataOpen === "gist" ? "Close settings" : "Settings"}
                            </button>
                        </div>
                    {:else}
                        <p class="muted pitch">
                            Push a backup to a private gist with a GitHub token. Stored locally on this device only.
                        </p>
                        <div class="acts">
                            <button
                                type="button"
                                class="btn-sm"
                                aria-expanded={dataOpen === "gist"}
                                onclick={() => toggleDataPanel("gist")}>
                                {dataOpen === "gist" ? "Close" : "Set up"}
                            </button>
                        </div>
                    {/if}
                </article>
            </div>

            {#if dataOpen === "weeb"}
                <section class="dc-panel" aria-label="weeb.ltd account settings">
                    <div class="ph">
                        <h3>weeb.ltd account</h3>
                        {#if accountLinked && accountProfile}
                            <span class="muted">
                                Linked{accountProfile.name ? ` as ${accountProfile.name}` : ""}
                                {#if accountProfile.invalid}· token revoked{/if}
                                {#if accountProfile.syncProblem === "suspended"}
                                    · account suspended, sync paused
                                {:else if accountProfile.syncProblem === "failed"}
                                    · last sync failed
                                {:else if accountProfile.syncProblem === "permission"}
                                    · waiting for Firefox to allow sending
                                {/if}
                            </span>
                            <div class="end">
                                <button type="button" class="btn-sm btn-outline" onclick={() => void openAccount()}
                                    >More in Settings</button>
                                <button type="button" class="btn-sm btn-outline" onclick={() => void unlinkAccount()}
                                    >Unlink</button>
                            </div>
                        {/if}
                    </div>
                    {#if accountLinked && accountProfile}
                        <p class="muted">
                            {accountProfile.lastSyncAt
                                ? `Last synced ${new Date(accountProfile.lastSyncAt).toLocaleString()} · ${accountProfile.itemCount ?? 0} titles on the account.`
                                : "Not synced yet."}
                        </p>
                    {:else}
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Link this device</p>
                                <p class="muted">
                                    Sync your library across browsers and devices. Create a link token at
                                    <a href={`${SITE_BASE}/account`} target="_blank" rel="noopener noreferrer"
                                        >weeb.ltd/account</a>
                                    and paste it here. Stored locally on this device only.
                                </p>
                            </div>
                            <div class="sync-token">
                                <input
                                    type="password"
                                    placeholder="weeb_…"
                                    aria-label="weeb.ltd link token"
                                    bind:value={accountToken}
                                    onkeydown={e => {
                                        if (e.key === "Enter") void linkAccount()
                                    }} />
                                <button
                                    type="button"
                                    onclick={() => void linkAccount()}
                                    disabled={!accountToken.trim() || accountBusy}>
                                    {accountBusy ? "Linking…" : "Link"}
                                </button>
                            </div>
                        </div>
                    {/if}
                </section>
            {/if}

            {#if dataOpen === "anilist"}
                <section class="dc-panel" aria-label="AniList settings">
                    <div class="ph">
                        <h3>AniList settings</h3>
                        {#if anilistStatus?.hasToken}
                            <span class="muted">
                                {anilistStatus.viewerName ? `Connected as ${anilistStatus.viewerName}.` : "Connected."} Token
                                stored locally on this device only.
                            </span>
                            <div class="end">
                                <button
                                    type="button"
                                    class="btn-sm btn-outline"
                                    onclick={() => void disconnectAniList()}>Disconnect</button>
                            </div>
                        {/if}
                    </div>
                    {#if !anilistStatus?.hasToken}
                        <ol class="anilist-steps" style="margin:0;padding-left:20px;line-height:1.9;max-width:640px">
                            <li>
                                Open
                                <a
                                    href="https://anilist.co/settings/developer"
                                    target="_blank"
                                    rel="noopener noreferrer">anilist.co/settings/developer</a>
                                and click <strong>Create New Client</strong>.
                            </li>
                            <li><strong>Name:</strong> anything, for example <code>StoryHoard</code>.</li>
                            <li>
                                <strong>Redirect URL:</strong> paste this exactly:
                                <span
                                    class="copy-field"
                                    style="display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap">
                                    <code>{ANILIST_PIN_REDIRECT}</code>
                                    <button type="button" class="btn-sm" onclick={() => void copyAniListRedirect()}>
                                        {anilistRedirectCopied ? "Copied" : "Copy"}
                                    </button>
                                </span>
                            </li>
                            <li>
                                Click <strong>Save</strong>, then copy the <strong>Client ID</strong> it shows (a
                                number, e.g. <code>47574</code>).
                            </li>
                            <li>
                                Paste your <strong>Client ID</strong> here:
                                <input
                                    type="text"
                                    inputmode="numeric"
                                    class="anilist-clientid"
                                    style="margin-left:6px;width:200px;max-width:100%"
                                    placeholder="Client ID, e.g. 47574"
                                    bind:value={anilistClientId} />
                            </li>
                            {#if anilistAuthorizeUrl}
                                <li>
                                    Copy this URL, open it in your browser, and approve. AniList then shows your
                                    <strong>access token</strong> - copy that.
                                    <span
                                        class="copy-field"
                                        style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:4px">
                                        <code style="word-break:break-all">{anilistAuthorizeUrl}</code>
                                        <button
                                            type="button"
                                            class="btn-sm"
                                            onclick={() => void copyAniListAuthorize()}>
                                            {anilistAuthorizeCopied ? "Copied" : "Copy"}
                                        </button>
                                        <a href={anilistAuthorizeUrl} target="_blank" rel="noopener noreferrer">
                                            Open
                                        </a>
                                    </span>
                                </li>
                            {:else}
                                <li class="muted">Enter your Client ID above to get your authorize URL.</li>
                            {/if}
                            <li>Paste the token in the box below and click <strong>Connect</strong>.</li>
                        </ol>
                        <div class="sync-token">
                            <input
                                type="password"
                                placeholder="AniList token"
                                aria-label="AniList token"
                                bind:value={anilistToken} />
                            <button
                                type="button"
                                onclick={() => void saveAniListToken()}
                                disabled={!anilistToken.trim()}>
                                Connect
                            </button>
                        </div>
                    {:else}
                        <div class="dc-tgrid">
                            <div class="dc-trow">
                                <div>
                                    <p class="row-label">Auto-sync</p>
                                    <p class="muted">Push read progress to AniList every few hours when enabled.</p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Auto-sync progress to AniList"
                                        checked={anilistStatus?.autoSync ?? false}
                                        onchange={e => void toggleAniListAutoSync(e.currentTarget.checked)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="dc-trow">
                                <div>
                                    <p class="row-label">Push status to AniList</p>
                                    <p class="muted">
                                        When you mark a title paused, dropped, planning, or completed here, set the same
                                        status on its AniList entry.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Push status to AniList"
                                        checked={anilistStatus?.statusPush ?? false}
                                        onchange={e =>
                                            void toggleAniListStatusSync("statusPush", e.currentTarget.checked)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="dc-trow">
                                <div>
                                    <p class="row-label">Pull status from AniList</p>
                                    <p class="muted">
                                        Apply the status you set on AniList back onto your library here. With both push
                                        and pull on, the side you changed most recently wins.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Pull status from AniList"
                                        checked={anilistStatus?.statusPull ?? false}
                                        onchange={e =>
                                            void toggleAniListStatusSync("statusPull", e.currentTarget.checked)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="dc-trow">
                                <div>
                                    <p class="row-label">Sync library membership</p>
                                    <p class="muted">
                                        Also add titles to your AniList list (unread as Planning) and remove a title's
                                        entry when you remove it here. This changes your AniList list, not just
                                        progress.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Sync library membership with AniList"
                                        checked={anilistStatus?.syncMembership ?? false}
                                        onchange={e => void toggleAniListMembership(e.currentTarget.checked)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                        </div>
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Sync now</p>
                                <p class="muted">
                                    Pushes each title's chapter progress (whole numbers). Never lowers your AniList
                                    progress.
                                    {anilistStatus?.lastSyncAt
                                        ? `Last synced ${new Date(anilistStatus.lastSyncAt).toLocaleString()}.`
                                        : ""}
                                </p>
                            </div>
                            <button type="button" onclick={() => void syncAniListNow()} disabled={anilistSyncing}>
                                {anilistSyncing ? "Syncing…" : "Sync now"}
                            </button>
                        </div>
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Import my AniList list</p>
                                <p class="muted">
                                    Pull your AniList manga into the library. New titles are added without a source,
                                    then appear in the reconcile panel so you can attach a mirror. Existing titles are
                                    skipped.
                                </p>
                                <p class="muted" style="margin-top:8px">
                                    Unchecking skips those entries from your AniList lists on import.
                                </p>
                                <div class="detail-toggles" style="margin-top:8px">
                                    <label class="menu-toggle">
                                        <input
                                            type="checkbox"
                                            checked={settings?.anilistImportPaused ?? true}
                                            onchange={e =>
                                                void updateSetting({ anilistImportPaused: e.currentTarget.checked })} />
                                        Import paused titles
                                    </label>
                                    <label class="menu-toggle">
                                        <input
                                            type="checkbox"
                                            checked={settings?.anilistImportDropped ?? true}
                                            onchange={e =>
                                                void updateSetting({
                                                    anilistImportDropped: e.currentTarget.checked
                                                })} />
                                        Import dropped titles
                                    </label>
                                    <label class="menu-toggle">
                                        <input
                                            type="checkbox"
                                            checked={settings?.anilistImportPlanning ?? false}
                                            onchange={e =>
                                                void updateSetting({
                                                    anilistImportPlanning: e.currentTarget.checked
                                                })} />
                                        Import planning titles
                                    </label>
                                </div>
                            </div>
                            <button type="button" onclick={() => void importAniListNow()} disabled={anilistImporting}>
                                {anilistImporting ? "Importing…" : "Import"}
                            </button>
                        </div>
                    {/if}
                </section>
            {/if}

            {#if dataOpen === "gist"}
                <section class="dc-panel" aria-label="GitHub Gist settings">
                    <div class="ph">
                        <h3>GitHub Gist sync</h3>
                        <span class="muted">
                            {syncStatus?.lastPushedAt
                                ? `Last pushed ${new Date(syncStatus.lastPushedAt).toLocaleString()}.`
                                : "Not pushed yet."}
                        </span>
                        <div class="end">
                            <button
                                type="button"
                                class="btn-sm"
                                onclick={pushSync}
                                disabled={!syncStatus?.hasToken || syncing}>
                                Push
                            </button>
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                onclick={pullSync}
                                disabled={!syncStatus?.hasToken || !syncStatus?.gistId || syncing}>
                                Pull
                            </button>
                        </div>
                    </div>
                    <div class="dc-tgrid">
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Personal access token</p>
                                <p class="muted">
                                    A token with the <code>gist</code> scope. Stored locally on this device only.
                                    {syncStatus?.hasToken ? " A token is saved." : ""}
                                </p>
                            </div>
                            <div class="sync-token">
                                <input
                                    type="password"
                                    aria-label="GitHub personal access token"
                                    placeholder={syncStatus?.hasToken ? "••••••• (saved)" : "ghp_…"}
                                    bind:value={syncToken} />
                                <button type="button" onclick={saveSyncToken} disabled={!syncToken.trim()}>Save</button>
                            </div>
                        </div>
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Gist ID</p>
                                <p class="muted">Leave blank to create a new private gist on first push.</p>
                            </div>
                            <input
                                class="sync-gist"
                                aria-label="Gist ID"
                                placeholder="(auto)"
                                bind:value={syncGistId}
                                onchange={saveGistId} />
                        </div>
                        <div class="dc-trow">
                            <div>
                                <p class="row-label">Auto-sync</p>
                                <p class="muted">Push the backup to the gist hourly when enabled.</p>
                            </div>
                            <label class="toggle">
                                <input
                                    type="checkbox"
                                    aria-label="Auto-sync to the gist"
                                    checked={syncStatus?.autoSync ?? false}
                                    disabled={!syncStatus?.hasToken}
                                    onchange={e => void toggleAutoSync(e.currentTarget.checked)} />
                                <span class="track"></span>
                            </label>
                        </div>
                    </div>
                </section>
            {/if}
            {#if accountMessage}<p class="notice">{accountMessage}</p>{/if}
            {#if syncMessage}<p class="notice">{syncMessage}</p>{/if}
            {#if anilistMessage}<p class="notice">{anilistMessage}</p>{/if}

            <div class="dc-h dc-h-files"><h2>Files</h2></div>
            <div class="dc-files">
                <div class="dc-frow">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path></svg
                        ></span>
                    <div>
                        <p class="row-label">Backup library</p>
                        <p class="muted">
                            Export manga, chapters, progress, and history as JSON. Add a passphrase to encrypt it
                            (AES-GCM) - you'll need the same passphrase to restore.
                        </p>
                        <input
                            type="password"
                            class="passphrase-input"
                            placeholder="Optional passphrase to encrypt"
                            autocomplete="new-password"
                            bind:value={exportPassphrase} />
                    </div>
                    <button type="button" class="btn-outline" onclick={() => void exportData()}>Export</button>
                </div>
                <div class="dc-frow">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M12 20V9M7 14l5-5 5 5M5 4h14"></path></svg
                        ></span>
                    <div>
                        <p class="row-label">Restore backup</p>
                        <p class="muted">Import a previously exported StoryHoard backup file (plain or encrypted).</p>
                    </div>
                    <label class="file-label">
                        Import
                        <input
                            type="file"
                            accept="application/json,.json"
                            onchange={e => {
                                const input = e.currentTarget
                                const f = input.files?.[0]
                                // Reset so selecting the same file again (e.g. after a
                                // cancelled/failed import) still fires a change event.
                                input.value = ""
                                if (f) void importData(f)
                            }} />
                    </label>
                </div>
                <div class="dc-frow dc-frow-wide">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M4 8h13l-3-3M20 16H7l3 3"></path></svg></span>
                    <div>
                        <p class="row-label">Import from another reader</p>
                        <p class="muted">
                            Bring a library across from Mihon, Tachiyomi (SY, J2K, Aniyomi, Neko, older .json backups)
                            or Mangayomi. Titles, read progress, categories and AniList links come across; each new
                            title is tracked until it is linked to one of your sources. You see what will change before
                            anything is written, and a restore point is saved first so you can undo it.
                        </p>
                        {#if readerImportPreview}
                            <div
                                class="reader-import-preview"
                                style="display:flex;flex-direction:column;gap:8px;width:100%;margin-top:10px">
                                <p class="muted">
                                    {readerImportPreview.total} titles in this file, {readerImportPreview.withProgress} with
                                    read progress, {readerImportPreview.withAniList} with an AniList link.
                                    {#if readerImportPreview.notInLibrary > 0}
                                        {readerImportPreview.notInLibrary} were not in your library there and are left out.
                                    {/if}
                                </p>
                                <label style="display:flex;gap:6px;align-items:center">
                                    <input
                                        type="checkbox"
                                        checked={readerImportRaiseProgress}
                                        disabled={readerImportWorking}
                                        onchange={e => setReaderImportRaiseProgress(e.currentTarget.checked)} />
                                    Move progress up where the file is further ahead (never moves it back)
                                </label>
                                {#each READER_IMPORT_GROUPS as g (g.group)}
                                    {@const count = readerImportPreview.counts[g.group]}
                                    {@const sample = readerImportPreview.samples[g.group] ?? []}
                                    {#if count > 0}
                                        <details class="reader-import-group">
                                            <summary>{count} · {g.label}</summary>
                                            <ul class="muted">
                                                {#each sample as row, i (i)}
                                                    <li>
                                                        {row.title}{#if row.group === "progress"}: chapter {row.from ??
                                                                "none"} to {row.to}{/if}
                                                    </li>
                                                {/each}
                                                {#if count > sample.length}<li>
                                                        and {count - sample.length} more
                                                    </li>{/if}
                                            </ul>
                                        </details>
                                    {/if}
                                {/each}
                                <div style="display:flex;gap:8px;flex-wrap:wrap">
                                    <button
                                        type="button"
                                        disabled={readerImportWorking}
                                        onclick={() => void confirmReaderImport()}>
                                        {readerImportWorking ? "Importing…" : "Import"}
                                    </button>
                                    <button type="button" class="btn-outline" onclick={cancelReaderImport}
                                        >Cancel</button>
                                </div>
                            </div>
                        {/if}
                        {#if readerImportMessage}<p class="muted" style="margin-top:8px">{readerImportMessage}</p>{/if}
                        {#if readerImportUndoId !== null}
                            <button
                                type="button"
                                class="btn-outline"
                                style="margin-top:8px"
                                disabled={backupRestoring}
                                onclick={() => void undoReaderImport()}>
                                Undo this import
                            </button>
                        {/if}
                    </div>
                    <div class="dc-frow-ctl">
                        <select bind:value={readerImportFormat} aria-label="Backup format">
                            {#each IMPORT_FORMATS as f}
                                <option value={f.id}>{f.label}</option>
                            {/each}
                        </select>
                        <label class="file-label">
                            Choose file
                            <input
                                type="file"
                                accept={readerImportAccept}
                                onchange={e => {
                                    const input = e.currentTarget
                                    const f = input.files?.[0]
                                    input.value = ""
                                    if (f) void previewReaderImport(f)
                                }} />
                        </label>
                        {#if readerImportWorking && !readerImportPreview}<span class="muted">Reading…</span>{/if}
                    </div>
                </div>
                <div class="dc-frow" id="data-snapshots">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"
                            ><path d="M9 14L4 9l5-5"></path><path d="M4 9h10a6 6 0 0 1 0 12h-3"></path></svg
                        ></span>
                    <div>
                        <p class="row-label">Snapshots</p>
                        <p class="muted">
                            Automatic safety-net snapshots taken before imports, syncs, clears, and repairs. Restoring
                            replaces the current library with the snapshot (and itself takes a snapshot first, so a
                            restore is always undoable).
                        </p>
                        {#if snapshotsOpen}
                            {#if backupsList.length === 0}
                                <p class="muted" style="margin-top:8px">No backups yet.</p>
                            {:else}
                                <div class="conflict-list" style="width:100%;max-height:none;margin-top:10px">
                                    {#each backupsList as backup (backup.id)}
                                        <div
                                            class="conflict-row"
                                            style="grid-template-columns:1fr auto;grid-template-rows:auto">
                                            <span class="conflict-name" style="grid-row:1">{backup.reason}</span>
                                            <span class="conflict-hint muted" style="grid-row:2">
                                                {new Date(backup.createdAt).toLocaleString()}
                                            </span>
                                            <div style="grid-column:2;grid-row:1 / 3;display:flex;gap:6px">
                                                {#if backupRestoreConfirm === backup.id}
                                                    <button
                                                        type="button"
                                                        class="btn-outline"
                                                        onclick={() => (backupRestoreConfirm = null)}>Cancel</button>
                                                    <button
                                                        type="button"
                                                        class="btn-danger"
                                                        disabled={backupRestoring}
                                                        onclick={() => void restoreBackupById(backup.id)}>
                                                        {backupRestoring ? "Restoring…" : "Yes, restore"}
                                                    </button>
                                                {:else}
                                                    <button
                                                        type="button"
                                                        class="btn-sm"
                                                        onclick={() => (backupRestoreConfirm = backup.id)}
                                                        >Restore</button>
                                                {/if}
                                            </div>
                                        </div>
                                    {/each}
                                </div>
                            {/if}
                        {/if}
                        {#if backupMessage}
                            <p class="notice" role="status" aria-live="polite">{backupMessage}</p>
                        {/if}
                    </div>
                    <button
                        type="button"
                        class="btn-outline"
                        aria-expanded={snapshotsOpen}
                        onclick={() => (snapshotsOpen = !snapshotsOpen)}>
                        {snapshotsOpen ? "Hide" : `View (${backupsList.length})`}
                    </button>
                </div>
                <div class="dc-frow">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"
                            ><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path><path
                                d="M14 3v5h5M9 13h6M9 17h6"></path
                            ></svg
                        ></span>
                    <div>
                        <p class="row-label">Export diagnostic log</p>
                        <p class="muted">
                            A redacted text log of recent activity (chapter fetches, update checks, errors) to help
                            diagnose a problem. Includes your library's titles/sources but no tokens.
                        </p>
                    </div>
                    <button type="button" class="btn-outline" onclick={() => void exportLog()}>Export log</button>
                </div>
                <div class="dc-frow">
                    <span class="fic" aria-hidden="true"
                        ><svg class="dc-ic" viewBox="0 0 24 24"
                            ><path
                                d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"
                            ></path
                            ></svg
                        ></span>
                    <div>
                        <p class="row-label">Repair auto-tracked entries</p>
                        <p class="muted">
                            Finds library titles that were created as a fallback when a chapter couldn't be matched to a
                            real source page (e.g. during a period a source was broken), and merges the duplicates into
                            one properly-linked title.
                        </p>
                    </div>
                    <button
                        type="button"
                        class="btn-outline"
                        disabled={cleanupScanning}
                        onclick={() => void runCleanupScan()}>
                        {cleanupScanning ? "Scanning…" : "Scan"}
                    </button>
                </div>
                {#if LabSampleRow}
                    <LabSampleRow onloaded={sampleDataLoaded} />
                {/if}
            </div>
            {#if cleanupResult}
                <div class="conflict-panel">
                    <p class="conflict-title">
                        {cleanupResult.groups.length} title{cleanupResult.groups.length !== 1 ? "s" : ""} found from
                        {cleanupResult.candidateCount} auto-tracked entr{cleanupResult.candidateCount !== 1
                            ? "ies"
                            : "y"}
                        {#if cleanupResult.unresolved.length > 0}
                            · {cleanupResult.unresolved.length} could not be resolved
                        {/if}
                    </p>
                    <div class="conflict-list" style="max-height:360px">
                        {#each cleanupResult.groups as group (group.canonicalId)}
                            <div
                                style="display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:6px;background:var(--surface-raised, rgba(255,255,255,0.03))">
                                <div style="display:flex;align-items:center;gap:8px">
                                    <input
                                        type="checkbox"
                                        checked={cleanupSelected[group.canonicalId] !== false}
                                        onchange={e =>
                                            (cleanupSelected = {
                                                ...cleanupSelected,
                                                [group.canonicalId]: e.currentTarget.checked
                                            })} />
                                    <span class="conflict-name" style="max-width:none">{group.canonicalTitle}</span>
                                    <span class="conflict-hint muted" style="max-width:none">
                                        {sourceName(group.sourceId)} · {group.records.length} entr{group.records
                                            .length !== 1
                                            ? "ies"
                                            : "y"}{group.selfHeal ? " · self-heal" : ""}{group.inLibrary
                                            ? " · already in library"
                                            : ""}
                                    </span>
                                    <button
                                        type="button"
                                        class="btn-sm"
                                        style="margin-left:auto"
                                        onclick={() =>
                                            (cleanupExpanded = {
                                                ...cleanupExpanded,
                                                [group.canonicalId]: !cleanupExpanded[group.canonicalId]
                                            })}>
                                        {cleanupExpanded[group.canonicalId] ? "Hide" : "Show"} entries
                                    </button>
                                </div>
                                {#if cleanupExpanded[group.canonicalId]}
                                    <div style="padding-left:26px;display:flex;flex-direction:column;gap:4px">
                                        {#each group.records as record (record.mangaId)}
                                            <p class="muted" style="font-size:12px;margin:0">
                                                {record.title} - {record.sourceUrl} - ch.
                                                {record.matchedChapterNumbers.join(", ") || "?"} ({record.matchedBy})
                                            </p>
                                        {/each}
                                        {#if group.overflowCount}
                                            <p class="muted" style="font-size:12px;margin:0">
                                                …and {group.overflowCount} more (picked up on a later scan)
                                            </p>
                                        {/if}
                                    </div>
                                {/if}
                            </div>
                        {/each}
                    </div>
                    {#if cleanupResult.unresolved.length > 0}
                        <p class="conflict-hint muted" style="margin:0">Unresolved:</p>
                        <div class="conflict-list">
                            {#each cleanupResult.unresolved as u (u.mangaId)}
                                <div class="conflict-row">
                                    <span class="conflict-name">{u.title}</span>
                                    <span class="conflict-hint muted">{sourceName(u.sourceId)} · {u.reason}</span>
                                </div>
                            {/each}
                        </div>
                    {/if}
                    <div class="conflict-actions">
                        <button type="button" class="btn-outline" onclick={cancelCleanup}>Cancel</button>
                        <button
                            type="button"
                            disabled={cleanupApplying || cleanupSelectedGroups.length === 0}
                            onclick={() => void applyCleanup()}>
                            {cleanupApplying
                                ? "Merging…"
                                : `Merge ${cleanupSelectedEntryCount} entries into ${cleanupSelectedGroups.length} titles`}
                        </button>
                    </div>
                </div>
            {:else if cleanupMessage}
                <p class="notice" role="status" aria-live="polite">
                    {cleanupMessage}
                    {#if cleanupBackupId !== null}
                        <button type="button" class="btn-sm" onclick={() => void undoCleanup()}>Undo</button>
                    {/if}
                </p>
            {/if}
            <div class="dc-pointer">
                <span
                    >Titles not updating? Fixes for update problems live in <strong>Sources &gt; Fix updates</strong
                    >.</span>
                <button type="button" class="btn-sm btn-outline" onclick={() => openSourcesPage("fix")}>Open</button>
            </div>
        {:else}
            <h1>Settings</h1>
            {#if showAccountNudge}
                <div class="account-nudge">
                    <button type="button" class="account-nudge-x" aria-label="Dismiss" onclick={dismissAccountNudge}
                        >✕</button>
                    <p class="account-nudge-title">Get more from your library</p>
                    <p class="muted">
                        A free weeb.ltd account syncs your library across devices, keeps an automatic cloud backup, and
                        unlocks community features. Recommended.
                    </p>
                    <div class="account-nudge-actions">
                        <button type="button" onclick={startSignIn}>Create a free account</button>
                        <button type="button" class="btn-outline" onclick={() => jumpToSettings("account")}>
                            I already have a code
                        </button>
                    </div>
                </div>
            {/if}
            <div class="settings-shell">
                <aside class="settings-rail">
                    <input
                        class="settings-search"
                        type="search"
                        placeholder="Find a setting"
                        aria-label="Find a setting"
                        bind:value={settingsQuery} />
                    <nav aria-label="Settings sections">
                        {#each SETTINGS_SECTIONS as s (s.id)}
                            <button
                                type="button"
                                class:active={settingsActive === s.id}
                                class:danger={s.id === "danger"}
                                hidden={!sectionVisible(s.id)}
                                onclick={() => jumpToSettings(s.id)}>
                                {s.label}
                            </button>
                        {/each}
                    </nav>
                </aside>
                <div class="settings-body" use:settingsScrollSpy>
                    <section
                        id="settings-library"
                        class="settings-section"
                        data-settings-section="library"
                        hidden={!sectionVisible("library")}>
                        <header>
                            <h2>Library &amp; updates</h2>
                            <p class="muted">
                                What gets saved, how often we look for new chapters, and how the extension itself
                                updates.
                            </p>
                        </header>
                        <div class="settings-grid">
                            <div class="settings-row" hidden={!settingMatches("Auto-add manga")}>
                                <div>
                                    <p class="row-label">Auto-add manga</p>
                                    <p class="muted">Save titles automatically when a supported chapter is opened.</p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.autoAdd ?? true}
                                        onchange={e => changeAutoAdd(e.currentTarget.checked)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Track reading on the source site")}>
                                <div>
                                    <p class="row-label">Track reading on the source site</p>
                                    <p class="muted">
                                        Mark a chapter read when you open it on the source site, not just in the
                                        StoryHoard reader. Only ever moves progress forward.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.markReadOnVisit ?? true}
                                        onchange={e =>
                                            void updateSetting({ markReadOnVisit: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Detect on all sites")}>
                                <div>
                                    <p class="row-label">Detect on all sites</p>
                                    <p class="muted">
                                        Show the panel on any reader page you open, without allowing each site first.
                                        Your browser asks once for access to all websites. StoryHoard looks at each page
                                        you open to see whether it is a reader, and what it reads stays on your device.
                                        Off by default.
                                    </p>
                                    {#if followedSitesLost}
                                        <p class="notice">
                                            Some sites you follow lost access.
                                            <button class="link-btn" onclick={() => void regrantFollowedSites()}
                                                >Allow them again</button>
                                        </p>
                                    {/if}
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Detect on all sites"
                                        checked={allSitesGranted}
                                        onchange={e => void setDetectAllSites(e.currentTarget)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Follow recognised sites automatically")}>
                                <div>
                                    <p class="row-label">Follow recognised sites automatically</p>
                                    <p class="muted">
                                        When a reader page is recognised on a site you have already allowed, follow the
                                        site without waiting for you to add it from the toolbar button. Off by default.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.autoFollowDetected ?? false}
                                        onchange={e =>
                                            void updateSetting({ autoFollowDetected: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Update schedule")}>
                                <div>
                                    <p class="row-label">Update schedule</p>
                                    <p class="muted">
                                        How often to look for new chapters. Fast schedules check titles you are reading;
                                        paused, planned and dropped titles are checked every 6 h at most.
                                    </p>
                                </div>
                                <div style="display:flex;gap:8px;align-items:center">
                                    <select
                                        aria-label="Update schedule"
                                        value={updateIntervalSelection}
                                        onchange={e => changeUpdateInterval(e.currentTarget.value)}>
                                        <option value={0}>Manual</option>
                                        <option value={5}>Every 5 min</option>
                                        <option value={10}>Every 10 min</option>
                                        <option value={15}>Every 15 min</option>
                                        <option value={30}>Every 30 min</option>
                                        <option value={60}>Every hour</option>
                                        <option value={180}>Every 3 h</option>
                                        <option value={360}>Every 6 h</option>
                                        <option value={720}>Every 12 h</option>
                                        <option value={1440}>Daily</option>
                                    </select>
                                    {#if updateIntervalSaved}<span class="saved-flash">✓ Saved</span>{/if}
                                </div>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Auto-pause after N days")}>
                                <div>
                                    <p class="row-label">Auto-pause after N days</p>
                                    <p class="muted">
                                        Titles with no reading for this many days show as paused. 0 disables auto-pause.
                                    </p>
                                </div>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    aria-label="Auto-pause after days of no reading"
                                    style="width:96px"
                                    value={autoPauseDays}
                                    onchange={e => void changeAutoPauseDays(e.currentTarget.value)} />
                            </div>
                            <div class="settings-row" hidden={!settingMatches("New-chapter notifications")}>
                                <div>
                                    <p class="row-label">New-chapter notifications</p>
                                    <p class="muted">
                                        Show a desktop notification when an update check finds new chapters.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.notifyNewChapters ?? true}
                                        onchange={e =>
                                            void updateSetting({ notifyNewChapters: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Daily automatic backup")}>
                                <div>
                                    <p class="row-label">Daily automatic backup</p>
                                    <p class="muted">
                                        Keep a rolling on-device restore point, refreshed daily when your library
                                        changes. Restore from Data.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.autoBackup !== false}
                                        onchange={e => void updateSetting({ autoBackup: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!canSelfUpdate || !settingMatches("Extension updates")}>
                                <div>
                                    <p class="row-label">Extension updates</p>
                                    <p class="muted">
                                        {#if extensionUpdate?.available}
                                            v{extensionUpdate.latestVersion} is available.
                                        {:else if extensionUpdate}
                                            Up to date (v{extensionUpdate.latestVersion}).
                                        {:else}
                                            Check for a new version of StoryHoard.
                                        {/if}
                                    </p>
                                </div>
                                <div style="display:flex;gap:8px;align-items:center">
                                    {#if extensionUpdate?.available}
                                        <button
                                            type="button"
                                            class="btn-sm"
                                            onclick={() => openExternal(extensionUpdate!.releaseUrl)}>
                                            Download ↗
                                        </button>
                                    {/if}
                                    <button
                                        type="button"
                                        class="btn-outline btn-sm"
                                        disabled={checkingExtUpdate}
                                        onclick={() => void checkForExtensionUpdate()}>
                                        {checkingExtUpdate ? "Checking…" : "Check now"}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </section>
                    <section
                        id="settings-reader"
                        class="settings-section"
                        data-settings-section="reader"
                        hidden={!sectionVisible("reader")}>
                        <header>
                            <h2>Reading</h2>
                            <p class="muted">
                                Defaults for on-site reading. Each can still be changed per title from the on-site
                                panel.
                            </p>
                        </header>
                        <div class="settings-grid">
                            <div class="settings-row" hidden={!settingMatches("Default view")}>
                                <div>
                                    <p class="row-label">Default view</p>
                                    <p class="muted">
                                        How a title opens the first time. Strip is one continuous scroll; Single is one
                                        page at a time; Double shows two-page spreads. Your per-title choice in the
                                        reader is remembered and overrides this.
                                    </p>
                                </div>
                                <select
                                    aria-label="Default view"
                                    value={(settings?.readingSpread ?? 1) === 2
                                        ? "double"
                                        : (settings?.readingMode ?? "continuous") === "single"
                                          ? "single"
                                          : "strip"}
                                    onchange={e => {
                                        const v = e.currentTarget.value
                                        void updateSetting(
                                            v === "strip"
                                                ? { readingMode: "continuous", readingSpread: 1 }
                                                : v === "single"
                                                  ? { readingMode: "single", readingSpread: 1 }
                                                  : { readingMode: "single", readingSpread: 2 }
                                        )
                                    }}>
                                    <option value="strip">Strip (continuous scroll)</option>
                                    <option value="single">Single page</option>
                                    <option value="double">Double page</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Reading direction")}>
                                <div>
                                    <p class="row-label">Reading direction</p>
                                    <p class="muted">Left-to-right, right-to-left (manga), or vertical (webtoon).</p>
                                </div>
                                <select
                                    aria-label="Reading direction"
                                    value={settings?.readingDirection ?? "ltr"}
                                    onchange={e =>
                                        void updateSetting({
                                            readingDirection: e.currentTarget.value as "ltr" | "rtl" | "vertical"
                                        })}>
                                    <option value="ltr">Left to right</option>
                                    <option value="rtl">Right to left</option>
                                    <option value="vertical">Vertical</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Page fit")}>
                                <div>
                                    <p class="row-label">Page fit</p>
                                    <p class="muted">How pages are scaled to the viewport.</p>
                                </div>
                                <select
                                    aria-label="Page fit"
                                    value={settings?.pageFit ?? "width"}
                                    onchange={e =>
                                        void updateSetting({
                                            pageFit: e.currentTarget.value as
                                                | "width"
                                                | "height"
                                                | "contain"
                                                | "original"
                                                | "actual"
                                        })}>
                                    <option value="width">Fit width</option>
                                    <option value="height">Fit height</option>
                                    <option value="contain">Fit screen</option>
                                    <option value="original">Original size</option>
                                    <option value="actual">Actual size (native resolution)</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Page width")}>
                                <div>
                                    <p class="row-label">Page width</p>
                                    <p class="muted">
                                        How much of the width Fit-width fills: {settings?.pageWidthPct ?? 100}%. Lower
                                        it for long strips, raise it to fill the screen.
                                    </p>
                                </div>
                                <input
                                    type="range"
                                    min="30"
                                    max="100"
                                    step="5"
                                    aria-label="Page width percent"
                                    value={settings?.pageWidthPct ?? 100}
                                    onchange={e =>
                                        void updateSetting({ pageWidthPct: Number(e.currentTarget.value) })} />
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Show page number")}>
                                <div>
                                    <p class="row-label">Show page number</p>
                                    <p class="muted">Overlay the current page number while reading.</p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.showPageNumber ?? true}
                                        onchange={e =>
                                            void updateSetting({ showPageNumber: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Double-page gap")}>
                                <div>
                                    <p class="row-label">Double-page gap</p>
                                    <p class="muted">
                                        Space between the two pages in Double-page mode: {settings?.spreadGapPx ?? 8}px.
                                        Seamless spreads ignore this.
                                    </p>
                                </div>
                                <input
                                    type="range"
                                    min="0"
                                    max="40"
                                    step="1"
                                    aria-label="Double-page gap in pixels"
                                    value={settings?.spreadGapPx ?? 8}
                                    onchange={e =>
                                        void updateSetting({ spreadGapPx: Number(e.currentTarget.value) })} />
                            </div>
                            <div
                                class="settings-row"
                                hidden={!settingMatches("Remove gaps between pages (continuous mode)")}>
                                <div>
                                    <p class="row-label">Remove gaps between pages (continuous mode)</p>
                                    <p class="muted">
                                        Seamless webtoon-style scroll with no vertical gap between page images.
                                    </p>
                                </div>
                                <div style="display:flex;gap:8px;align-items:center">
                                    <label class="toggle">
                                        <input
                                            type="checkbox"
                                            checked={noGapSelection}
                                            onchange={e => void changeNoGapContinuous(e.currentTarget.checked)} />
                                        <span class="track"></span>
                                    </label>
                                    {#if noGapSelectionSaved}<span class="saved-flash">✓ Saved</span>{/if}
                                </div>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Preload pages")}>
                                <div>
                                    <p class="row-label">Preload pages</p>
                                    <p class="muted">How many upcoming pages load eagerly (0-10).</p>
                                </div>
                                <input
                                    type="number"
                                    min="0"
                                    max="10"
                                    aria-label="Preload pages"
                                    value={settings?.preloadPages ?? 3}
                                    onchange={e =>
                                        void updateSetting({
                                            preloadPages: Math.max(0, Math.min(10, Number(e.currentTarget.value) || 0))
                                        })} />
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Open chapters in")}>
                                <div>
                                    <p class="row-label">Open chapters in</p>
                                    <p class="muted">
                                        Your resume chapter, or the source's main page - both open on the source site.
                                        (Ctrl/middle-click always opens the source page.)
                                    </p>
                                </div>
                                <select
                                    aria-label="Open chapters in"
                                    value={settings?.openChapterIn ?? "reader"}
                                    onchange={e =>
                                        void updateSetting({
                                            openChapterIn: e.currentTarget.value as "reader" | "browser"
                                        })}>
                                    <option value="reader">Resume chapter</option>
                                    <option value="browser">Source page</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Chapter language")}>
                                <div>
                                    <p class="row-label">Chapter language</p>
                                    <p class="muted">Preferred translation language for chapter listings.</p>
                                </div>
                                <select
                                    aria-label="Chapter language"
                                    value={settings?.language ?? "en"}
                                    onchange={e => void updateSetting({ language: e.currentTarget.value })}>
                                    <option value="en">English</option>
                                    <option value="es">Spanish</option>
                                    <option value="es-la">Spanish (Latin America)</option>
                                    <option value="fr">French</option>
                                    <option value="pt-br">Portuguese (Brazil)</option>
                                    <option value="de">German</option>
                                    <option value="ru">Russian</option>
                                    <option value="id">Indonesian</option>
                                    <option value="it">Italian</option>
                                    <option value="pl">Polish</option>
                                    <option value="ja">Japanese</option>
                                    <option value="ko">Korean</option>
                                    <option value="zh">Chinese</option>
                                    <option value="zh-hk">Chinese (Hong Kong)</option>
                                    <option value="ar">Arabic</option>
                                    <option value="vi">Vietnamese</option>
                                </select>
                            </div>
                        </div>
                    </section>
                    <section
                        id="settings-appearance"
                        class="settings-section"
                        data-settings-section="appearance"
                        hidden={!sectionVisible("appearance")}>
                        <header>
                            <h2>Appearance &amp; habits</h2>
                            <p class="muted">Theme, your daily goal, and what stays blurred on the shelf.</p>
                        </header>
                        <div class="settings-grid">
                            <div class="settings-row" hidden={!settingMatches("Theme")}>
                                <div>
                                    <p class="row-label">Theme</p>
                                    <p class="muted">Dark, light, or follow your system setting.</p>
                                </div>
                                <select
                                    aria-label="Theme"
                                    value={settings?.theme ?? "dark"}
                                    onchange={e =>
                                        void updateSetting({
                                            theme: e.currentTarget.value as "dark" | "light" | "system"
                                        })}>
                                    <option value="dark">Dark</option>
                                    <option value="light">Light</option>
                                    <option value="system">System</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Start page")}>
                                <div>
                                    <p class="row-label">Start page</p>
                                    <p class="muted">Which page StoryHoard opens to.</p>
                                </div>
                                <select
                                    aria-label="Start page"
                                    value={settings?.startPage ?? "discover"}
                                    onchange={e =>
                                        void updateSetting({
                                            startPage: e.currentTarget.value as "discover" | "library"
                                        })}>
                                    <option value="discover">Discover</option>
                                    <option value="library">Library</option>
                                </select>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Community link")}>
                                <div>
                                    <p class="row-label">Show weeb.ltd Community link</p>
                                    <p class="muted">
                                        Adds a Community link to the sidebar and footer. Hides automatically if the site
                                        is unreachable.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        aria-label="Show weeb.ltd Community link"
                                        checked={settings?.showCommunity ?? true}
                                        onchange={e =>
                                            void updateSetting({ showCommunity: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Daily reading goal")}>
                                <div>
                                    <p class="row-label">Daily reading goal</p>
                                    <p class="muted">
                                        Chapters per day to aim for (0 disables). Shown on the Stats tab.
                                    </p>
                                </div>
                                <input
                                    type="number"
                                    min="0"
                                    max="50"
                                    aria-label="Daily reading goal"
                                    value={settings?.dailyGoal ?? 0}
                                    onchange={e =>
                                        void updateSetting({
                                            dailyGoal: Math.max(0, Math.min(50, Number(e.currentTarget.value) || 0))
                                        })} />
                            </div>
                            <div class="settings-row" hidden={!settingMatches("Blur NSFW covers")}>
                                <div>
                                    <p class="row-label">Blur NSFW covers</p>
                                    <p class="muted">
                                        Blur covers of titles you've marked NSFW (from the detail view).
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={settings?.blurNsfw ?? true}
                                        onchange={e => void updateSetting({ blurNsfw: e.currentTarget.checked })} />
                                    <span class="track"></span>
                                </label>
                            </div>
                        </div>
                    </section>
                    <section
                        id="settings-account"
                        class="settings-section"
                        data-settings-section="account"
                        hidden={!sectionVisible("account")}>
                        <header>
                            <h2>weeb.ltd account</h2>
                            <p class="muted">
                                Sync your library across browsers and devices through your weeb.ltd account.
                            </p>
                        </header>
                        <div class="settings-grid">
                            {#if accountProfile?.token}
                                <div class="settings-row" hidden={!settingMatches("weeb.ltd account")}>
                                    <div>
                                        <p class="row-label">
                                            Linked{accountProfile.name ? ` as ${accountProfile.name}` : ""}
                                            {#if accountProfile.invalid}<span class="muted"> · token revoked</span>{/if}
                                            {#if accountProfile.syncProblem === "suspended"}<span class="muted">
                                                    · account suspended, sync paused</span
                                                >{:else if accountProfile.syncProblem === "failed"}<span class="muted">
                                                    · last sync failed</span
                                                >{:else if accountProfile.syncProblem === "permission"}<span
                                                    class="muted">
                                                    · waiting for Firefox to allow sending</span
                                                >{/if}
                                        </p>
                                        <p class="muted">
                                            {accountProfile.lastSyncAt
                                                ? `Last synced ${new Date(accountProfile.lastSyncAt).toLocaleString()} · ${accountProfile.itemCount ?? 0} titles on the account.`
                                                : "Not synced yet."}
                                        </p>
                                    </div>
                                    <div class="sync-actions">
                                        <button
                                            type="button"
                                            onclick={() => void syncAccountNow()}
                                            disabled={accountBusy || accountProfile.invalid}>
                                            {accountBusy ? "Syncing…" : "Sync now"}
                                        </button>
                                        <button type="button" class="btn-outline" onclick={() => void unlinkAccount()}
                                            >Unlink</button>
                                    </div>
                                </div>
                            {:else}
                                <div class="settings-row" hidden={!settingMatches("Link this device")}>
                                    <div>
                                        <p class="row-label">Link this device</p>
                                        <p class="muted">
                                            Sync your library across browsers and devices. Create a link token at
                                            <a href={`${SITE_BASE}/account`} target="_blank" rel="noopener noreferrer"
                                                >weeb.ltd/account</a>
                                            and paste it here. Stored locally on this device only.
                                        </p>
                                    </div>
                                    <div class="sync-token">
                                        <input
                                            type="password"
                                            placeholder="weeb_…"
                                            bind:value={accountToken}
                                            onkeydown={e => {
                                                if (e.key === "Enter") void linkAccount()
                                            }} />
                                        <button
                                            type="button"
                                            onclick={() => void linkAccount()}
                                            disabled={!accountToken.trim() || accountBusy}>
                                            {accountBusy ? "Linking…" : "Link"}
                                        </button>
                                    </div>
                                </div>
                            {/if}
                        </div>
                        {#if accountMessage}<p class="notice">{accountMessage}</p>{/if}
                    </section>
                    <section
                        id="settings-community"
                        class="settings-section"
                        data-settings-section="community"
                        hidden={!sectionVisible("community")}>
                        <header>
                            <h2>Privacy &amp; community</h2>
                            <p class="muted">Community features are opt-in.</p>
                        </header>
                        <div class="settings-grid">
                            {#if !communityConfigured}
                                <p class="muted">Community features are not configured in this build.</p>
                            {/if}
                            <div class="settings-row" hidden={!settingMatches("Community features")}>
                                <div>
                                    <p class="row-label">Community features</p>
                                    <p class="muted">
                                        Send your reading activity and a username for leaderboards and community picks.
                                    </p>
                                </div>
                                <label class="toggle">
                                    <input
                                        type="checkbox"
                                        checked={communityProfile?.enabled ?? false}
                                        onchange={e =>
                                            e.currentTarget.checked
                                                ? void requestCommunityConsent(e.currentTarget)
                                                : void toggleCommunity(false, e.currentTarget)} />
                                    <span class="track"></span>
                                </label>
                            </div>
                            {#if communityProfile?.needsPermission}
                                <div class="settings-row" hidden={!settingMatches("Community features")}>
                                    <div>
                                        <p class="row-label">Community features are paused</p>
                                        <p class="muted">
                                            You turned them on before, but Firefox now needs your permission to send
                                            community data. Nothing is sent until you allow it.
                                        </p>
                                    </div>
                                    <div class="sync-actions">
                                        <button
                                            type="button"
                                            class="btn-outline"
                                            onclick={() => void toggleCommunity(true)}>Allow and turn on</button>
                                        <button
                                            type="button"
                                            class="btn-outline"
                                            onclick={() => void toggleCommunity(false)}>Turn off</button>
                                    </div>
                                </div>
                            {/if}
                            {#if analyticsConfigured}
                                <div class="settings-row" hidden={!settingMatches("Usage analytics")}>
                                    <div>
                                        <p class="row-label">Usage analytics</p>
                                        <p class="muted">{USAGE_ANALYTICS_LINE}</p>
                                    </div>
                                    <label class="toggle">
                                        <input
                                            type="checkbox"
                                            checked={(settings?.usageAnalytics ?? true) && usageDataGranted}
                                            onchange={e => void setUsageAnalytics(e.currentTarget)} />
                                        <span class="track"></span>
                                    </label>
                                </div>
                            {/if}
                            <div
                                class="settings-row"
                                style="flex-direction:column;align-items:flex-start;gap:6px"
                                hidden={!settingMatches("What we collect")}>
                                <p class="row-label">What we collect</p>
                                <ul class="policy-list">
                                    {#each DATA_COLLECTED as item}<li>{item}</li>{/each}
                                </ul>
                                <button type="button" class="link-btn" onclick={() => (showPolicy = !showPolicy)}>
                                    {showPolicy ? "Hide privacy policy" : "Read the full privacy policy"}
                                </button>
                                {#if showPolicy}
                                    <div class="policy-doc">
                                        {#each PRIVACY_POLICY as section}
                                            <h4>{section.heading}</h4>
                                            {#each section.body as line}<p class="muted">{line}</p>{/each}
                                        {/each}
                                        <p class="muted">
                                            Hosted copy:
                                            <a href={POLICY_URL} target="_blank" rel="noopener noreferrer"
                                                >{POLICY_URL}</a>
                                        </p>
                                    </div>
                                {/if}
                                {#if communityProfile}
                                    <p class="muted">
                                        {#if communityProfile.consentVersion > 0}
                                            You accepted v{communityProfile.consentVersion} on {new Date(
                                                communityProfile.consentAt
                                            ).toLocaleDateString()}.
                                        {:else}
                                            Community features are off. Nothing is collected.
                                        {/if}
                                    </p>
                                {/if}
                            </div>
                            {#if communityProfile?.enabled}
                                <div
                                    class="settings-row"
                                    style="flex-direction:column;align-items:flex-start;gap:8px"
                                    hidden={!settingMatches("Community username")}>
                                    <div>
                                        <p class="row-label">Community username</p>
                                        <p class="muted">
                                            {#if communityProfile.userId}
                                                Registered as <strong>{communityProfile.username}</strong>. Your reading
                                                data syncs hourly.
                                            {:else}
                                                Choose a display name for the leaderboard. Letters, numbers, emoji, _
                                                and - allowed.
                                            {/if}
                                        </p>
                                    </div>
                                    {#if !communityProfile.userId}
                                        <div style="display:flex;gap:8px;align-items:center;width:100%">
                                            <input
                                                type="text"
                                                placeholder="your-username"
                                                maxlength="30"
                                                style="flex:1"
                                                bind:value={communityUsernameInput}
                                                onkeydown={e => {
                                                    if (e.key === "Enter") void registerCommunity()
                                                }} />
                                            <button onclick={() => void registerCommunity()}>Join</button>
                                        </div>
                                        {#if communityRegisterError}
                                            <p class="muted" style="color:var(--color-warn)">
                                                {communityRegisterError}
                                            </p>
                                        {/if}
                                    {/if}
                                </div>
                            {/if}
                            {#if communityProfile?.userId}
                                <div
                                    class="settings-row"
                                    style="flex-direction:column;align-items:flex-start;gap:8px"
                                    hidden={!settingMatches("Delete my community data")}>
                                    <div>
                                        <p class="row-label">Delete my community data</p>
                                        <p class="muted">
                                            Permanently removes your username, votes, and reading events from our
                                            server.
                                        </p>
                                    </div>
                                    {#if deleteDataConfirm}
                                        <div style="display:flex;gap:8px">
                                            <button
                                                type="button"
                                                class="btn-sm confirm-remove-btn armed"
                                                disabled={deleteDataWorking}
                                                onclick={() => void deleteCommunityData()}
                                                >{deleteDataWorking ? "Deleting…" : "Confirm delete"}</button>
                                            <button
                                                type="button"
                                                class="btn-sm"
                                                onclick={() => (deleteDataConfirm = false)}>Cancel</button>
                                        </div>
                                    {:else}
                                        <button type="button" class="btn-sm" onclick={() => (deleteDataConfirm = true)}
                                            >Delete my community data</button>
                                    {/if}
                                </div>
                            {/if}
                        </div>
                    </section>
                    <section
                        id="settings-danger"
                        class="settings-section danger"
                        data-settings-section="danger"
                        hidden={!sectionVisible("danger")}>
                        <header>
                            <h2>Danger zone</h2>
                            <p class="muted">These cannot be undone. Take a backup from the Data tab first.</p>
                        </header>
                        <div class="settings-grid">
                            <div
                                class="settings-row"
                                style="flex-direction:column;align-items:flex-start;gap:10px"
                                hidden={!settingMatches("Clear reading history")}>
                                <div>
                                    <p class="row-label">Clear reading history</p>
                                    <p class="muted">
                                        Removes all history events and reading progress. Library manga and chapters are
                                        kept.
                                    </p>
                                </div>
                                {#if clearConfirm === "history"}
                                    <p class="muted" style="color:var(--color-warn)">
                                        This removes all history and progress and cannot be undone.
                                    </p>
                                    <div style="display:flex;gap:8px">
                                        <button class="btn-outline" onclick={() => (clearConfirm = "")}>Cancel</button>
                                        <button
                                            class="btn-danger"
                                            disabled={clearWorking}
                                            onclick={() => void executeClear("history")}>
                                            {clearWorking ? "Clearing…" : "Yes, clear history"}
                                        </button>
                                    </div>
                                {:else}
                                    <button class="btn-outline" onclick={() => (clearConfirm = "history")}
                                        >Clear history</button>
                                {/if}
                            </div>
                            <div
                                class="settings-row"
                                style="flex-direction:column;align-items:flex-start;gap:10px"
                                hidden={!settingMatches("Clear entire library")}>
                                <div>
                                    <p class="row-label">Clear entire library</p>
                                    <p class="muted">
                                        Wipes all manga, chapters, history, bookmarks, and covers from local storage.
                                        Cannot be undone.
                                    </p>
                                </div>
                                {#if clearConfirm === "all"}
                                    <p class="muted" style="color:var(--color-warn)">
                                        Everything will be deleted permanently.
                                    </p>
                                    <div style="display:flex;gap:8px">
                                        <button class="btn-outline" onclick={() => (clearConfirm = "")}>Cancel</button>
                                        <button
                                            class="btn-danger"
                                            disabled={clearWorking}
                                            onclick={() => void executeClear("all")}>
                                            {clearWorking ? "Clearing…" : "Yes, wipe everything"}
                                        </button>
                                    </div>
                                {:else}
                                    <button class="btn-danger" onclick={() => (clearConfirm = "all")}
                                        >Clear library</button>
                                {/if}
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        {/if}
    </main>
</div>

{#if detailManga}
    {@const noSite = hasNoSite(detailManga)}
    {@const relink = isFlaggedForRelink(updateStatus?.relinkTitles, detailManga.id)}
    {@const readCh = detailManga.lastReadChapterNumber}
    {@const latestCh = detailManga.latestChapterNumber}
    {@const behindBy =
        readCh !== undefined && latestCh !== undefined && latestCh > readCh
            ? Math.round((latestCh - readCh) * 10) / 10
            : 0}
    <div
        class="detail-overlay"
        role="button"
        tabindex="0"
        onclick={closeDetail}
        onkeydown={e => {
            if (e.key === "Escape" || e.key === "Enter") closeDetail()
        }}>
        <div
            class="detail-card"
            role="dialog"
            aria-label={detailManga.title}
            tabindex="0"
            onclick={e => e.stopPropagation()}
            onkeydown={() => {}}>
            <button
                type="button"
                class="btn-icon detail-close"
                aria-label="Close"
                disabled={mergeIntoBusy}
                onclick={closeDetail}>×</button>
            <aside class="detail-left">
                <div class="detail-id">
                    <div class="detail-cover">
                        {#if (coverSrcs[detailManga.id] ?? detailManga.coverUrl) && !failedCovers.has(detailManga.id)}<img
                                src={proxiedCoverUrl(coverSrcs[detailManga.id] ?? detailManga.coverUrl)}
                                alt=""
                                class:nsfw-blur={detailManga.nsfw && (settings?.blurNsfw ?? true)}
                                onerror={() => detailManga && coverFailed(detailManga.id)} />{:else}<span
                                class="cover-initial"
                                class:loading={refreshingCovers}
                                style="--ph-hue:{coverHue(detailManga.title)}"
                                >{#if refreshingCovers}<CoverLoader />{:else}{detailManga.title[0]}{/if}</span
                            >{/if}
                    </div>
                    <div class="detail-id-text">
                        <h2>{detailManga.title}</h2>
                        <p class="detail-meta">
                            {noSite
                                ? "No site yet"
                                : sourceName(detailManga.sourceId)}{#if sourceOfficialIds.has(detailManga.sourceId)}
                                <span class="where-badge">Official</span>{/if} · {detailManga.status}
                            {#if detailManga.authors && detailManga.authors.length > 0}
                                <br />by {detailManga.authors.join(", ")}
                            {/if}
                        </p>
                        <div class="poster-rating" role="group" aria-label="Rate">
                            {#each [1, 2, 3, 4, 5] as star}
                                <button
                                    type="button"
                                    class="star"
                                    class:filled={(detailManga.rating ?? 0) >= star}
                                    aria-label={`${star} star`}
                                    onclick={() => {
                                        if (detailManga) void rate(detailManga, star)
                                    }}>★</button>
                            {/each}
                        </div>
                        {#if detailCommunityStats && (detailCommunityStats.ratingCount > 0 || detailCommunityStats.readerCount > 0)}
                            <div class="community-stats-row">
                                {#if detailCommunityStats.ratingCount > 0}
                                    <span class="community-stat">
                                        ★ {detailCommunityStats.avgRating?.toFixed(1)}
                                        <span class="muted">({detailCommunityStats.ratingCount})</span>
                                    </span>
                                {/if}
                                {#if detailCommunityStats.readerCount > 0}
                                    <span class="community-stat muted">{detailCommunityStats.readerCount} readers</span>
                                {/if}
                            </div>
                        {/if}
                    </div>
                </div>

                {#if noSite}
                    <div class="detail-progress detail-progress-empty">
                        <strong>No site yet</strong>
                        <span class="detail-hint">Find or link a site to start tracking chapters.</span>
                        <button type="button" class="btn-sm btn-secondary" onclick={showDetailSources}
                            >Find a site</button>
                    </div>
                {:else}
                    <div class="detail-progress">
                        <div class="detail-progress-nums">
                            <span class="detail-progress-ch"
                                >Ch {readCh ?? 0}{#if latestCh !== undefined}<small> / {latestCh}</small>{/if}</span>
                            {#if relink}
                                <span class="detail-pill detail-pill-warn">Needs relink</span>
                            {:else if behindBy > 0}
                                <span class="detail-pill">{behindBy} new</span>
                            {/if}
                        </div>
                        {#if latestCh}
                            <div class="detail-bar" class:stale={relink}>
                                <span style="width:{Math.min(100, Math.max(0, ((readCh ?? 0) / latestCh) * 100))}%"
                                ></span>
                            </div>
                        {/if}
                        <span class="detail-hint">
                            {#if relink}
                                Its site stopped answering. Your progress is kept.
                            {:else if behindBy > 0 && readCh !== undefined}
                                Next: Ch {readCh + 1} of {latestCh}
                            {:else if detailManga.manualTracking}
                                Manual tracking
                            {:else}
                                Up to date
                            {/if}
                        </span>
                    </div>
                    <button type="button" class="detail-wide" onclick={() => detailManga && openInReader(detailManga)}
                        >Continue reading</button>
                    {#if relink}
                        <button type="button" class="btn-secondary detail-wide" onclick={showDetailSources}
                            >Fix source</button>
                    {:else if isBehindLatest(detailManga)}
                        <button
                            type="button"
                            class="btn-secondary detail-wide"
                            title={`Mark read up to chapter ${latestCh}`}
                            onclick={() => detailManga && void markCaughtUp(detailManga)}>
                            ✓ Read up to latest (Ch {latestCh})
                        </button>
                    {/if}
                {/if}

                <div class="detail-status">
                    <p class="detail-sec-h">Status</p>
                    <div class="detail-status-seg" role="group" aria-label="Status">
                        <button
                            type="button"
                            class:active={detailEff === "reading" ||
                                detailEff === "unread" ||
                                detailEff === "completed"}
                            aria-pressed={detailEff === "reading" ||
                                detailEff === "unread" ||
                                detailEff === "completed"}
                            title="Clear override (back to reading)"
                            onclick={() => detailManga && void detailSetStatus(detailManga, "reading")}>Reading</button>
                        <button
                            type="button"
                            class:active={detailEff === "on-hold"}
                            aria-pressed={detailEff === "on-hold"}
                            title="Skips update checks and hides from the Reading tab without removing the title"
                            onclick={() => detailManga && void detailSetStatus(detailManga, "on-hold")}>On Hold</button>
                        <button
                            type="button"
                            class:active={detailEff === "dropped"}
                            aria-pressed={detailEff === "dropped"}
                            onclick={() => detailManga && void detailSetStatus(detailManga, "dropped")}>Dropped</button>
                        <button
                            type="button"
                            class:active={detailEff === "planning"}
                            aria-pressed={detailEff === "planning"}
                            onclick={() => detailManga && void detailSetStatus(detailManga, "planning")}
                            >Planning</button>
                    </div>
                </div>

                <div class="detail-left-foot">
                    <button
                        type="button"
                        class="btn-sm btn-plain"
                        onclick={() => detailManga && openInBrowser(detailManga, true, { fallback: true })}>
                        Open source
                    </button>
                    <button
                        type="button"
                        class="btn-sm btn-plain"
                        onclick={() => {
                            if (detailManga) {
                                const t = detailManga.title
                                closeDetail()
                                discoverSimilarTo(t)
                            }
                        }}>
                        Find similar
                    </button>
                    <button
                        type="button"
                        class="btn-sm btn-plain"
                        disabled={mergeIntoBusy}
                        aria-expanded={mergeIntoFor === detailManga.id}
                        onclick={() => {
                            if (!detailManga) return
                            if (mergeIntoFor === detailManga.id) mergeIntoFor = null
                            else openMergeInto(detailManga)
                        }}>
                        Merge into…
                    </button>
                    <button
                        type="button"
                        class="btn-sm btn-text-danger detail-remove"
                        disabled={mergeIntoBusy}
                        onclick={() => {
                            if (!detailManga || mergeIntoBusy) return
                            if (
                                !confirm(
                                    `Remove "${detailManga.title}" from your library? Its reading history goes with it. To keep the history on another copy of this title, use Merge into instead.`
                                )
                            )
                                return
                            void remove(detailManga.id)
                            closeDetail()
                        }}>Remove</button>
                    {#if mergeIntoFor === detailManga.id}
                        {@const self = detailManga}
                        <div class="merge-into" role="group" aria-label="Merge into another title">
                            <p class="merge-into-h">Move this title's history onto another title</p>
                            <input
                                type="search"
                                placeholder="Search your library"
                                aria-label="Search your library for the title to keep"
                                bind:value={mergeIntoQuery} />
                            {#if mergeIntoCandidates.length === 0}
                                <p class="merge-into-empty">
                                    {mergeIntoQuery.trim()
                                        ? "No title in your library matches."
                                        : "Type part of the title to keep."}
                                </p>
                            {:else}
                                <ul class="merge-into-list">
                                    {#each mergeIntoCandidates as candidate (candidate.id)}
                                        <li>
                                            <button
                                                type="button"
                                                class="btn-sm btn-plain"
                                                disabled={mergeIntoBusy}
                                                onclick={() => void mergeInto(self, candidate)}>
                                                {candidate.title}
                                                {#if candidate.lastReadChapterNumber !== undefined}<span
                                                        class="merge-into-meta"
                                                        >read {candidate.lastReadChapterNumber}</span
                                                    >{/if}
                                            </button>
                                        </li>
                                    {/each}
                                </ul>
                            {/if}
                            {#if mergeIntoError}<p class="detail-error">{mergeIntoError}</p>{/if}
                        </div>
                    {/if}
                    {#if openSourceError}<p class="detail-error">{openSourceError}</p>{/if}
                </div>
            </aside>

            <div class="detail-right" bind:this={detailRightEl}>
                {#snippet chaptersSection()}
                    <section class="detail-sec">
                        <p class="detail-sec-h">Chapters</p>
                        <div class="detail-two">
                            <div class="detail-ch-row">
                                <label class="menu-num">
                                    Read ch
                                    <input
                                        type="number"
                                        min="0"
                                        step="0.1"
                                        value={detailManga?.lastReadChapterNumber ?? ""}
                                        onchange={e =>
                                            detailManga &&
                                            void setNumber(
                                                detailManga,
                                                "lastReadChapterNumber",
                                                e.currentTarget.value
                                            )} />
                                </label>
                                {#if detailManga?.lastReadChapterNumber !== undefined}
                                    <button
                                        type="button"
                                        class="link-btn"
                                        onclick={() => detailManga && void resetProgress(detailManga)}>
                                        Reset progress
                                    </button>
                                {/if}
                                <label class="menu-num">
                                    Latest ch
                                    <input
                                        type="number"
                                        min="0"
                                        step="0.1"
                                        value={detailManga?.latestChapterNumber ?? ""}
                                        onchange={e =>
                                            detailManga &&
                                            void setNumber(
                                                detailManga,
                                                "latestChapterNumber",
                                                e.currentTarget.value
                                            )} />
                                </label>
                            </div>
                            <div class="detail-stack">
                                <label class="menu-toggle">
                                    <input
                                        type="checkbox"
                                        checked={detailManga?.manualTracking ?? false}
                                        onchange={e =>
                                            detailManga && void setManual(detailManga, e.currentTarget.checked)} />
                                    Manual tracking
                                </label>
                                <p class="detail-hint">
                                    Keeps the numbers you set. The site is not checked for new chapters.
                                </p>
                            </div>
                        </div>
                        {#if detailManga && trackingOnlySourceIds.includes(detailManga.sourceId)}
                            <p class="detail-hint">
                                Updates when you visit: new chapters for this title are picked up when you open the
                                site, not by background checks.
                            </p>
                        {/if}
                    </section>
                {/snippet}

                {#if !noSite}{@render chaptersSection()}{/if}

                <section class="detail-sec" id="detail-sources">
                    <TitleSources
                        mangaId={detailManga.id}
                        refreshKey={sourcesRefresh}
                        onMakeMain={candidate => detailManga && openChangeSource(detailManga, candidate)}
                        onChangeSource={() => detailManga && openChangeSource(detailManga, null)}
                        onChanged={() => void load()} />
                    {#if entryNeedsSource(detailManga, relink)}
                        <div class="detail-find">
                            <p class="detail-sec-h">Find a live source (keeps your progress)</p>
                            <FindSource
                                manga={detailManga}
                                {hasPermission}
                                onPick={candidate => detailManga && openChangeSource(detailManga, candidate)} />
                        </div>
                    {/if}
                    <div class="detail-mirrors">
                        <button
                            type="button"
                            class="btn-sm btn-plain"
                            disabled={mirrorChecking || !hasPermission}
                            title={hasPermission
                                ? "Search every supported source for this title"
                                : "Grant source access first"}
                            onclick={() => detailManga && void checkMirrors(detailManga)}>
                            {mirrorChecking ? "Checking mirrors…" : "Check mirrors"}
                        </button>
                        {#if !mirrorChecking && mirrorCheckedFor === detailManga.id}
                            {#if mirrorResults.length === 0}
                                <span class="muted">No other supported mirror found.</span>
                            {:else}
                                <div class="mirror-list">
                                    {#each mirrorResults as r}
                                        {@const official = isOfficialUrl(r.url)}
                                        <div class="mirror-row">
                                            <span class="mirror-source"
                                                >{official
                                                    ? `Official · ${sourceName(r.sourceId)}`
                                                    : sourceName(r.sourceId)}</span>
                                            <span class="muted"
                                                >{r.latestChapter ? `latest ch ${r.latestChapter}` : "-"}</span>
                                            {#if detailManga && r.sourceId !== detailManga.sourceId}
                                                <button
                                                    type="button"
                                                    class="btn-sm btn-secondary"
                                                    onclick={() => detailManga && switchToMirror(detailManga, r)}>
                                                    Switch
                                                </button>
                                            {:else}
                                                <span class="muted">current</span>
                                            {/if}
                                            <button
                                                type="button"
                                                class="btn-sm btn-outline"
                                                onclick={() => openExternal(r.url)}>Open</button>
                                        </div>
                                    {/each}
                                </div>
                            {/if}
                        {/if}
                    </div>
                </section>

                {#if noSite}{@render chaptersSection()}{/if}

                <section class="detail-sec detail-two">
                    <div class="detail-stack">
                        <p class="detail-sec-h">Tags</p>
                        {#if (detailManga.categories ?? []).length > 0}
                            <div class="tag-chips">
                                {#each detailManga.categories ?? [] as tag}
                                    <span class="tag-chip">
                                        <button
                                            type="button"
                                            class="tag-chip-label"
                                            title={`Filter library by "${tag}"`}
                                            onclick={() => {
                                                filterByTag(tag)
                                                closeDetail()
                                            }}>{tag}</button>
                                        <button
                                            type="button"
                                            class="tag-x"
                                            aria-label={`Remove ${tag}`}
                                            onclick={() => detailManga && void removeTag(detailManga, tag)}>×</button>
                                    </span>
                                {/each}
                            </div>
                        {:else}
                            <p class="detail-hint">No tags yet.</p>
                        {/if}
                        <div class="tag-add">
                            <input
                                type="text"
                                placeholder="Add tags (comma-separated)…"
                                bind:value={tagDraft}
                                onkeydown={e => {
                                    if (e.key === "Enter") {
                                        e.preventDefault()
                                        if (detailManga) void addTagDraft(detailManga)
                                    }
                                }} />
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                disabled={!tagDraft.trim()}
                                onclick={() => detailManga && void addTagDraft(detailManga)}>Add</button>
                        </div>
                    </div>
                    <div class="detail-stack">
                        <p class="detail-sec-h">Genres</p>
                        {#if detailGenres(detailManga).length > 0}
                            <div class="tag-chips">
                                {#each detailGenres(detailManga) as g}
                                    <span class="tag-chip genre-chip-ro">{g}</span>
                                {/each}
                            </div>
                            <p class="detail-hint">From the source or AniList</p>
                        {:else if genresLoading}
                            <p class="detail-hint">Loading genres…</p>
                        {:else}
                            <p class="detail-hint">No genres known yet.</p>
                        {/if}
                    </div>
                </section>

                <section class="detail-sec">
                    <div class="detail-sec-head">
                        <label class="detail-sec-h" for="detail-notes">Notes</label>
                        <label class="menu-toggle">
                            <input
                                type="checkbox"
                                checked={detailManga.nsfw ?? false}
                                onchange={e => detailManga && void setNsfw(detailManga, e.currentTarget.checked)} />
                            NSFW (blur cover)
                        </label>
                    </div>
                    <textarea
                        id="detail-notes"
                        class="detail-notes"
                        rows="3"
                        placeholder="Private notes about this title…"
                        bind:value={noteDraft}
                        onblur={() => detailManga && void saveNote(detailManga)}></textarea>
                </section>

                <section class="detail-sec">
                    <div class="detail-sec-head">
                        <p class="detail-sec-h">Reader for this title</p>
                        <span class="detail-hint">Global default follows Settings</span>
                    </div>
                    <div class="detail-reading-row">
                        <label class="menu-num">
                            Direction
                            <select
                                value={detailManga.readingDirection ?? ""}
                                onchange={e =>
                                    detailManga && void setReadingDirection(detailManga, e.currentTarget.value)}>
                                <option value="">Global default</option>
                                <option value="ltr">Left → Right</option>
                                <option value="rtl">Right → Left</option>
                                <option value="vertical">Vertical</option>
                            </select>
                        </label>
                        <label class="menu-num">
                            Zoom / fit
                            <select
                                value={detailManga.pageFit ?? ""}
                                onchange={e =>
                                    detailManga && void setReadingPageFit(detailManga, e.currentTarget.value)}>
                                <option value="">Global default</option>
                                <option value="width">Fit width</option>
                                <option value="height">Fit height</option>
                                <option value="contain">Contain</option>
                                <option value="original">Original size</option>
                                <option value="actual">Actual size</option>
                            </select>
                        </label>
                        <label class="menu-num">
                            Page width
                            <select
                                value={detailManga.pageWidthPct != null ? String(detailManga.pageWidthPct) : ""}
                                onchange={e =>
                                    detailManga && void setReadingPageWidth(detailManga, e.currentTarget.value)}>
                                <option value="">Global default</option>
                                <option value="100">100%</option>
                                <option value="90">90%</option>
                                <option value="80">80%</option>
                                <option value="70">70%</option>
                                <option value="60">60%</option>
                                <option value="50">50%</option>
                                <option value="40">40%</option>
                            </select>
                        </label>
                    </div>
                </section>
            </div>
        </div>
    </div>
{/if}

{#if sugToast}
    <div class="sug-toast" role="status" aria-live="polite">
        <span>{sugToast}</span>
        {#if sugToastAction}
            <button
                type="button"
                class="sug-toast-action"
                onclick={() => {
                    sugToastAction?.run()
                    sugToast = ""
                    sugToastAction = null
                }}>{sugToastAction.label}</button>
        {/if}
    </div>
{/if}

{#if paletteOpen}
    <div
        class="palette-overlay"
        role="button"
        tabindex="0"
        onclick={() => (paletteOpen = false)}
        onkeydown={e => {
            if (e.key === "Escape") paletteOpen = false
        }}>
        <div
            class="palette"
            role="dialog"
            aria-label="Command palette"
            tabindex="-1"
            onclick={e => e.stopPropagation()}
            onkeydown={() => {}}>
            <input
                use:autofocus
                class="palette-input"
                placeholder="Jump to a tab or title…"
                bind:value={paletteQuery}
                onkeydown={e => {
                    if (e.key === "Enter" && paletteResults[0]) runPalette(paletteResults[0])
                }} />
            <div class="palette-list">
                {#each paletteResults.slice(0, 12) as item}
                    <button type="button" class="palette-item" onclick={() => runPalette(item)}>
                        <span class="palette-kind">{item.kind === "tab" ? "Tab" : "Title"}</span>
                        <span class="palette-label">{item.label}</span>
                    </button>
                {/each}
                {#if paletteResults.length === 0}
                    <p class="muted" style="padding:10px 12px">No matches.</p>
                {/if}
            </div>
            <p class="muted palette-hint">Ctrl/⌘-K to toggle · Enter opens the first result · Esc closes</p>
        </div>
    </div>
{/if}

{#if changeDialog}
    <ChangeSourceDialog
        mangaId={changeDialog.mangaId}
        title={changeDialog.title}
        candidate={changeDialog.candidate}
        onChanged={id => void onSourceChanged(id)}
        onClose={() => (changeDialog = null)} />
{/if}
