<script module lang="ts">
    import { sendRuntimeMessage } from "../../../src/runtime"
    let renamingSourceId = $state<string | null>(null)
    let renameDraft = $state("")
    let sourceOrderNote = $state("")
    let draggingSourceId = $state<string | null>(null)
    let dropSourceId = $state<string | null>(null)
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
    const cancelFindOn = (sourceId: string) =>
        void sendRuntimeMessage({ type: "source:find-cancel", sourceId }).catch(() => undefined)
    // The per-site "use my browser session for checks" choice. Rows carry an origin only to address the
    // choice: the UI identifies a site by one of the user's own titles and never shows the origin.
    let siteSessions = $state<Array<{ origin: string; enabled: boolean; sampleTitle: string; openUrl: string }>>([])
    let siteSessionError = $state("")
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

    type SourcePing = "live" | "gated" | "dead" | "moved" | "unknown"
    let pingState = $state<Map<string, SourcePing>>(new Map())
    let pinging = $state(false)
    // Set once the first check settles, success or not, so opening Sources checks once and a failing check
    // waits for "Re-check all" instead of running again.
    let pingedOnce = $state(false)

    let sourceMenuId = $state<string | null>(null)
    let showAddSiteHelp = $state(false)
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

    // Closing or reloading the tab ends the panel too; the search it started would otherwise run on unseen.
    window.addEventListener("pagehide", () => {
        if (findPanel?.phase === "looking") cancelFindOn(findPanel.sourceId)
    })
</script>

