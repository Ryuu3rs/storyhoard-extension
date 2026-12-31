<script lang="ts">
    import { onMount, tick } from "svelte"
    import { markWhenQuiet } from "../../src/dev/perf/harness"
    import { readableError, sendRuntimeMessage } from "../../src/runtime"
    import { UPDATE_MODE_LABEL, type UpdateMode } from "../../src/features/sources/update-mode"
    import { allSitesPermission } from "../../src/features/sources/permissions"
    import {
        FOLLOW_ALL_DISMISSED_KEY,
        FOLLOW_ALL_INTENT_KEY,
        shouldOfferFollowAll,
        type FollowAllIntent
    } from "../../src/features/on-page/follow-all-offer"
    import {
        SITE_GRANT_INTENT_KEY,
        liveSiteGrantIntent,
        type SiteGrantIntent
    } from "../../src/features/sources/site-grant-intent"
    import { savedCoversFor } from "../../src/core/views/covers"
    import type { LibraryManga, LibraryOverview } from "../../src/ui/row-types"
    import { rowSubtitle, visibleRows } from "../../src/features/library/popup-row"
    import { PopupCovers } from "../../src/ui/popup-covers"
    import { libraryCoverMode } from "../../src/features/library/cover-crossorigin"
    import { blursCover, coverAddress } from "../../src/ui/cover-view"
    import { LIBRARY_READ_FAILED, libraryShelf } from "../../src/ui/library-shelf"
    import { backgroundStatus } from "../../src/ui/stores/background-status.svelte"
    import type { AppSettings } from "../../src/settings"
    import BackgroundGate from "../app/BackgroundGate.svelte"
    import UsageNotice from "../app/UsageNotice.svelte"
    import CheckForChapters from "./CheckForChapters.svelte"

    type PageState = {
        supported: boolean
        pageType?: "chapter" | "manga" | "none"
        url?: string
        inLibrary?: boolean
        sourceName?: string
    }

    type DetectResult =
        | { status: "none" }
        | { status: "off"; name: string; permissionOrigins: string[] }
        | { status: "known"; name: string; updateMode?: UpdateMode }
        | {
              status: "found"
              name: string
              domain: string
              origin: string
              matchOk: boolean
              upgrade: boolean
              permissionOrigins: string[]
          }
    type AddResult =
        | {
              ok: true
              id: string
              name: string
              domain: string
              updateMode: UpdateMode
              upgraded?: boolean
              carriedOver?: boolean
          }
        | { ok: false; message: string }
    type TurnOnResult =
        | { ok: true; id: string; name: string; updateMode: UpdateMode; carriedOver?: boolean }
        | { ok: false; message: string }

    let page = $state<PageState | undefined>()
    let detected = $state<DetectResult>({ status: "none" })
    let confirmingAdd = $state(false)
    // Whether host access for the detected site was already held when the popup opened. Read up front
    // so the click handler can call permissions.request as its very first await: Firefox only honours
    // the request while the click's user gesture is still live.
    let accessHeldBefore = false
    // Each of the detected site's addresses whose access was already held then: an add or turn-on gives back only the others.
    let originsHeldBefore: string[] = []
    // The same for the registered source's chapter on screen, which "Add to library" adds.
    let pageAccessHeld = false

    // Desktop Firefox shows the access prompt under this popup, where it cannot be seen. When a prompt will show,
    // the popup leaves what it was doing for the background, asks, and closes so the prompt is in view. The request
    // is still the click's first call, so the gesture holds. Firefox for Android shows the prompt over the popup.
    let promptHiddenByPopup = false
    if (import.meta.env.FIREFOX) {
        void browser.runtime
            .getPlatformInfo()
            .then(info => (promptHiddenByPopup = info.os !== "android"))
            .catch(() => undefined)
    }
    function askThenClose(request: () => Promise<boolean>): boolean {
        if (!promptHiddenByPopup) return false
        void request().catch(() => false)
        setTimeout(() => window.close(), 100)
        return true
    }
    function handOffSiteGrant(kind: SiteGrantIntent["kind"], origins: string[]): boolean {
        if (accessHeldBefore || !promptHiddenByPopup || !activeTab.url) return false
        const intent: SiteGrantIntent = {
            kind,
            url: activeTab.url,
            origins,
            granted: origins.filter(origin => !originsHeldBefore.includes(origin)),
            at: Date.now(),
            ...(activeTab.id !== undefined ? { tabId: activeTab.id } : {})
        }
        void browser.storage.local.set({ [SITE_GRANT_INTENT_KEY]: intent }).catch(() => undefined)
        return askThenClose(() => browser.permissions.request({ origins }))
    }
    let activeTab: { id?: number | undefined; url?: string | undefined } = {}
    let message = $state("")
    // A site just added that the app can look through for the rest of the library.
    let findOnSourceId = $state<string | null>(null)
    let busy = $state(false)
    let overview = $state.raw<LibraryOverview>({ rows: [], unreadCount: 0, sourceIds: [] })
    let libraryLoaded = $state(false)
    let libraryReadFailed = $state(false)
    let showAll = $state(false)
    let opening = $state<string | null>(null)
    // The cached cover blobs the app renders from (read straight out of IndexedDB), falling back to the
    // title's cover address the way the app's library does.
    let coverSrcs = $state<Record<string, string>>({})
    const covers = new PopupCovers(savedCoversFor)
    // Cover addresses that failed to load, by address: the same title can still show a different cover.
    let failedCovers = $state<Set<string>>(new Set())
    let permittedOrigins = $state<readonly string[]>(browser.runtime.getManifest().host_permissions ?? [])
    // Held and dismissed start true so the offer never flashes up before they are read.
    let allSitesHeld = $state(true)
    let followAllDismissed = $state(true)
    let badgeText = $state("")
    const offerFollowAll = $derived(
        shouldOfferFollowAll({ allSitesHeld, dismissed: followAllDismissed, detected, badge: badgeText })
    )
    const now = Date.now()
    const coverSrc = (m: LibraryManga) => coverAddress(m, coverSrcs, failedCovers)
    async function coverFailed(m: LibraryManga, cover: string) {
        failedCovers = new Set(failedCovers).add(cover)
        if (m.displayCoverUrl) coverSrcs = await covers.loadSaved(m)
    }
    let settings = $state.raw<Pick<AppSettings, "blurNsfw"> | undefined>()

    onMount(() => {
        void browser.permissions
            .getAll()
            .then(all => (permittedOrigins = all.origins ?? permittedOrigins))
            .catch(() => undefined)
        void browser.permissions
            .contains(allSitesPermission())
            .then(held => (allSitesHeld = held))
            .catch(() => undefined)
        void browser.storage.local
            .get(FOLLOW_ALL_DISMISSED_KEY)
            .then(stored => (followAllDismissed = stored[FOLLOW_ALL_DISMISSED_KEY] === true))
            .catch(() => (followAllDismissed = false))
        // Page detection and the library overview load in parallel; neither blocks the other.
        for (const read of [loadSettings, loadCurrentPage, detectCurrentPage, loadOverview])
            void read().then(done => backgroundStatus.repeat(done ? [] : [read]))
        const revokeCovers = () => covers.revokeAll()
        window.addEventListener("pagehide", revokeCovers)
        return () => {
            window.removeEventListener("pagehide", revokeCovers)
            revokeCovers()
        }
    })

    // Each first read says whether it answered, so the ones that did not are asked again once the background is up.
    async function loadSettings(): Promise<boolean> {
        const next = await sendRuntimeMessage<AppSettings>({ type: "settings:get" }).catch(() => undefined)
        if (next) settings = next
        return next !== undefined
    }

    async function loadOverview(): Promise<boolean> {
        try {
            await showOverview(await sendRuntimeMessage<LibraryOverview>({ type: "library:overview" }))
            libraryLoaded = true
            libraryReadFailed = false
        } catch {
            libraryReadFailed = true
        }
        if (import.meta.env.PERF_HARNESS) {
            void tick().then(() => markWhenQuiet("amr:popup-list-rendered", "amr:popup-interactive"))
        }
        return !libraryReadFailed
    }

    // The chapter on screen when its site is a registered source, and whether this site's access is held already
    // (an add asked for on a desktop Firefox popup would otherwise open its prompt out of sight).
    async function loadCurrentPage(): Promise<boolean> {
        try {
            const current = await sendRuntimeMessage<PageState>({ type: "page:current" })
            pageAccessHeld = current.url
                ? await browser.permissions.contains({ origins: [pageOrigin(current.url)] }).catch(() => false)
                : false
            page = current
            return true
        } catch {
            page = { supported: false }
            return false
        }
    }

    function pageOrigin(url: string): string {
        return `${new URL(url).origin}/*`
    }

    // Is the page in front of the user a reader the extension does not recognise yet?
    async function detectCurrentPage(): Promise<boolean> {
        try {
            const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
            if (!tab?.url) return true
            activeTab = { id: tab.id, url: tab.url }
            if (tab.id !== undefined) {
                badgeText = (await browser.action.getBadgeText({ tabId: tab.id }).catch(() => "")) ?? ""
            }
            const result = await sendRuntimeMessage<DetectResult>({
                type: "source:detect",
                url: tab.url,
                ...(tab.id !== undefined ? { tabId: tab.id } : {})
            })
            // The plain array from the reply, not the reactive copy: Chromium's permissions API refuses a proxy. What
            // is held is read before the result is shown, so the Add or Turn on button never acts on a missing snapshot.
            // An origin whose check fails counts as held: access that cannot be seen is never given back.
            if (result.status === "found" || result.status === "off") {
                const held = await Promise.all(
                    result.permissionOrigins.map(origin =>
                        browser.permissions.contains({ origins: [origin] }).catch(() => true)
                    )
                )
                originsHeldBefore = result.permissionOrigins.filter((_, i) => held[i])
                accessHeldBefore = held.every(Boolean)
                // Desktop Firefox closed the popup for its prompt, so a refusal is told when it is opened again.
                if (!accessHeldBefore) {
                    const stored = await browser.storage.local.get(SITE_GRANT_INTENT_KEY).catch(() => ({}))
                    if (
                        liveSiteGrantIntent((stored as Record<string, unknown>)[SITE_GRANT_INTENT_KEY], Date.now())
                            ?.url === tab.url
                    )
                        message ||= "Permission is needed to read this site."
                }
            }
            detected = result
            return true
        } catch {
            detected = { status: "none" }
            return false
        }
    }

    // Host access is requested HERE, straight from the user's click: a request made later from the
    // background worker is not guaranteed to still carry the click's user gesture.
    async function addSite(): Promise<void> {
        if (detected.status !== "found" || !activeTab.url) return
        busy = true
        message = ""
        findOnSourceId = null
        const origins = $state.snapshot(detected.permissionOrigins)
        const grantedOrigins = origins.filter(origin => !originsHeldBefore.includes(origin))
        if (handOffSiteGrant("add", origins)) return
        try {
            // First await of the click: resolves true without a prompt when access is already held.
            if (!(await browser.permissions.request({ origins }))) {
                message = "Permission is needed to read this site."
                return
            }
            const result = await sendRuntimeMessage<AddResult>({
                type: "source:add-from-tab",
                url: activeTab.url,
                ...(activeTab.id !== undefined ? { tabId: activeTab.id } : {}),
                grantedOrigins
            })
            // The add gives back the access it was given (grantedOrigins) unless another add of the same site
            // still needs it, so the popup removes nothing itself.
            if (!result.ok) {
                message = result.message
                return
            }
            const modeLabel = UPDATE_MODE_LABEL[result.updateMode]
            message = result.upgraded ? `Site upgraded. ${modeLabel}.` : `Site added. ${modeLabel}.`
            confirmingAdd = false
            // The site is a registered source now, so its chapter on screen can be added from here.
            await Promise.all([detectCurrentPage(), loadCurrentPage()])
            // Track the chapter on screen now that its site is recognised, unless the add carried this site's
            // detected titles over (the visit is then already recorded, and a capture would record it twice).
            if (!result.carriedOver) {
                await sendRuntimeMessage({ type: "page:capture", url: activeTab.url }).catch(() => undefined)
            }
            void rereadOverview()
            const find = await sendRuntimeMessage<{ availability: string }>({
                type: "source:find-availability",
                sourceId: result.id
            }).catch(() => undefined)
            if (find?.availability === "ok" && hasOtherTitles(result.id)) findOnSourceId = result.id
        } catch (cause) {
            message = readableError(cause, "The site could not be added.")
        } finally {
            busy = false
        }
    }

    // A site already in the library that is turned off: the same click-first grant as adding one, then the
    // background turns the stored site back on under its own id and puts the panel on the page.
    async function turnOnSite(): Promise<void> {
        if (detected.status !== "off" || !activeTab.url) return
        busy = true
        message = ""
        findOnSourceId = null
        const origins = $state.snapshot(detected.permissionOrigins)
        const grantedOrigins = origins.filter(origin => !originsHeldBefore.includes(origin))
        if (handOffSiteGrant("turn-on", origins)) return
        try {
            if (!(await browser.permissions.request({ origins }))) {
                message = "Permission is needed to read this site."
                return
            }
            const result = await sendRuntimeMessage<TurnOnResult>({
                type: "source:turn-on",
                url: activeTab.url,
                ...(activeTab.id !== undefined ? { tabId: activeTab.id } : {}),
                grantedOrigins
            })
            // As with an add, a turn-on that fails gives back the access it was given itself.
            if (!result.ok) {
                message = result.message
                return
            }
            message = `Site turned on. ${UPDATE_MODE_LABEL[result.updateMode]}.`
            await Promise.all([detectCurrentPage(), loadCurrentPage()])
            if (!result.carriedOver) {
                await sendRuntimeMessage({ type: "page:capture", url: activeTab.url }).catch(() => undefined)
            }
            void rereadOverview()
            const find = await sendRuntimeMessage<{ availability: string }>({
                type: "source:find-availability",
                sourceId: result.id
            }).catch(() => undefined)
            if (find?.availability === "ok" && hasOtherTitles(result.id)) findOnSourceId = result.id
        } catch (cause) {
            message = readableError(cause, "The site could not be turned on.")
        } finally {
            busy = false
        }
    }

    // One click: all-sites access, then the background turns following on and looks at this tab again.
    // The intent is stored without waiting so the request stays the click's first await, and so the
    // background can finish the setup on its own if Firefox closes the popup while the prompt is open.
    async function followAll(): Promise<void> {
        if (activeTab.id === undefined) return
        const intent: FollowAllIntent = { tabId: activeTab.id, at: Date.now() }
        void browser.storage.local.set({ [FOLLOW_ALL_INTENT_KEY]: intent }).catch(() => undefined)
        if (askThenClose(() => browser.permissions.request(allSitesPermission()))) return
        busy = true
        message = ""
        findOnSourceId = null
        const granted = await browser.permissions.request(allSitesPermission()).catch(() => false)
        if (!granted) {
            await browser.storage.local.remove(FOLLOW_ALL_INTENT_KEY).catch(() => undefined)
            message = "Nothing changed. You can turn this on later in Settings."
            busy = false
            return
        }
        allSitesHeld = true
        const followed = await sendRuntimeMessage<{ done: boolean }>({ type: "source:follow-all" }).catch(
            () => undefined
        )
        message = followed?.done
            ? "Done. Reader sites are now followed as you visit them."
            : 'Access is allowed, but following was not turned on. Turn on "Follow recognised sites automatically" in Settings.'
        // The buttons stay busy until the page and the access now held are read again.
        await detectCurrentPage()
        void rereadOverview()
        busy = false
    }

    function dismissFollowAll(): void {
        followAllDismissed = true
        void browser.storage.local.set({ [FOLLOW_ALL_DISMISSED_KEY]: true }).catch(() => undefined)
    }

    // Covers are read only for the rows the list renders, and before those rows render, so no row starts on
    // its cover address and then swaps to the cached copy.
    async function showOverview(next: LibraryOverview, reload = false): Promise<void> {
        const rows = visibleRows(next.rows, showAll)
        coverSrcs = reload ? await covers.reload(rows) : await covers.load(rows)
        overview = next
    }

    // After something here may have put a title in the library.
    async function rereadOverview(): Promise<void> {
        const next = await sendRuntimeMessage<LibraryOverview>({ type: "library:overview" }).catch(() => undefined)
        if (next) await showOverview(next, true)
        const before = page
        if (!(await loadCurrentPage())) page = before
    }

    async function showAllRows(): Promise<void> {
        coverSrcs = await covers.load(overview.rows)
        showAll = true
    }

    // Unread-first overview, built and kept by the background (see libraryOverview). Counts cover every title.
    const shown = $derived(visibleRows(overview.rows, showAll))
    const unreadCount = $derived(overview.unreadCount)
    const shelf = $derived(
        libraryShelf({ loaded: libraryLoaded, failed: libraryReadFailed, count: overview.rows.length })
    )
    const newRows = $derived(new Set(overview.rows.slice(0, unreadCount)))

    // Count of unread chapters when both numbers are known, else null (show a plain "New" badge).
    function newCount(m: LibraryManga): number | null {
        if (typeof m.latestChapterNumber === "number" && typeof m.lastReadChapterNumber === "number") {
            const n = Math.round(m.latestChapterNumber - m.lastReadChapterNumber)
            return n > 0 ? n : null
        }
        return null
    }

    // Titles in the library on some other site (or none yet). The page's own title, still filed under the
    // observe-only site until the add moved it, does not count.
    function hasOtherTitles(sourceId: string): boolean {
        return overview.sourceIds.some(id => id !== sourceId && !id.startsWith("detected:"))
    }

    function findMyTitles(sourceId: string) {
        const url = `${browser.runtime.getURL("/app.html")}?findOn=${encodeURIComponent(sourceId)}`
        void browser.tabs.create({ url })
    }

    function openLibrary() {
        void browser.tabs.create({ url: `${browser.runtime.getURL("/app.html")}?section=library` })
    }

    // Open a title at its resume position in the reader (same logic as the full app): resolve the
    // last-read chapter, fall back to the source URL. Manual/anilist entries have no readable
    // source, so they open the full library instead of a dead reader tab.
    async function openTitle(m: LibraryManga) {
        if (opening) return
        if (m.manualTracking && m.sourceId.includes(".")) {
            openLibrary()
            return
        }
        opening = m.id
        let target = m.lastReadChapterUrl ?? m.sourceUrl
        try {
            const resumed = await sendRuntimeMessage<{ url?: string }>({ type: "chapter:resume", mangaId: m.id })
            if (resumed?.url) target = resumed.url
        } catch {
            // keep the address the row has
        } finally {
            opening = null
        }
        // On-site reading: open the chapter on the source itself, not the retired in-app reader.
        if (/^https?:\/\//i.test(target)) void browser.tabs.create({ url: target })
        else openLibrary()
    }

    // The explicit add for the chapter on screen. The on-page panel may not add a title (the page can draw over
    // it), so this is where a title gets added when adding titles automatically is off. It also marks the
    // chapter read, as the panel's Mark read would have.
    async function addChapterTitle() {
        if (!page?.url) return
        const origins = [pageOrigin(page.url)]
        // Desktop Firefox would open the prompt under this popup: ask, close, and the next click finds access held.
        if (!pageAccessHeld && askThenClose(() => browser.permissions.request({ origins }))) return
        busy = true
        message = ""
        // Only this page's own site, which the panel already needs, so this usually asks nothing.
        const granted = await browser.permissions.request({ origins }).catch(() => false)
        if (!granted) {
            message = "Site access is required to add this title."
            busy = false
            return
        }
        try {
            const result = await sendRuntimeMessage<{ tracked?: boolean; created?: boolean }>({
                type: "chapter:track",
                url: page.url
            })
            message = !result.tracked
                ? "This title could not be added from this page."
                : result.created
                  ? "Added to your library. This chapter is marked read."
                  : "Already in your library. This chapter is marked read."
            if (result.created) void rereadOverview()
        } catch (cause) {
            message = readableError(cause, "This title could not be added.")
        } finally {
            busy = false
        }
    }
</script>

<main>
    <header>
        <img src="/icons/icon_48.png" alt="" />
        <div class="brand">
            <h1>StoryHoard</h1>
            <p>{unreadCount > 0 ? `${unreadCount} with new chapters` : "Your library"}</p>
        </div>
        <button class="icon" type="button" onclick={openLibrary} title="Open the full library">Library</button>
    </header>

    <BackgroundGate>
        <UsageNotice />

        {#if page?.supported && page.pageType === "chapter" && detected.status !== "off"}
            <section class="card">
                <span class="source">{page.sourceName ?? "Supported source"} · chapter</span>
                <button type="button" class="primary" onclick={addChapterTitle} disabled={busy}>
                    {#if page.inLibrary}
                        {busy ? "Marking…" : "Mark this chapter read"}
                    {:else}
                        {busy ? "Adding…" : "Add to library"}
                    {/if}
                </button>
            </section>
        {/if}
        {#if detected.status === "known" && detected.updateMode && !message}
            <section class="card">
                <span class="source">{detected.name}</span>
                <p class="muted">{UPDATE_MODE_LABEL[detected.updateMode]}</p>
            </section>
        {/if}
        {#if detected.status === "off"}
            <section class="card">
                <span class="source">{detected.name} · turned off</span>
                <p class="muted">
                    This site is in your library but turned off, so its chapters aren't tracked and the tracker doesn't
                    show on its pages. Turn it on to carry on where you left off.
                </p>
                <button type="button" class="primary" onclick={turnOnSite} disabled={busy}>
                    {busy ? "Turning on…" : "Turn this site on"}
                </button>
            </section>
        {/if}
        {#if detected.status === "found" && !detected.matchOk}
            <section class="card">
                <span class="source">Can't add this site automatically</span>
                <p class="muted">
                    This page looks like a reader, but its chapter links don't follow a pattern StoryHoard can use, so
                    the site can't be added automatically. Try again from a chapter page of a series with several
                    chapters.
                </p>
            </section>
        {/if}
        {#if detected.status === "found" && detected.matchOk}
            <section class="card">
                {#if confirmingAdd}
                    <span class="source">{detected.upgrade ? "Upgrade this site" : "Add this page's site"}</span>
                    <p class="muted site-domain">{detected.domain}</p>
                    <div class="actions">
                        <button type="button" class="primary" onclick={addSite} disabled={busy}>
                            {busy ? "Adding…" : detected.upgrade ? "Upgrade site" : "Add site"}
                        </button>
                        <button type="button" onclick={() => (confirmingAdd = false)} disabled={busy}>Cancel</button>
                    </div>
                {:else}
                    <span class="source">{detected.upgrade ? "Tracking only" : "New site"}</span>
                    {#if detected.upgrade}
                        <p class="muted">
                            This site is tracked, but its new chapters aren't detected automatically. Upgrade it from
                            this chapter page to turn update checks on.
                        </p>
                    {/if}
                    <button type="button" class="primary" onclick={() => (confirmingAdd = true)}>
                        {detected.upgrade ? "Upgrade this site" : "Add this site"}
                    </button>
                {/if}
            </section>
        {/if}
        {#if offerFollowAll}
            <div class="follow-all">
                <p>Track every reader site you visit?</p>
                <div class="actions">
                    <button type="button" class="primary" onclick={followAll} disabled={busy}>Turn on</button>
                    <button type="button" onclick={dismissFollowAll} disabled={busy}>Not now</button>
                </div>
            </div>
        {/if}
        {#if message}<p class="notice">{message}</p>{/if}
        {#if findOnSourceId}
            <div class="find-offer">
                <p>This site may have more of your titles. Looking for them sends their names to this site.</p>
                <button type="button" class="primary" onclick={() => findOnSourceId && findMyTitles(findOnSourceId)}>
                    Find my other titles here
                </button>
            </div>
        {/if}

        {#if shelf === "loading"}
            <p class="muted pad">Loading your library…</p>
        {:else if shelf === "unread"}
            <p class="pad" role="alert">{LIBRARY_READ_FAILED}</p>
        {:else if shelf === "empty"}
            <div class="empty">
                <p>Your library is empty.</p>
                <p class="muted">Open a chapter on a supported source, or browse Discover in the library.</p>
                <button type="button" class="primary" onclick={openLibrary}>Open library</button>
            </div>
        {:else}
            <CheckForChapters onChecked={() => void rereadOverview()} />
            <ul class="titles">
                {#each shown as m (m.id)}
                    {@const unread = newRows.has(m)}
                    {@const count = newCount(m)}
                    {@const cover = coverSrc(m)}
                    <li>
                        <button
                            type="button"
                            class="row"
                            class:opening={opening === m.id}
                            onclick={() => void openTitle(m)}>
                            {#if cover}
                                <img
                                    class="cover"
                                    class:nsfw-blur={blursCover(m, settings)}
                                    crossorigin={libraryCoverMode(cover, permittedOrigins)}
                                    src={cover}
                                    alt=""
                                    loading="lazy"
                                    onerror={() => void coverFailed(m, cover)} />
                            {:else}
                                <span class="cover placeholder">{m.title.slice(0, 1)}</span>
                            {/if}
                            <span class="meta">
                                <span class="title">{m.title}</span>
                                <span class="sub">{rowSubtitle(m, now)}</span>
                            </span>
                            {#if unread}
                                <span class="badge">{count ?? "new"}{count ? " new" : ""}</span>
                            {/if}
                        </button>
                    </li>
                {/each}
            </ul>
            {#if shown.length < overview.rows.length}
                <button type="button" class="icon show-all" onclick={showAllRows}
                    >Show all {overview.rows.length}</button>
            {/if}
        {/if}
    </BackgroundGate>
</main>
