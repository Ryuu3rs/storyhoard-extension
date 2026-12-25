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
import { parseRuntimeRequest, type RuntimeRequest, type RuntimeResponse } from "../src/runtime"
import { searchMangaStreaming } from "../src/features/sources/sources"
import { success, failure, type HandlerContext } from "../src/background/handler-types"
import { clearAddedBadge, ADD_BADGE_ALARM_NAME, repairSiteWideStubs } from "../src/features/on-page/capture"
import { closeTab, handleTabUpdated, listenForTabUpdates, replaceTab } from "../src/features/on-page/tab-updated"
import { startVisits } from "../src/features/on-page/unrecorded-visits"
import { onPermissionsAdded } from "../src/features/on-page/follow-all"
import { noteSiteAccess } from "../src/features/sources/site-approvals"
import { onSiteGrantAdded } from "../src/features/sources/site-grant"
import { applyClientIdentityRule } from "../src/background/client-identity"
import { applyImageRefererRule } from "../src/background/image-referer"
import { applyCoverCookieRules } from "../src/background/cover-cookies"
import { beginUserSourcesInit, userSourcesReady, userSourcesRegistered } from "../src/background/user-sources-ready"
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
import { diag } from "../src/core/log"
import { installWorkerPerf, markGateOpen, perfMark, recordHandler } from "../src/dev/perf/harness"

// One startup step. A step that throws (an API this browser does not have, a listener it rejects) or whose
// promise rejects is logged by name and skipped, so it costs only its own feature and the rest of startup
// still runs. The step runs synchronously, so a listener it adds is still added at the worker's top level.
// Resolves with whether the step succeeded.
function startStep(name: string, run: () => unknown): Promise<boolean> {
    try {
        return Promise.resolve(run()).then(
            () => true,
            error => {
                diag.error("startup", `${name} failed`, error)
                return false
            }
        )
    } catch (error) {
        diag.error("startup", `${name} failed`, error)
        return Promise.resolve(false)
    }
}

