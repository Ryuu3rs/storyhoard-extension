<script module lang="ts">
    const PAGE = 20
    // Kept while a title's own page stands in for the layouts, so Back finds the list as it was left.
    const view = $state<{ taste: number; wanted: string[]; shown: number; focus: string | null; focusShown: number }>({
        taste: 60,
        wanted: [],
        shown: PAGE,
        focus: null,
        focusShown: PAGE
    })
</script>

<script lang="ts">
    import { untrack } from "svelte"
    import type { LibraryManga } from "../../src/ui/row-types"
    import { catalogKey, type CatalogTitle } from "../../src/features/discover/catalog-search"
    import type { coverCrossOrigin } from "../../src/features/library/cover-crossorigin"
    import { proxiedCoverUrl } from "../../src/features/library/cover-crossorigin"
    import { effectiveReadingStatus, neverRead } from "../../src/features/library/reading-status"
    import {
        DISCOVER_LAYOUTS,
        becauseRows,
        hasGenres,
        mixPicks,
        moreRows,
        pickReason,
        rankPicks,
        type CommunityRead,
        type DiscoverLayout,
        type DiscoverPick,
        type DiscoverRow
    } from "../../src/features/discover/discover-mix"
    import { ownedEntry, type LibraryIndex } from "../../src/features/discover/search-view"
    import type { WeebDiscoverRail } from "../../src/features/discover/weeb-discover"
    import { updateSetting } from "../../src/ui/save-setting"
    import { settingsStore } from "../../src/ui/stores/settings.svelte"
    import { suggestions } from "../../src/ui/stores/suggestions.svelte"
    import DiscoverCard, { DOUBLE_CLICK_MS } from "./DiscoverCard.svelte"

    let {
        rails,
        communityReads,
        library,
        ownedIndex,
        genreBreakdown,
        focus,
        coverHue,
        coverMode,
        onopen,
        refreshing = false,
        onrefresh
    }: {
        rails: readonly WeebDiscoverRail[]
        communityReads: readonly CommunityRead[]
        library: readonly LibraryManga[]
        ownedIndex: LibraryIndex<LibraryManga>
        genreBreakdown: { name: string; count: number }[]
        focus: string | null
        coverHue: (title: string) => number
        coverMode: (src: string) => ReturnType<typeof coverCrossOrigin>
        onopen: (title: CatalogTitle, opener: string) => void
        refreshing?: boolean
        onrefresh?: () => Promise<void>
    } = $props()

    const TOP = 10
    const TOP_POOL = 20

    // The reader's genres as they were when the page opened: marking a title as read changes them, and must not
    // move the other cards.
    const genres = untrack(() => genreBreakdown)
    const layout = $derived<DiscoverLayout>(settingsStore.value?.discoverLayout ?? "picks")
    const spread = $derived(settingsStore.value?.discoverDiversify ?? true)
    untrack(() => {
        if (!focus || focus === view.focus) return
        view.focus = focus
        view.focusShown = PAGE
    })

    const isNew = (pick: DiscoverPick) =>
        !suggestions.answered.has(pick.key) &&
        !suggestions.answered.has(catalogKey(pick.title)) &&
        ownedEntry(pick.title, ownedIndex) === undefined
    const still = (picks: readonly DiscoverPick[]) => picks.filter(isNew)
    const stillRows = (rows: readonly DiscoverRow[]) =>
        rows.map(row => ({ ...row, picks: still(row.picks) })).filter(row => row.picks.length > 0)

    const all = $derived(mixPicks(rails, suggestions.list, genres, communityReads))
    const ranked = $derived(rankPicks(all, 0.6, spread))
    const mixed = $derived(layout === "mixer" ? rankPicks(all, view.taste / 100, spread) : [])
    const genreChoices = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const pick of all) for (const genre of pick.title.genres) counts.set(genre, (counts.get(genre) ?? 0) + 1)
        const most = [...counts]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([name]) => name)
        return [...new Set([...most, ...view.wanted])]
    })
    const mixerPicks = $derived(still(mixed).filter(pick => hasGenres(pick, view.wanted)))

    const top = $derived.by(() => {
        const trending = ranked.filter(pick => pick.trending)
        return [...trending, ...ranked.filter(pick => !pick.trending)].slice(0, TOP_POOL)
    })
    const topRows = $derived.by(() => {
        const used = new Set(top.map(pick => pick.key))
        return [...becauseRows(ranked, used, 3), ...moreRows(ranked, used, genres)]
    })
    const shelf = $derived.by(() => {
        const used = new Set<string>()
        const rows = becauseRows(ranked, used, 8)
        const rest = ranked.filter(pick => !used.has(pick.key))
        return { rows, rest: [...rest].sort((a, b) => b.trend - a.trend) }
    })
    const spotlight = $derived(still(ranked))
    const focused = $derived(focus ? still(ranked).filter(pick => pick.reasons.includes(focus)) : [])

    const byTitle = $derived(new Map(library.map(entry => [entry.title, entry])))
    function seedLabel(entry: LibraryManga | undefined): string {
        if (entry?.rating) return `You rated it ${entry.rating} of 5`
        if (entry && neverRead(entry)) return "In your library"
        const finished = entry && effectiveReadingStatus(entry, { autoPauseDays: 0, now: Date.now() }) === "completed"
        return finished ? "You finished" : "You read"
    }

    function choose(next: DiscoverLayout) {
        view.shown = PAGE
        void updateSetting({ discoverLayout: next })
    }
    function toggleGenre(name: string) {
        view.wanted = view.wanted.includes(name) ? view.wanted.filter(genre => genre !== name) : [...view.wanted, name]
        view.shown = PAGE
    }
    function showMore() {
        if (focus) view.focusShown += PAGE
        else view.shown += PAGE
    }
    // The buttons stay where they are while the next title moves in under them, so a double click must not answer that
    // one too.
    let answering = $state(false)
    async function answerBest(send: () => Promise<boolean>) {
        if (answering) return
        answering = true
        const done = await send()
        setTimeout(() => (answering = false), done ? DOUBLE_CLICK_MS : 0)
    }
    const mixName = $derived(
        view.taste < 35 ? "Mostly what everyone reads" : view.taste > 75 ? "Mostly my taste" : "A bit of both"
    )
