<script module lang="ts">
    import type { LibraryManga } from "../../../src/ui/row-types"
    import { isStillSample as isSeedData } from "../../../src/core/sample-rows"
    import { withTags, type TagChange } from "../../../src/core/tags"
    import {
        neverRead,
        hasNewerChapters,
        hasKnownLatest,
        statusOf,
        readChapterLabel,
        effectiveReadingStatus
    } from "../../../src/features/library/reading-status"
    import { statusRequests, type StatusChoice } from "../../../src/features/library/status-choice"
    import { onDestroy, onMount, tick } from "svelte"
    import { focusAfterRemoval } from "../../../src/ui/focus-after-removal"
    import { suggestionAsTitle } from "../../../src/features/discover/discover-mix"
    import type { HiddenTitle } from "../../../src/features/discover/hidden-titles"
    import { proxiedCoverUrl, type coverCrossOrigin } from "../../../src/features/library/cover-crossorigin"
    import DiscoverCard from "../DiscoverCard.svelte"
    import { blursCover } from "../../../src/ui/cover-view"
    import { hasNoSite } from "../../../src/features/titles/find-source"
    import { readableError, readableFailure, sendRuntimeMessage } from "../../../src/runtime"
    import { runSettled } from "../../../src/features/library/bulk"
    import type { AddedSeries } from "../../../src/features/library/add-series"
    import { catchUp } from "../../../src/features/library/catch-up"
    import { patternCoversUrl, sourceOrigins } from "../../../src/features/sources/permissions"
    import { pruneSelectionToVisible } from "../../../src/features/library/library-selection"
    import {
        LIBRARY_SORTS,
        MORE_STATUSES,
        TAB_STATUSES,
        availableFilterTabs,
        filterTabCounts,
        filterTabLabel,
        filterTokens,
        hiddenMatchesLabel,
        moveMenuFocus,
        nextTabIndex,
        shownFilterTab,
        sortLabel,
        statusLabel,
        titleSearch,
        type FilterTokenKey,
        type LibraryStatus
    } from "../../../src/features/library/library-controls"
    import { countStatuses, rowStatusFacts, statusMatches } from "../../../src/features/library/status-filter"
    import { openExternal } from "../../../src/ui/open-external"
    import { stripSlugHash } from "@amr/source-engine"
    import CoverLoader from "../CoverLoader.svelte"
    import SameSeries from "../SameSeries.svelte"
    import { findSameSeries } from "../../../src/features/library/same-series"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import { libraryStore } from "../../../src/ui/stores/library.svelte"
    import { LIBRARY_READ_FAILED, libraryShelf } from "../../../src/ui/library-shelf"
    import { libraryPage } from "../../../src/ui/stores/library-page.svelte"
    import { suggestions as suggestionsStore } from "../../../src/ui/stores/suggestions.svelte"
    import { keepFocusIn } from "../../../src/ui/focus-trap"

    const sourceName = sources.name
    const settings = $derived(settingsStore.value)

    let query = $state("")

    let librarySort = $state<
        "updates-first" | "recent-read" | "recent-added" | "recently-updated" | "title" | "latest-chapter"
    >("updates-first")

    // Reveals the rename/delete tag manager inline in the Library (replaces the old
    // dedicated Tags tab, which was mostly a redundant filtered-library view).
    let manageTags = $state(false)

    let genreFilter = $state("")

    let ratingFilter = $state(0)

    let updatedSinceFilter = $state(0)

    let showFiltersPanel = $state(false)

    let bulkCategory = $state("")

    let bulkWorking = $state(false)

    let showDuplicates = $state(false)

    let dupMenuFor = $state<string | null>(null)

    let mergingGroups = $state<Set<string>>(new Set())

    let addUrl = $state("")

    let addMessage = $state("")

    let adding = $state(false)

    const DAY_MS = 86_400_000

    let tagBusy = $state(false)

    // Library view: grid (covers) or list (rows), with a user-set page size so
    // large libraries don't render everything at once.
    let libraryView = $state<"grid" | "list">("grid")

    // Collapsible "Tools" menu in the library toolbar (Manage tags / covers / Find sources / etc).
    let toolsOpen = $state(false)

    let libraryFilter = $state<LibraryStatus>("updates")

    // People open the library to read what is new. With nothing new, opening on an empty list would look
    // like a lost library, so the first load falls back. After that the filter is left alone.
    let libraryFilterSettled = false

    // Library toolbar: one calm bar, four status tabs plus More, one Filter sheet, one tools menu.
    let moreStatusOpen = $state(false)

    let showAddUrl = $state(false)

    let showAllGenres = $state(false)

    const GENRES_SHOWN = 12

    const SHOW_ALL_PER_PAGE = Number.MAX_SAFE_INTEGER

    let libraryPageSize = $state(50)

    let libraryLimit = $state(50)
    // The filters "Load more" was last reset for. The page keeps them while another page shows, so coming
    // back keeps the rows that were loaded.
    let pagingKey: string | undefined

    // Per-row chapter navigation (resolved on demand from the source).
    let rowBusy = $state<string | null>(null)

    let rowMessage = $state<{ id: string; text: string } | null>(null)

    let seriesPopOpen = $state(false)

    // The saved sort, read once when the page's code loads so the library reopens the same way.
    void browser.storage.local
        .get("librarySort")
        .then(stored => {
            const v = stored["librarySort"]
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
        })
        .catch(() => undefined)

    void libraryPage.loadFilterTab()
</script>

