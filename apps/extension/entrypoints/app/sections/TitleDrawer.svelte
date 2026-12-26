<script module lang="ts">
    import { onDestroy, untrack } from "svelte"
    import type { LibraryManga } from "../../../src/ui/row-types"
    import { caughtUpLine, effectiveReadingStatus, neverRead } from "../../../src/features/library/reading-status"
    import { readableFailure, sendRuntimeMessage } from "../../../src/runtime"
    import { isStillSample as isSeedData } from "../../../src/core/sample-rows"
    import type { TagChange } from "../../../src/core/tags"
    import { blursCover } from "../../../src/ui/cover-view"
    import { createGenreLookup } from "../../../src/features/library/genre-lookup"
    import { changedNote, followStoredNote, openNote } from "../../../src/features/library/note-draft"
    import { isOfficialUrl } from "../../../src/features/sources/official-sources"
    import { titleCheckLine, type TitleCheckStatus } from "../../../src/features/sources/title-check-line"
    import { holdFocus } from "../../../src/ui/focus-trap"
    import { openExternal } from "../../../src/ui/open-external"
    import { tellNotSaved } from "../../../src/ui/save-setting"
    import { settledOrLate } from "../../../src/ui/settled"
    import { normTitle } from "../../../src/features/titles/reconcile-match"
    import { entryNeedsSource, hasNoSite, isFlaggedForRelink } from "../../../src/features/titles/find-source"
    import type { SourceCandidate } from "../../../src/features/titles/title-sources"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import type { SearchResult } from "./DiscoverSection.svelte"
    import CoverLoader from "../CoverLoader.svelte"
    import FindSource from "../FindSource.svelte"
    import ShortListNote from "../ShortListNote.svelte"
    import TitleSources from "../TitleSources.svelte"

    const settings = $derived(settingsStore.value)
    const sourceName = sources.name

    let detailCommunityStats = $state<{ avgRating: number | null; ratingCount: number; readerCount: number } | null>(
        null
    )

    // Fold this title into another library title: its reading history, progress and chapters move onto the
    // one picked, which keeps its own id. Used when a site moved a series and a visit started a second copy.
    let mergeIntoFor = $state<string | null>(null)
    let mergeIntoQuery = $state("")
    let mergeIntoBusy = $state(false)
    let mergeIntoError = $state("")

    function openMergeInto(manga: LibraryManga) {
        mergeIntoFor = manga.id
        mergeIntoQuery = ""
        mergeIntoError = ""
    }

    let mirrorResults = $state<SearchResult[]>([])
    let mirrorChecking = $state(false)
    let mirrorCheckedFor = $state("")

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

    let tagDraft = $state("")
    // Suggested tags pulled from the source's genre list (best-effort).
    let genreSuggestions = $state<string[]>([])
    let genresLoading = $state(false)
    const lookUpGenres = createGenreLookup(mangaId => sendRuntimeMessage<string[]>({ type: "manga:genres", mangaId }))

    // The last click on a status button, until it is over or late. The next one waits for it: each sends two requests,
    // and mixed with those of another click they would leave the title in a status nobody chose.
    let statusChange: Promise<unknown> = Promise.resolve()

    let communityStatsForId = $state<string | null>(null)

    // Genres shown read-only in the detail modal: the stored (auto-enriched) genres unioned
    // with any freshly fetched from the source. Genres are enrichment data, distinct from the
    // user's own tags - no longer offered as "tags to add".
    function detailGenres(dm: LibraryManga): string[] {
        return [...new Set([...(dm.genres ?? []), ...genreSuggestions])]
    }

    const isBehindLatest = (manga: LibraryManga) =>
        manga.latestChapterNumber !== undefined &&
        Number.isFinite(manga.latestChapterNumber) &&
        (manga.lastReadChapterNumber === undefined || manga.lastReadChapterNumber < manga.latestChapterNumber)

    function applyNote<T extends { id: string; notes?: string }>(item: T, id: string, note: string): T {
        if (item.id !== id) return item
        const copy = { ...item }
        if (note) copy.notes = note
        else delete copy.notes
        return copy
    }
