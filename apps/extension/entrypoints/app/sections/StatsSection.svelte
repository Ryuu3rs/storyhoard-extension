<script module lang="ts">
    type Achievement = {
        id: string
        title: string
        description: string
        unlocked: boolean
        progress: number
        target: number
        category?: string
    }

    type Stats = {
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
        achievements: Achievement[]
    }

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

    type ActivityDay = { date: string; count: number }

    export type GenreEntry = { name: string; count: number; titles: string[] }

    export type StatsCommunityProfile = {
        enabled: boolean
        username: string
        userId: string
        communityRank: number | null
        recommendations: Array<{ title: string; sourceId: string }>
        communityStats: {
            leaderboard: Array<{ rank: number; username: string; chaptersWeek: number }>
            trendingManga: Array<{ title: string; sourceId: string; count: number }>
            totalUsers: number
        } | null
    }

    // Kept for the life of the page rather than the section, so reopening Stats shows what was already
    // loaded and asks again only for what a stale mark says has changed.
    let stats = $state<Stats>()
    let statsLoadedVersion = 0
    let readFailed = $state(false)
    let activity = $state<ActivityDay[]>([])
    let analyticsSummary = $state<AnalyticsSummary | null>(null)
    let analyticsLoaded = false
</script>

<script lang="ts">
    import { OFFLINE_DOWNLOADS_ENABLED } from "../../../src/core/config"
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import { plural } from "../../../src/features/data-sync/data-safety"
    import { sendRuntimeMessage } from "../../../src/runtime"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import ActivityHeatmap from "../ActivityHeatmap.svelte"

    let {
        statsVersion,
        genreBreakdown,
        communityProfile,
        communitySyncing,
        syncNow
    }: {
        statsVersion: number
        genreBreakdown: GenreEntry[]
        communityProfile: StatsCommunityProfile | null
        communitySyncing: boolean
        syncNow: () => Promise<void>
    } = $props()
    const sourceName = sources.name

    const settings = $derived(settingsStore.value)

    // stats:get and activity:get scan the progress and history tables, so it runs only while Stats is open. A load or refresh
    // in the page bumps statsVersion to mark the numbers stale, and they are fetched again while Stats shows.
    $effect(() => {
        if (statsVersion !== statsLoadedVersion) {
            void readNumbers()
        }
    })

    async function readNumbers() {
        statsLoadedVersion = statsVersion
        readFailed = false
        try {
            await Promise.all([
                sendRuntimeMessage<typeof stats>({ type: "stats:get" }).then(result => (stats = result)),
                sendRuntimeMessage<ActivityDay[]>({ type: "activity:get" }).then(d => (activity = d))
            ])
        } catch {
            // Read again when Stats is next opened.
            statsLoadedVersion = 0
            readFailed = true
        }
    }

    $effect(() => {
        if (!analyticsLoaded) {
            analyticsLoaded = true
            void sendRuntimeMessage<AnalyticsSummary>({ type: "analytics:summary" })
                .then(d => (analyticsSummary = d))
                .catch(() => {})
        }
    })

    const achievementsByCategory = $derived.by(() => {
        const groups = new Map<string, Achievement[]>()
        for (const a of stats?.achievements ?? []) {
            const key = a.category ?? "General"
            const arr = groups.get(key) ?? []
            arr.push(a)
            groups.set(key, arr)
        }
        return [...groups.entries()]
    })
</script>

{#if readFailed}
    <p role="alert">
        Your reading numbers could not all be read, so some of what is shown here is missing or old. Nothing is lost.
        <button type="button" class="link-btn" onclick={() => void readNumbers()}>Try again</button>
    </p>
{/if}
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
    {#if OFFLINE_DOWNLOADS_ENABLED}
        <div class="stat-box"><strong>{stats?.downloadedChapters ?? 0}</strong><span>Offline</span></div>
    {/if}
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
            <span class="muted">{today} / {settings.dailyGoal} chapters{today >= settings.dailyGoal ? " ✓" : ""}</span>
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
{#if !readFailed || activity.length > 0}<ActivityHeatmap data={activity} />{/if}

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
                                style="width:{a.target > 0 ? Math.min(100, (a.progress / a.target) * 100) : 0}%">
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
                        <div class="genre-bar-fill" style="width:{Math.round((g.count / max) * 100)}%"></div>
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
                    <span class="insights-count">{plural(a.count, "title", "titles")}</span>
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
                    <span class="insights-count">{plural(s.count, "title", "titles")}</span>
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
                <div class="insights-row" class:insights-row-highlight={entry.username === communityProfile.username}>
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
        Set a community username in <button class="link-btn" onclick={() => (nav.section = "Settings")}
            >Settings</button> to join the leaderboard.
    </p>
{/if}