<script lang="ts">
    import { onMount, untrack, type ComponentProps } from "svelte"
    import type { LibraryManga } from "../../../src/ui/row-types"
    import type { AppSettings } from "../../../src/settings"
    import { MAX_SOURCE_NAME_LENGTH, type SourceLabelInfo } from "../../../src/core/source-labels"
    import type { ProfileHealth } from "../../../src/features/sources/profile-health"
    import type { FixTitle } from "../../../src/features/sources/fix-it-groups"
    import { subscribeChangesWhenVisible } from "../../../src/core/events/pages"
    import { openExternal } from "../../../src/ui/open-external"
    import { isStillSample as isSeedData } from "../../../src/core/sample-rows"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import { sources, type AddedSource } from "../../../src/ui/stores/sources.svelte"
    import FixIt from "../FixIt.svelte"

    let {
        sourcesPage = $bindable(),
        searchDisabledSourceIds = $bindable(),
        library,
        libraryLoaded,
        remove,
        stopChecking,
        hasPermission,
        grantPermission,
        updateStatus,
        profileHealth,
        fixProblemCount,
        lastCheckLine,
        relinkBySource,
        relinkTitleRows,
        relinkCount,
        relinkTotal,
        updateIntervalSelection,
        updateLogCopyState,
        copyUpdateFailureLog,
        findOn,
        onfindstarted,
        showLibraryFor
    }: {
        sourcesPage: "sites" | "fix" | "relink"
        searchDisabledSourceIds: string[]
        library: LibraryManga[]
        libraryLoaded: boolean
        remove: (mangaId: string) => Promise<void>
        stopChecking: (mangaId: string) => Promise<void>
        hasPermission: boolean
        grantPermission: () => Promise<void>
        updateStatus: ComponentProps<typeof FixIt>["status"] | null
        profileHealth: Record<string, ProfileHealth>
        fixProblemCount: number
        lastCheckLine: string
        relinkBySource: Map<string, number>
        relinkTitleRows: FixTitle[]
        relinkCount: number
        relinkTotal: number
        updateIntervalSelection: number
        updateLogCopyState: "idle" | "ok" | "fail"
        copyUpdateFailureLog: () => Promise<void>
        findOn: string | null
        onfindstarted: () => void
        showLibraryFor: (sourceId: string) => void
    } = $props()

    const sourceName = sources.name
    async function updateSetting(patch: Partial<AppSettings>) {
        try {
            await settingsStore.update(patch)
        } catch {
            // the store has already put the old value back
        }
    }

    // The toolbar popup's "Find my other titles here", right after a site is added.
    $effect(() => {
        if (!findOn) return
        const sourceId = findOn
        onfindstarted()
        void findTitlesHere(sourceId)
    })
    onMount(() => {
        void loadSiteSessions()
        return subscribeChangesWhenVisible(["siteSessions"], () => void loadSiteSessions())
    })
    $effect(() => {
        if (!pingedOnce && (sources.list.length > 0 || sources.ordered.length > 0)) untrack(() => void pingSources())
    })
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
    async function moveSourceTo(id: string, to: number) {
        try {
            sources.infos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:move", id, to })
            const moved = sources.infos.find(i => i.id === id)
            sourceOrderNote = `${moved?.label ?? "Source"} is now number ${moved?.position ?? ""} in your order.`
        } catch (cause) {
            sourceOrderNote = describeError(cause, "Could not change the order.")
        }
    }

    async function moveSourceBy(info: SourceLabelInfo, delta: -1 | 1) {
        const list = sources.ordered
        const neighbour = list[list.findIndex(i => i.id === info.id) + delta]
        if (neighbour) await moveSourceTo(info.id, neighbour.position)
    }

    const draggingSourceIndex = $derived(sources.ordered.findIndex(i => i.id === draggingSourceId))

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
            sources.infos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:rename", id: info.id, name })
            renamingSourceId = null
            sourceOrderNote = name === null || name.trim() === "" ? "Name cleared." : "Name saved."
        } catch (cause) {
            sourceOrderNote = describeError(cause, "Could not save the name.")
        }
    }

    const isCurrentRun = (token: number, sourceId: string) => token === findRun && findPanel?.sourceId === sourceId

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
            await sources.loadLabels()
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

    async function removeAddedSource(source: AddedSource) {
        if (!confirm(`Remove ${sourceName(source.id)}? Titles you already track from it stay in your library.`)) return
        removingSourceId = source.id
        try {
            await sendRuntimeMessage({ type: "source:remove", id: source.id })
        } finally {
            removingSourceId = null
            await sources.loadAdded()
            await sources.loadLabels()
        }
    }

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

    const libraryTitleById = $derived(new Map(library.map(m => [m.id, m.title])))

    async function removeFromFixIt(mangaId: string) {
        const title = libraryTitleById.get(mangaId) || "this title"
        if (!confirm(`Remove "${title}" from your library? Its reading history goes with it.`)) return
        await remove(mangaId)
    }

    const sourceTitleCounts = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const m of library) {
            if (isSeedData(m)) continue
            counts.set(m.sourceId, (counts.get(m.sourceId) ?? 0) + 1)
        }
        return counts
    })

    function openSourceSite(src: { homepage?: string; domains: string[] }) {
        openExternal(src.homepage ?? (src.domains[0] ? `https://${src.domains[0]}` : undefined))
    }

    const searchDisabledSet = $derived(new Set(searchDisabledSourceIds))

    const searchCapableSources = $derived(sources.list.filter(s => s.canSearch))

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
    const sourcesListOrdered = $derived([...sources.list].sort((a, b) => a.position - b.position))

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

    const sourceMetaById = $derived(new Map(sources.list.map(s => [s.id, s])))

    const unusedSources = $derived.by(() => {
        const used = new Set(sources.ordered.map(i => i.id))
        return sourcesListOrdered.filter(s => !used.has(s.id))
    })

    const unreachableSourceLabels = $derived(
        sources.ordered.filter(i => pingState.get(i.id) === "dead").map(i => i.label)
    )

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
        showLibraryFor(id)
    }