</script>

<script lang="ts">
    let {
        library = $bindable(),
        detailManga = $bindable(),
        openSourceError = $bindable(),
        updateStatus,
        hasPermission,
        autoPauseDays,
        coverSrc,
        refreshingCovers,
        sourcesRefresh,
        trackingOnlySourceIds,
        load,
        coverFailed,
        coverHue,
        rate,
        markCaughtUp,
        remove,
        changeTags,
        filterByTag,
        discoverSimilarTo,
        openInReader,
        openInBrowser,
        openChangeSource
    }: {
        library: LibraryManga[]
        detailManga: LibraryManga | null
        openSourceError: string
        updateStatus: (TitleCheckStatus & { checkedAt?: number }) | null
        hasPermission: boolean
        autoPauseDays: number
        coverSrc: (manga: LibraryManga) => string | undefined
        refreshingCovers: boolean
        sourcesRefresh: number
        trackingOnlySourceIds: string[]
        load: () => Promise<void>
        coverFailed: (src: string) => void
        coverHue: (title: string) => number
        rate: (manga: LibraryManga, value: number) => Promise<void>
        markCaughtUp: (manga: LibraryManga) => Promise<void>
        remove: (mangaId: string) => Promise<void>
        changeTags: (manga: LibraryManga, change: TagChange) => Promise<boolean>
        filterByTag: (tag: string) => void
        discoverSimilarTo: (title: string) => void
        openInReader: (manga: LibraryManga) => Promise<void>
        openInBrowser: (manga: LibraryManga, active?: boolean, opts?: { fallback?: boolean }) => void
        openChangeSource: (manga: LibraryManga, candidate: SourceCandidate | null) => void
    } = $props()

    let noteDraft = $state(openNote("", undefined))
    let noteSaving: Promise<boolean> | null = null
    let noteError = $state("")

    onDestroy(() => {
        void saveNote()
        tagDraft = ""
        nav.dropFindSite()
    })

    const opener = document.activeElement
    const modal = (card: HTMLElement) => holdFocus(card, opener, () => void closeDetail())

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
            mergeIntoError = readableFailure("Merge failed", error)
        } finally {
            mergeIntoBusy = false
        }
    }

    async function closeDetail() {
        // A merge in flight finishes on the open title; closing now would let Remove or a reopen race it.
        if (mergeIntoBusy) return
        // A note that could not be saved keeps the page open once, so it can be copied or tried again.
        const warned = noteError !== ""
        const closing = detailManga?.id
        if (!(await saveNote()) && !warned) return
        if (detailManga?.id !== closing) return
        detailManga = null
        mergeIntoFor = null
        mergeIntoQuery = ""
        mergeIntoError = ""
        openSourceError = ""
        mirrorResults = []
        mirrorCheckedFor = ""
    }

    function switchToMirror(manga: LibraryManga, result: SearchResult) {
        openChangeSource(manga, {
            sourceId: result.sourceId,
            sourceMangaId: result.sourceMangaId,
            mangaUrl: result.url
        })
    }

    // The box is empty for the next tag at once. What could not be saved goes back in, before what was typed since.
    async function addTagDraft(manga: LibraryManga) {
        const parts = tagDraft
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
        if (parts.length === 0) return
        tagDraft = ""
        if ((await changeTags(manga, { add: parts })) || detailManga?.id !== manga.id) return
        tagDraft = [...parts, tagDraft].filter(Boolean).join(", ")
    }

    $effect(() => {
        if (!detailManga) return
        void lookUpGenres(detailManga, (genres, loading) => {
            genreSuggestions = genres
            genresLoading = loading
        })
    })

    // A previous-id guard: without it, a
    // live-triggered refresh() reassigning detailManga to a new object reference
    // for the SAME id would re-run this effect (Svelte 5 effects re-run on
    // reference changes even when the id is unchanged), clearing and re-fetching
    // community stats on every refresh and causing a visible flicker.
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

    let lastCheckedAt = $state<number | null | undefined>()
    let lastCheckedFor = ""
    $effect(() => {
        const id = detailManga?.id
        void updateStatus?.checkedAt
        if (!id) return
        if (lastCheckedFor !== id) lastCheckedAt = undefined
        lastCheckedFor = id
        void sendRuntimeMessage<number | null>({ type: "updates:last-checked", mangaId: id })
            .then(at => {
                if (lastCheckedFor === id) lastCheckedAt = at
            })
            .catch(() => undefined)
    })

    // Effective status of the title open in the detail modal, for the Status button row.
    const detailEff = $derived(
        detailManga ? effectiveReadingStatus(detailManga, { autoPauseDays, now: Date.now() }) : "reading"
    )

    // Each of these one-way-bound (checked/value={state}) controls updates state only
    // after the write resolves. On a failed write, revertControls() reassigns the backing
    // state to a fresh reference so Svelte snaps the control back to its true value instead
    // of leaving it showing the user's change for a setting that was never applied.
    function revertControls(cause: unknown) {
        tellNotSaved(cause)
        if (detailManga) detailManga = { ...detailManga }
        library = [...library]
    }

    async function setNsfw(manga: LibraryManga, nsfw: boolean) {
        try {
            await sendRuntimeMessage({ type: "library:nsfw", mangaId: manga.id, nsfw })
            library = library.map(m => (m.id === manga.id ? { ...m, nsfw } : m))
            if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, nsfw }
        } catch (cause) {
            revertControls(cause)
        }
    }

    async function setManual(manga: LibraryManga, manual: boolean) {
        try {
            await sendRuntimeMessage({ type: "library:manual", mangaId: manga.id, manual })
            library = library.map(m => (m.id === manga.id ? { ...m, manualTracking: manual } : m))
            if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, manualTracking: manual }
        } catch (cause) {
            revertControls(cause)
        }
    }

    // The detail-modal Status buttons, kept mutually exclusive: On Hold sets the onHold flag and
    // clears any stored override; the others clear onHold and set (or clear, for Reading) the
    // readingStatus. Reading = the default derived state.
    async function detailSetStatus(manga: LibraryManga, kind: "reading" | "on-hold" | "dropped" | "planning") {
        const before = statusChange
        const change = (async () => {
            await before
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
        })()
        statusChange = settledOrLate(change)
        try {
            await change
            await load()
        } catch (cause) {
            revertControls(cause)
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
        } catch (cause) {
            revertControls(cause)
        }
    }

    async function resetProgress(manga: LibraryManga) {
        if (!confirm(`Reset your progress on "${manga.title}"? This also applies on your other devices.`)) return
        try {
            await sendRuntimeMessage({ type: "library:numbers", mangaId: manga.id, lastReadChapterNumber: null })
            await load()
            if (detailManga?.id === manga.id) detailManga = library.find(m => m.id === manga.id) ?? null
        } catch (cause) {
            revertControls(cause)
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
        } catch (cause) {
            revertControls(cause)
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
        } catch (cause) {
            revertControls(cause)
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
        } catch (cause) {
            revertControls(cause)
        }
    }

    $effect(() => {
        const id = detailManga?.id
        const stored = detailManga?.notes
        if (!id) return
        untrack(() => {
            if (noteDraft.mangaId === id) {
                noteDraft = followStoredNote(noteDraft, stored)
                return
            }
            void saveNote()
            noteError = ""
            noteDraft = openNote(id, stored)
            tagDraft = ""
        })
    })

    // Saves the note for the title it was typed on, whichever title is open by then. False when it could not.
    function saveNote(): Promise<boolean> {
        const note = changedNote(noteDraft)
        if (note === undefined) return noteSaving ?? Promise.resolve(true)
        const { mangaId, base } = noteDraft
        noteDraft = { ...noteDraft, base: note }
        const saving = sendRuntimeMessage({ type: "library:note", mangaId, note })
            .then(() => {
                library = library.map(m => applyNote(m, mangaId, note))
                if (detailManga?.id === mangaId) detailManga = applyNote(detailManga, mangaId, note)
                if (noteDraft.mangaId === mangaId) noteError = ""
                return true
            })
            .catch(() => {
                if (noteDraft.mangaId === mangaId) {
                    noteDraft = { ...noteDraft, base }
                    noteError = "This note could not be saved. Try again, or close once more to leave without it."
                }
                return false
            })
            .finally(() => {
                if (noteSaving === saving) noteSaving = null
            })
        noteSaving = saving
        return saving
    }
