<script module lang="ts">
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

    type NewChapter = { id: string; title: string; sortKey: number; url: string }

    export type UpdateProgress = {
        running: boolean
        done: number
        total: number
        currentTitle?: string
        sourceId?: string
    }

    const UPDATES_INITIAL = 50

    // Kept for the life of the page rather than the section, so leaving Activity and coming back finds the
    // same sub-tab (Reading or History), open groups and loaded history as before.
    let activityTab = $state<"Updates" | "History">("Updates")
    let history = $state.raw<HistoryEntry[]>([])
    let historyLoaded = $state(false)
    let historyFailed = $state(false)
    let expandedHistory = $state<Set<string>>(new Set())
    let updatesLimit = $state(UPDATES_INITIAL)
    let expandedUpdates = $state(new Set<string>())
    let updatesNewChapters = $state<Record<string, NewChapter[]>>({})
</script>

<script lang="ts">
    import { onMount } from "svelte"
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import type { LibraryManga } from "../../../src/ui/row-types"
    import { subscribeChangesWhenVisible } from "../../../src/core/events/pages"
    import { PAGE_DEBOUNCE_MS, touchedTitles } from "../../../src/ui/page-refresh"
    import { blursCover } from "../../../src/ui/cover-view"
    import { effectiveReadingStatus, neverRead, unreadChapterCount } from "../../../src/features/library/reading-status"
    import { rowStatusFacts, statusMatches } from "../../../src/features/library/status-filter"
    import { sendRuntimeMessage } from "../../../src/runtime"
    import { isStillSample } from "../../../src/core/sample-rows"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"

    let {
        library,
        coverSrc,
        coverFailed,
        autoPauseDays,
        checkingUpdates,
        updateProgress,
        updateProgressPct,
        librarySources,
        lastCheckLine,
        updateStatus,
        updatesNeedFixing,
        fixProblemCount,
        checkForUpdates,
        openSourcesPage,
        coverHue,
        read,
        readChapter
    }: {
        library: LibraryManga[]
        coverSrc: (manga: LibraryManga) => string | undefined
        coverFailed: (src: string) => void
        autoPauseDays: number
        checkingUpdates: boolean
        updateProgress: UpdateProgress | null
        updateProgressPct: number
        librarySources: string[]
        lastCheckLine: string
        updateStatus: { checkedAt: number } | null
        updatesNeedFixing: boolean
        fixProblemCount: number
        checkForUpdates: (sourceId?: string) => Promise<void>
        openSourcesPage: (page: "sites" | "fix" | "relink") => void
        coverHue: (title: string) => number
        read: (manga: LibraryManga, event?: MouseEvent) => void
        readChapter: (chapterUrl: string) => Promise<void>
    } = $props()
    const sourceName = sources.name
    const settings = $derived(settingsStore.value)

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

    const updatedManga = $derived(
        library.filter(
            m => !isStillSample(m) && statusMatches("updates", rowStatusFacts(m, { autoPauseDays, now: Date.now() }))
        )
    )
    const pagedUpdates = $derived(updatedManga.slice(0, updatesLimit))

    async function loadNewChapters(mangaId: string) {
        const chapters = await sendRuntimeMessage<NewChapter[]>({ type: "updates:new-chapters", mangaId }).catch(
            () => updatesNewChapters[mangaId] ?? []
        )
        if (expandedUpdates.has(mangaId)) updatesNewChapters[mangaId] = chapters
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
        }
        expandedUpdates = next
        if (next.has(mangaId)) void loadNewChapters(mangaId)
    }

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
            historyFailed = false
        } catch {
            historyFailed = true
        } finally {
            historyLoaded = true
        }
    }

    // The groups and the history on screen are read when they open, so a chapter read or found since then has to
    // be asked for again: when a change names them, and for groups left open when Activity was left.
    onMount(() => {
        for (const mangaId of expandedUpdates) void loadNewChapters(mangaId)
        return subscribeChangesWhenVisible(
            ["manga", "chapters", "progress", "historyEvents"],
            batch => {
                if (!batch) return
                for (const id of touchedTitles(batch, ["manga", "chapters", "progress"], expandedUpdates)) {
                    void loadNewChapters(id)
                }
                if (activityTab === "History") void loadHistory()
            },
            { debounceMs: PAGE_DEBOUNCE_MS }
        )
    })

    // Auto-refresh history every time the tab is opened.
    $effect(() => {
        if (activityTab === "History") void loadHistory()
    })
</script>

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
                    <span class="progress-current muted">- currently checking {updateProgress.currentTitle}</span>
                {:else if !updateProgress.running && updateProgress.done < updateProgress.total}
                    <span class="muted" data-check-cut-short>
                        - {updateProgress.total - updateProgress.done} not checked yet. The next check starts with them.
                    </span>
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
                    {@const cover = coverSrc(manga)}
                    <article class="continue-card">
                        <button
                            type="button"
                            class="continue-cover"
                            aria-label="Open {manga.title}"
                            onclick={() => nav.openTitle(manga.id)}>
                            {#if cover}
                                <img
                                    src={cover}
                                    alt=""
                                    class:nsfw-blur={blursCover(manga, settings)}
                                    onerror={() => coverFailed(cover)} />
                            {:else}
                                <span class="cover-initial" style="--ph-hue:{coverHue(manga.title)}"
                                    >{manga.title[0]}</span>
                            {/if}
                            <span class="continue-badge">{unread} new</span>
                            {#if latest != null && readTo != null && latest > 0}
                                <span class="continue-progress" aria-hidden="true"
                                    ><span style="width: {Math.min(100, (readTo / latest) * 100)}%"></span></span>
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
                {@const cover = coverSrc(manga)}
                <div class="update-group" class:open>
                    <button type="button" class="update-group-head" onclick={() => toggleUpdate(manga.id)}>
                        <div class="update-cover">
                            {#if cover}
                                <img
                                    src={cover}
                                    alt={manga.title}
                                    class:nsfw-blur={blursCover(manga, settings)}
                                    onerror={() => coverFailed(cover)} />
                            {:else}
                                <span class="cover-initial" style="--ph-hue:{coverHue(manga.title)}"
                                    >{manga.title[0]}</span>
                            {/if}
                        </div>
                        <div class="update-info">
                            <span class="update-title">{manga.title}</span>
                            <span class="muted update-when">{new Date(manga.updatedAt).toLocaleDateString()}</span>
                        </div>
                        {#if titleNeverRead}
                            <span class="badge-unread">Unread</span>
                        {:else if manga.latestChapterNumber != null && manga.lastReadChapterNumber != null}
                            <span class="badge-new">
                                +{Math.max(1, Math.round(manga.latestChapterNumber - manga.lastReadChapterNumber))} ch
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
            <button type="button" class="link-btn" onclick={() => openSourcesPage("fix")}>Fix updates</button>
        </p>
    {/if}
{:else if activityTab === "History"}
    <div class="page-head no-title">
        <button type="button" class="btn-sm" onclick={() => void loadHistory()}>Refresh</button>
    </div>
    {#if !historyLoaded}
        <p class="muted">Loading…</p>
    {:else if historyGroups.length === 0 && historyFailed}
        <p role="alert">Your reading activity could not be read. It is still stored. Click Refresh to try again.</p>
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
                                    onkeydown={e => e.key === "Enter" && eventUrl && void readChapter(eventUrl)}>
                                    <span class="history-dot" class:done={event.type === "completed"}></span>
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
