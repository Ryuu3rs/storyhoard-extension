<script lang="ts">
    import { untrack } from "svelte"
    import type { LibraryManga } from "../../src/ui/row-types"
    import { catalogKey, type CatalogTitle } from "../../src/features/discover/catalog-search"
    import type { coverCrossOrigin } from "../../src/features/library/cover-crossorigin"
    import { proxiedCoverUrl } from "../../src/features/library/cover-crossorigin"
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
    import DiscoverCard from "./DiscoverCard.svelte"

    let {
        rails,
        communityReads,
        library,
        ownedIndex,
        genreBreakdown,
        focus,
        coverHue,
        coverMode,
        onopen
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
    } = $props()

    const PAGE = 20
    const TOP = 10
    const TOP_POOL = 20

    // The reader's genres as they were when the page opened: marking a title as read changes them, and must not
    // move the other cards.
    const genres = untrack(() => genreBreakdown)
    const layout = $derived<DiscoverLayout>(settingsStore.value?.discoverLayout ?? "picks")
    const spread = $derived(settingsStore.value?.discoverDiversify ?? true)
    let taste = $state(60)
    let wanted = $state<string[]>([])
    let shown = $state(PAGE)

    const isNew = (pick: DiscoverPick) =>
        !suggestions.answered.has(catalogKey(pick.title)) && ownedEntry(pick.title, ownedIndex) === undefined
    const still = (picks: readonly DiscoverPick[]) => picks.filter(isNew)
    const stillRows = (rows: readonly DiscoverRow[]) =>
        rows.map(row => ({ ...row, picks: still(row.picks) })).filter(row => row.picks.length > 0)

    const all = $derived(mixPicks(rails, suggestions.list, genres, communityReads))
    const ranked = $derived(rankPicks(all, 0.6, spread))
    const mixed = $derived(layout === "mixer" ? rankPicks(all, taste / 100, spread) : [])
    const genreChoices = $derived.by(() => {
        const counts = new Map<string, number>()
        for (const pick of all) for (const genre of pick.title.genres) counts.set(genre, (counts.get(genre) ?? 0) + 1)
        return [...counts]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([name]) => name)
    })
    const mixerPicks = $derived(still(mixed).filter(pick => hasGenres(pick, wanted)))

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
        return entry?.status === "completed" ? "You finished" : "You read"
    }

    function choose(next: DiscoverLayout) {
        shown = PAGE
        void updateSetting({ discoverLayout: next })
    }
    function toggleGenre(name: string) {
        wanted = wanted.includes(name) ? wanted.filter(genre => genre !== name) : [...wanted, name]
        shown = PAGE
    }
    const mixName = $derived(
        taste < 35 ? "Mostly what everyone reads" : taste > 75 ? "Mostly my taste" : "A bit of both"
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
        {#each picks.slice(0, shown) as pick, i (pick.key)}{@render card(pick, where, numbered ? i + 1 : null)}{/each}
    </div>
    {#if picks.length > shown}
        <button type="button" class="btn-sm btn-outline pick-more" onclick={() => (shown += PAGE)}>Show more</button>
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
            <button
                type="button"
                class="btn-sm btn-outline"
                disabled={suggestions.loading}
                onclick={() => void suggestions.load(true)}>{suggestions.loading ? "Refreshing…" : "Refresh"}</button>
        </div>
    </div>
    <div class="layout-switch" role="group" aria-label="Discover layout">
        {#each DISCOVER_LAYOUTS as [id, name] (id)}
            <button type="button" aria-pressed={layout === id} onclick={() => choose(id)}>{name}</button>
        {/each}
    </div>

    <div class="pick-layout" data-layout={layout}>
        {#if layout === "picks"}
            <section class="pick-row" aria-label="Your top picks">
                <h2>Your top picks this week</h2>
                <p class="muted">Trending on weeb.ltd, put in order by what you read.</p>
                <div class="pick-track">
                    {#each still(top).slice(0, TOP) as pick, i (pick.key)}{@render card(pick, "top", i + 1)}{/each}
                </div>
            </section>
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
                                    onclick={() => void suggestions.quickAdd(best.title, "planning")}
                                    >Plan to read</button>
                                <button
                                    type="button"
                                    class="btn-outline"
                                    onclick={() => void suggestions.quickAdd(best.title, "read")}>Already read</button>
                                <button
                                    type="button"
                                    class="btn-outline"
                                    onclick={() => void suggestions.hide(best.title)}>Not interested</button>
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
                <h2>More for you</h2>
                {@render grid(spotlight.slice(6), "more", false)}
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
                        bind:value={taste} />
                </label>
                <div class="mixer-genres">
                    {#each genreChoices as name (name)}
                        <button type="button" aria-pressed={wanted.includes(name)} onclick={() => toggleGenre(name)}
                            >{name}</button>
                    {/each}
                </div>
            </div>
            {#if mixerPicks.length === 0}
                <p class="muted">
                    No picks have all of these genres.
                    <button type="button" class="link-btn" onclick={() => (wanted = [])}>Clear genres</button>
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
            <h2>Trending, and new to you</h2>
            {@render grid(still(shelf.rest), "rest", true)}
        {/if}
    </div>
{/if}
