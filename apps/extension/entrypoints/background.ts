// Side-effect-only import, deliberately first: @amr/contracts/src/domain.ts's
// disableZodEvalProbe() disables zod's eval capability probe (which otherwise
// trips a CSP console warning under MV3's `script-src 'self'`) and runs once
// at that module's own top level, as a side effect of importing it - no call
// needed here. Declaring the import first guarantees @amr/contracts evaluates
// before @amr/sources (imported next) constructs its own schemas - see
// packages/sources/src/mangadex.ts, which builds zod schemas without
// importing @amr/contracts. Per ES module evaluation order, a module's
// *imports* (unlike its own plain statements) always evaluate before any
// subsequent sibling import, so import declaration order is what matters.
import "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { parseRuntimeRequest, type RuntimeRequest } from "../src/runtime"
import { searchMangaStreaming } from "../src/features/sources/sources"
import { success, failure, type HandlerContext } from "../src/background/handler-types"
import { clearAddedBadge, ADD_BADGE_ALARM_NAME, repairSiteWideStubs } from "../src/features/on-page/capture"
import { handleTabUpdated, forgetTab, listenForTabUpdates } from "../src/features/on-page/tab-updated"
import { onPermissionsAdded } from "../src/features/on-page/follow-all"
import { onSiteGrantAdded } from "../src/features/sources/site-grant"
import { applyClientIdentityRule } from "../src/background/client-identity"
import { applyImageRefererRule } from "../src/background/image-referer"
import { applyCoverCookieRules } from "../src/background/cover-cookies"
import { beginUserSourcesInit, userSourcesReady } from "../src/background/user-sources-ready"
import { NEW_CHAPTERS_NOTIFICATION_ID } from "../src/features/updates/notifications"
import { db } from "../src/core/db/database"
import { createBackup } from "../src/core/repositories/backups"
import { recordAnalyticsEvent } from "../src/core/repositories/analytics"
import { openWelcomeOnInstall } from "../src/features/account-sync/link-handoff"
import { runSourceMigrationSeed } from "../src/features/sources/seed-register"
import { removeUntouchedSamples } from "../src/features/library/sample-cleanup"
import { noteInstallDataChoice } from "../src/features/community/community"
import {
    updateAlarmName,
    updateContinueAlarmName,
    communityAlarmName,
    syncAlarmName,
    anilistAlarmName,
    extensionUpdateAlarmName,
    backupAlarmName,
    accountAlarmName,
    analyticsAlarmName,
    officialSitesAlarmName,
    configureAccountAlarm,
    configureUpdateAlarm,
    configureSyncAlarm,
    configureCommunityAlarm,
    configureAniListAlarm,
    configureBackupAlarm,
    configureExtensionUpdateAlarm,
    configureAnalyticsAlarm,
    configureOfficialSitesAlarm
} from "../src/background/alarms"
import { refreshOfficialSites } from "../src/features/sources/official-sources"
import { pruneAnalyticsIfOverdue, runAnalyticsAlarm } from "../src/features/stats/analytics-flush"
import { dropStaleAnalyticsInstallId, restartUsageWindowOnUpdate } from "../src/features/stats/analytics-usage"
import { restartUsageWindow } from "../src/core/usage-window"
import { initUserSources } from "../src/features/sources/arch-sources"
import { loadSiteSessions } from "../src/features/sources/site-session"
import {
    checkScheduledUpdates,
    checkExtensionUpdate,
    backfillMangaGenres,
    clearStaleUpdateProgress,
    abortLongRunningTasks,
    markUpdatePending,
    clearUpdatePending,
    siteAccessChanged,
    watchSettledTitles
} from "../src/features/updates/handlers"
import { runCommunitySync } from "../src/features/community/handlers"
import { runAccountSync } from "../src/features/account-sync/account-handlers"
import { runAniListSync, abortAniListSync } from "../src/features/anilist/handlers"
import { autoPush, runAutoBackup } from "../src/features/data-sync/data-sync-settings-handlers"
import { getSettings } from "../src/settings"
import { handlers } from "../src/background/dispatch"
import { changeBus, forwardChangesToPages } from "../src/core/events"
import { assertSenderMayRequest, fromExtensionOrigin } from "../src/background/sender-gate"
import { closeLeftoverInternalTabs } from "../src/features/sources/tab-fetch"
import { lockStorageToExtension } from "../src/background/storage-access"
import { protectedStoreReady } from "../src/core/protected-store"
import { installWorkerPerf, markGateOpen, perfMark, recordHandler } from "../src/dev/perf/harness"