<script lang="ts">
    let {
        detailManga = $bindable(),
        libScanIds = $bindable(),
        libraryAccessHidden = $bindable(),
        hasPermission,
        autoPauseDays,
        windowWidth,
        unresolvedIds,
        librarySources,
        coverSrc,
        refreshingCovers,
        coverProgress,
        libraryAccessShown,
        libraryAccessText,
        libraryAccessBusy,
        libraryAccessNote,
        getFollowedSiteOrigins,
        load,
        refresh,
        refreshAllSites,
        allowLibraryAccess,
        backfillCovers,
        coverFailed,
        coverHue,
        read,
        rate,
        markCaughtUp,
        openSeriesPage,
        changeTags,
        filterByTag,
        searchSourcesFor,
        discoverSimilarTo,
        findSuggestion,
        coverMode
    }: {
        detailManga: LibraryManga | null
        libScanIds: string[]
        libraryAccessHidden: boolean
        hasPermission: boolean
        autoPauseDays: number
        windowWidth: number
        unresolvedIds: Set<string>
        librarySources: string[]
        coverSrc: (manga: LibraryManga) => string | undefined
        refreshingCovers: boolean
        coverProgress: { done: number; total: number } | undefined
        libraryAccessShown: boolean
        libraryAccessText: string
        libraryAccessBusy: boolean
        libraryAccessNote: string
        getFollowedSiteOrigins: () => string[]
        load: () => Promise<void>
        refresh: () => Promise<void>
        refreshAllSites: () => Promise<void>
        allowLibraryAccess: () => Promise<void>
        backfillCovers: () => Promise<void>
        coverFailed: (src: string) => void
        coverHue: (title: string) => number
        read: (manga: LibraryManga, event?: MouseEvent) => void
        rate: (manga: LibraryManga, value: number) => Promise<void>
        markCaughtUp: (manga: LibraryManga) => Promise<void>
        openSeriesPage: (manga: LibraryManga, e?: MouseEvent) => void
        changeTags: (manga: LibraryManga, change: TagChange) => Promise<boolean>
        filterByTag: (tag: string) => void
        searchSourcesFor: (term: string) => void
        discoverSimilarTo: (title: string) => void
        findSuggestion: (title: string, searchTitles?: string[]) => void
        coverMode: (src: string) => ReturnType<typeof coverCrossOrigin>
    } = $props()

    // "Not interested" lists what the reader sent away from Discover. Those titles are not in the library, so they
    // have a list of their own instead of a status.
    let hiddenTitles = $state<HiddenTitle[]>([])
    let hiddenOpen = $state(false)
    async function loadHidden() {
        try {
            hiddenTitles = await sendRuntimeMessage<HiddenTitle[]>({ type: "suggestions:hidden" })
        } catch {
            // The list keeps what it had; opening it again asks again.
        }
    }
    onMount(() => void loadHidden())
    function showStatus(status: LibraryStatus) {
        hiddenOpen = false
        libraryFilter = status
    }
    async function showAgain(entry: HiddenTitle, button: HTMLElement) {
        const refocus = focusAfterRemoval(button, "[data-show-again]")
        try {
            await sendRuntimeMessage({
                type: "suggestions:unhide",
                ...(entry.anilistId !== undefined ? { anilistId: entry.anilistId } : {}),
                ...(entry.workId !== undefined ? { workId: entry.workId } : {})
            })
            suggestionsStore.forget(entry)
            suggestionsStore.showToast(`Discover can show “${hiddenName(entry)}” again`)
        } catch (cause) {
            suggestionsStore.showToast(readableFailure("Couldn't put it back", cause))
        }
        await loadHidden()
        await refocus()
    }
    let brokenHidden = $state<string[]>([])
    const hiddenName = (entry: HiddenTitle) => entry.title ?? `AniList title ${entry.anilistId}`

    // "Next in your series" lives in the Library header: load it once per Library visit.
    onMount(() => void suggestionsStore.loadNextInSeries())
    // Menus and the filter sheet close when the user leaves the Library.
    onDestroy(() => {
        toolsOpen = false
        moreStatusOpen = false
        showFiltersPanel = false
        seriesPopOpen = false
    })

    // Persist the chosen sort so the library reopens the same way. Saved on change only
    // (never via an effect) so the default can't clobber the stored value on startup.
    function persistLibrarySort() {
        void browser.storage.local.set({ librarySort })
    }

    // Select (or, if they're all already selected, deselect) every title on the current
    // page - the rows actually rendered (pagedLibrary), not the whole filtered set. Bulk
    // actions must never reach a title the user can't see, so a selection can only ever
    // contain rendered rows; use "Load more" to bring more into range, then select again.
    function toggleSelectAllVisible() {
        const allSelected = pagedLibrary.length > 0 && pagedLibrary.every(m => libraryPage.selectedIds.has(m.id))
        const next = new Set(libraryPage.selectedIds)
        for (const m of pagedLibrary) {
            if (allSelected) next.delete(m.id)
            else next.add(m.id)
        }
        libraryPage.selectedIds = next
        libraryPage.disarmBulkRemove()
    }

    function selectionKey(ids: string[]): string {
        return [...ids].sort().join("\n")
    }

    function requestBulkRemove() {
        if (bulkWorking) return
        const current = selectedVisibleIds()
        if (!libraryPage.isArmedFor(selectionKey(current))) {
            // First click, or the selection changed under an existing arm: (re-)arm.
            if (current.length === 0) {
                libraryPage.disarmBulkRemove()
                return
            }
            libraryPage.armBulkRemove(selectionKey(current))
            return
        }
        libraryPage.disarmBulkRemove()
        void bulkRemove()
    }

    // Bulk actions act only on titles the user can currently see. The view-change effect
    // further down already prunes the selection, so this is the hard guard at the moment
    // of action - Remove is destructive and has no confirmation step, so it must never be
    // able to reach an id that isn't on screen.
    function selectedVisibleIds(): string[] {
        return [
            ...pruneSelectionToVisible(
                libraryPage.selectedIds,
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
        libraryPage.bulkMessage = ""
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
        libraryStore.rows = libraryStore.rows.filter(m => !removedIds.has(m.id))
        if (failed.length > 0) {
            libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => !removedIds.has(id)))
            libraryPage.bulkMessage = `Removed ${removedIds.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            libraryPage.clearSelection()
        }
    }

    async function bulkAddCategory() {
        const tags = bulkCategory
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
        if (tags.length === 0 || bulkWorking) return
        const ids = selectedVisibleIds()
        libraryPage.bulkMessage = ""
        // Hold bulkWorking like bulkRemove/bulkManual so a concurrent Remove can't run
        // against the same selection while this loop is mid-flight, and use runSettled so
        // one failing id neither throws out of the loop (aborting the rest) nor claims the
        // tag was applied when the write never landed - only succeeded ids are patched
        // locally and cleared from the selection.
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                await sendRuntimeMessage({ type: "library:categories", mangaId: id, add: tags })
            }))
        } finally {
            bulkWorking = false
        }
        const done = new Set(succeeded)
        libraryStore.rows = libraryStore.rows.map(x => (done.has(x.id) ? withTags(x, { add: tags }) : x))
        if (failed.length > 0) {
            libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => !done.has(id)))
            libraryPage.bulkMessage = `Tagged ${done.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            bulkCategory = ""
            libraryPage.clearSelection()
        }
    }

    // Same per-id success/failure tracking as bulkRemove: only the ids that
    // actually succeeded get their local manualTracking flag flipped and cleared
    // from the selection, so a mid-loop failure can't make the dashboard claim a
    // manga is manual (or not) when the write never landed.
    async function bulkManual(on: boolean) {
        const ids = selectedVisibleIds()
        libraryPage.bulkMessage = ""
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
        libraryStore.rows = libraryStore.rows.map(m => (updatedIds.has(m.id) ? { ...m, manualTracking: on } : m))
        if (failed.length > 0) {
            libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => !updatedIds.has(id)))
            libraryPage.bulkMessage = `Updated ${updatedIds.size} of ${ids.length}. ${failed.length} failed - still selected, try again.`
        } else {
            libraryPage.clearSelection()
        }
    }

    // Bulk "Caught up": set every selected title's last-read to its own latest chapter, so
    // a batch of titles clears their New-ch badge at once. Same per-id success/failure
    // tracking as bulkManual - only ids whose write landed get their local numbers moved.
    // Titles with no known latest chapter, or already read past it, are skipped, not failed; a paused or
    // dropped one read past it goes back to reading and counts.
    async function bulkCaughtUp() {
        const byId = new Map(libraryStore.rows.map(m => [m.id, m]))
        const marked = new Map<string, Partial<LibraryManga>>()
        libraryPage.bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(selectedVisibleIds(), async id => {
                const read = await catchUp(byId.get(id)!)
                if (read) marked.set(id, read)
            }))
        } finally {
            bulkWorking = false
        }
        libraryStore.rows = libraryStore.rows.map(m => (marked.has(m.id) ? { ...m, ...marked.get(m.id) } : m))
        if (failed.length > 0) {
            const done = new Set(succeeded)
            libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => !done.has(id)))
            libraryPage.bulkMessage = `Marked ${marked.size} caught up. ${failed.length} failed - still selected, try again.`
        } else {
            libraryPage.clearSelection()
        }
    }

    // Bulk-set a reading status (or On Hold, or clear both) across the selection - the multi-
    // select equivalent of the detail modal's status buttons.
    async function bulkStatus(choice: StatusChoice) {
        const selected = selectedVisibleIds()
        const started = new Set(
            choice === "planning" ? libraryStore.rows.filter(m => !neverRead(m)).map(m => m.id) : []
        )
        const ids = selected.filter(id => !started.has(id))
        const skipped = selected.length - ids.length
        libraryPage.bulkMessage = ""
        bulkWorking = true
        let succeeded: string[] = []
        let failed: string[] = []
        try {
            ;({ succeeded, failed } = await runSettled(ids, async id => {
                for (const request of statusRequests(id, choice)) await sendRuntimeMessage(request)
            }))
        } finally {
            bulkWorking = false
        }
        const done = new Set(succeeded)
        libraryStore.rows = libraryStore.rows.map(m => {
            if (!done.has(m.id)) return m
            const { readingStatus: _former, ...rest } = m
            const picked = choice === "planning" || choice === "dropped" ? { readingStatus: choice } : {}
            return { ...rest, ...picked, onHold: choice === "on-hold" }
        })
        if (failed.length > 0) {
            libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => !done.has(id)))
            libraryPage.bulkMessage = `Updated ${done.size}. ${failed.length} failed - still selected, try again.`
        } else if (skipped > 0) {
            libraryPage.selectedIds = new Set(selected.filter(id => started.has(id)))
            libraryPage.bulkMessage = `Updated ${done.size}. ${skipped} already started, left unchanged.`
        } else {
            libraryPage.clearSelection()
        }
    }

    // A group's stable key = its lexicographically-smallest member id (independent of which
    // copy is chosen to keep). Tracks which group's "keep which copy?" menu is open, and
    // which groups have a merge in flight so the button disables + shows progress.
    function groupKeyOf(group: LibraryManga[]): string {
        return [...group].map(m => m.id).sort()[0] ?? ""
    }

    const sameSeries = $derived(findSameSeries(libraryStore.rows))

    function seriesJoined(goneId: string) {
        libraryStore.rows = libraryStore.rows.filter(m => m.id !== goneId)
        libraryPage.selectedIds = new Set([...libraryPage.selectedIds].filter(id => id !== goneId))
        void refresh()
    }

    // Group duplicates by title AND by source + rotation-stable slug, unioned. The slug key
    // catches the Asura class where a rotated per-series hash forks a second entry whose title
    // may also have drifted (a stale "... Chapter N" or a hash-in-slug) - the title key alone
    // misses those. Cross-source same-title entries still group as before.
    const duplicateGroups = $derived.by(() => {
        const items = libraryStore.rows.filter(m => !isSeedData(m))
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
        // Titles that may be one numbered series are asked about by themselves, and stay apart after a no. A group is
        // left out when that is all that ties it together.
        const plainOf = new Map(sameSeries.map(({ plain, numbered }) => [numbered.id, plain.id]))
        const isAsked = (group: LibraryManga[]) => {
            const ids = new Set(group.map(m => m.id))
            return group.filter(m => !ids.has(plainOf.get(m.id) ?? "")).length === 1
        }
        return [...groups.values()].filter(group => group.length > 1 && !isAsked(group))
    })

    // Deterministic primary pick, shared by mergeDuplicates and the merge-suggestion UI
    // so the badge shown before confirming always matches who actually wins the merge.
    function primaryOfGroup(group: LibraryManga[]): LibraryManga | undefined {
        return [...group].sort(
            (a, b) => (b.lastReadChapterNumber ?? 0) - (a.lastReadChapterNumber ?? 0) || b.updatedAt - a.updatedAt
        )[0]
    }

    // Merging duplicates is a single backend transaction (library:merge - see
    // mergeMangaRecords in src/core/repositories/library.ts) that re-points progress/historyEvents/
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
            libraryStore.rows = libraryStore.rows.filter(m => !gone.has(m.id))
            libraryPage.clearSelection()
        } catch (error) {
            suggestionsStore.showToast(readableFailure("Merge failed", error))
        } finally {
            mergingGroups = new Set([...mergingGroups].filter(k => k !== key))
        }
        // Reconcile merged numbers/progress/covers in the background - never block the click.
        void refresh()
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

    function isRecentlyAdded(manga: LibraryManga): boolean {
        return manga.addedAt > Date.now() - DAY_MS
    }

    // Manually kick the metadata enrichment pass (genres/cover/status) over the whole library.
    async function backfillMetadata() {
        toolsOpen = false
        try {
            await sendRuntimeMessage({ type: "library:metadata:backfill" })
            suggestionsStore.showToast("Filling in genres, covers & status in the background…")
        } catch {
            suggestionsStore.showToast("Couldn't start the metadata refresh")
        }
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
            addMessage = "That is not a link. Paste the address of a series page or a chapter."
            return
        }
        if (parsed.protocol === "http:") parsed.protocol = "https:"
        if (parsed.protocol !== "https:") {
            addMessage = "That is not a web link. Paste the address of a series page or a chapter."
            return
        }
        parsed.hostname = parsed.hostname.replace(/\.$/, "")
        parsed.username = ""
        parsed.password = ""
        const known = [...sourceOrigins(), ...getFollowedSiteOrigins()].some(pattern =>
            patternCoversUrl(pattern, parsed)
        )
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
            const result = await sendRuntimeMessage<{
                supported?: boolean
                seriesPage?: boolean
                tracked?: boolean
                created?: boolean
            }>({
                type: "chapter:track",
                url: parsed.toString()
            })
            if (result.supported === false) {
                const series = result.seriesPage
                    ? await sendRuntimeMessage<AddedSeries>({ type: "library:add-series", url: parsed.toString() })
                    : undefined
                if (series?.supported) {
                    addMessage = series.added
                        ? `Added “${series.title}” to your library. No chapter is marked read.`
                        : `Already in your library as “${series.title}”. Nothing was changed.`
                    addUrl = ""
                    await load()
                    return
                }
                addMessage = !known
                    ? "StoryHoard does not know this site yet. Open the chapter in this browser, then use the StoryHoard button in the toolbar to add the site."
                    : "StoryHoard doesn't recognise this link as a series page or a chapter on this site. Open a chapter in this browser, then use the StoryHoard button in the toolbar to add it."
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
            addMessage = readableError(cause, "The link could not be added.")
        } finally {
            adding = false
        }
    }

    const allCategories = $derived(
        [...new Set(libraryStore.rows.flatMap(m => m.categories ?? []))].sort((a, b) => a.localeCompare(b))
    )

    // Genres come from the source (backfilled per-title), unlike tags which are user-created.
    const allGenres = $derived(
        [...new Set(libraryStore.rows.flatMap(m => m.genres ?? []))].sort((a, b) => a.localeCompare(b))
    )

    // Tag organisation: counts per tag, plus rename/delete across the whole library.
    const tagCounts = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const m of libraryStore.rows)
            for (const tag of m.categories ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1)
        return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    })

    async function renameTag(oldTag: string, rawNew: string) {
        const newTag = rawNew.trim()
        if (!newTag || newTag === oldTag) return
        tagBusy = true
        try {
            for (const m of libraryStore.rows.filter(x => (x.categories ?? []).includes(oldTag))) {
                if (!(await changeTags(m, { add: [newTag], remove: [oldTag] }))) return
            }
            // A tag currently used as the active filter no longer matches anything once
            // renamed away - follow the rename so the view doesn't silently go empty.
            if (libraryPage.categoryFilter === oldTag) libraryPage.categoryFilter = newTag
        } finally {
            tagBusy = false
        }
    }

    async function deleteTag(tag: string) {
        tagBusy = true
        try {
            for (const m of libraryStore.rows.filter(x => (x.categories ?? []).includes(tag)))
                if (!(await changeTags(m, { remove: [tag] }))) return
            // Same reasoning as renameTag - a deleted tag can't stay the active filter,
            // or the library view is stuck on "no titles match" with no way to clear it
            // (the category dropdown itself disappears once no tags remain).
            if (libraryPage.categoryFilter === tag) libraryPage.categoryFilter = ""
        } finally {
            tagBusy = false
        }
    }

    // The status-chip predicate for a given filter value, independent of the active chip and of
    // the search/tag/advanced filters.
    function matchesStatus(m: LibraryManga, f: string): boolean {
        return f === "all" || statusMatches(f, rowStatusFacts(m, { autoPauseDays, now: Date.now() }))
    }

    function matchesFilter(m: LibraryManga): boolean {
        if (libraryPage.sourceFilter && m.sourceId !== libraryPage.sourceFilter) return false
        if (ratingFilter > 0 && (m.rating ?? 0) < ratingFilter) return false
        if (updatedSinceFilter > 0 && m.updatedAt < Date.now() - updatedSinceFilter * 86_400_000) return false
        return matchesStatus(m, libraryFilter)
    }

    const advancedFilterCount = $derived(
        (libraryPage.sourceFilter ? 1 : 0) + (ratingFilter > 0 ? 1 : 0) + (updatedSinceFilter > 0 ? 1 : 0)
    )

    function clearAdvancedFilters() {
        libraryPage.sourceFilter = ""
        ratingFilter = 0
        updatedSinceFilter = 0
        libraryPage.categoryFilter = ""
        genreFilter = ""
    }

    const matchesSearch = $derived(titleSearch(query))

    const visibleLibrary = $derived.by(() => {
        const filtered = libraryStore.rows.filter(
            m =>
                matchesSearch(m) &&
                (!libraryPage.categoryFilter || (m.categories ?? []).includes(libraryPage.categoryFilter)) &&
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

    // Titles the typed text matches that the open tab or the filters keep out of the list.
    const hiddenMatches = $derived(
        query.trim() ? libraryStore.rows.filter(matchesSearch).length - visibleLibrary.length : 0
    )

    // "Find better sources" scope: an explicit Select-mode selection when there is one,
    // otherwise the currently visible (filtered) library minus manually-tracked titles.
    const relinkScopeIds = $derived(
        libraryPage.selectedIds.size > 0
            ? [...libraryPage.selectedIds]
            : visibleLibrary.filter(m => !m.manualTracking).map(m => m.id)
    )

    const missingCoverCount = $derived(libraryStore.rows.filter(m => !isSeedData(m) && !coverSrc(m)).length)

    // Per-chip counts shown next to each status. Counted over the library narrowed by the
    // search + tag/genre + advanced filters (but NOT the active status chip), so each number is
    // "how many you'd see if you clicked this chip".
    const statusCountBase = $derived.by(() => {
        const now = Date.now()
        return libraryStore.rows.filter(
            m =>
                matchesSearch(m) &&
                (!libraryPage.categoryFilter || (m.categories ?? []).includes(libraryPage.categoryFilter)) &&
                (!genreFilter || (m.genres ?? []).includes(genreFilter)) &&
                (!libraryPage.sourceFilter || m.sourceId === libraryPage.sourceFilter) &&
                (ratingFilter === 0 || (m.rating ?? 0) >= ratingFilter) &&
                (updatedSinceFilter === 0 || m.updatedAt >= now - updatedSinceFilter * 86_400_000)
        )
    })

    const statusCounts = $derived.by(() => {
        const opts = { autoPauseDays, now: Date.now() }
        return countStatuses(statusCountBase, m => rowStatusFacts(m, opts))
    })

    let filterSheetEl = $state<HTMLElement>()

    let filterTabsEl = $state<HTMLElement>()

    let filterPanelsEl = $state<HTMLElement>()

    let filterButtonEl = $state<HTMLButtonElement>()

    let toolsButtonEl = $state<HTMLButtonElement>()

    let moreButtonEl = $state<HTMLButtonElement>()

    const libraryFilterCount = $derived(
        advancedFilterCount + (libraryPage.categoryFilter ? 1 : 0) + (genreFilter ? 1 : 0)
    )

    const libraryTokens = $derived(
        filterTokens({
            tag: libraryPage.categoryFilter,
            genre: genreFilter,
            source: libraryPage.sourceFilter,
            sourceLabel: libraryPage.sourceFilter ? sourceName(libraryPage.sourceFilter) : "",
            rating: ratingFilter,
            updatedDays: updatedSinceFilter
        })
    )

    function clearFilterToken(key: FilterTokenKey) {
        if (key === "tag") libraryPage.categoryFilter = ""
        else if (key === "genre") genreFilter = ""
        else if (key === "source") libraryPage.sourceFilter = ""
        else if (key === "rating") ratingFilter = 0
        else updatedSinceFilter = 0
    }

    // Counts inside the Filter sheet: how many titles each option would show, given every other active
    // filter and the current status. Only read while the sheet is open.
    const facetBase = $derived(libraryStore.rows.filter(m => matchesSearch(m) && matchesStatus(m, libraryFilter)))

    function facetCount(skip: FilterTokenKey, test: (m: LibraryManga) => boolean): number {
        const now = Date.now()
        let n = 0
        for (const m of facetBase) {
            if (
                skip !== "tag" &&
                libraryPage.categoryFilter &&
                !(m.categories ?? []).includes(libraryPage.categoryFilter)
            )
                continue
            if (skip !== "genre" && genreFilter && !(m.genres ?? []).includes(genreFilter)) continue
            if (skip !== "source" && libraryPage.sourceFilter && m.sourceId !== libraryPage.sourceFilter) continue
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

    const filterTabs = $derived(
        availableFilterTabs({
            tags: allCategories.length > 0,
            genre: allGenres.length > 0,
            source: librarySources.length > 0
        })
    )

    const filterTab = $derived(shownFilterTab(filterTabs, libraryPage.filterTab))

    const filterTabActive = $derived(filterTabCounts(libraryTokens))

    $effect(() => {
        // Each tab starts at the top of its options, with the tab itself in view when the row scrolls.
        const selected = filterTabsEl?.querySelector<HTMLElement>(`#lib-ftab-${filterTab}`)
        if (filterTabsEl && selected)
            filterTabsEl.scrollLeft = selected.offsetLeft - (filterTabsEl.clientWidth - selected.offsetWidth) / 2
        if (filterPanelsEl) filterPanelsEl.scrollTop = 0
    })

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

    function tabKeydown<T>(e: KeyboardEvent, tabs: readonly T[], index: number, pick: (tab: T) => void) {
        const next = nextTabIndex(index, tabs.length, e.key)
        if (next === null) return
        e.preventDefault()
        const tab = tabs[next]
        if (tab === undefined) return
        pick(tab)
        const list = (e.currentTarget as HTMLElement).closest('[role="tablist"]')
        void tick().then(() => list?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus())
    }

    function startSelecting() {
        hiddenOpen = false
        libraryPage.selectMode = true
        toolsOpen = false
    }

    // The titles on the screen: none while the "Not interested" list stands in for them.
    const pagedLibrary = $derived(hiddenOpen ? [] : visibleLibrary.slice(0, libraryLimit))

    const allVisibleSelected = $derived(
        pagedLibrary.length > 0 && pagedLibrary.every(m => libraryPage.selectedIds.has(m.id))
    )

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

    const unreadPool = $derived(
        libraryStore.rows.filter(m => {
            const status = effectiveReadingStatus(m, { autoPauseDays, now: Date.now() })
            return status !== "completed" && status !== "on-hold" && status !== "dropped"
        })
    )

    function surpriseMe() {
        const pool = unreadPool.length > 0 ? unreadPool : libraryStore.rows
        if (pool.length === 0) return
        const pick = pool[Math.floor(Math.random() * pool.length)]
        // Surprise Me is a navigation action, not a card click - it should always
        // open the pick, even if select mode happens to be active.
        if (libraryPage.selectMode) libraryPage.clearSelection()
        if (pick) read(pick)
    }

    $effect(() => {
        if (!libraryPage.takeLanding()) return
        libraryFilterSettled = true
        libraryFilter = "all"
        query = ""
        genreFilter = ""
        ratingFilter = 0
        updatedSinceFilter = 0
    })

    $effect(() => {
        if (libraryFilterSettled || libraryStore.rows.length === 0) return
        libraryFilterSettled = true
        if (libraryFilter === "updates" && (statusCounts["updates"] ?? 0) === 0) libraryFilter = "ongoing"
    })

    // Searching or filtering is about the titles of the library, so it leaves the "Not interested" list.
    $effect(() => {
        void [query, libraryFilter, libraryPage.categoryFilter, libraryPage.sourceFilter]
        void [genreFilter, ratingFilter, updatedSinceFilter]
        hiddenOpen = false
    })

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
        // Reset paging whenever the FILTERED VIEW changes. Deliberately depends only on
        // the filter/search/sort inputs - not selectedIds - so selecting a title doesn't
        // collapse a "Load more" back to the first page.
        const key = JSON.stringify([
            query,
            libraryPage.categoryFilter,
            genreFilter,
            librarySort,
            libraryFilter,
            libraryPage.sourceFilter,
            ratingFilter,
            updatedSinceFilter,
            libraryPageSize
        ])
        if (key === pagingKey) return
        pagingKey = key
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
        if (libraryPage.selectedIds.size > 0) {
            const pruned = pruneSelectionToVisible(
                libraryPage.selectedIds,
                pagedLibrary.map(m => m.id)
            )
            if (pruned.size !== libraryPage.selectedIds.size) {
                libraryPage.selectedIds = pruned
                libraryPage.disarmBulkRemove()
            }
        }
    })
</script>

{#if libraryAccessShown}
    <div class="update-banner" role="status" data-library-site-access>
        <span>{libraryAccessText}</span>
        <button type="button" class="btn-sm" disabled={libraryAccessBusy} onclick={() => void allowLibraryAccess()}>
            {libraryAccessBusy ? "Turning on…" : "Allow access"}
        </button>
        <button type="button" class="btn-outline btn-sm" onclick={() => (libraryAccessHidden = true)}> Not now </button>
        {#if libraryAccessNote}<span class="update-hint">{libraryAccessNote}</span>{/if}
    </div>
{/if}
<SameSeries pairs={sameSeries} {sourceName} onJoined={seriesJoined} />
{#if libraryPage.selectMode && !hiddenOpen}
    <div class="lib-ctxbar" role="group" aria-label="Selected titles">
        <span class="lib-ctx-n" aria-live="polite">{libraryPage.selectedIds.size} selected</span>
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
            disabled={libraryPage.selectedIds.size === 0 || !bulkCategory.trim() || bulkWorking}
            onclick={() => void bulkAddCategory()}>Add tags</button>
        <select
            class="lib-ctx-select"
            aria-label="Set status for selected"
            disabled={libraryPage.selectedIds.size === 0 || bulkWorking}
            onchange={e => {
                const v = e.currentTarget.value
                e.currentTarget.value = ""
                if (v) void bulkStatus(v as StatusChoice)
            }}>
            <option value="">Set status…</option>
            <option value="on-hold">On Hold</option>
            <option value="planning">Plan to read</option>
            <option value="dropped">Dropped</option>
            <option value="reading">Clear status</option>
        </select>
        <button
            type="button"
            class="btn-sm btn-outline"
            disabled={libraryPage.selectedIds.size === 0 || bulkWorking}
            title="Set each selected title's progress to its latest chapter"
            onclick={() => void bulkCaughtUp()}>{bulkWorking ? "Working…" : "Mark caught up"}</button>
        <button
            type="button"
            class="btn-sm btn-outline"
            disabled={libraryPage.selectedIds.size === 0 || bulkWorking}
            onclick={() => void bulkManual(true)}>{bulkWorking ? "Working…" : "Mark manual"}</button>
        <button
            type="button"
            class="btn-sm btn-outline"
            disabled={libraryPage.selectedIds.size === 0 || bulkWorking}
            onclick={() => void bulkManual(false)}>{bulkWorking ? "Working…" : "Unmark manual"}</button>
        <button
            type="button"
            class="btn-sm lib-ctx-remove confirm-remove-btn"
            class:armed={libraryPage.bulkRemoveArmed}
            disabled={libraryPage.selectedIds.size === 0 || bulkWorking}
            onclick={requestBulkRemove}
            >{bulkWorking
                ? "Working…"
                : libraryPage.bulkRemoveArmed
                  ? `Confirm remove ${libraryPage.selectedIds.size}`
                  : "Remove"}</button>
        {#if libraryPage.bulkRemoveArmed && !bulkWorking}
            <button type="button" class="btn-sm btn-outline" onclick={libraryPage.disarmBulkRemove}>Cancel</button>
        {/if}
        <span class="lib-ctx-gap"></span>
        <button type="button" class="btn-sm btn-quiet lib-ctx-done" onclick={libraryPage.clearSelection}>Done</button>
        {#if libraryPage.selectedIds.size === 0}<p class="muted lib-ctx-note">Click titles to pick them.</p>{/if}
        {#if libraryPage.bulkMessage}<p class="notice lib-ctx-note" role="status" aria-live="polite">
                {libraryPage.bulkMessage}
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
                ><kbd>Enter</kbd> looks it up in Discover</span>
        </div>
        <div class="lib-seg" role="group" aria-label="View">
            <button
                type="button"
                class:on={libraryView === "grid"}
                aria-pressed={libraryView === "grid"}
                onclick={() => (libraryView = "grid")}
                ><svg class="lib-ic sm" viewBox="0 0 24 24" aria-hidden="true"
                    ><rect x="4" y="4" width="7" height="7" rx="1"></rect><rect x="13" y="4" width="7" height="7" rx="1"
                    ></rect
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
        <select class="lib-sort" aria-label="Sort library" bind:value={librarySort} onchange={persistLibrarySort}>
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
                ><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"></path><circle cx="16" cy="6" r="2"></circle><circle
                    cx="10"
                    cy="12"
                    r="2"></circle
                ><circle cx="18" cy="18" r="2"></circle></svg>
            Filter{#if libraryFilterCount > 0}<span class="count-pill"
                    ><span class="visually-hidden">, </span>{libraryFilterCount}<span class="visually-hidden">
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
                    ><circle cx="5" cy="12" r="1.2"></circle><circle cx="12" cy="12" r="1.2"></circle><circle
                        cx="19"
                        cy="12"
                        r="1.2"></circle
                    ></svg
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
                        }}>Add title by URL</button>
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
                            nav.section = "Data"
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
                        disabled={libraryStore.rows.length === 0}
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
                <div class="lib-sheet-tabs" role="tablist" aria-label="Filter groups" bind:this={filterTabsEl}>
                    {#each filterTabs as t, i (t)}
                        <button
                            type="button"
                            role="tab"
                            id="lib-ftab-{t}"
                            class="lib-tab"
                            class:on={filterTab === t}
                            aria-selected={filterTab === t}
                            aria-controls="lib-panel-{t}"
                            tabindex={filterTab === t ? 0 : -1}
                            onclick={() => libraryPage.pickFilterTab(t)}
                            onkeydown={e => tabKeydown(e, filterTabs, i, tab => libraryPage.pickFilterTab(tab))}
                            >{filterTabLabel(t)}{#if filterTabActive[t] > 0}<span class="lib-tab-dot"
                                    ><span class="visually-hidden">{filterTabActive[t]} active</span></span
                                >{/if}</button>
                    {/each}
                </div>
                <div class="lib-sheet-b" bind:this={filterPanelsEl}>
                    <div
                        class="lib-grp"
                        role="tabpanel"
                        id="lib-panel-status"
                        aria-labelledby="lib-ftab-status"
                        hidden={filterTab !== "status"}>
                        <div class="lib-opts">
                            {#each [...TAB_STATUSES, ...MORE_STATUSES] as f (f)}
                                <button
                                    type="button"
                                    class="chip"
                                    class:active={libraryFilter === f && !hiddenOpen}
                                    aria-pressed={libraryFilter === f && !hiddenOpen}
                                    onclick={() => showStatus(f)}
                                    >{statusLabel(f)}<span class="chip-count">{statusCounts[f] ?? 0}</span></button>
                            {/each}
                        </div>
                    </div>
                    {#if allCategories.length > 0}
                        <div
                            class="lib-grp"
                            role="tabpanel"
                            id="lib-panel-tags"
                            aria-labelledby="lib-ftab-tags"
                            hidden={filterTab !== "tags"}>
                            <p class="lib-gh">
                                <span>Tags</span>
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
                                        class:active={libraryPage.categoryFilter === cat}
                                        aria-pressed={libraryPage.categoryFilter === cat}
                                        onclick={() =>
                                            (libraryPage.categoryFilter =
                                                libraryPage.categoryFilter === cat ? "" : cat)}
                                        >{cat}<span class="chip-count">{tagFacetCounts[cat] ?? 0}</span></button>
                                {/each}
                            </div>
                        </div>
                    {/if}
                    {#if allGenres.length > 0}
                        <div
                            class="lib-grp"
                            role="tabpanel"
                            id="lib-panel-genre"
                            aria-labelledby="lib-ftab-genre"
                            hidden={filterTab !== "genre"}>
                            <div class="lib-opts">
                                {#each shownGenres as genre (genre)}
                                    <button
                                        type="button"
                                        class="chip"
                                        class:active={genreFilter === genre}
                                        aria-pressed={genreFilter === genre}
                                        onclick={() => (genreFilter = genreFilter === genre ? "" : genre)}
                                        >{genre}<span class="chip-count">{genreFacetCounts[genre] ?? 0}</span></button>
                                {/each}
                                {#if allGenres.length > GENRES_SHOWN}
                                    <button
                                        type="button"
                                        class="chip lib-chip-more"
                                        aria-expanded={showAllGenres}
                                        onclick={() => (showAllGenres = !showAllGenres)}
                                        >{showAllGenres ? "Fewer" : `+${allGenres.length - GENRES_SHOWN} more`}</button>
                                {/if}
                            </div>
                        </div>
                    {/if}
                    <div
                        class="lib-grp"
                        role="tabpanel"
                        id="lib-panel-rating"
                        aria-labelledby="lib-ftab-rating"
                        hidden={filterTab !== "rating"}>
                        <p class="lib-gh" id="lib-gh-rating">Minimum rating</p>
                        <div class="lib-opts" role="group" aria-labelledby="lib-gh-rating">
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
                        <p class="lib-gh" id="lib-gh-updated">Updated since</p>
                        <div class="lib-opts" role="group" aria-labelledby="lib-gh-updated">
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
                        <div
                            class="lib-grp"
                            role="tabpanel"
                            id="lib-panel-source"
                            aria-labelledby="lib-ftab-source"
                            hidden={filterTab !== "source"}>
                            <div class="lib-opts">
                                <button
                                    type="button"
                                    class="chip"
                                    class:active={!libraryPage.sourceFilter}
                                    aria-pressed={!libraryPage.sourceFilter}
                                    onclick={() => (libraryPage.sourceFilter = "")}>Any</button>
                                {#each librarySources as sid (sid)}
                                    <button
                                        type="button"
                                        class="chip"
                                        class:active={libraryPage.sourceFilter === sid}
                                        aria-pressed={libraryPage.sourceFilter === sid}
                                        onclick={() =>
                                            (libraryPage.sourceFilter = libraryPage.sourceFilter === sid ? "" : sid)}
                                        >{sourceName(sid)}<span class="chip-count">{sourceFacetCounts[sid] ?? 0}</span
                                        ></button>
                                {/each}
                            </div>
                        </div>
                    {/if}
                    <div
                        class="lib-grp"
                        role="tabpanel"
                        id="lib-panel-display"
                        aria-labelledby="lib-ftab-display"
                        hidden={filterTab !== "display"}>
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
                class:on={libraryFilter === f && !hiddenOpen}
                aria-selected={libraryFilter === f && !hiddenOpen}
                tabindex={libraryFilter === f || (moreStatusActive && i === 0) ? 0 : -1}
                onclick={() => showStatus(f)}
                onkeydown={e => tabKeydown(e, TAB_STATUSES, i, showStatus)}
                >{statusLabel(f)} <span class="lib-count">{statusCounts[f] ?? 0}</span></button>
        {/each}
    </div>
    <div class="lib-more">
        <button
            type="button"
            class="lib-tab"
            class:on={moreStatusActive || hiddenOpen}
            bind:this={moreButtonEl}
            aria-haspopup="menu"
            aria-expanded={moreStatusOpen}
            onclick={() => (moreStatusOpen = !moreStatusOpen)}>
            {#if hiddenOpen}Not interested <span class="lib-count">{hiddenTitles.length}</span
                >{:else if moreStatusActive}{statusLabel(libraryFilter)}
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
                        aria-checked={libraryFilter === f && !hiddenOpen}
                        onclick={() => {
                            showStatus(f)
                            closeMoreMenu()
                        }}><span>{statusLabel(f)}</span><span class="lib-count">{statusCounts[f] ?? 0}</span></button>
                {/each}
                <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={hiddenOpen}
                    onclick={() => {
                        libraryPage.clearSelection()
                        hiddenOpen = true
                        void loadHidden()
                        closeMoreMenu()
                    }}><span>Not interested</span><span class="lib-count">{hiddenTitles.length}</span></button>
            </div>
        {/if}
    </div>
</div>
<div class="lib-tokens">
    {#if libraryPage.selectMode && query.trim()}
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
                void tick().then(() => (document.querySelector<HTMLElement>(".lib-token") ?? filterButtonEl)?.focus())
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
        >{#if !hiddenOpen}{visibleLibrary.length} title{visibleLibrary.length === 1 ? "" : "s"} · {sortLabel(
                librarySort
            ).toLowerCase()}{/if}</span>
    {#if suggestionsStore.visibleNextInSeries.length > 0}
        <div class="series-pop-wrap">
            <button
                type="button"
                class="btn-sm btn-outline series-pop-btn"
                aria-expanded={seriesPopOpen}
                data-next-in-series
                onclick={() => (seriesPopOpen = !seriesPopOpen)}>
                Next in your series <span class="count-pill">{suggestionsStore.visibleNextInSeries.length}</span>
            </button>
            {#if seriesPopOpen}
                <div class="series-pop" role="dialog" aria-label="Next in your series">
                    <div class="series-pop-head">
                        <p class="muted">Other parts of series you read.</p>
                        <button type="button" class="btn-sm btn-outline" onclick={() => (seriesPopOpen = false)}
                            >Close</button>
                    </div>
                    <div class="series-pop-grid">
                        {#each suggestionsStore.visibleNextInSeries as s (s.anilistId)}
                            <DiscoverCard
                                title={suggestionAsTitle(s)}
                                rating={s.averageScore ?? null}
                                reason={s.reasons[0] ? `Because you read ${s.reasons[0]}` : null}
                                opener={`series:${s.anilistId}`}
                                {coverHue}
                                {coverMode}
                                onopen={() => findSuggestion(s.title, s.searchTitles)} />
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
            <p class="row-label">Add title by URL</p>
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
                aria-label="Series or chapter URL"
                placeholder="Paste a series or chapter link..." />
            <button type="submit" disabled={adding}>{adding ? "Adding..." : "Add"}</button>
        </form>
        {#if addMessage}<p class="notice">{addMessage}</p>{/if}
    </div>
{/if}
{#if manageTags}
    <div class="tag-manage">
        <p class="muted search-hint">
            Rename or delete a tag to update every title at once. Add tags per title from the ⋯ details panel.
        </p>
        {#if tagCounts.length === 0}
            <p class="muted">No tags yet. Open a title's details to add some.</p>
        {:else}
            <div class="tag-table">
                {#each tagCounts as [tag, count] (tag)}
                    <div class="tag-row">
                        <button type="button" class="tag-name" onclick={() => filterByTag(tag)} title="Filter library"
                            >{tag}</button>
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
                    <span class="list-badge badge-keep" title="This copy is kept; the rest are merged into it">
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
                                <button type="button" role="menuitem" onclick={() => void mergeDuplicates(group, m.id)}>
                                    <span class="dup-menu-src">{sourceName(m.sourceId)}</span>
                                    {#if distinctTitles.length > 1}<span class="dup-menu-t">{m.title}</span>{/if}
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
{#if hiddenOpen}
    <p class="muted">Discover leaves these out. Put one back whenever you like.</p>
    {#if hiddenTitles.length === 0}
        <p class="muted">Nothing here. Titles you mark Not interested in Discover are listed here.</p>
    {/if}
    <div class="pick-grid" data-not-interested>
        {#each hiddenTitles as entry (entry.workId ?? entry.anilistId)}
            <article class="pick">
                <span class="pick-cover"
                    >{#if entry.coverUrl && !brokenHidden.includes(entry.coverUrl)}<img
                            crossorigin={coverMode(entry.coverUrl)}
                            src={proxiedCoverUrl(entry.coverUrl)}
                            alt=""
                            loading="lazy"
                            onerror={() => (brokenHidden = [...brokenHidden, entry.coverUrl!])} />{:else}<span
                            class="cover-initial"
                            style="--ph-hue:{coverHue(hiddenName(entry))}">{hiddenName(entry).charAt(0)}</span
                        >{/if}</span>
                <p class="pick-title" title={hiddenName(entry)}>{hiddenName(entry)}</p>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    data-show-again
                    aria-label={`Show ${hiddenName(entry)} again`}
                    onclick={e => void showAgain(entry, e.currentTarget)}>Show again</button>
            </article>
        {/each}
    </div>
{:else if hiddenMatches > 0}
    <button
        type="button"
        class="btn-sm btn-secondary"
        style="margin-top:8px"
        onclick={() => {
            libraryFilter = "all"
            clearAdvancedFilters()
        }}>{hiddenMatchesLabel(hiddenMatches, visibleLibrary.length, libraryFilter, libraryFilterCount > 0)}</button>
{/if}
{#if hiddenOpen}<!-- The list above stands in for the titles. -->{:else if visibleLibrary.length === 0}
    {@const shelf = libraryShelf({
        loaded: libraryStore.loaded,
        failed: libraryStore.failed,
        count: libraryStore.rows.length
    })}
    <p class="muted" style="margin-top:16px">
        {{
            titles: "No titles match.",
            empty: "Your library is empty.",
            unread: LIBRARY_READ_FAILED,
            loading: "Loading your library…"
        }[shelf]}
    </p>
    {#if shelf === "empty"}
        <p class="muted">Open a chapter on a site you read, or look for a title in Discover.</p>
        <button type="button" class="btn-sm" onclick={() => (nav.section = "Discover")}>Open Discover</button>
    {/if}
    {#if query.trim()}
        <button type="button" class="btn-sm" style="margin-top:8px" onclick={() => searchSourcesFor(query)}>
            Look up “{query.trim()}” in Discover
        </button>
    {/if}
{:else if libraryView === "grid"}
    <div class="poster-grid">
        {#each pagedLibrary as manga (manga.id)}
            {@const cover = coverSrc(manga)}
            <article class:selected={libraryPage.selectMode && libraryPage.selectedIds.has(manga.id)}>
                <div class="poster-wrap">
                    <button
                        type="button"
                        class="poster"
                        class:sample={isSeedData(manga)}
                        onclick={e => read(manga, e)}
                        onauxclick={e => read(manga, e)}>
                        {#if cover}<img
                                src={cover}
                                alt={manga.title}
                                loading="lazy"
                                decoding="async"
                                data-source={manga.sourceId}
                                class:nsfw-blur={blursCover(manga, settings)}
                                onerror={() => coverFailed(cover)} />{:else}<span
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
                    {#if libraryPage.selectMode}
                        <span class="select-check" class:on={libraryPage.selectedIds.has(manga.id)} aria-hidden="true"
                            >{libraryPage.selectedIds.has(manga.id) ? "✓" : ""}</span>
                    {/if}
                </div>
                <p class="poster-title">{manga.title}</p>
                <p class="poster-sub muted">{faceStatus(manga)}</p>
                {#if !neverRead(manga) || manga.latestChapterNumber !== undefined}
                    <p class="poster-chapter">
                        {readChapterLabel(manga)}{#if manga.latestChapterNumber !== undefined}<span class="muted">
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
            {@const cover = coverSrc(manga)}
            <div class="list-row" class:selected={libraryPage.selectMode && libraryPage.selectedIds.has(manga.id)}>
                {#if libraryPage.selectMode}
                    <span
                        class="select-check list-select-check"
                        class:on={libraryPage.selectedIds.has(manga.id)}
                        aria-hidden="true">{libraryPage.selectedIds.has(manga.id) ? "✓" : ""}</span>
                {/if}
                <button
                    type="button"
                    class="list-cover"
                    class:sample={isSeedData(manga)}
                    onclick={e => openSeriesPage(manga, e)}
                    onauxclick={e => openSeriesPage(manga, e)}
                    aria-label={`Open ${manga.title}`}>
                    {#if cover}<img
                            src={cover}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            data-source={manga.sourceId}
                            class:nsfw-blur={blursCover(manga, settings)}
                            onerror={() => coverFailed(cover)} />{:else}<span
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
                    {readChapterLabel(manga)}{#if manga.latestChapterNumber !== undefined}<span class="muted">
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
                        disabled={manga.latestChapterNumber === undefined || statusOf(manga) === "completed"}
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