</script>

{#snippet card(pick: DiscoverPick, where: string, rank: number | null = null, line = false)}
    <DiscoverCard
        title={pick.title}
        follows={pick.follows}
        rating={pick.rating}
        reason={where.startsWith("because:") ? null : pickReason(pick)}
        {rank}
        {line}
        opener={`${where}:${pick.key}`}
        {coverHue}
        {coverMode}
        {onopen} />
{/snippet}
{#snippet row(r: DiscoverRow)}
    <section class="pick-row" aria-label={r.heading}>
        <h2>{r.heading}</h2>
        {#if r.note}<p class="muted">{r.note}</p>{/if}
        <div class="pick-track">
            {#each r.picks as pick (pick.key)}{@render card(pick, r.id)}{/each}
        </div>
    </section>
{/snippet}
{#snippet grid(picks: DiscoverPick[], where: string, numbered: boolean)}
    <div class="pick-grid" class:pick-grid-ranked={numbered}>
        {#each picks.slice(0, focus ? view.focusShown : view.shown) as pick, i (pick.key)}{@render card(
                pick,
                where,
                numbered ? i + 1 : null
            )}{/each}
    </div>
    {#if picks.length > (focus ? view.focusShown : view.shown)}
        <button type="button" class="btn-sm btn-outline pick-more" onclick={showMore}>Show more</button>
    {/if}
{/snippet}

{#if focus}
    {#if focused.length === 0}
        <p class="muted">No similar picks for {focus} yet. Read a bit more of it, then hit Refresh.</p>
    {:else}
        {@render grid(focused, "focus", false)}
    {/if}
{:else}
    <div class="picks-head" data-picks-head>
        <div>
            <h2 class="picks-heading">{layout === "shelf" ? "Because you read" : "Picks for you"}</h2>
            <p class="muted">
                What readers are picking up on weeb.ltd and what fits your taste, without titles you know.
            </p>
        </div>
        <div class="disc-head-actions">
            <button
                type="button"
                class="btn-sm btn-outline sug-mix-btn"
                class:on={spread}
                aria-pressed={spread}
                title="Reorder picks to break up runs of the same genre"
                onclick={() => void updateSetting({ discoverDiversify: !spread })}>Mix it up</button>
            <button type="button" class="btn-sm btn-outline" disabled={refreshing} onclick={() => void onrefresh?.()}
                >{refreshing ? "Refreshing…" : "Refresh"}</button>
        </div>
    </div>
    <div class="layout-switch" role="group" aria-label="Discover layout">
        {#each DISCOVER_LAYOUTS as [id, name] (id)}
            <button type="button" aria-pressed={layout === id} onclick={() => choose(id)}>{name}</button>
        {/each}
    </div>

    <div class="pick-layout" data-layout={layout}>
        {#if spotlight.length === 0}
            <p class="muted">
                {suggestions.failed
                    ? "Couldn't look for new picks right now. Try Refresh again later."
                    : "No new picks right now. Refresh looks for more."}
            </p>
        {:else if layout === "picks"}
            {@const best = still(top).slice(0, TOP)}
            {#if best.length > 0}
                <section class="pick-row" aria-label="Your top picks">
                    <h2>Your top picks this week</h2>
                    <p class="muted">Trending on weeb.ltd, put in order by what you read.</p>
                    <div class="pick-track">
                        {#each best as pick, i (pick.key)}{@render card(pick, "top", i + 1)}{/each}
                    </div>
                </section>
            {/if}
            {#each stillRows(topRows) as r (r.id)}{@render row(r)}{/each}
        {:else if layout === "spotlight"}
            {@const best = spotlight[0]}
            {#if best}
                {@const reason = pickReason(best)}
                <div class="spotlight">
                    <section class="spot-best" aria-label="Best match for you">
                        {#if best.title.cover}<img
                                crossorigin={coverMode(best.title.cover)}
                                src={proxiedCoverUrl(best.title.cover)}
                                alt="" />{/if}
                        <div class="spot-text">
                            <p class="pick-reason">Best match for you</p>
                            <h2>{best.title.title}</h2>
                            <p>
                                {#if best.follows}<span>{best.follows}</span>{/if}
                                {#if best.rating}<span
                                        ><span class="pick-star" aria-hidden="true">★</span>
                                        {best.rating} on AniList</span
                                    >{/if}
                                {#if best.title.genres.length > 0}<span>{best.title.genres.slice(0, 3).join(", ")}</span
                                    >{/if}
                            </p>
                            {#if reason}<p>{reason}.</p>{/if}
                            <div class="spot-actions">
                                <button
                                    type="button"
                                    data-opener={`spot:${best.key}`}
                                    onclick={() => onopen(best.title, `spot:${best.key}`)}>Where to read</button>
                                <button
                                    type="button"
                                    class="btn-outline"
                                    aria-disabled={answering}
                                    onclick={() => void answerBest(() => suggestions.quickAdd(best.title, "planning"))}
                                    >Plan to read</button>
                                <button
                                    type="button"
                                    class="btn-outline"
                                    aria-disabled={answering}
                                    onclick={() => void answerBest(() => suggestions.quickAdd(best.title, "read"))}
                                    >Already read</button>
                                <button
                                    type="button"
                                    class="btn-outline"
                                    aria-disabled={answering}
                                    onclick={() => void answerBest(() => suggestions.hide(best.title))}
                                    >Not interested</button>
                            </div>
                        </div>
                    </section>
                    <section class="spot-next" aria-label="Next in line">
                        <h2>Next in line</h2>
                        {#each spotlight.slice(1, 6) as pick, i (pick.key)}{@render card(
                                pick,
                                "next",
                                i + 2,
                                true
                            )}{/each}
                    </section>
                </div>
                {#if spotlight.length > 6}
                    <h2>More for you</h2>
                    {@render grid(spotlight.slice(6), "more", false)}
                {/if}
            {/if}
        {:else if layout === "mixer"}
            <div class="mixer">
                <label>
                    <span class="mixer-ends"><span>Trending</span><strong>{mixName}</strong><span>My taste</span></span>
                    <input
                        type="range"
                        min="0"
                        max="100"
                        step="5"
                        aria-label="From trending to my taste"
                        aria-valuetext={mixName}
                        bind:value={view.taste} />
                </label>
                <div class="mixer-genres">
                    {#each genreChoices as name (name)}
                        <button
                            type="button"
                            aria-pressed={view.wanted.includes(name)}
                            onclick={() => toggleGenre(name)}>{name}</button>
                    {/each}
                </div>
            </div>
            {#if mixerPicks.length === 0}
                <p class="muted">
                    No picks have all of these genres.
                    <button type="button" class="link-btn" onclick={() => (view.wanted = [])}>Clear genres</button>
                </p>
            {:else}
                {@render grid(mixerPicks, "mixer", true)}
            {/if}
        {:else}
            {#each stillRows(shelf.rows) as r (r.id)}
                {@const seed = byTitle.get(r.because ?? "")}
                <section class="shelf-row" aria-label={r.heading}>
                    <div class="shelf-seed">
                        <p class="muted">{seedLabel(seed)}</p>
                        {#if seed?.coverUrl}<img
                                crossorigin={coverMode(seed.coverUrl)}
                                src={proxiedCoverUrl(seed.coverUrl)}
                                alt=""
                                loading="lazy" />{/if}
                        <h2>{r.because}</h2>
                    </div>
                    <div class="pick-track">
                        {#each r.picks as pick (pick.key)}{@render card(pick, r.id)}{/each}
                    </div>
                </section>
            {/each}
            {@const rest = still(shelf.rest)}
            {#if rest.length > 0}
                <h2>Trending, and new to you</h2>
                {@render grid(rest, "rest", true)}
            {/if}
        {/if}
    </div>
{/if}