export default defineBackground(() => {
    if (import.meta.env.PERF_HARNESS) installWorkerPerf(db, browser)
    forwardChangesToPages(changeBus)
    watchSettledTitles()
    void lockStorageToExtension()
    void protectedStoreReady().catch(error => console.error("[AMR] Could not open the protected store", error))
    // The in-memory registry is rebuilt on every worker start (including an idle wake), so profile
    // registration starts first and every tab/message handler below waits on this promise before it
    // consults the registry. Without the wait, a worker woken by a navigation sees an already-added
    // site as unknown. initUserSources re-registers every stored profile, seeded ones included; a bundled
    // adapter is never displaced.
    beginUserSourcesInit(() =>
        Promise.all([
            initUserSources(),
            applyClientIdentityRule(),
            applyImageRefererRule(),
            applyCoverCookieRules(),
            loadSiteSessions()
        ])
    )
    if (import.meta.env.PERF_HARNESS) void userSourcesReady().then(() => markGateOpen("amr:gate-open"))
    // A worker killed mid-fetch never closed its hidden fetch tabs; this worker closes them.
    void closeLeftoverInternalTabs()
    void pruneAnalyticsIfOverdue().catch(error => console.warn("[AMR] Analytics prune check failed", error))
    void userSourcesReady()
        .then(repairSiteWideStubs)
        .catch(error => console.warn("[AMR] Site-wide placeholder repair failed", error))

    // When an extension update is downloaded and waiting, the browser holds it back
    // until the worker goes idle. A long rate-limited update check keeps the worker
    // busy for minutes, deferring the update - and force-updating mid-check could wedge
    // the install until a full restart. Aborting the check lets the worker idle so the
    // browser applies the pending update on its own, at a safe point. We deliberately do
    // NOT call runtime.reload() here: a forced reload would abort an in-flight import,
    // restore, or sync-pull (silently rolling the whole transaction back) and tear down
    // any open reader/dashboard tabs mid-use. Letting the browser's own hold-until-idle
    // apply the update avoids yanking active work; onStartup's clearStaleUpdateProgress
    // then resets any progress record the killed check left behind.
    browser.runtime.onUpdateAvailable.addListener(() => {
        // Latch first (persistent), then abort. abortLongRunningTasks only stops a task
        // that is running RIGHT NOW; the latch also blocks the NEXT alarm-driven check or
        // backfill from starting, so an update that arrives while idle isn't re-deferred
        // by a fresh long loop. Cleared on the next onStartup/onInstalled.
        void markUpdatePending()
        abortLongRunningTasks()
        abortAniListSync()
    })

    // One-time, additive seed of generic-engine profiles for the sources in THIS library (see
    // src/features/sources/seed-register.ts). A failure must never break install/update housekeeping.
    const migrationSeed = (): Promise<void> =>
        runSourceMigrationSeed().then(
            () => undefined,
            error => console.error("[AMR] Source migration seed failed", error)
        )

    browser.runtime.onInstalled.addListener(details => {
        // The new version is now running, so any pending-update latch has served its
        // purpose - clear it before the backfill reads it, or a leftover flag would skip
        // the backfill forever.
        void clearStaleUpdateProgress()
        void configureUpdateAlarm()
        void configureSyncAlarm()
        void configureCommunityAlarm()
        void configureAccountAlarm()
        void configureAniListAlarm()
        void getSettings().then(settings => configureBackupAlarm(settings.autoBackup))
        void configureExtensionUpdateAlarm()
        void configureAnalyticsAlarm()
        void configureOfficialSitesAlarm()
        void refreshOfficialSites()
        // force=true: bypass 24h throttle and clear stale banner on every install/update
        void checkExtensionUpdate(true)
        if (details.reason === "install") {
            // H34 onboarding funnel + welcome flow, on a genuine first install only (never a browser
            // or shared-module update). openWelcomeOnInstall is itself gated on the linkHandoff flag
            // and skips a reinstall over an existing linked profile.
            void recordAnalyticsEvent({ event: "install", ts: Date.now() })
            void openWelcomeOnInstall()
            if (import.meta.env.FIREFOX) void noteInstallDataChoice()
        }
        if (details.reason === "update") {
            void dropStaleAnalyticsInstallId().catch(() => undefined)
            void restartUsageWindowOnUpdate().catch(() => undefined)
            // Snapshot the library the first time a new version runs, so a bad update (or
            // a migration/sync that goes wrong afterwards) is always recoverable from
            // Data -> Restore. The browser can't run our code BEFORE it swaps in the new
            // version, so this first-run snapshot is the earliest safe point. Chain the
            // genre backfill AFTER the snapshot resolves so the backfill's writes don't
            // race the snapshot's read of the same tables (Bug 23).
            void createBackup("pre-update")
                .then(
                    () => true,
                    () => false
                )
                // Sample cleanup and the seed run AFTER the snapshot, so the pre-update backup captures the
                // untouched library.
                .then(backedUp => removeUntouchedSamples({ backedUp }))
                .catch(error => console.error("[AMR] Sample library cleanup failed", error))
                .then(() => migrationSeed())
                .then(() => clearUpdatePending())
                .then(() => backfillMangaGenres())
        } else {
            void migrationSeed()
            void clearUpdatePending().then(() => backfillMangaGenres())
        }
    })

    // Firefox's data permission turned back on (from its add-on permissions page or the Settings toggle) starts
    // a new analytics window, so usage recorded while it was off is never sent.
    browser.permissions.onAdded.addListener(added => {
        const categories = (added as { data_collection?: string[] }).data_collection ?? []
        if (categories.includes("technicalAndInteraction")) void restartUsageWindow()
    })
    browser.permissions.onAdded.addListener(onPermissionsAdded)
    browser.permissions.onAdded.addListener(onSiteGrantAdded)
    // The site-off titles are kept until the library or site access changes.
    browser.permissions.onAdded.addListener(siteAccessChanged)
    browser.permissions.onRemoved.addListener(siteAccessChanged)

    // Re-arm alarms on browser startup in case they were cleared (profile wipe,
    // browser crash, edge-case alarm storage corruption). onInstalled only fires
    // on install/update, so without this, a lost alarm silently breaks until the
    // next extension update.
    browser.runtime.onStartup.addListener(() => {
        void closeLeftoverInternalTabs()
        void clearStaleUpdateProgress()
        void configureUpdateAlarm()
        void configureSyncAlarm()
        void configureCommunityAlarm()
        void configureAccountAlarm()
        void configureAniListAlarm()
        void getSettings().then(settings => configureBackupAlarm(settings.autoBackup))
        void configureExtensionUpdateAlarm()
        void configureAnalyticsAlarm()
        void configureOfficialSitesAlarm()
        void refreshOfficialSites()
        void checkExtensionUpdate()
        // Clear any stale pending-update latch before the backfill reads it (the update
        // applied, or was abandoned when the browser restarted), so a leftover flag can't
        // skip the backfill forever.
        void clearUpdatePending().then(() => backfillMangaGenres())
        void migrationSeed()
        // Clear any "ADD" badge left stuck by a capture whose clear-timeout never ran
        // because the worker was suspended.
        void clearAddedBadge()
    })

    browser.alarms.onAlarm.addListener(alarm => {
        // Every alarm dispatch is a fire-and-forget async call in the service worker: a
        // rejection (e.g. a transient IndexedDB/storage read failing before the routine's own
        // try) would otherwise surface as an unhandled promise rejection. Wrap each uniformly
        // so one flaky read is logged, not thrown into the SW's global handler.
        const guard = (name: string, run: () => Promise<unknown>) =>
            void run().catch(error => console.error(`[AMR] Scheduled ${name} crashed`, error))
        if (alarm.name === updateAlarmName || alarm.name === updateContinueAlarmName)
            guard("update check", checkScheduledUpdates)
        if (alarm.name === communityAlarmName) guard("community sync", runCommunitySync)
        if (alarm.name === accountAlarmName) guard("account sync", runAccountSync)
        if (alarm.name === syncAlarmName) guard("gist auto-push", autoPush)
        if (alarm.name === anilistAlarmName) guard("AniList sync", runAniListSync)
        if (alarm.name === extensionUpdateAlarmName) guard("extension-update check", checkExtensionUpdate)
        if (alarm.name === backupAlarmName) guard("auto-backup", runAutoBackup)
        if (alarm.name === analyticsAlarmName) guard("usage analytics", runAnalyticsAlarm)
        if (alarm.name === officialSitesAlarmName) guard("official-sites refresh", refreshOfficialSites)
        if (alarm.name === ADD_BADGE_ALARM_NAME) guard("badge clear", clearAddedBadge)
    })

    // Clicking a "new chapters" notification opens the library so the user can jump in.
    // Focus an existing dashboard tab instead of stacking up a fresh one on every click
    // (mirrors the reader's goToApp existing-tab logic).
    browser.notifications.onClicked.addListener(id => {
        if (id !== NEW_CHAPTERS_NOTIFICATION_ID) return
        void (async () => {
            const appUrl = browser.runtime.getURL("/app.html")
            try {
                const existing = await browser.tabs.query({ url: `${appUrl}*` })
                const existingTab = existing.find(t => t.id !== undefined)
                if (existingTab?.id !== undefined) {
                    await browser.tabs.update(existingTab.id, { active: true })
                    if (existingTab.windowId !== undefined) {
                        await browser.windows.update(existingTab.windowId, { focused: true })
                    }
                } else {
                    await browser.tabs.create({ url: appUrl })
                }
            } catch {
                await browser.tabs.create({ url: appUrl }).catch(() => {})
            }
            await browser.notifications.clear(id)
        })()
    })

    // No URL filter on either browser (see listenForTabUpdates). captureChapter ignores non-source URLs
    // internally.
    listenForTabUpdates((tabId, changeInfo, tab) => {
        void handleTabUpdated(tabId, changeInfo, tab).catch(error => {
            console.warn("[AMR] Tab update handling failed", error)
        })
    })
    browser.tabs.onRemoved.addListener(forgetTab)

    // Streaming search via long-lived port so the UI can show results per-source
    // as each adapter settles instead of waiting for all to finish.
    browser.runtime.onConnect.addListener(port => {
        if (port.name !== "search-stream") return
        // Only the extension's own search page streams searches; a content script would drive requests to
        // every source from whatever page it runs on.
        if (!fromExtensionOrigin(port.sender, browser.runtime.getURL(""))) {
            port.disconnect()
            return
        }
        // The controller for the current query on this port. A new query aborts the
        // previous one so its late partials are dropped instead of interleaving with the
        // fresh results; a disconnect (search UI closed) aborts it so in-flight adapter
        // work stops feeding a dead port.
        let activeController: AbortController | null = null
        port.onMessage.addListener((msg: { type: string; query: string }) => {
            if (msg.type !== "manga:search" || !msg.query) return
            activeController?.abort()
            const controller = new AbortController()
            activeController = controller
            void Promise.all([userSourcesReady(), getSettings()]).then(([, settings]) => {
                if (controller.signal.aborted) return
                const excluded = new Set(settings.searchDisabledSourceIds)
                const searchable = sourceRegistry.list().filter(a => !!a.search && !excluded.has(a.manifest.id))
                port.postMessage({ type: "start", total: searchable.length })
                searchMangaStreaming(
                    msg.query,
                    (results, sourceId) => {
                        if (controller.signal.aborted) return
                        try {
                            port.postMessage({ type: "partial", results, sourceId })
                        } catch {
                            // port may have disconnected
                        }
                    },
                    () => {
                        if (controller.signal.aborted) return
                        try {
                            port.postMessage({ type: "done" })
                        } catch {
                            // port may have disconnected
                        }
                    },
                    controller.signal,
                    excluded,
                    sourceId => {
                        if (controller.signal.aborted) return
                        try {
                            port.postMessage({ type: "settled", sourceId })
                        } catch {
                            // port may have disconnected
                        }
                    }
                )
            })
        })
        port.onDisconnect.addListener(() => {
            activeController?.abort()
            activeController = null
        })
    })

    browser.runtime.onMessage.addListener((message, sender) => {
        return (async () => {
            try {
                const request = parseRuntimeRequest(message)
                // Content scripts run inside pages we do not control, so they only reach the few messages
                // the reader panel and the weeb.ltd bridge need.
                assertSenderMayRequest(request, sender, browser.runtime.getURL(""))
                // A worker woken by this message must finish re-registering the added sources before
                // any handler decides whether a page or a library row belongs to a known source.
                await userSourcesReady()
                const handler = handlers[request.type]
                const ctx: HandlerContext = { sender }
                const started = import.meta.env.PERF_HARNESS ? performance.now() : 0
                const data = await (handler as (r: RuntimeRequest, c: HandlerContext) => Promise<unknown>)(request, ctx)
                if (import.meta.env.PERF_HARNESS) recordHandler(request.type, performance.now() - started, data, true)
                return success(data)
            } catch (error) {
                if (import.meta.env.PERF_HARNESS)
                    recordHandler(String((message as { type?: unknown })?.type), 0, null, false)
                return failure(error)
            }
        })()
    })
    if (import.meta.env.PERF_HARNESS) perfMark("amr:sw-eval-end")
})