</script>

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
                >Relink{#if relinkCount > 0}<span class="source-tag source-tag-warn rail-count">{relinkCount}</span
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
                        onOpenTitle={id => nav.openTitle(id)}
                        onCopyLog={() => void copyUpdateFailureLog()}
                        copyLabel={updateLogCopyState === "ok"
                            ? "Copied ✓"
                            : updateLogCopyState === "fail"
                              ? "Copy failed"
                              : "Copy for support"}
                        titleOf={id => libraryTitleById.get(id)}
                        {libraryLoaded}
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
                        These titles lost their link to a site, or their site is off. Open one to pick its page again or
                        choose another source.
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
                                <button type="button" class="fixit-title" onclick={() => nav.openTitle(row.mangaId)}
                                    >{name || "Untitled"}</button>
                                <span class="muted"
                                    >{row.sourceId ? `${sourceName(row.sourceId)} · ` : ""}{row.detail}</span>
                                <button
                                    type="button"
                                    class="btn-sm btn-outline"
                                    aria-label="Relink {name || 'this title'}"
                                    onclick={() => nav.openTitle(row.mangaId)}>Relink</button>
                            </div>
                        {/each}
                    </div>
                    {#if relinkTotal > relinkTitleRows.length}
                        <p class="muted fixit-note">
                            {relinkTotal - relinkTitleRows.length} more need relinking. They show here once these are done
                            and the next check has run.
                        </p>
                    {/if}
                    <p class="muted fixit-note">
                        Fix updates can look for titles that lost their page on the sites StoryHoard can search.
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
                            <p class="muted">Grant permissions to browse and read chapters from all supported sites.</p>
                        </div>
                        <button type="button" onclick={grantPermission}>Grant access</button>
                    </div>
                {/if}

                <div class="page-head sources-head">
                    <div>
                        <p class="shelf-label" style="margin-bottom:0">
                            Your sources ({sources.ordered.length})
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
                    <button type="button" class="link-btn" onclick={() => (nav.section = "Settings")}>Change</button>
                </p>
                {#if showAddSiteHelp}
                    <div class="sources-panel">
                        <p>Open a chapter page on the site, then choose "Add this site" in the toolbar popup.</p>
                        <p class="muted">
                            Or let the app spot and follow reader pages for you: choose "Turn on" when the toolbar popup
                            asks to track every reader site, or turn on Detect on all sites and Follow recognised sites
                            automatically.
                            <button type="button" class="link-btn" onclick={() => (nav.section = "Settings")}>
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
                            <button type="button" class="btn-outline btn-sm" onclick={() => (sourcesPage = "relink")}>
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
                            <button type="button" class="btn-sm btn-quiet" onclick={closeFindPanel}>Close</button>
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
                                    Titles this site lists under a different name can still be added from the site's own pages.
                                </p>
                            {:else}
                                <p role="status">
                                    Found {panel.found.length} of your titles here. A title already on a site gets this one
                                    as another source; a title on no site yet is tracked here.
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
                                                    >{found.noSiteYet ? "Track here" : "Add as another source"}</span>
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
                {#if sources.ordered.length === 0}
                    <p class="muted">No sources yet. They appear here once you track a title or add a site.</p>
                {:else}
                    <ol class="source-list">
                        {#each sources.ordered as info, index (info.id)}
                            {@const meta = sourceMetaById.get(info.id)}
                            {@const added = sources.added.find(a => a.id === info.id)}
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
                                <span class="source-grip" aria-hidden="true" title="Drag to reorder">⠿</span>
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
                                            {#if info.official}<span class="where-badge">Official</span>{/if}
                                            {#if added}<span class="where-badge where-badge-library">Added</span>{/if}
                                            {#if index === 0 && sources.ordered.length > 1}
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
                                            {#if info.host}<span class="source-host" title={info.host}>{info.host}</span
                                                ><span class="source-sep" aria-hidden="true">·</span>{/if}{count} title{count ===
                                            1
                                                ? ""
                                                : "s"}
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
                                        onclick={() => (sourceMenuId = sourceMenuId === info.id ? null : info.id)}>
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
                                                disabled={index === sources.ordered.length - 1}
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
