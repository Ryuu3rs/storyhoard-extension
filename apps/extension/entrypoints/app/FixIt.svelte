<script lang="ts">
    import { untrack } from "svelte"
    import { browser } from "wxt/browser"
    import { RuntimeRequestError, sendRuntimeMessage } from "../../src/runtime"
    import type { ProfileHealth } from "../../src/features/sources/profile-health"
    import {
        FIXIT_HIDDEN_KEY,
        brokenHealLine,
        fixBrokenKey,
        fixRowKey,
        fixShortKey,
        fixVisitKey,
        groupUpdateProblems,
        hasFixItWork,
        recheckNote,
        visitNote,
        retryTitleIds,
        listedWaiting,
        openGroups,
        plainDetail,
        waitingLine,
        siteProblemCount,
        siteTitleNames,
        SITE_TITLE_PREVIEW,
        type CheckRun,
        type FixTitle,
        type SiteTitles,
        type UpdateStatusLike
    } from "../../src/features/sources/fix-it-groups"
    import { isCheckDead } from "../../src/features/updates/update-schedule"
    import ShortListNote from "./ShortListNote.svelte"

    // What the last update check could not do, sorted by the action that fixes it. Each group has one
    // button that acts on the whole group, and every title opens its own details in place.
    type Status = UpdateStatusLike & {
        checkedAt: number
        updated: number
        skippedSources?: Record<string, number>
        trackingOnly?: Record<string, number>
        emptyLists?: Record<string, number>
        shortLists?: Record<string, number>
    }
    type Props = {
        status: Status
        // The last update check, running or ended.
        progress: CheckRun | null
        health?: Record<string, ProfileHealth>
        sourceName: (sourceId: string) => string
        siteSessions: Array<{ origin: string; enabled: boolean }>
        onSetSiteSession: (origin: string, enabled: boolean) => void
        onOpenTitle: (mangaId: string) => void
        // Opens the title's own page on its site, not its latest chapter.
        onOpenSeries: (mangaId: string) => void
        // The title's name in the library now; the status keeps the name it had when the check ran.
        titleOf: (mangaId: string) => string | undefined
        // False until the library's first list has answered: before that titleOf knows no title at all.
        libraryLoaded: boolean
        onStopChecking: (mangaId: string) => Promise<void>
        onRemove: (mangaId: string) => Promise<void>
    }
    let {
        status,
        progress,
        health = {},
        sourceName,
        siteSessions,
        onSetSiteSession,
        onOpenTitle,
        onOpenSeries,
        titleOf,
        libraryLoaded,
        onStopChecking,
        onRemove
    }: Props = $props()

    type SiteInfo = { sourceId: string; canTurnOn: boolean; origins: string[] }
    const LIST_PREVIEW = 5
    const FIND_BATCH = 25

    const allGroups = $derived(groupUpdateProblems(status, health))
    let siteInfo = $state<Map<string, SiteInfo>>(new Map())
    let allNames = $state<Array<{ mangaId: string; title: string }>>([])
    let allStubs = $state<Array<{ mangaId: string; title: string; sourceId: string }>>([])
    let listTries = $state<Map<string, string>>(new Map())

    // A row the user closed stays hidden while the same problem is reported for that title. A different
    // problem, or the same one after it went away, has no key here and shows again.
    const HIDDEN_KEY = FIXIT_HIDDEN_KEY
    let hidden = $state<Record<string, true>>({})
    let showHidden = $state(false)
    let collapsed = $state(false)
    let menuFor = $state<string | null>(null)
    const rowKey = fixRowKey
    const nameKey = (mangaId: string) => `${mangaId}|name`
    const stubKey = (mangaId: string) => `${mangaId}|stub`
    const visitKey = fixVisitKey
    const shortKey = fixShortKey
    const brokenKey = fixBrokenKey
    const shownRow = (key: string) => showHidden || !hidden[key]

    // A row hidden before the stored list has been read is kept in memory and saved together with that list.
    let hiddenLoaded = false
    let hiddenBeforeLoad = false
    $effect(() => {
        void browser.storage.local
            .get(HIDDEN_KEY)
            .then(stored => (stored[HIDDEN_KEY] as Record<string, true> | undefined) ?? {})
            .catch(() => ({}))
            .then(saved => {
                hiddenLoaded = true
                if (hiddenBeforeLoad) saveHidden({ ...saved, ...hidden })
                else hidden = saved
            })
    })

    // Also the titles a site's own row names: they are listed by themselves once the reader closed that row.
    const retryRows = $derived([...allGroups.retry, ...(allGroups.inRows ?? []).flatMap(row => row.refused)])
    const currentKeys = $derived(
        new Set([
            ...allGroups.sites.flatMap(site => site.titles.map(rowKey)),
            ...allGroups.visit.map(row => visitKey(row.origin)),
            ...[...allGroups.lost, ...retryRows, ...allGroups.tooLong, ...allGroups.other].map(rowKey),
            ...allGroups.short.map(row => shortKey(row.sourceId)),
            ...allGroups.broken.map(row => brokenKey(row.sourceId)),
            ...allNames.map(name => nameKey(name.mangaId)),
            ...allStubs.map(stub => stubKey(stub.mangaId))
        ])
    )
    const hiddenCount = $derived(Object.keys(hidden).filter(key => currentKeys.has(key)).length)

    // The name rows are only known once the overview has answered; until then a hidden name row can't be told
    // apart from one whose problem is gone, so it is kept.
    let namesLoaded = false
    const stillReported = (key: string) =>
        currentKeys.has(key) || (!namesLoaded && (key.endsWith("|name") || key.endsWith("|stub")))

    function saveHidden(next: Record<string, true>) {
        if (!hiddenLoaded) {
            hiddenBeforeLoad = true
            hidden = next
            return
        }
        // Keys for problems that are gone are dropped, so a problem that comes back later shows again.
        const kept = Object.fromEntries(
            Object.keys(next)
                .filter(stillReported)
                .map(key => [key, true] as const)
        ) as Record<string, true>
        hidden = kept
        void browser.storage.local.set({ [HIDDEN_KEY]: kept }).catch(() => undefined)
    }
    function hide(keys: string[]) {
        menuFor = null
        saveHidden({ ...hidden, ...Object.fromEntries(keys.map(key => [key, true as const])) })
    }
    function unhide(key: string) {
        const { [key]: _gone, ...rest } = hidden
        saveHidden(rest)
    }
    function unhideAll() {
        showHidden = false
        saveHidden({})
    }

    const stubIds = $derived(new Set(allStubs.map(stub => stub.mangaId)))
    const open = $derived(openGroups(allGroups, showHidden ? {} : hidden))
    const groups = $derived({
        sites: allGroups.sites
            .map(site => ({
                ...site,
                titles: site.titles.filter(title => shownRow(rowKey(title)) && !stubIds.has(title.mangaId))
            }))
            .filter(site => site.titles.length > 0),
        visit: allGroups.visit.filter(row => shownRow(visitKey(row.origin))),
        lost: allGroups.lost.filter(title => shownRow(rowKey(title)) && !stubIds.has(title.mangaId)),
        retry: open.retry.filter(title => shownRow(rowKey(title))),
        waiting: open.waiting,
        tooLong: allGroups.tooLong.filter(title => shownRow(rowKey(title))),
        short: open.short,
        broken: open.broken,
        other: allGroups.other.filter(title => shownRow(rowKey(title)))
    })
    const names = $derived(allNames.filter(name => shownRow(nameKey(name.mangaId))))
    const stubs = $derived(
        allStubs
            .filter(stub => shownRow(stubKey(stub.mangaId)))
            .map(stub => ({ ...stub, detail: "Pick the series it belongs to" }))
    )

    function displayName(title: { mangaId: string; title: string }): string {
        return (titleOf(title.mangaId) ?? title.title ?? "").trim()
    }
    let busy = $state<Record<string, string>>({})
    let outcomes = $state<Record<string, "relinked" | "pick">>({})
    let notes = $state<Record<string, string>>({})
    let expanded = $state<Record<string, boolean>>({})
    let findProgress = $state<{ done: number; total: number } | null>(null)
    let stopFinding = false

    $effect(() => {
        const sourceIds = allGroups.sites.map(site => site.sourceId)
        void sendRuntimeMessage<{
            sites: SiteInfo[]
            names: Array<{ mangaId: string; title: string }>
            stubs?: Array<{ mangaId: string; title: string; sourceId: string }>
            listTries?: Array<{ sourceId: string; message: string }>
        }>({
            type: "fixit:overview",
            sourceIds
        })
            .then(result => {
                siteInfo = new Map(result.sites.map(site => [site.sourceId, site]))
                allNames = result.names
                allStubs = result.stubs ?? []
                listTries = new Map((result.listTries ?? []).map(row => [row.sourceId, row.message]))
                namesLoaded = true
            })
            .catch(() => undefined)
    })

    const turnOnIds = $derived(groups.sites.filter(site => siteInfo.get(site.sourceId)?.canTurnOn).map(s => s.sourceId))
    const goneSiteTitles = $derived(
        groups.sites.filter(site => !siteInfo.get(site.sourceId)?.canTurnOn).flatMap(site => site.titles)
    )
    const sitesTitleCount = $derived(groups.sites.reduce((sum, site) => sum + site.titles.length, 0))
    const notices = $derived([
        ...Object.entries(status.skippedSources ?? {}).map(
            ([id, n]) => `${sourceName(id)}: ${n} title${n === 1 ? "" : "s"} skipped, the site blocks automated checks.`
        ),
        ...Object.entries(status.emptyLists ?? {})
            .filter(([id]) => !allGroups.broken.some(row => row.sourceId === id))
            .map(
                ([id, n]) => `${sourceName(id)}: the chapter list of ${plural(n, "title")} was empty at its last check.`
            ),
        ...Object.entries(status.trackingOnly ?? {}).map(
            ([id, n]) =>
                `${sourceName(id)}: ${plural(n, "title")} ${n === 1 ? "updates" : "update"} when you open the site.` +
                (listTries.has(id) ? ` Last try to read its chapter list: ${listTries.get(id)}` : "")
        )
    ])
    const nothingToFix = $derived(!hasFixItWork(groups) && names.length === 0 && stubs.length === 0)
    const retryCount = $derived(groups.retry.length + listedWaiting(groups))
    const problemCount = $derived(
        sitesTitleCount +
            groups.visit.reduce((n, row) => n + row.count, 0) +
            groups.lost.length +
            retryCount +
            groups.tooLong.length +
            groups.short.reduce((n, row) => n + row.count, 0) +
            groups.broken.reduce((n, row) => n + siteProblemCount(row), 0) +
            groups.other.length +
            names.length +
            stubs.length
    )

    function plural(n: number, word: string): string {
        return `${n} ${word}${n === 1 ? "" : "s"}`
    }
    const titleKey = (list: string, mangaId: string) => `${list}:${mangaId}`
    function setBusy(key: string, text: string) {
        busy = { ...busy, [key]: text }
    }
    // What a check came to is said only while its problem is there, so not when the same problem comes back later.
    const reportedKeys = $derived(
        new Set([
            ...currentKeys,
            ...allGroups.sites.map(site => site.sourceId),
            ...allGroups.visit.map(row => row.origin),
            ...(open.retry.length + open.waiting.length > 0 ? ["retry"] : []),
            ...retryRows.map(title => titleKey("retry", title.mangaId)),
            ...(allGroups.tooLong.length > 0 ? ["tooLong"] : []),
            ...["sites", "lost", "names"]
        ])
    )
    $effect(() => {
        const kept = Object.entries(notes).filter(([key]) => reportedKeys.has(key))
        if (kept.length < Object.keys(notes).length) notes = Object.fromEntries(kept)
    })
    // Buttons waiting for the check they started, each with the start time of the last check stored before the click:
    // theirs is any other one.
    type NoteOf = (run: CheckRun | undefined) => string
    type Recheck = { keys: string[]; before: number | undefined; noteOf: NoteOf }
    let rechecks = $state<Recheck[]>([])
    const PROBE_MS = 30_000

    const storedRun = async () =>
        (await browser.storage.local.get("updateProgress"))["updateProgress"] as CheckRun | undefined

    function release(keys: string[], note: string) {
        for (const key of keys) {
            setBusy(key, "")
            notes = { ...notes, [key]: note }
        }
    }
    function endRechecks(run: CheckRun | undefined, isOver: (recheck: Recheck) => boolean) {
        const over = rechecks.filter(isOver)
        if (over.length === 0) return
        rechecks = rechecks.filter(recheck => !over.includes(recheck))
        for (const { keys, before, noteOf } of over) release(keys, noteOf(run?.startedAt === before ? undefined : run))
    }
    $effect(() => {
        const run = progress
        if (!run || run.running || rechecks.length === 0) return
        untrack(() => endRechecks(run, ({ before }) => run.startedAt !== before))
    })
    // A background that was stopped mid-check writes nothing more. Any message starts it again, and a fresh start
    // marks the check it was in as ended.
    $effect(() => {
        if (rechecks.length === 0) return
        const timer = setInterval(async () => {
            const asked = [...rechecks]
            const reached = await sendRuntimeMessage({ type: "health:ping" }).then(
                () => true,
                error => error instanceof RuntimeRequestError
            )
            const run = await storedRun().catch(() => undefined)
            if (!reached || !run?.running || isCheckDead(run, Date.now()))
                endRechecks(run, recheck => asked.includes(recheck))
        }, PROBE_MS)
        return () => clearInterval(timer)
    })

    // One message for every site, because the background runs one check at a time and refuses a second.
    async function recheck(
        what: { sourceIds: string[] } | { mangaIds: string[] },
        keys: string[],
        noteOf: NoteOf = recheckNote
    ) {
        for (const key of keys) {
            setBusy(key, "Re-checking…")
            notes = { ...notes, [key]: "" }
        }
        const before = (await storedRun().catch(() => undefined))?.startedAt
        const ack = await sendRuntimeMessage<{ started: boolean; alreadyRunning?: boolean }>({
            type: "updates:check",
            ...what
        }).catch(() => undefined)
        if (ack?.started) rechecks = [...rechecks, { keys, before, noteOf }]
        else if (ack?.alreadyRunning) release(keys, "Another update check is running. Try again when it finishes.")
        else release(keys, "StoryHoard did not answer. Try again.")
    }

    // One browser prompt for every site asked for; the request is the first await so the click still
    // counts as the user's gesture in Firefox.
    async function turnOn(sourceIds: string[]) {
        const origins = [...new Set(sourceIds.flatMap(id => siteInfo.get(id)?.origins ?? []))]
        if (origins.length === 0) return
        const granted = await browser.permissions.request({ origins }).catch(() => false)
        if (!granted) {
            notes = { ...notes, sites: "Access wasn't given, so nothing changed." }
            return
        }
        notes = { ...notes, sites: "" }
        const enabled: string[] = []
        for (const sourceId of sourceIds) {
            setBusy(sourceId, "Turning on…")
            const result = await sendRuntimeMessage<{ enabled: boolean }>({
                type: "fixit:enable-site",
                sourceId
            }).catch(() => ({ enabled: false }))
            if (result.enabled) enabled.push(sourceId)
            else release([sourceId], "Couldn't turn it on. Try again.")
        }
        if (enabled.length > 0) await recheck({ sourceIds: enabled }, enabled)
    }

    async function findAgain(titles: FixTitle[], key: string) {
        const pending = titles.filter(title => !outcomes[title.mangaId])
        if (pending.length === 0) return
        stopFinding = false
        findProgress = { done: 0, total: pending.length }
        setBusy(key, "Finding…")
        let relinked = 0
        let pick = 0
        let cutOff = ""
        for (let i = 0; i < pending.length && !stopFinding; i += FIND_BATCH) {
            const batch = pending.slice(i, i + FIND_BATCH)
            const result = await sendRuntimeMessage<{ results: Array<{ mangaId: string; outcome: string }> }>({
                type: "fixit:find",
                mangaIds: batch.map(title => title.mangaId)
            }).catch(() => undefined)
            if (!result) {
                cutOff = "StoryHoard did not answer before every title was looked for. Try again."
                break
            }
            const next = { ...outcomes }
            for (const row of result.results) {
                if (row.outcome === "relinked") {
                    next[row.mangaId] = "relinked"
                    relinked += 1
                } else if (row.outcome === "pick") {
                    next[row.mangaId] = "pick"
                    pick += 1
                }
            }
            outcomes = next
            findProgress = { done: Math.min(i + batch.length, pending.length), total: pending.length }
        }
        if (stopFinding && findProgress.done < findProgress.total) cutOff = "Stopped before every title was looked for."
        findProgress = null
        setBusy(key, "")
        notes = {
            ...notes,
            [key]: [
                relinked > 0 ? `${plural(relinked, "title")} relinked automatically.` : "",
                relinked === 0 && (!cutOff || pick > 0) ? "No sure matches found." : "",
                pick > 0 ? `Pick a site for ${pick === 1 ? "it" : `the other ${pick}`} below.` : "",
                cutOff
            ]
                .filter(Boolean)
                .join(" ")
        }
    }

    function openAndRecheck(row: { origin: string; sourceId: string; openUrl: string }) {
        // Waits for the site's page to settle (a browser check reloads it once), then re-checks that
        // site's titles by itself. Closing the tab re-checks straight away.
        void browser.tabs.create({ url: row.openUrl }).then(tab => {
            if (tab.id === undefined) return
            const tabId = tab.id
            setBusy(row.origin, "Waiting for the site…")
            let settle: ReturnType<typeof setTimeout> | undefined
            const finish = () => {
                clearTimeout(settle)
                clearTimeout(giveUp)
                browser.tabs.onUpdated.removeListener(onUpdated)
                browser.tabs.onRemoved.removeListener(onRemoved)
                const ticked = () => siteSessions.find(site => site.origin === row.origin)?.enabled
                const sent = ticked()
                void recheck({ sourceIds: [row.sourceId] }, [row.origin], run => visitNote(run, sent, ticked()))
            }
            const onUpdated = (id: number, info: { status?: string }) => {
                if (id !== tabId || !info.status) return
                clearTimeout(settle)
                if (info.status === "complete") settle = setTimeout(finish, 6000)
            }
            const onRemoved = (id: number) => {
                if (id === tabId) finish()
            }
            const giveUp = setTimeout(finish, 180_000)
            browser.tabs.onUpdated.addListener(onUpdated)
            browser.tabs.onRemoved.addListener(onRemoved)
        })
    }

    function retryNow() {
        const mangaIds = retryTitleIds(status, allGroups)
        if (mangaIds.length > 0) void recheck({ mangaIds }, ["retry"])
    }

    async function fixNames() {
        setBusy("names", "Fixing names…")
        let remaining = names.length
        let allTried = false
        let after: string | undefined
        for (let round = 0; round < 10; round++) {
            const result = await sendRuntimeMessage<{ tried: number; remaining: number; next?: string }>({
                type: "fixit:names",
                ...(after !== undefined ? { after } : {})
            }).catch(() => undefined)
            if (!result) break
            remaining = result.remaining
            allTried = result.tried === 0 || result.next === undefined
            if (allTried) break
            after = result.next
        }
        setBusy("names", "")
        notes = {
            ...notes,
            names:
                remaining === 0
                    ? "All names fixed."
                    : `${plural(remaining, "title")} still ${remaining === 1 ? "has" : "have"} no name` +
                      (allTried ? " the site would give." : ", and not all of them were tried. Try again.")
        }
        const refreshed = await sendRuntimeMessage<{ names: Array<{ mangaId: string; title: string }> }>({
            type: "fixit:overview",
            sourceIds: []
        }).catch(() => undefined)
        if (refreshed) allNames = refreshed.names
    }

    let rowErrors = $state<Record<string, string>>({})
    const setRowError = (menuKey: string, text: string) => (rowErrors = { ...rowErrors, [menuKey]: text })
    // The row goes at once; if the change fails it comes back with the reason.
    async function stopChecking(mangaId: string, hideKey: string, menuKey: string) {
        const wasHidden = !!hidden[hideKey]
        hide([hideKey])
        setRowError(menuKey, "")
        try {
            await onStopChecking(mangaId)
        } catch {
            if (!wasHidden) unhide(hideKey)
            setRowError(menuKey, "Couldn't stop checking this title. Try again.")
        }
    }
    async function remove(mangaId: string, menuKey: string) {
        menuFor = null
        setRowError(menuKey, "")
        try {
            await onRemove(mangaId)
        } catch {
            setRowError(menuKey, "Couldn't remove this title. Try again.")
        }
    }

    function scrollTo(id: string) {
        document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
</script>

{#snippet siteTitleLine(row: SiteTitles, key: string)}
    {@const about = siteTitleNames(row, titleOf, libraryLoaded, expanded[key] ? Infinity : undefined)}
    {#if about.names.length > 0}
        <p class="muted fixit-note" data-fixit-site-titles>
            {about.names.length + about.more === 1 ? "Title:" : "Titles:"}
            {#each about.names as title, i (title.mangaId)}{i > 0 ? ", " : ""}<button
                    type="button"
                    class="link-btn"
                    onclick={() => onOpenTitle(title.mangaId)}>{title.name}</button
                >{/each}{about.more > 0 ? " and " : ""}{#if about.canShowAll}<button
                    type="button"
                    class="link-btn"
                    onclick={() => (expanded = { ...expanded, [key]: true })}>{about.more} more</button
                >{:else if about.more > 0}{about.more} more{/if}
        </p>
    {:else if about.allRemoved}
        <p class="muted fixit-note" data-fixit-site-titles>Its titles are no longer in your library.</p>
    {/if}
{/snippet}

{#snippet titleRows(titles: FixTitle[], key: string)}
    {@const shown = expanded[key] ? titles : titles.slice(0, LIST_PREVIEW)}
    {#each shown as title (title.mangaId)}
        {@const name = displayName(title)}
        {@const hideKey =
            key === "names" ? nameKey(title.mangaId) : key === "stubs" ? stubKey(title.mangaId) : rowKey(title)}
        {@const menuKey = titleKey(key, title.mangaId)}
        <div class="fixit-row" class:fixit-row-hidden={!!hidden[hideKey]}>
            <button type="button" class="fixit-title" onclick={() => onOpenTitle(title.mangaId)}>
                {name || "Untitled"}
            </button>
            {#if !name}<span class="fixit-tag">no name yet</span>{/if}
            {#if outcomes[title.mangaId] === "relinked"}
                <span class="fixit-ok">Relinked ✓</span>
            {:else if outcomes[title.mangaId] === "pick"}
                <button type="button" class="btn-sm btn-outline" onclick={() => onOpenTitle(title.mangaId)}>
                    Pick a site
                </button>
            {:else}
                <span class="muted"
                    >{title.sourceId ? `${sourceName(title.sourceId)} · ` : ""}{plainDetail(title.detail)}</span>
            {/if}
            <span class="fixit-row-actions">
                {#if key === "retry"}
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        aria-label="Retry {name || 'this title'}"
                        disabled={!!busy[menuKey] || !!busy["retry"]}
                        onclick={() => void recheck({ mangaIds: [title.mangaId] }, [menuKey])}>
                        {busy[menuKey] || "Retry"}
                    </button>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        aria-label="Open the page of {name || 'this title'} on its site"
                        onclick={() => onOpenSeries(title.mangaId)}>Open</button>
                {/if}
                <button
                    type="button"
                    class="fixit-icon"
                    aria-label="More options for {name || 'this title'}"
                    aria-expanded={menuFor === menuKey}
                    onclick={() => (menuFor = menuFor === menuKey ? null : menuKey)}>⋯</button>
                {#if hidden[hideKey]}
                    <button
                        type="button"
                        class="fixit-icon"
                        aria-label="Show this problem again"
                        onclick={() => unhide(hideKey)}>↺</button>
                {:else}
                    <button
                        type="button"
                        class="fixit-icon"
                        aria-label="Hide this problem"
                        onclick={() => hide([hideKey])}>×</button>
                {/if}
                {#if menuFor === menuKey}
                    <span class="fixit-menu" role="menu">
                        <button type="button" role="menuitem" onclick={() => hide([hideKey])}>Hide this problem</button>
                        <button
                            type="button"
                            role="menuitem"
                            onclick={() => {
                                menuFor = null
                                onOpenTitle(title.mangaId)
                            }}>Use another source</button>
                        <button
                            type="button"
                            role="menuitem"
                            onclick={() => void stopChecking(title.mangaId, hideKey, menuKey)}
                            >Stop checking this title</button>
                        <button
                            type="button"
                            role="menuitem"
                            class="fixit-danger"
                            onclick={() => void remove(title.mangaId, menuKey)}>Remove from library</button>
                    </span>
                {/if}
            </span>
        </div>
        {#if rowErrors[menuKey]}<p class="fixit-note" role="alert">{rowErrors[menuKey]}</p>{/if}
        {#if notes[menuKey]}<p class="muted fixit-note" role="status">{notes[menuKey]}</p>{/if}
    {/each}
    {#if titles.length > LIST_PREVIEW}
        <button
            type="button"
            class="link-btn fixit-more"
            onclick={() => (expanded = { ...expanded, [key]: !expanded[key] })}>
            {expanded[key] ? "Show fewer" : `Show all ${titles.length}`}
        </button>
    {/if}
{/snippet}

<div class="fixit" data-fixit>
    <div class="fixit-head">
        <div>
            <h2 class="activity-section-head fixit-heading">
                {nothingToFix ? "Last check" : `${plural(problemCount, "title")} couldn't update`}
            </h2>
        </div>
        {#if !nothingToFix}
            <div class="fixit-head-actions">
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    aria-expanded={!collapsed}
                    onclick={() => (collapsed = !collapsed)}>{collapsed ? "Show" : "Hide list"}</button>
            </div>
        {/if}
    </div>

    {#if !collapsed}
        {#if nothingToFix}
            <p class="muted">Nothing needs fixing.{notices.length === 0 ? " Every title checked fine." : ""}</p>
        {:else}
            <div class="fixit-chips">
                {#if groups.sites.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-sites")}><b>{sitesTitleCount}</b> not connected</button
                    >{/if}
                {#if groups.visit.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-visit")}
                        ><b>{groups.visit.reduce((n, v) => n + v.count, 0)}</b> open the site once</button
                    >{/if}
                {#if groups.lost.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-lost")}><b>{groups.lost.length}</b> lost their page</button
                    >{/if}
                {#if retryCount > 0}<button type="button" class="fixit-chip" onclick={() => scrollTo("fixit-retry")}
                        ><b>{retryCount}</b> will retry</button
                    >{/if}
                {#if groups.tooLong.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-too-long")}><b>{groups.tooLong.length}</b> list too long</button
                    >{/if}
                {#if groups.short.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-short")}
                        ><b>{groups.short.reduce((n, row) => n + row.count, 0)}</b> list stops short</button
                    >{/if}
                {#if groups.broken.length > 0}<button
                        type="button"
                        class="fixit-chip"
                        onclick={() => scrollTo("fixit-broken")}
                        ><b>{groups.broken.length}</b> stopped listing chapters</button
                    >{/if}
                {#if names.length > 0}<button type="button" class="fixit-chip" onclick={() => scrollTo("fixit-names")}
                        ><b>{names.length}</b> missing {names.length === 1 ? "name" : "names"}</button
                    >{/if}
                {#if stubs.length > 0}<button type="button" class="fixit-chip" onclick={() => scrollTo("fixit-stubs")}
                        ><b>{stubs.length}</b> saved under the site</button
                    >{/if}
            </div>
        {/if}

        {#if groups.sites.length > 0}
            <section class="fixit-card" id="fixit-sites">
                <div class="fixit-card-head">
                    <h4>
                        Reconnect your sites <span class="muted"
                            >· {plural(sitesTitleCount, "title")} on {plural(groups.sites.length, "site")}</span>
                    </h4>
                    {#if turnOnIds.length > 1}
                        <button type="button" class="btn-sm" onclick={() => void turnOn(turnOnIds)}>
                            {turnOnIds.length === 2 ? "Turn on both sites" : `Turn on all ${turnOnIds.length} sites`}
                        </button>
                    {/if}
                </div>
                <p class="muted fixit-help">
                    One browser prompt. Every title on a site reconnects as soon as you allow it. If the app can't reach
                    a site any more, look for its titles on the sites StoryHoard can search instead.
                </p>
                {#each groups.sites as site (site.sourceId)}
                    {@const info = siteInfo.get(site.sourceId)}
                    <div class="fixit-site">
                        <span class="fixit-site-name">{sourceName(site.sourceId)}</span>
                        <span class="muted">{plural(site.titles.length, "title")}</span>
                        {#if busy[site.sourceId]}
                            <span class="muted">{busy[site.sourceId]}</span>
                        {:else if info?.canTurnOn}
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                onclick={() => void turnOn([site.sourceId])}>
                                Turn on
                            </button>
                        {:else}
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                onclick={() => void findAgain(site.titles, site.sourceId)}>
                                Find on another site
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="fixit-icon"
                            aria-label="Hide this site's titles here"
                            onclick={() => hide(site.titles.map(rowKey))}>×</button>
                    </div>
                    {#if notes[site.sourceId]}<p class="muted fixit-note">{notes[site.sourceId]}</p>{/if}
                {/each}
                {#if notes["sites"]}<p class="muted fixit-note">{notes["sites"]}</p>{/if}
                {#if goneSiteTitles.length > 0}
                    <details class="fixit-details">
                        <summary>Titles on sites that can't be turned back on ({goneSiteTitles.length})</summary>
                        {@render titleRows(goneSiteTitles, "gone")}
                    </details>
                {/if}
            </section>
        {/if}

        {#if groups.visit.length > 0}
            <section class="fixit-card site-gate" id="fixit-visit" data-site-gate>
                <div class="fixit-card-head">
                    <h4>
                        Open the site first <span class="muted"
                            >· {plural(
                                groups.visit.reduce((n, v) => n + v.count, 0),
                                "title"
                            )} on {plural(groups.visit.length, "site")}</span>
                    </h4>
                </div>
                <p class="muted fixit-help">
                    The site wants a quick browser check. This opens it in a tab, then re-checks its titles by itself
                    once the page has loaded.
                </p>
                {#each groups.visit as row (row.origin + row.sourceId)}
                    {@const session = siteSessions.find(site => site.origin === row.origin)}
                    <div class="fixit-site site-gate-row">
                        <span class="fixit-site-name"
                            >{sourceName(row.sourceId)}
                            <span class="muted">· {row.sampleTitle}{row.count > 1 ? `, +${row.count - 1}` : ""}</span
                            ></span>
                        {#if session}
                            <label
                                class="fixit-session site-gate-session"
                                title="Sends your cookies for this site with its update checks and nowhere else. Off by default.">
                                <input
                                    type="checkbox"
                                    checked={session.enabled}
                                    onchange={event => onSetSiteSession(row.origin, event.currentTarget.checked)} />
                                Use my browser session
                            </label>
                        {/if}
                        {#if busy[row.origin]}
                            <span class="muted">{busy[row.origin]}</span>
                        {:else}
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                data-site-gate-open
                                onclick={() => openAndRecheck(row)}>
                                Open and re-check
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="fixit-icon"
                            aria-label="Hide this site here"
                            onclick={() => hide([visitKey(row.origin)])}>×</button>
                    </div>
                    {#if notes[row.origin]}<p class="muted fixit-note">{notes[row.origin]}</p>{/if}
                {/each}
            </section>
        {/if}

        {#if groups.lost.length > 0}
            <section class="fixit-card" id="fixit-lost">
                <div class="fixit-card-head">
                    <h4>Lost their page <span class="muted">· {plural(groups.lost.length, "title")}</span></h4>
                    {#if findProgress && busy["lost"]}
                        <button type="button" class="btn-sm btn-outline" onclick={() => (stopFinding = true)}>
                            Stop ({findProgress.done} of {findProgress.total})
                        </button>
                    {:else}
                        <button type="button" class="btn-sm" onclick={() => void findAgain(groups.lost, "lost")}>
                            Find them again
                        </button>
                    {/if}
                </div>
                <p class="muted fixit-help">
                    The site moved the page or the link is missing. This looks on the sites StoryHoard can search and
                    relinks the sure matches; you pick the rest.
                </p>
                {#if notes["lost"]}<p class="fixit-note fixit-ok">{notes["lost"]}</p>{/if}
                {@render titleRows(groups.lost, "lost")}
            </section>
        {/if}

        {#if retryCount > 0}
            <section class="fixit-card" id="fixit-retry">
                <div class="fixit-card-head">
                    <h4>Will retry on their own <span class="muted">· {plural(retryCount, "title")}</span></h4>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={!!busy["retry"]}
                        onclick={() => void retryNow()}>
                        {busy["retry"] || "Retry now"}
                    </button>
                </div>
                {#if groups.retry.length > 0}
                    <p class="muted fixit-help">
                        The site was busy or offline for a moment. The next scheduled check tries again.
                    </p>
                {/if}
                {#each groups.waiting as row (row.sourceId)}
                    <p class="muted fixit-help" data-fixit-waiting>
                        <b>{sourceName(row.sourceId)}</b> · {plural(row.mangaIds.length, "title")}.
                        {waitingLine(row.until, Date.now())}
                    </p>
                {/each}
                {#if notes["retry"]}<p class="muted fixit-note">{notes["retry"]}</p>{/if}
                {@render titleRows(groups.retry, "retry")}
            </section>
        {/if}

        {#if groups.tooLong.length > 0}
            <section class="fixit-card" id="fixit-too-long" data-fixit-too-long>
                <div class="fixit-card-head">
                    <h4>
                        Chapter list too long to read <span class="muted"
                            >· {plural(groups.tooLong.length, "title")}</span>
                    </h4>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={!!busy["tooLong"]}
                        onclick={() =>
                            void recheck(
                                {
                                    sourceIds: [...new Set(groups.tooLong.map(title => title.sourceId))].filter(Boolean)
                                },
                                ["tooLong"]
                            )}>
                        {busy["tooLong"] || "Check again"}
                    </button>
                </div>
                <p class="muted fixit-help">
                    The site's chapter list ran past what one check reads, so these titles got nothing new. This does
                    not clear by waiting. Check again now; if a title still fails, open it and use another source.
                </p>
                {#if notes["tooLong"]}<p class="muted fixit-note">{notes["tooLong"]}</p>{/if}
                {@render titleRows(groups.tooLong, "tooLong")}
            </section>
        {/if}

        {#if groups.short.length > 0}
            <section class="fixit-card" id="fixit-short" data-fixit-short>
                <div class="fixit-card-head">
                    <h4>
                        Chapter list stops short <span class="muted"
                            >· {plural(
                                groups.short.reduce((n, row) => n + row.count, 0),
                                "title"
                            )} on {plural(groups.short.length, "site")}</span>
                    </h4>
                </div>
                <p class="muted fixit-help">
                    The site's list ends below a chapter these titles already have, so newer chapters can't be seen from
                    it. Re-reading the list fixes a page that was only half loaded. If it still stops short, opening a
                    title's page on the site lets the panel read the rest.
                </p>
                {#each groups.short as row (row.sourceId)}
                    {@const key = shortKey(row.sourceId)}
                    <div class="fixit-site">
                        <span class="fixit-site-name">{sourceName(row.sourceId)}</span>
                        {#if row.count > 0}<span class="muted">{plural(row.count, "title")}</span>{/if}
                        {#if busy[key]}
                            <span class="muted">{busy[key]}</span>
                        {:else}
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                data-fixit-reread
                                onclick={() => void recheck({ sourceIds: [row.sourceId] }, [key])}>
                                Re-read this site's list
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="fixit-icon"
                            aria-label="Hide this site here"
                            onclick={() => hide([key])}>×</button>
                    </div>
                    {@render siteTitleLine(row, key)}
                    {#each row.mangaIds.slice(0, expanded[key] ? undefined : SITE_TITLE_PREVIEW) as mangaId (mangaId)}
                        <ShortListNote {status} {mangaId} name={titleOf(mangaId)?.trim() || "Untitled"} />
                    {/each}
                    {#if row.until !== undefined}<p class="muted fixit-note" data-fixit-unread>
                            {waitingLine(row.until, Date.now(), true)}
                        </p>{/if}
                    {#if notes[key]}<p class="muted fixit-note">{notes[key]}</p>{/if}
                {/each}
            </section>
        {/if}

        {#if groups.broken.length > 0}
            <section class="fixit-card" id="fixit-broken" data-fixit-broken>
                <div class="fixit-card-head">
                    <h4>
                        Stopped listing chapters <span class="muted">· {plural(groups.broken.length, "site")}</span>
                    </h4>
                </div>
                <p class="muted fixit-help">
                    Open any chapter on this site and StoryHoard will try to read its list again.
                </p>
                {#each groups.broken as row (row.sourceId)}
                    {@const key = brokenKey(row.sourceId)}
                    {@const tried = brokenHealLine(row, Date.now())}
                    <div class="fixit-site" data-fixit-broken-site>
                        <span class="fixit-site-name">{sourceName(row.sourceId)}</span>
                        {#if row.count > 0}<span class="muted">{plural(row.count, "title")}</span>{/if}
                        {#if busy[key]}
                            <span class="muted">{busy[key]}</span>
                        {:else}
                            <button
                                type="button"
                                class="btn-sm btn-outline"
                                data-fixit-reread
                                onclick={() => void recheck({ sourceIds: [row.sourceId] }, [key])}>
                                Re-read this site's list
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="fixit-icon"
                            aria-label="Hide this site here"
                            onclick={() => hide([key])}>×</button>
                    </div>
                    {@render siteTitleLine(row, key)}
                    {#if row.until !== undefined}<p class="muted fixit-note" data-fixit-unread>
                            {waitingLine(row.until, Date.now(), true)}
                        </p>{/if}
                    {#if tried}<p class="muted fixit-note" data-fixit-heal>{tried}</p>{/if}
                    {#if notes[key]}<p class="muted fixit-note">{notes[key]}</p>{/if}
                {/each}
            </section>
        {/if}

        {#if names.length > 0}
            <section class="fixit-card" id="fixit-names">
                <div class="fixit-card-head">
                    <h4>
                        Missing names <span class="muted"
                            >· {plural(names.length, "title")}
                            {names.length === 1 ? "shows" : "show"} a code instead of a name</span>
                    </h4>
                    <button
                        type="button"
                        class="btn-sm btn-outline"
                        disabled={!!busy["names"]}
                        onclick={() => void fixNames()}>
                        {busy["names"] || "Fix names"}
                    </button>
                </div>
                {#if notes["names"]}<p class="muted fixit-note">{notes["names"]}</p>{/if}
                {@render titleRows(
                    names.map(n => ({ ...n, sourceId: "", detail: "No name yet" })),
                    "names"
                )}
            </section>
        {/if}

        {#if stubs.length > 0}
            <section class="fixit-card" id="fixit-stubs" data-fixit-stubs>
                <div class="fixit-card-head">
                    <h4>Saved under the site's name <span class="muted">· {plural(stubs.length, "title")}</span></h4>
                </div>
                <p class="muted fixit-help">
                    An older version filed these under the site instead of a series, so they can't be checked. Open one
                    and use another source to put it on its series, or remove it.
                </p>
                {@render titleRows(stubs, "stubs")}
            </section>
        {/if}

        {#if groups.other.length > 0}
            <section class="fixit-card">
                <div class="fixit-card-head">
                    <h4>Other problems <span class="muted">· {plural(groups.other.length, "title")}</span></h4>
                </div>
                {@render titleRows(groups.other, "other")}
            </section>
        {/if}

        {#if notices.length > 0}
            <details class="fixit-details" open={nothingToFix}>
                <summary>Good to know ({notices.length})</summary>
                {#each notices as notice}<p class="muted fixit-note">{notice}</p>{/each}
            </details>
        {/if}

        {#if hiddenCount > 0}
            <p class="muted fixit-hidden-line">
                {plural(hiddenCount, "problem")} hidden ·
                <button type="button" class="link-btn" onclick={() => (showHidden = !showHidden)}
                    >{showHidden ? "Leave them hidden" : "Show hidden"}</button>
                {#if showHidden}· <button type="button" class="link-btn" onclick={unhideAll}>Unhide all</button>{/if}
            </p>
        {/if}
    {/if}
</div>