</script>

<svelte:window onpagehide={() => void saveNote()} />

{#if detailManga}
    {@const noSite = hasNoSite(detailManga)}
    {@const relink = isFlaggedForRelink(updateStatus?.relinkTitles, detailManga.id)}
    {@const cover = coverSrc(detailManga)}
    {@const checkLine = titleCheckLine(updateStatus, {
        mangaId: detailManga.id,
        sourceId: detailManga.sourceId,
        manual: detailManga.manualTracking === true,
        onHold: detailManga.onHold === true,
        visitsOnly: trackingOnlySourceIds.includes(detailManga.sourceId),
        lastCheckedAt
    })}
    {@const readCh = detailManga.lastReadChapterNumber}
    {@const latestCh = detailManga.latestChapterNumber}
    {@const behindBy =
        readCh !== undefined && latestCh !== undefined && latestCh > readCh
            ? Math.round((latestCh - readCh) * 10) / 10
            : 0}
    <div
        class="detail-overlay"
        role="presentation"
        onclick={e => {
            if (e.target === e.currentTarget) void closeDetail()
        }}>
        <div
            class="detail-card"
            role="dialog"
            aria-modal="true"
            aria-label={detailManga.title}
            tabindex="-1"
            {@attach modal}>
            <button
                type="button"
                class="btn-icon detail-close"
                aria-label="Close"
                disabled={mergeIntoBusy}
                onclick={closeDetail}>×</button>
            <aside class="detail-left">
                <div class="detail-id">
                    <div class="detail-cover">
                        {#if cover}<img
                                src={cover}
                                alt=""
                                class:nsfw-blur={blursCover(detailManga, settings)}
                                onerror={() => coverFailed(cover)} />{:else}<span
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
                                : sourceName(detailManga.sourceId)}{#if sources.officialIds.has(detailManga.sourceId)}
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
                        <button
                            type="button"
                            class="btn-sm btn-secondary"
                            onclick={() => detailManga && nav.findSite(detailManga.id)}>Find a site</button>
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
                            {#if behindBy > 0 && readCh !== undefined && !relink}
                                Next: Ch {readCh + 1} of {latestCh}
                            {:else}
                                {checkLine ?? caughtUpLine(detailManga)}
                            {/if}
                        </span>
                        {#key detailManga.id}<ShortListNote status={updateStatus} mangaId={detailManga.id} />{/key}
                    </div>
                    <button type="button" class="detail-wide" onclick={() => detailManga && openInReader(detailManga)}
                        >Continue reading</button>
                    {#if relink}
                        <button
                            type="button"
                            class="btn-secondary detail-wide"
                            onclick={() => detailManga && nav.findSite(detailManga.id)}>Fix source</button>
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
                            disabled={!neverRead(detailManga)}
                            title={neverRead(detailManga) ? undefined : "For titles you have not started yet"}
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
                                void closeDetail()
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
                            void remove(detailManga.id).catch(tellNotSaved)
                            void closeDetail()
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

            <div class="detail-right">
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
                                                void closeDetail()
                                            }}>{tag}</button>
                                        <button
                                            type="button"
                                            class="tag-x"
                                            aria-label={`Remove ${tag}`}
                                            onclick={() =>
                                                detailManga && void changeTags(detailManga, { remove: [tag] })}
                                            >×</button>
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
                        bind:value={noteDraft.text}
                        onblur={() => void saveNote()}></textarea>
                    {#if noteError}<p class="detail-error" role="alert">{noteError}</p>{/if}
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
