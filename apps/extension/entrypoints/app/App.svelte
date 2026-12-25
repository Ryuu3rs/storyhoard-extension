<script lang="ts">
    import type { LibraryManga } from "../../src/ui/row-types"
    import type { ChangeBatch } from "../../src/core/events"
    import { AMR_KOFI_URL } from "../../src/support"
    import { isStillSample } from "../../src/core/sample-rows"
    import { selfUpdateAllowed } from "../../src/features/self-update/self-update"
    import { firefoxUpdateWaiting } from "../../src/features/self-update/firefox-store-update"
    import { catchUp } from "../../src/features/library/catch-up"
    import { landOpenLink, readOpenLink, type OpenLink } from "../../src/features/library/open-link"
    import type { AppSettings } from "../../src/settings"
    import { account } from "../../src/ui/stores/account.svelte"
    import { onDestroy, onMount, tick, untrack } from "svelte"
    import { readableError, sendRuntimeMessage } from "../../src/runtime"
    import { sourceOrigins } from "../../src/features/sources/permissions"
    import {
        libraryAccessGap,
        libraryAccessMessage,
        SITE_ACCESS_NOTICE_KEY,
        type LibraryAccessGap,
        type SiteAccessState
    } from "../../src/features/sources/library-site-access"
    import { savedCoversFor } from "../../src/core/views/covers"
    import {
        FIXIT_HIDDEN_KEY,
        countFixProblems,
        groupUpdateProblems,
        hasFixItWork,
        relinkCandidates,
        waitingCount
    } from "../../src/features/sources/fix-it-groups"
    import {
        PROFILE_HEALTH_KEY,
        sanitizeProfileHealth,
        type ProfileHealth
    } from "../../src/features/sources/profile-health"
    import type { Suggestion } from "../../src/features/discover/suggestions"
    import { coverCrossOrigin, proxiedCoverUrl } from "../../src/features/library/cover-crossorigin"
    import { coverAddress, savedCoverQuery } from "../../src/ui/cover-view"
    import { hasNoSite } from "../../src/features/titles/find-source"
    import { isCheckDead } from "../../src/features/updates/update-schedule"
    import { formatUpdateFailureLog } from "../../src/features/updates/updates-failure-log"
    import {
        COMMUNITY_DATA_PERMISSION,
        communityConfigured,
        communityOptedIn,
        CONSENT_VERSION,
        heldCommunityData,
        noteCommunityDataAdded,
        releaseCommunityData
    } from "../../src/features/community/community"
    import {
        chooseUsageData,
        finishUsageNotice,
        firefoxDataGranted,
        USAGE_DATA_PERMISSION
    } from "../../src/features/stats/analytics-usage"
    import { syncDataAllowed } from "../../src/features/account-sync/sync-data-permission"
    import { DATA_COLLECTED, CONSENT_SUMMARY, POLICY_URL } from "../../src/ui/privacy-policy"
    import { isValidUrl, openExternal } from "../../src/ui/open-external"
    import { markAfterPaint } from "../../src/dev/perf/harness"
    import ChangeSourceDialog from "./ChangeSourceDialog.svelte"
    import type ActivitySectionComponent from "./sections/ActivitySection.svelte"
    import type DataSectionComponent from "./sections/DataSection.svelte"
    import type { DiscoverRequest } from "./sections/DiscoverSection.svelte"
    import { loadDiscoverSection, loadedDiscoverSection } from "./discover-section"
    import { loadLibrarySection, loadedLibrarySection } from "./library-section"
    import type SettingsSectionComponent from "./sections/SettingsSection.svelte"
    import type SiteAccessNoticeComponent from "./SiteAccessNotice.svelte"
    import type SourcesSectionComponent from "./sections/SourcesSection.svelte"
    import type { SettingsSectionId } from "./sections/SettingsSection.svelte"
    import type StatsSectionComponent from "./sections/StatsSection.svelte"
    import type TitleDrawerComponent from "./sections/TitleDrawer.svelte"
    import BackgroundGate from "./BackgroundGate.svelte"
    import { backgroundStatus } from "../../src/ui/stores/background-status.svelte"
    import UsageNotice from "./UsageNotice.svelte"
    import NavIcon from "./NavIcon.svelte"
    import WaitingUpdate from "./WaitingUpdate.svelte"
    import {
        isNarrowWindow,
        isSidebarCollapsed,
        primedSidebarCollapsed,
        saveSidebarCollapsed,
        toggleSidebar
    } from "../../src/ui/sidebar-pref"
    import { nav, sections, type Section } from "../../src/ui/stores/nav.svelte"
    import { settledOrLate } from "../../src/ui/settled"
    import { settingsStore } from "../../src/ui/stores/settings.svelte"
    import { sources } from "../../src/ui/stores/sources.svelte"
    import { libraryStore } from "../../src/ui/stores/library.svelte"
    import { libraryPage } from "../../src/ui/stores/library-page.svelte"
    import { suggestions as suggestionsStore } from "../../src/ui/stores/suggestions.svelte"
    import type { SourceCandidate } from "../../src/features/titles/title-sources"
    import { needsLiveSource } from "../../src/features/titles/source-issues"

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
    let sourcesPage = $state<"sites" | "fix" | "relink">("sites")
    function openSourcesPage(page: "sites" | "fix" | "relink") {
        sourcesPage = page
        nav.section = "Sources"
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

    const settings = $derived(settingsStore.value)
    const showCommunityLink = $derived((settings?.showCommunity ?? true) && siteReachable)
    // Local optimistic mirrors of specific settings controls - driven synchronously by
    // user interaction rather than by the settings:update round trip, so the displayed
    // value never appears to "go blank" or reset on any timing hiccup while it saves.
    let updateIntervalSelection = $state<number>(720)
    let updateIntervalSaved = $state(false)
    let updateIntervalSavedTimer: ReturnType<typeof setTimeout> | undefined
    let noGapSelection = $state(false)

    let noGapSelectionSaved = $state(false)
    let noGapSelectionSavedTimer: ReturnType<typeof setTimeout> | undefined
    // Local mirror of the auto-pause window (days of no reading before a title reads as
    // paused). 0 disables it. Drives both the settings input and the effective-status
    // filtering, so keep it in sync with settings on every load/refresh.
    let autoPauseDays = $state(0)
    let loading = $state(true)
    // Deterministic hue (0-359) from a title, so each placeholder cover gets its own colour.
    function coverHue(title: string): number {
        let h = 0
        for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) >>> 0
        return h % 360
    }

    // Cover addresses that did not load.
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

    let restoreBannerDismissed = $state(false)

    const coverSrc = (manga: LibraryManga) => coverAddress(manga, coverSrcs, failedCovers)
    let savedCoversTimer: ReturnType<typeof setTimeout> | undefined
    function coverFailed(src: string) {
        if (failedCovers.has(src)) return
        failedCovers = new Set(failedCovers).add(src)
        if (libraryStore.rows.some(row => row.displayCoverUrl && proxiedCoverUrl(row.displayCoverUrl) === src)) {
            // Covers fail in bursts (a host down, no connection), and one read covers them all.
            clearTimeout(savedCoversTimer)
            savedCoversTimer = setTimeout(() => void loadCachedCovers(), 200)
        }
    }
    // The Stats section loads when first opened. A load or refresh bumps statsVersion, which tells it its numbers
    // are stale; it fetches them again only while it shows.
    let statsVersion = $state(0)
    let StatsSection = $state.raw<typeof StatsSectionComponent | null>(null)
    $effect(() => {
        if (nav.section === "Stats" && !StatsSection) {
            void import("./sections/StatsSection.svelte").then(loaded => (StatsSection = loaded.default))
        }
    })
    let SettingsSection = $state.raw<typeof SettingsSectionComponent | null>(null)
    let settingsJump = $state<SettingsSectionId | null>(null)
    $effect(() => {
        if (nav.section === "Settings" && !SettingsSection) {
            void import("./sections/SettingsSection.svelte").then(loaded => (SettingsSection = loaded.default))
        }
    })
    let ActivitySection = $state.raw<typeof ActivitySectionComponent | null>(null)
    $effect(() => {
        if (nav.section === "Activity" && !ActivitySection) {
            void import("./sections/ActivitySection.svelte").then(loaded => (ActivitySection = loaded.default))
        }
    })
    let SourcesSection = $state.raw<typeof SourcesSectionComponent | null>(null)
    // A "find my titles here" asked for by the toolbar popup, started once the Sources section shows.
    let sourcesFindOn = $state<string | null>(null)
    $effect(() => {
        if (nav.section === "Sources" && !SourcesSection) {
            void import("./sections/SourcesSection.svelte").then(loaded => (SourcesSection = loaded.default))
        }
    })
    // Discover is usually loaded before the app mounts (main.ts), since it is the default start page.
    let DiscoverSection = $state.raw(loadedDiscoverSection())
    // A search or "find similar" asked for from another page, carried out once Discover shows.
    let discoverRequest = $state.raw<DiscoverRequest | null>(null)
    $effect(() => {
        if (nav.section === "Discover" && !DiscoverSection) {
            void loadDiscoverSection().then(loaded => (DiscoverSection = loaded))
        }
    })
    let SiteAccessNotice = $state.raw<typeof SiteAccessNoticeComponent | null>(null)
    // The title drawer opens from many pages, so its chunk is fetched once the browser is idle after the page
    // mounts, and opening a title never waits on it.
    let TitleDrawer = $state.raw<typeof TitleDrawerComponent | null>(null)
    function loadTitleDrawer() {
        if (!TitleDrawer) void import("./sections/TitleDrawer.svelte").then(loaded => (TitleDrawer ??= loaded.default))
    }
    onMount(() => {
        void import("./SiteAccessNotice.svelte").then(loaded => (SiteAccessNotice = loaded.default))
        if (typeof requestIdleCallback === "function") {
            const handle = requestIdleCallback(loadTitleDrawer, { timeout: 2000 })
            return () => cancelIdleCallback(handle)
        }
        const handle = setTimeout(loadTitleDrawer, 200)
        return () => clearTimeout(handle)
    })
    $effect(() => {
        if (detailManga && !TitleDrawer) loadTitleDrawer()
    })
    // The Library is loaded before the app mounts (main.ts) when it is the start page.
    let LibrarySection = $state.raw(loadedLibrarySection())
    $effect(() => {
        if (nav.section === "Library" && !LibrarySection) {
            void loadLibrarySection().then(loaded => (LibrarySection = loaded))
        }
    })
    let DataSection = $state.raw<typeof DataSectionComponent | null>(null)
    $effect(() => {
        if (nav.section === "Data" && !DataSection) {
            void import("./sections/DataSection.svelte").then(loaded => (DataSection = loaded.default))
        }
    })

    let importWorking = $state(false)

    const showRestoreBanner = $derived(
        !loading &&
            !restoreBannerDismissed &&
            libraryStore.loaded &&
            !libraryStore.failed &&
            libraryStore.rows.length === 0 &&
            Boolean(account.syncStatus?.hasToken) &&
            !importWorking
    )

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
    let waitingVersion = $state<string | undefined>()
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
        failedTitleIds?: Record<string, string[]>
        notReachedIds?: Record<string, string[]>
        pausedUntil?: Record<string, number>
        listTitles?: Array<{ mangaId: string; sourceId: string; kind: "empty" | "short" | "visit" }>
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
        at?: number
        checked?: number
    } | null>(null)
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

    // Sources excluded from aggregate search (Home search + mirror finder). Mirrors
    // settings.searchDisabledSourceIds and is updated optimistically on toggle.
    // Undefined until the stored settings are read: a list built on the default would replace the user's.
    let searchDisabledSourceIds = $state<string[] | undefined>()
    let checkingUpdates = $state(false)
    let detailManga = $state<LibraryManga | null>(null)
    let changeDialog = $state<{ mangaId: string; title: string; candidate: SourceCandidate | null } | null>(null)
    let sourcesRefresh = $state(0)
    let unresolvedIds = $state<Set<string>>(new Set())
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
            const updated = libraryStore.rows.find(m => m.id === openDetailId)
            if (updated) detailManga = updated
        }
    }

    // A title a link opened before the library is read has no row yet, so its edits are noted from what it shows.
    let shownBefore: LibraryManga | null = null
    $effect(() => {
        const shown = detailManga
        if (!libraryStore.loaded && shown && shown.id === shownBefore?.id) libraryStore.edited(shownBefore, shown)
        shownBefore = shown
    })

    function openChangeSource(manga: LibraryManga, candidate: SourceCandidate | null) {
        changeDialog = { mangaId: manga.id, title: manga.title, candidate }
    }

    // A source change (or its undo) keeps the title's id, so the library is refreshed and the open title
    // page is pointed at the same row. Labels are re-read because a new source can take a new number.
    async function onSourceChanged(mangaId: string) {
        await load()
        detailManga = libraryStore.rows.find(m => m.id === mangaId) ?? null
        reconcileIds = reconcileIds.filter(rid => rid !== mangaId)
        sourcesRefresh += 1
        void sendRuntimeMessage({ type: "library:covers:backfill", mangaId }).catch(() => {})
        await sources.loadLabels()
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

    // Opens a library title straight into its detail, e.g. a needs-relink title from the update-check
    // summary's per-title list (where Re-link / Check mirrors live).
    onMount(() =>
        nav.handleOpenTitle(mangaId => {
            const manga = libraryStore.rows.find(m => m.id === mangaId)
            if (manga) detailManga = manga
        })
    )
    onMount(() => settingsStore.listen())

    let hasPermission = $state(false)
    let onboardingDismissed = $state(true)

    async function dismissOnboarding() {
        onboardingDismissed = true
        await browser.storage.local.set({ onboardingDismissed: true })
    }

    async function onboardGrant() {
        await grantPermission()
        if (hasPermission) void backfillCovers()
    }

    $effect(() => {
        document.documentElement.dataset["theme"] = settings?.theme ?? "dark"
    })

    // A kept sample is the user's title: no Sample chip, and counted like any other title.
    function isSeedData(manga: Pick<LibraryManga, "id" | "coverUrl">): boolean {
        return isStillSample(manga)
    }

    // "Open in StoryHoard" on weeb.ltd lands on /app.html?open=<library-id>. The title is asked for by itself, so
    // its page does not wait for the whole library; a source found later arrives like any other change to it.
    async function showLinkedTitle(link: OpenLink): Promise<boolean> {
        const [row] = await sendRuntimeMessage<LibraryManga[]>({ type: "library:rows", ids: [link.id] }).catch(() => [])
        if (row) detailManga = row
        return row !== undefined
    }

    function showUnlinkedTitle(link: OpenLink, libraryLoaded: boolean) {
        const landing = landOpenLink(link, libraryStore.rows, libraryLoaded)
        if ("row" in landing) detailManga = landing.row
        else if ("search" in landing) searchSourcesFor(landing.search)
        else suggestionsStore.showToast(landing.message)
    }

    const changesHeard: Record<string, number> = {}
    // Applies an answer, unless a change to that stored value was heard since the question: what was heard is newer.
    async function applyLatest<T>(key: string, ask: () => Promise<T>, heard: () => T, apply: (value: T) => void) {
        const before = changesHeard[key]
        const answer = await ask()
        apply(changesHeard[key] === before ? answer : heard())
    }
    const readStored = <T,>(key: string) => browser.storage.local.get(key).then(stored => stored[key] as T | undefined)

    let unsubscribeLibraryChanges: (() => void) | undefined

    onMount(async () => {
        const openLink = readOpenLink(window.location.search)
        const linkedTitleShown = openLink && showLinkedTitle(openLink)
        void sources.loadAdded()
        // A hidden tab keeps the changes it hears and refreshes once when shown. A dashboard tab that is already
        // open and regains focus (e.g. the reader's "back to dashboard" refocuses it rather than opening a fresh
        // one) also re-reads once, with a cheap indexed query and without re-triggering the cover backfill.
        unsubscribeLibraryChanges = libraryStore.listen(batch => void refresh(batch))
        // An update check (this popup's own, or the background alarm's) writes its
        // live progress to storage as it goes - reflect it here instead of awaiting
        // the `updates:check` message, which is now fire-and-forget (see checkForUpdates).
        // Heard from before the first read on: the account and sync reads below can take seconds, and a check that
        // ends meanwhile would never show.
        browser.storage.onChanged.addListener((changes, area) => {
            // The Library's own notice reads whether each site is registered, which the lost-access notice settles first.
            if (SITE_ACCESS_NOTICE_KEY in changes) void refreshLibraryAccess()
            if (area !== "local") return
            for (const key of Object.keys(changes)) changesHeard[key] = (changesHeard[key] ?? 0) + 1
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
        // Probe the companion site once. A no-cors HEAD resolves (opaquely) when the site
        // answers and rejects when it's unreachable, gating the Community links either way.
        void fetch(WEEB_SITE_URL, { method: "HEAD", mode: "no-cors", credentials: "omit" })
            .then(() => (siteReachable = true))
            .catch(() => {})
        void loadAnnouncements()
        let loaded = false
        try {
            await load()
            loaded = true
            if (import.meta.env.PERF_HARNESS) void tick().then(() => markAfterPaint("amr:app-library-painted"))
        } catch (cause) {
            console.warn("[StoryHoard] The library page could not be read", cause)
        } finally {
            // Also when the load failed: the click that opened this page is answered either way.
            if (openLink) {
                if (!(await linkedTitleShown)) showUnlinkedTitle(openLink, loaded)
                // Cleared so a reload doesn't open the title again.
                window.history.replaceState(null, "", window.location.pathname)
            }
        }
        if (!loaded) await recoverLibrary()
        // After the full list, which starts the background's views afresh, so the labels match the rows.
        void sources.loadLabels()
        try {
            const params = new URLSearchParams(window.location.search)
            // The toolbar popup's "Find my other titles here", right after a site is added.
            const findOn = params.get("findOn")
            if (findOn) {
                nav.section = "Sources"
                window.history.replaceState(null, "", window.location.pathname)
                sourcesFindOn = findOn
            }
        } catch {
            // no-op: a malformed URL just skips the deep-link focus
        }
        hasPermission = await sendRuntimeMessage<boolean>({ type: "source:permission:check" })
        if (hasPermission) {
            void maybeBackfillCovers()
            // Invisible, one-time maintenance: the background heals badges poisoned by
            // internal chapter ids within a normal app session - no UI, no progress bar.
            // The sweep guards against re-running via a persisted storage flag, so this
            // call is safe on every mount.
            void sendRuntimeMessage({ type: "updates:repair-chapter-numbers" }).catch(() => undefined)
        }
        try {
            const stored = await browser.storage.local.get("onboardingDismissed")
            onboardingDismissed = Boolean(stored["onboardingDismissed"])
        } catch {
            onboardingDismissed = false
        }
        await account.loadSync()
        await account.loadAniList()
        await account.loadAccount()
        await sources.loadList()
        try {
            await applyLatest(
                "updateProgress",
                () => readStored<typeof updateProgress>("updateProgress"),
                () => updateProgress,
                stored => {
                    if (!stored) return
                    updateProgress = stored
                    // A running=true left over from a check that never finished (e.g. the
                    // service worker died mid-loop) would otherwise disable "Check all"
                    // forever if automatic interval checks are off - mirrors the same
                    // isCheckDead test the updates:check handler uses to
                    // self-heal server-side (src/features/updates/handlers.ts).
                    checkingUpdates = stored.running && !isCheckDead(stored, Date.now())
                }
            )
        } catch {
            // optional
        }
        void applyLatest(
            FIXIT_HIDDEN_KEY,
            async () => (await readStored<Record<string, true>>(FIXIT_HIDDEN_KEY)) ?? {},
            () => fixHidden,
            hidden => (fixHidden = hidden)
        ).catch(() => undefined)
        void applyLatest(
            PROFILE_HEALTH_KEY,
            async () => sanitizeProfileHealth(await readStored(PROFILE_HEALTH_KEY)),
            () => profileHealth,
            health => (profileHealth = health)
        ).catch(() => undefined)
    })

    onDestroy(() => {
        unsubscribeLibraryChanges?.()
        componentAlive = false
        if (updateLogCopyTimer) clearTimeout(updateLogCopyTimer)
        libraryPage.disarmBulkRemove()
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
        const records = await savedCoversFor(savedCoverQuery(libraryStore.rows, failedCovers))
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
    }

    // The wallet chip re-fetches whenever the link state flips (link/unlink/sync).
    $effect(() => {
        void account.linked
        untrack(() => void account.refreshWallet())
    })
    // Jump to the account section in Settings (token paste + link-device + site link live there).
    function openAccount() {
        nav.section = "Settings"
        settingsJump = "account"
    }
    // Start sign-up: open the weeb.ltd sign-up page (where they create an account and get their
    // link code) in a focused new tab, and ready the paste field in the extension underneath so
    // it's waiting for them the moment they come back with the code.
    function startSignIn() {
        openWeebSignUp()
        void openAccount()
    }

    // A pull from the restore banner can land while Data is open, so its snapshot list is told to reload.
    let backupsVersion = $state(0)
    function pullSync(): Promise<void> {
        return account.pullGist(async () => {
            failedCovers = new Set()
            await load()
            backupsVersion += 1
        })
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
        void backfillCovers(true)
    }

    async function backfillCovers(automatic = false) {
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
                    type: "library:covers:backfill",
                    automatic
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
    // one load() 1s after the last one. The change-event refresh() subscription
    // (libraryStore.listen, see onMount) already covers incremental freshness in the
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

    // Applied the moment they answer, so the reader's next choice is never built on older ones.
    async function applyStoredSettings(): Promise<AppSettings> {
        const next = await settingsStore.read()
        settingsStore.set(next)
        updateIntervalSelection = next.updateIntervalMinutes
        noGapSelection = next.noGapContinuous
        autoPauseDays = next.autoPauseDays ?? 0
        searchDisabledSourceIds = next.searchDisabledSourceIds ?? []
        return next
    }

    // The settings and the library are read, and repeated after a failure, each without waiting for the other.
    const recoverSettings = backgroundStatus.repeating(async () => Boolean(await applyStoredSettings()))
    async function readSettings(): Promise<AppSettings | undefined> {
        try {
            return await applyStoredSettings()
        } catch {
            void recoverSettings()
            return undefined
        }
    }

    // Waits for a full read already on its way instead of starting another.
    const recoverLibrary = backgroundStatus.repeating(async () => {
        if (!libraryStore.whole && !libraryStore.reading) await libraryStore.update()
        if (!libraryStore.whole) return false
        void loadUnresolved()
        statsVersion += 1
        loadSources()
        await loadBesideLibrary()
        return true
    })

    function loadSources() {
        void sources.loadLabels()
        void sources.loadList()
        void sources.loadAdded()
    }

    async function loadBesideLibrary() {
        void applyLatest(
            "updateStatus",
            () => sendRuntimeMessage<typeof updateStatus>({ type: "updates:get" }),
            () => updateStatus,
            result => (updateStatus = result)
        )
        const stored = (await browser.storage.local.get("extensionUpdate"))["extensionUpdate"] as
            | typeof extensionUpdate
            | undefined
        if (stored?.available) extensionUpdate = stored
        // Fire a non-blocking check on every popup open (24h throttle in background).
        // Ensures the banner appears promptly after a release even without a browser restart.
        void sendRuntimeMessage<typeof extensionUpdate>({ type: "extension-update:check" }).then(result => {
            if (result) extensionUpdate = result
        })
        reconcileIds = libraryStore.rows.filter(needsLiveSource).map(m => m.id)
        reconcileDetailManga()
        void loadCachedCovers()
    }

    async function load() {
        loading = true
        try {
            const ticket = libraryStore.ticket()
            await Promise.all([libraryStore.list().then(rows => libraryStore.set(rows, ticket)), readSettings()])
            void loadUnresolved()
            statsVersion += 1
            await loadBesideLibrary()
        } catch (cause) {
            void recoverLibrary()
            throw cause
        } finally {
            loading = false
        }
    }

    // Same data-fetching as load(), but for a tab that's already showing the
    // library - never flips `loading` (which would blank the whole page behind a
    // spinner), and is generation-guarded against out-of-order responses: a fast
    // refocus-triggered refresh() racing a live-event-triggered one could
    // otherwise let the slower response's stale library data land last and
    // clobber the newer one.
    // With a change batch, only the rows it names are read again (none when it touched no title).
    async function refresh(batch?: ChangeBatch) {
        const [current, nextSettings] = await Promise.all([libraryStore.update(batch), readSettings()]).catch(cause => {
            console.warn("[StoryHoard] The library could not be refreshed", cause)
            void recoverLibrary()
            return [false] as const
        })
        // A newer refresh() call started while this one was in flight - let it win.
        if (!current) return

        reconcileDetailManga()
        // The rest asks the same background, so it waits for a refresh whose settings answered.
        if (!nextSettings) return
        loadSources()
        statsVersion += 1
        await loadBesideLibrary()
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

    // Shown on the page of the title that could not be opened, and gone once another title shows.
    let openSourceError = $state("")
    let openSourceErrorFor = ""
    $effect(() => {
        if (detailManga?.id !== openSourceErrorFor) openSourceError = ""
    })
    // Nothing to open: the title's own page says so, and a title with no site finds its "Find a site" there.
    function couldNotOpen(manga: LibraryManga) {
        openSourceErrorFor = manga.id
        if (detailManga?.id !== manga.id) detailManga = manga
        openSourceError = hasNoSite(manga) ? "" : "Couldn't open - no working link found for this source."
    }

    function openInBrowser(manga: LibraryManga, active = true, opts: { fallback?: boolean } = {}) {
        openSourceError = ""
        if (!opts.fallback) {
            if (!openExternal(manga.sourceUrl, active)) couldNotOpen(manga)
            return
        }
        const url = resolveSourceLink(manga)
        if (!openExternal(url, active)) couldNotOpen(manga)
    }

    function openSeriesPage(manga: LibraryManga, e?: MouseEvent) {
        // auxclick fires for right-click too - don't hijack the context menu.
        if (e?.button === 2) return
        if (libraryPage.selectMode) {
            libraryPage.toggleSelect(manga.id)
            return
        }
        if (!openExternal(manga.mangaUrl ?? manga.sourceUrl, e?.button !== 1)) couldNotOpen(manga)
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
        if (!openExternal(target) && !openExternal(resolveSourceLink(manga))) couldNotOpen(manga)
    }

    // Primary click honors the openChapterIn setting. Ctrl/middle-click always
    // opens the source page directly in a background tab (G11).
    function read(manga: LibraryManga, event?: MouseEvent) {
        // auxclick fires for right-click too - don't hijack the context menu.
        if (event?.button === 2) return
        if (libraryPage.selectMode) {
            libraryPage.toggleSelect(manga.id)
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
        libraryStore.rows = libraryStore.rows.filter(m => m.id !== mangaId)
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

    async function stopChecking(mangaId: string) {
        await sendRuntimeMessage({ type: "library:manual", mangaId, manual: true })
        libraryStore.rows = libraryStore.rows.map(m => (m.id === mangaId ? { ...m, manualTracking: true } : m))
    }

    function applyCategories<T extends { id: string; categories?: string[] }>(item: T, id: string, next?: string[]): T {
        if (item.id !== id) return item
        const copy = { ...item }
        if (next && next.length > 0) copy.categories = next
        else delete copy.categories
        return copy
    }

    // Tags == categories. They are saved as a whole list, so changes are made one at a time, each to the list the
    // one before it left.
    let tagsSaved: Promise<void> = Promise.resolve()
    async function commitCategories(manga: LibraryManga, change: (tags: string[]) => string[]) {
        const turn = tagsSaved
        const saving = turn.then(async () => {
            const opened = detailManga?.id === manga.id ? detailManga : manga
            const row = libraryStore.rows.find(m => m.id === manga.id) ?? opened
            const categories = [
                ...new Set(
                    change(row.categories ?? [])
                        .map(c => c.trim())
                        .filter(Boolean)
                )
            ]
            await sendRuntimeMessage({ type: "library:categories", mangaId: manga.id, categories })
            const next = categories.length > 0 ? categories : undefined
            libraryStore.rows = libraryStore.rows.map(m => applyCategories(m, manga.id, next))
            if (detailManga && detailManga.id === manga.id) detailManga = applyCategories(detailManga, manga.id, next)
        })
        tagsSaved = turn.then(() => settledOrLate(saving))
        await saving
    }
    async function addTags(manga: LibraryManga, incoming: string[]) {
        await commitCategories(manga, tags => [...tags, ...incoming])
    }
    async function removeTag(manga: LibraryManga, tag: string) {
        await commitCategories(manga, tags => tags.filter(t => t !== tag))
    }
    async function rate(manga: LibraryManga, value: number) {
        const next = manga.rating === value ? 0 : value
        await sendRuntimeMessage({ type: "library:rate", mangaId: manga.id, rating: next })
        const nextRating = next === 0 ? undefined : next
        libraryStore.rows = libraryStore.rows.map(m => (m.id === manga.id ? { ...m, rating: nextRating } : m))
        if (detailManga && detailManga.id === manga.id) detailManga = { ...detailManga, rating: nextRating }
        if (next > 0) {
            void sendRuntimeMessage({ type: "community:rate", mangaTitle: manga.title, rating: next }).catch(() => {})
        }
    }
    async function updateSetting(patch: Partial<AppSettings>) {
        try {
            await settingsStore.update(patch)
        } catch {}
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

    let followedSiteOrigins: string[] = []

    // Host patterns the extension holds, read from the manifest first so covers need not wait for the grants.
    let permittedOrigins = $state<readonly string[]>(browser.runtime.getManifest().host_permissions ?? [])
    const coverMode = (src: string) => coverCrossOrigin(proxiedCoverUrl(src), permittedOrigins)

    async function refreshAllSites() {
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
        nav.section === "Library" && libraryAccess.origins.length > 0 && !libraryAccessHidden
    )
    const libraryAccessText = $derived(libraryAccessMessage(libraryAccess.sourceIds.length))
    const librarySourceKey = $derived([...new Set(libraryStore.rows.map(manga => manga.sourceId))].sort().join("\n"))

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
        void syncDataAllowed().then(allowed => (account.syncDataGranted = allowed))
        const onPermissionsChanged = () => {
            void refreshAllSites()
            void refreshLibraryAccess()
            void syncDataAllowed().then(allowed => (account.syncDataGranted = allowed))
        }
        browser.permissions.onAdded.addListener(onPermissionsChanged)
        browser.permissions.onRemoved.addListener(onPermissionsChanged)
        return () => {
            browser.permissions.onAdded.removeListener(onPermissionsChanged)
            browser.permissions.onRemoved.removeListener(onPermissionsChanged)
        }
    })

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
                checkingUpdates = ack.alreadyRunning === true
                return
            }
        } catch (cause) {
            console.error("[StoryHoard] Update check failed", cause)
            checkingUpdates = false
        }
    }

    const updateProgressPct = $derived(
        updateProgress && updateProgress.total > 0 ? Math.round((updateProgress.done / updateProgress.total) * 100) : 0
    )

    const librarySources = $derived(
        [...new Set(libraryStore.rows.filter(m => !isSeedData(m)).map(m => m.sourceId))].sort()
    )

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
            console.error("[StoryHoard] Extension update check failed", cause)
        } finally {
            checkingExtUpdate = false
        }
    }

    async function changeUpdateInterval(value: string) {
        const next = Number(value) as AppSettings["updateIntervalMinutes"]
        // Update the local selection synchronously, before the await, so the <select>
        // never appears to reset/go blank while the round trip is in flight.
        updateIntervalSelection = next
        await settingsStore.update({ updateIntervalMinutes: next })
        updateIntervalSaved = true
        if (updateIntervalSavedTimer) clearTimeout(updateIntervalSavedTimer)
        updateIntervalSavedTimer = setTimeout(() => {
            updateIntervalSaved = false
        }, 1500)
    }

    async function changeNoGapContinuous(enabled: boolean) {
        noGapSelection = enabled
        await settingsStore.update({ noGapContinuous: enabled })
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

    async function grantPermission() {
        hasPermission = await browser.permissions.request({ origins: sourceOrigins() })
    }

    // Jump from the Library filter to a full source search for the same term: switch to
    // Discover, seed the query, and run it so the results popover opens. Lets the Library
    // filter double as "find something new" when a title isn't in the list yet.
    function searchSourcesFor(term: string) {
        const q = term.trim()
        if (!q) return
        nav.section = "Discover"
        discoverRequest = { search: q }
    }
    // Send the user to the global search prefilled with a suggestion's title so they can
    // add it from whichever mirror carries it.
    function findSuggestion(title: string, searchTitles?: string[]) {
        nav.section = "Discover"
        discoverRequest = { find: title, ...(searchTitles ? { searchTitles } : {}) }
    }

    async function readChapter(chapterUrl: string) {
        // On-site reading: open the chapter on the source itself, not the retired in-app reader.
        openExternal(chapterUrl)
    }

    function filterByTag(tag: string) {
        libraryPage.showOnly({ tag })
        nav.section = "Library"
    }

    async function markCaughtUp(manga: LibraryManga) {
        const read = await catchUp(manga)
        if (!read) return
        const caughtUp = (m: LibraryManga): LibraryManga => ({ ...m, ...read })
        libraryStore.rows = libraryStore.rows.map(m => (m.id === manga.id ? caughtUp(m) : m))
        if (detailManga?.id === manga.id) detailManga = caughtUp(detailManga)
    }

    // Command palette (Ctrl/Cmd-K): jump to a tab or a library title.
    type PaletteItem =
        | { kind: "tab"; label: string; section: Section }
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
        const titles: PaletteItem[] = libraryStore.rows
            .filter(m => m.title.toLowerCase().includes(q))
            .slice(0, 8)
            .map(m => ({ kind: "manga", label: m.title, manga: m }))
        return [...tabs, ...titles]
    })
    function runPalette(item: PaletteItem) {
        if (item.kind === "tab") nav.section = item.section
        else {
            // The palette is a navigation shortcut - jumping to a title should always
            // open it, even if select mode happens to be active in the library view.
            if (libraryPage.selectMode) libraryPage.clearSelection()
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
    let consentAskedFrom = $state.raw<Element | null>(null)
    let consentCard = $state<HTMLElement>()
    const showConsentCard = $derived(
        (nav.section === "Stats" || nav.section === "Settings") &&
            communityProfile !== null &&
            (consentRequested ||
                (communityConfigured &&
                    usageNoticeShown === false &&
                    !consentCardDismissed &&
                    !communityProfile.declined &&
                    communityProfile.consentVersion < CONSENT_VERSION))
    )
    $effect(() => {
        if ((nav.section === "Stats" || nav.section === "Settings") && !communityLoaded) {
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
            return releaseCommunityData(account.syncInUse).then(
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
    function requestCommunityConsent(input: HTMLInputElement) {
        input.checked = false
        consentRequested = true
        consentAskedFrom = document.activeElement
    }
    // The card waits for the profile, which can still be loading when the switch is flipped. By the time it comes the
    // reader may be somewhere else, and a key pressed there must not land on Turn on.
    $effect(() => {
        if (nav.section !== "Settings") consentAskedFrom = null
        if (!consentAskedFrom || !consentCard) return
        const stillThere = document.activeElement === consentAskedFrom
        consentAskedFrom = null
        if (!stillThere) return
        consentCard.scrollIntoView({ block: "nearest" })
        consentCard.querySelector<HTMLButtonElement>(".consent-accept")?.focus()
    })
    // Consent card: Accept turns community on (the handler stamps the consent version and
    // auto-registers a random username), and a toast names the username it was given.
    async function acceptConsent() {
        consentCardDismissed = true
        consentRequested = false
        await toggleCommunity(true)
        if (!communityProfile?.enabled) return
        suggestionsStore.showToast(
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
        if (import.meta.env.FIREFOX && wasOn) await releaseCommunityData(account.syncInUse).catch(() => {})
    }
    async function deleteCommunityData() {
        deleteDataWorking = true
        try {
            const wasOn = communityOptedIn(communityProfile)
            communityProfile = await sendRuntimeMessage<CommunityProfile>({ type: "community:delete-data" })
            if (import.meta.env.FIREFOX && wasOn) await releaseCommunityData(account.syncInUse).catch(() => {})
            deleteDataConfirm = false
        } finally {
            deleteDataWorking = false
        }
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
        for (const m of libraryStore.rows) {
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
    function discoverSimilarTo(title: string) {
        nav.section = "Discover"
        discoverRequest = { similar: title }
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
            communityRegisterError = readableError(e, "Registration failed")
        }
    }

    const sourceMeta = $derived(new Map(sources.list.map(s => [s.id, s])))

    const relinkBySource = $derived(new Map(Object.entries(updateStatus?.needsRelink ?? {})))
    const relinkTotal = $derived([...relinkBySource.values()].reduce((sum, n) => sum + n, 0))
    const updateProblems = $derived(groupUpdateProblems(updateStatus, profileHealth))
    const updatesNeedFixing = $derived(hasFixItWork(updateProblems))
    const fixProblemCount = $derived(countFixProblems(updateProblems, fixHidden))
    const relinkTitleRows = $derived(relinkCandidates(updateProblems))
    const relinkCount = $derived(Math.max(relinkTitleRows.length, relinkTotal))
    const sourcesProblemCount = $derived(Math.max(fixProblemCount, relinkTotal))
    const onFixUpdates = $derived(nav.section === "Sources" && sourcesPage === "fix")
    const notReachedCount = $derived(waitingCount(updateProblems))
    const lastCheckLine = $derived(
        updateStatus?.checkedAt
            ? updateStatus.scheduled
                ? `Last scheduled run ${new Date(updateStatus.checkedAt).toLocaleString()} - ${updateStatus.checked} of ${updateStatus.eligible ?? updateStatus.checked} titles checked, ${updateStatus.updated} updated, ${updateStatus.failed} failed`
                : `Last checked ${new Date(updateStatus.checkedAt).toLocaleString()} - ${updateStatus.updated} updated, ${updateStatus.failed} failed${notReachedCount > 0 ? `, ${notReachedCount} not checked yet` : ""}`
            : ""
    )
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

<BackgroundGate>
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
                        class:active={nav.section === section}
                        aria-current={nav.section === section ? "page" : undefined}
                        onclick={() => (nav.section = section)}>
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
                <div class="scales-indicator" class:unlinked={!account.linked}>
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
                    <span class="scales-count">{account.linked ? account.walletBalance : 0}</span>
                    {#if !account.linked}<span class="scales-state">not linked</span>{/if}
                    <span class="scales-tip" role="tooltip">
                        <strong>Scales</strong> are weeb.ltd reward coins. Earn them by reading and tracking your manga,
                        then spend them in the Scales shop.
                        {#if !account.linked}
                            Join weeb.ltd and link your account below to collect and see your balance.
                        {/if}
                    </span>
                </div>
                <span class="sidebar-version">v{currentVersion}{buildId ? ` · ${buildId}` : ""}</span>
                <button
                    type="button"
                    class="signin-btn signin-footer"
                    class:linked={account.linked}
                    onclick={() => (account.linked ? void openAccount() : startSignIn())}>
                    <NavIcon name={account.linked ? "Account" : "SignIn"} size={16} />
                    <span class="rail-label"
                        >{#if account.linked}{account.profile?.name ?? "Account"}{:else}Sign in{/if}</span>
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

        <main class:full={nav.section === "Discover" || nav.section === "Settings"}>
            {#if !onFixUpdates && siteGateNotice.length > 0}
                {@const waiting = siteGateNotice.reduce((n, row) => n + row.count, 0)}
                <div class="slim-notice" role="status" data-site-gate-notice>
                    <span class="slim-notice-dot" aria-hidden="true"></span>
                    <span class="slim-notice-text"
                        >{waiting === 1 ? "1 title waits" : `${waiting} titles wait`} for a browser check on {siteGateNotice.length ===
                        1
                            ? "1 site"
                            : `${siteGateNotice.length} sites`}.</span>
                    {#if siteGateNotice.length === 1}
                        <button type="button" class="btn-sm" onclick={() => openExternal(siteGateNotice[0]!.openUrl)}
                            >Open site</button>
                    {/if}
                    <button type="button" class="btn-sm btn-outline" onclick={() => openSourcesPage("fix")}
                        >Details</button>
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
                        <button
                            type="button"
                            class="btn-sm btn-outline"
                            onclick={() => (reconnectNoticeDismissed = true)}>Later</button>
                    </div>
                </div>
            {/if}
            {#if SiteAccessNotice && nav.section !== "Settings"}<SiteAccessNotice />{/if}
            {#if account.showSyncDataPrompt}
                <div class="announce announce-warning" role="status">
                    <div class="announce-body">
                        {#if account.syncDataUnsupported}
                            <strong>Update Firefox to sync</strong>
                            <span
                                >This version of Firefox can't ask for the permission to send your reading history, so
                                nothing is sent.</span>
                        {:else}
                            <strong>Firefox needs your permission to sync</strong>
                            <span
                                >Your weeb.ltd account sync, GitHub backup and AniList list sync send your reading
                                history (titles, chapter links and progress). Nothing is sent until you allow it.</span>
                        {/if}
                    </div>
                    {#if !account.syncDataUnsupported}
                        <button type="button" class="btn-sm" onclick={() => void account.allowSyncData()}>Allow</button>
                    {/if}
                </div>
            {/if}
            <UsageNotice onsettings={next => settingsStore.set(next)} onsettled={shown => (usageNoticeShown = shown)} />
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
                        <button type="button" class="consent-accept" onclick={() => void acceptConsent()}
                            >Turn on</button>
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
            <WaitingUpdate bind:version={waitingVersion} />
            {#if firefoxUpdateNudge && extensionUpdate && !waitingVersion}
                <div class="update-banner" role="alert" data-testid="firefox-update-nudge">
                    <span>
                        StoryHoard <strong>v{extensionUpdate.latestVersion}</strong> is ready, but Firefox is waiting for
                        you to approve it.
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
                        {#if account.gistMessage && !account.gistBusy}<br /><span class="muted"
                                >{account.gistMessage}</span
                            >{/if}
                    </span>
                    <button type="button" class="btn-sm" disabled={account.gistBusy} onclick={() => void pullSync()}>
                        {account.gistBusy ? "Restoring…" : "Restore from Gist"}
                    </button>
                    <button type="button" class="btn-outline btn-sm" onclick={() => (restoreBannerDismissed = true)}>
                        Dismiss
                    </button>
                </div>
            {/if}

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
                        aria-expanded={suggestionsStore.menuFor === s.anilistId}
                        onclick={() =>
                            (suggestionsStore.menuFor = suggestionsStore.menuFor === s.anilistId ? null : s.anilistId)}
                        >More ▾</button>
                    {#if suggestionsStore.menuFor === s.anilistId}
                        <div class="sug-menu" role="menu">
                            <button
                                type="button"
                                role="menuitem"
                                onclick={() => {
                                    suggestionsStore.menuFor = null
                                    findSuggestion(s.title, s.searchTitles)
                                }}>Find on a source</button>
                            <button
                                type="button"
                                role="menuitem"
                                onclick={() => void suggestionsStore.quickAdd(s, "read")}>Mark as already read</button>
                            <button
                                type="button"
                                role="menuitem"
                                onclick={() => void suggestionsStore.quickAdd(s, "planning")}
                                >Add to plan-to-read</button>
                            <button
                                type="button"
                                role="menuitem"
                                class="sug-menu-danger"
                                onclick={() => void suggestionsStore.hide(s)}>Not interested</button>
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
            {#if nav.section === "Discover"}
                {#if DiscoverSection}
                    <DiscoverSection
                        library={libraryStore.rows}
                        libraryLoaded={libraryStore.loaded}
                        {hasPermission}
                        {onboardingDismissed}
                        {dismissOnboarding}
                        {onboardGrant}
                        {load}
                        reloadLibraryList={async () => void (await libraryStore.reload())}
                        {read}
                        {readChapter}
                        {coverHue}
                        {coverMode}
                        {openWeebSite}
                        {startSignIn}
                        {genreBreakdown}
                        {sugCard}
                        {sugActions}
                        overlayOpen={paletteOpen || confirmLinkHandle !== null}
                        request={discoverRequest}
                        onrequestdone={() => (discoverRequest = null)} />
                {/if}
            {:else if nav.section === "Library"}
                {#if LibrarySection}
                    <LibrarySection
                        bind:detailManga
                        bind:libScanIds
                        bind:libraryAccessHidden
                        {hasPermission}
                        {autoPauseDays}
                        {windowWidth}
                        {unresolvedIds}
                        {librarySources}
                        {coverSrc}
                        {refreshingCovers}
                        {coverProgress}
                        {libraryAccessShown}
                        {libraryAccessText}
                        {libraryAccessBusy}
                        {libraryAccessNote}
                        getFollowedSiteOrigins={() => followedSiteOrigins}
                        {load}
                        {refresh}
                        {refreshAllSites}
                        {allowLibraryAccess}
                        {backfillCovers}
                        {coverFailed}
                        {coverHue}
                        {read}
                        {rate}
                        {markCaughtUp}
                        {openSeriesPage}
                        {applyCategories}
                        {commitCategories}
                        {removeTag}
                        {filterByTag}
                        {searchSourcesFor}
                        {discoverSimilarTo}
                        {sugCard} />
                {/if}
            {:else if nav.section === "Activity"}
                {#if ActivitySection}
                    <ActivitySection
                        library={libraryStore.rows}
                        {coverSrc}
                        {coverFailed}
                        {autoPauseDays}
                        {checkingUpdates}
                        {updateProgress}
                        {updateProgressPct}
                        {librarySources}
                        {lastCheckLine}
                        {updateStatus}
                        {updatesNeedFixing}
                        {fixProblemCount}
                        {checkForUpdates}
                        {openSourcesPage}
                        {coverHue}
                        {read}
                        {readChapter} />
                {/if}
            {:else if nav.section === "Stats"}
                {#if StatsSection}
                    <StatsSection {statsVersion} {genreBreakdown} {communityProfile} {communitySyncing} {syncNow} />
                {/if}
            {:else if nav.section === "Sources"}
                {#if SourcesSection}
                    <SourcesSection
                        bind:sourcesPage
                        bind:searchDisabledSourceIds
                        library={libraryStore.rows}
                        libraryLoaded={libraryStore.loaded}
                        {remove}
                        {stopChecking}
                        {hasPermission}
                        {grantPermission}
                        {updateStatus}
                        {updateProgress}
                        {profileHealth}
                        {fixProblemCount}
                        {lastCheckLine}
                        {relinkBySource}
                        {relinkTitleRows}
                        {relinkCount}
                        {relinkTotal}
                        {updateIntervalSelection}
                        {updateLogCopyState}
                        {copyUpdateFailureLog}
                        findOn={sourcesFindOn}
                        onfindstarted={() => (sourcesFindOn = null)}
                        showLibraryFor={id => {
                            libraryPage.showOnly({ source: id })
                            nav.section = "Library"
                        }} />
                {/if}
            {:else if nav.section === "Data"}
                {#if DataSection}
                    <DataSection
                        library={libraryStore.rows}
                        {load}
                        {refresh}
                        {backfillCovers}
                        {scheduleLoad}
                        {startSignIn}
                        {openAccount}
                        {pullSync}
                        {openSourcesPage}
                        {backupsVersion}
                        bind:importWorking
                        bind:reconcileIds
                        bind:libScanIds />
                {/if}
            {:else if SettingsSection}
                <SettingsSection
                    jumpTo={settingsJump}
                    onjumped={() => (settingsJump = null)}
                    onlibrarycleared={() => (libraryStore.rows = [])}
                    {startSignIn}
                    {updateIntervalSelection}
                    {updateIntervalSaved}
                    {changeUpdateInterval}
                    {noGapSelection}
                    {noGapSelectionSaved}
                    {changeNoGapContinuous}
                    {autoPauseDays}
                    {changeAutoPauseDays}
                    {canSelfUpdate}
                    {extensionUpdate}
                    {checkingExtUpdate}
                    {checkForExtensionUpdate}
                    {usageDataGranted}
                    {setUsageAnalytics}
                    reloadLibrary={load}
                    {communityProfile}
                    bind:communityUsernameInput
                    {communityRegisterError}
                    {registerCommunity}
                    {toggleCommunity}
                    {requestCommunityConsent}
                    bind:deleteDataConfirm
                    {deleteDataWorking}
                    {deleteCommunityData} />
            {/if}
        </main>
    </div>
</BackgroundGate>

<!-- Drawers, dialogs and toasts sit outside the gate, so they wait with the page while it is blocked. -->
{#if !backgroundStatus.blocking}
    {#if detailManga}
        {#if TitleDrawer}
            <TitleDrawer
                bind:library={libraryStore.rows}
                bind:detailManga
                bind:openSourceError
                {updateStatus}
                {hasPermission}
                {autoPauseDays}
                {coverSrc}
                {refreshingCovers}
                {sourcesRefresh}
                {trackingOnlySourceIds}
                {load}
                {coverFailed}
                {coverHue}
                {rate}
                {markCaughtUp}
                {remove}
                {addTags}
                {removeTag}
                {filterByTag}
                {discoverSimilarTo}
                {openInReader}
                {openInBrowser}
                {openChangeSource} />
        {/if}
    {/if}

    {#if suggestionsStore.toast}
        <div class="sug-toast" role="status" aria-live="polite">
            <span>{suggestionsStore.toast}</span>
            {#if suggestionsStore.toastAction}
                <button
                    type="button"
                    class="sug-toast-action"
                    onclick={() => {
                        suggestionsStore.toastAction?.run()
                        suggestionsStore.toast = ""
                        suggestionsStore.toastAction = null
                    }}>{suggestionsStore.toastAction.label}</button>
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
{/if}