function answerMessage(message: unknown, sender: HandlerContext["sender"]): Promise<RuntimeResponse> {
    return (async () => {
        try {
            const request = parseRuntimeRequest(message)
            // Content scripts run inside pages we do not control, so they only reach the few messages
            // the reader panel and the weeb.ltd bridge need.
            assertSenderMayRequest(request, sender, browser.runtime.getURL(""))
            // A worker woken by this message must finish re-registering the added sources before
            // any handler decides whether a page or a library row belongs to a known source. The gate
            // never rejects and opens after a timeout, so a failed or stuck registration still answers.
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
}

type Port = Parameters<Parameters<typeof browser.runtime.onConnect.addListener>[0]>[0]

// Streaming search via long-lived port so the UI can show results per-source
// as each adapter settles instead of waiting for all to finish.
function acceptSearchPort(port: Port): void {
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
    // The page may close at any moment, and a closed port throws on postMessage.
    const post = (controller: AbortController, message: Record<string, unknown>): void => {
        if (controller.signal.aborted) return
        try {
            port.postMessage(message)
        } catch {
            controller.abort()
        }
    }
    port.onMessage.addListener((msg: { type: string; query: string }) => {
        if (msg.type !== "manga:search" || !msg.query) return
        activeController?.abort()
        const controller = new AbortController()
        activeController = controller
        void Promise.all([userSourcesReady(), getSettings()])
            .then(([, settings]) => {
                if (controller.signal.aborted) return
                const excluded = new Set(settings.searchDisabledSourceIds)
                const searchable = sourceRegistry.list().filter(a => !!a.search && !excluded.has(a.manifest.id))
                post(controller, { type: "start", total: searchable.length })
                searchMangaStreaming(
                    msg.query,
                    (results, sourceId) => post(controller, { type: "partial", results, sourceId }),
                    () => post(controller, { type: "done" }),
                    controller.signal,
                    excluded,
                    sourceId => post(controller, { type: "settled", sourceId })
                )
            })
            .catch((error: unknown) => {
                // Without an answer the search page would wait forever, so it is told the search is over.
                console.warn("[StoryHoard] Search could not start", error)
                post(controller, { type: "done" })
            })
    })
    port.onDisconnect.addListener(() => {
        activeController?.abort()
        activeController = null
    })
}

function armAlarms(): void {
    void startStep("update alarm", configureUpdateAlarm)
    void startStep("sync alarm", configureSyncAlarm)
    void startStep("community alarm", configureCommunityAlarm)
    void startStep("account alarm", configureAccountAlarm)
    void startStep("AniList alarm", configureAniListAlarm)
    void startStep("backup alarm", async () => configureBackupAlarm((await getSettings()).autoBackup))
    void startStep("extension-update alarm", configureExtensionUpdateAlarm)
    void startStep("analytics alarm", configureAnalyticsAlarm)
    void startStep("official-sites alarm", configureOfficialSitesAlarm)
}

// One-time, additive seed of generic-engine profiles for the sources in THIS library (see
// src/features/sources/seed-register.ts). A failure must never break install/update housekeeping.
const migrationSeed = (): Promise<boolean> => startStep("source migration seed", runSourceMigrationSeed)

export default defineBackground(() => {
    if (import.meta.env.PERF_HARNESS) void startStep("perf harness", () => installWorkerPerf(db, browser))
    // Every page, the popup and the on-page panel reach the worker only through these two listeners, so
    // they are added first and outside any step: a later step that throws must never leave the pages
    // talking to nothing (they would show an empty library to a user whose data is intact).
    browser.runtime.onMessage.addListener(answerMessage)
    browser.runtime.onConnect.addListener(acceptSearchPort)

    void startStep("change notices to pages", () => forwardChangesToPages(changeBus))
    void startStep("settled-title watch", watchSettledTitles)
    void startStep("storage lock", lockStorageToExtension)
    void startStep("protected store", protectedStoreReady)
    // The in-memory registry is rebuilt on every worker start (including an idle wake), so profile
    // registration starts first and every tab/message handler waits on this promise before it consults the
    // registry. Without the wait, a worker woken by a navigation sees an already-added site as unknown.
    // initUserSources re-registers every stored profile, seeded ones included; a bundled adapter is never
    // displaced. Each piece settles on its own, so one failing piece neither stops the others nor opens
    // the gate before they finish. The gate counts as registered only when the added sources did.
    void startStep("source registration gate", () =>
        beginUserSourcesInit(async () => {
            const [added] = await Promise.all([
                startStep("added sources", initUserSources),
                startStep("client identity rule", applyClientIdentityRule),
                startStep("image referer rule", applyImageRefererRule),
                startStep("cover cookie rules", applyCoverCookieRules),
                startStep("site sessions", loadSiteSessions)
            ])
            return added
        })
    )
    if (import.meta.env.PERF_HARNESS) void userSourcesReady().then(() => markGateOpen("amr:gate-open"))
    // A worker killed mid-fetch never closed its hidden fetch tabs; this worker closes them.
    void startStep("leftover fetch tabs", closeLeftoverInternalTabs)
    // Nor did it mark its update check as ended, so a page would wait for that check for ever.
    void startStep("stale update progress", clearStaleUpdateProgress)
    void startStep("analytics prune", pruneAnalyticsIfOverdue)
    // The repair reads only the library, never a site. It still waits for a start where the added sources loaded,
    // so it never removes anything while the worker started broken.
    void startStep("site-wide placeholder repair", async () => {
        if (await userSourcesRegistered()) await repairSiteWideStubs()
    })

    // When an extension update is downloaded and waiting, the browser holds it back
    // until the worker goes idle. A long rate-limited update check keeps the worker
    // busy for minutes, deferring the update - and force-updating mid-check could wedge
    // the install until a full restart. Aborting the check lets the worker idle so the
    // browser applies the pending update on its own, at a safe point. We deliberately do
    // NOT call runtime.reload() here: a forced reload would abort an in-flight import,
    // restore, or sync-pull (silently rolling the whole transaction back) and tear down
    // any open reader/dashboard tabs mid-use. Letting the browser's own hold-until-idle
    // apply the update avoids yanking active work; clearStaleUpdateProgress then resets
    // any progress record the killed check left behind.
    void startStep("update-available listener", () =>
        browser.runtime.onUpdateAvailable.addListener(() => {
            // Latch first (persistent), then abort. abortLongRunningTasks only stops a task
            // that is running RIGHT NOW; the latch also blocks the NEXT alarm-driven check or
            // backfill from starting, so an update that arrives while idle isn't re-deferred
            // by a fresh long loop. Cleared on the next onStartup/onInstalled.
            void startStep("pending-update latch", markUpdatePending)
            void startStep("abort long tasks", abortLongRunningTasks)
            void startStep("abort AniList sync", abortAniListSync)
        })
    )

    void startStep("install listener", () =>
        browser.runtime.onInstalled.addListener(details => {
            // The new version is now running, so any pending-update latch has served its
            // purpose - clear it before the backfill reads it, or a leftover flag would skip
            // the backfill forever.
            armAlarms()
            void startStep("official-sites refresh", refreshOfficialSites)
            // force=true: bypass 24h throttle and clear stale banner on every install/update
            void startStep("extension-update check", () => checkExtensionUpdate(true))
            if (details.reason === "install") {
                // H34 onboarding funnel + welcome flow, on a genuine first install only (never a browser
                // or shared-module update). openWelcomeOnInstall is itself gated on the linkHandoff flag
                // and skips a reinstall over an existing linked profile.
                void startStep("install event", () => recordAnalyticsEvent({ event: "install", ts: Date.now() }))
                void startStep("welcome page", openWelcomeOnInstall)
                if (import.meta.env.FIREFOX) void startStep("install data choice", noteInstallDataChoice)
            }
            if (details.reason === "update") {
                void startStep("stale analytics install id", dropStaleAnalyticsInstallId)
                void startStep("usage window restart", restartUsageWindowOnUpdate)
                // Snapshot the library the first time a new version runs, so a bad update (or
                // a migration/sync that goes wrong afterwards) is always recoverable from
                // Data -> Restore. The browser can't run our code BEFORE it swaps in the new
                // version, so this first-run snapshot is the earliest safe point. Chain the
                // genre backfill AFTER the snapshot resolves so the backfill's writes don't
                // race the snapshot's read of the same tables (Bug 23).
                void startStep("pre-update snapshot and backfill", () =>
                    createBackup("pre-update")
                        .then(
                            () => true,
                            () => false
                        )
                        // Sample cleanup and the seed run AFTER the snapshot, so the pre-update backup captures
                        // the untouched library.
                        .then(backedUp => removeUntouchedSamples({ backedUp }))
                        .catch(error => diag.error("startup", "Sample library cleanup failed", error))
                        .then(() => migrationSeed())
                        .then(() => clearUpdatePending())
                        .then(() => backfillMangaGenres())
                )
            } else {
                void migrationSeed()
                void startStep("genre backfill", () => clearUpdatePending().then(() => backfillMangaGenres()))
            }
        })
    )

    // Firefox's data permission turned back on (from its add-on permissions page or the Settings toggle) starts
    // a new analytics window, so usage recorded while it was off is never sent.
    void startStep("data permission listener", () =>
        browser.permissions.onAdded.addListener(added => {
            const categories = (added as { data_collection?: string[] }).data_collection ?? []
            if (categories.includes("technicalAndInteraction")) void startStep("usage window", restartUsageWindow)
        })
    )
    void startStep("follow-all permission listener", () => browser.permissions.onAdded.addListener(onPermissionsAdded))
    void startStep("site grant listener", () => browser.permissions.onAdded.addListener(onSiteGrantAdded))
    // Access taken back in the browser's settings is noted when it happens, not only at the next start.
    const noteAccess = () => void startStep("site access record", noteSiteAccess)
    void startStep("access record added listener", () => browser.permissions.onAdded.addListener(noteAccess))
    void startStep("access record removed listener", () => browser.permissions.onRemoved.addListener(noteAccess))
    // The site-off titles are kept until the library or site access changes.
    void startStep("site access added listener", () => browser.permissions.onAdded.addListener(siteAccessChanged))
    void startStep("site access removed listener", () => browser.permissions.onRemoved.addListener(siteAccessChanged))

    // Re-arm alarms on browser startup in case they were cleared (profile wipe,
    // browser crash, edge-case alarm storage corruption). onInstalled only fires
    // on install/update, so without this, a lost alarm silently breaks until the
    // next extension update.
    void startStep("browser startup listener", () =>
        browser.runtime.onStartup.addListener(() => {
            void startStep("leftover fetch tabs", closeLeftoverInternalTabs)
            armAlarms()
            void startStep("official-sites refresh", refreshOfficialSites)
            void startStep("extension-update check", () => checkExtensionUpdate())
            // Clear any stale pending-update latch before the backfill reads it (the update
            // applied, or was abandoned when the browser restarted), so a leftover flag can't
            // skip the backfill forever.
            void startStep("genre backfill", () => clearUpdatePending().then(() => backfillMangaGenres()))
            void migrationSeed()
            // Clear any "ADD" badge left stuck by a capture whose clear-timeout never ran
            // because the worker was suspended.
            void startStep("added badge clear", clearAddedBadge)
        })
    )

    void startStep("alarm listener", () =>
        browser.alarms.onAlarm.addListener(alarm => {
            // Every alarm dispatch is a fire-and-forget async call in the service worker: a
            // rejection (e.g. a transient IndexedDB/storage read failing before the routine's own
            // try) would otherwise surface as an unhandled promise rejection. Wrap each uniformly
            // so one flaky read is logged, not thrown into the SW's global handler.
            const guard = (name: string, run: () => Promise<unknown>) =>
                void run().catch(error => console.error(`[StoryHoard] Scheduled ${name} crashed`, error))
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
    )

    // Clicking a "new chapters" notification opens the library so the user can jump in.
    // Focus an existing dashboard tab instead of stacking up a fresh one on every click
    // (mirrors the reader's goToApp existing-tab logic).
    void startStep("notification click listener", () =>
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
                            // Firefox for Android has no windows API.
                            await browser.windows?.update(existingTab.windowId, { focused: true })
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
    )

    // No URL filter on either browser (see listenForTabUpdates). captureChapter ignores non-source URLs
    // internally.
    void startStep("tab update listener", () =>
        listenForTabUpdates((tabId, changeInfo, tab) => {
            void handleTabUpdated(tabId, changeInfo, tab).catch(error => {
                console.warn("[StoryHoard] Tab update handling failed", error)
            })
        })
    )
    void startStep("tab close listener", () => browser.tabs.onRemoved.addListener(closeTab))
    // Not every browser swaps tabs.
    void startStep("tab replace listener", () =>
        browser.tabs.onReplaced?.addListener((added, removed) => {
            void replaceTab(added, removed).catch(error => {
                console.warn("[StoryHoard] Tab update handling failed", error)
            })
        })
    )
    void startStep("open chapter pages", startVisits)
    if (import.meta.env.PERF_HARNESS) perfMark("amr:sw-eval-end")
})
