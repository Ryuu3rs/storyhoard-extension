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
import { parseRuntimeRequest, type RuntimeResponse } from "../src/runtime"
import { searchMangaStreaming } from "../src/features/sources/sources"
import { success, failure, type HandlerContext } from "../src/background/handler-types"
import {
    ADD_BADGE_ALARM_NAME,
    cleanSavedNames,
    clearAddedBadge,
    repairSiteWideStubs
} from "../src/features/on-page/capture"
import { closeTab, handleTabUpdated, listenForTabUpdates, replaceTab } from "../src/features/on-page/tab-updated"
import { startVisits } from "../src/features/on-page/unrecorded-visits"
import { onPermissionsAdded } from "../src/features/on-page/follow-all"
import { renewOpenPanels } from "../src/features/on-page/panel-injection"
import { noteSiteAccess } from "../src/features/sources/site-approvals"
import { onSiteGrantAdded } from "../src/features/sources/site-grant"
import { applyClientIdentityRule } from "../src/background/client-identity"
import { applyImageRefererRule } from "../src/background/image-referer"
import { applyCoverCookieRules } from "../src/background/cover-cookies"
import { beginUserSourcesInit, userSourcesReady, userSourcesRegistered } from "../src/background/user-sources-ready"
import { keepNotice, NEW_CHAPTERS_NOTIFICATION_ID, showKeptNotice } from "../src/features/updates/notifications"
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
    alarmsLost,
    noteJobRun,
    configureAccountAlarm,
    configureUpdateAlarm,
    scheduleUpdateContinuation,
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
import { initUserSources, registerReturnedSites } from "../src/features/sources/arch-sources"
import { loadSiteSessions } from "../src/features/sources/site-session"
import {
    checkScheduledUpdates,
    checkExtensionUpdate,
    backfillMangaGenres,
    clearStaleUpdateProgress,
    siteAccessChanged,
    watchSettledTitles
} from "../src/features/updates/handlers"
import { runCommunitySync } from "../src/features/community/handlers"
import { runAccountSync } from "../src/features/account-sync/account-handlers"
import { runDueAniListSync } from "../src/features/anilist/handlers"
import { autoPush, runAutoBackup } from "../src/features/data-sync/data-sync-settings-handlers"
import { getSettings } from "../src/settings"
import {
    finishUpdate,
    installBeforeSleep,
    noteFirstVersion,
    noteWaitingUpdate,
    reopenAfterUpdate,
    showChangesAfterUpdate,
    stopTakenBack,
    updateLeft,
    whileBusy,
    type RanVersion
} from "../src/features/self-update"
import { answerRequest } from "../src/background/dispatch"
import { changeBus, forwardChangesToPages } from "../src/core/events"
import { assertSenderMayRequest, fromExtensionOrigin } from "../src/background/sender-gate"
import { closeLeftoverInternalTabs, closeRestoredTab, hiddenTabOpen } from "../src/features/sources/tab-fetch"
import { lockStorageToExtension } from "../src/background/storage-access"
import { protectedStoreReady } from "../src/core/protected-store"
import { doing } from "../src/core/doing"
import { diag } from "../src/core/log"
import { askedBy, watchLibrary } from "../src/features/support/library-log"
import { noteStart } from "../src/features/support/starts"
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
            const started = import.meta.env.PERF_HARNESS ? performance.now() : 0
            const run = () => doing(askedBy(request.type), () => answerRequest(request, { sender }))
            void startStep("start record", () => noteStart("page"))
            // "Update now" waits for every other request, so it must not wait for itself.
            const data = await (request.type === "extension-update:install" ? run() : whileBusy(run))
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

let alarmsArmed = false

// Once in the life of a background, whichever event asks first.
function armAlarms(): void {
    if (alarmsArmed) return
    alarmsArmed = true
    void startStep("update alarm", configureUpdateAlarm)
    // An update drops every alarm, and Firefox drops them whenever the browser closes. A new one waits for the next
    // round, so titles that were due meanwhile are checked in a minute. With checks off the step above takes this back.
    void startStep("due update check", scheduleUpdateContinuation)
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
const genreBackfill = (): Promise<boolean> => startStep("genre backfill", backfillMangaGenres)

let updateSteps: Promise<boolean> | undefined
let storeAsked = false

// What the first start of a new version does, once, however it learned of the update. Resolves with whether it got to
// its end.
function afterUpdate(left: RanVersion = { version: browser.runtime.getManifest().version }): Promise<boolean> {
    updateSteps ??= (async () => {
        if (!left.tries) void startStep("start record", () => noteStart("update"))
        void startStep("stale analytics install id", dropStaleAnalyticsInstallId)
        void startStep("usage window restart", restartUsageWindowOnUpdate)
        void startStep("open chapter panels", renewOpenPanels)
        void startStep("app after the update", reopenAfterUpdate)
        void startStep("notice after the update", showKeptNotice)
        void startStep("changes after the update", showChangesAfterUpdate)
        // Snapshot the library the first time a new version runs, so a bad update (or
        // a migration/sync that goes wrong afterwards) is always recoverable from
        // Data -> Restore. The browser can't run our code BEFORE it swaps in the new
        // version, so this first-run snapshot is the earliest safe point. The clean-ups, the seed and
        // the genre backfill run AFTER the snapshot resolves, so it holds the untouched library and their
        // writes don't race its read of the same tables (Bug 23).
        const ended = await startStep("pre-update snapshot and clean-up", () =>
            finishUpdate(
                left,
                () => {
                    // Asked here because Firefox has noted by now that the steps began: a start that goes on with
                    // them does not ask again. force=true: bypass 24h throttle and clear the stale banner
                    if (!left.tries) {
                        storeAsked = import.meta.env.BROWSER === "firefox"
                        void startStep("extension-update check", () => checkExtensionUpdate(true))
                    }
                    return createBackup("pre-update")
                },
                async backedUp => {
                    // Without a copy this step makes one itself. In Firefox that one could stop the background again
                    // at every start, so there the samples stay until the next update.
                    if (backedUp || import.meta.env.BROWSER !== "firefox")
                        await startStep("sample library cleanup", () => removeUntouchedSamples({ backedUp }))
                    await startStep("saved names clean-up", cleanSavedNames)
                    await migrationSeed()
                }
            )
        )
        if (ended) void genreBackfill()
        return ended
    })()
    return updateSteps
}

export default defineBackground(() => {
    if (import.meta.env.PERF_HARNESS) void startStep("perf harness", () => installWorkerPerf(db, browser))
    // Every page, the popup and the on-page panel reach the worker only through these two listeners, so
    // they are added first and outside any step: a later step that throws must never leave the pages
    // talking to nothing (they would show an empty library to a user whose data is intact).
    browser.runtime.onMessage.addListener(answerMessage)
    browser.runtime.onConnect.addListener(acceptSearchPort)

    void startStep("change notices to pages", () => forwardChangesToPages(changeBus))
    void startStep("settled-title watch", watchSettledTitles)
    void startStep("library log", watchLibrary)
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
    // Whatever changes the library by itself waits for this: after an update, its safety copy comes first. Where that
    // cannot be told or noted, for example with a full disk, it waits for the next start.
    const updateDone: Promise<boolean> =
        import.meta.env.BROWSER === "firefox"
            ? startStep("last version", () =>
                  whileBusy(async () => {
                      const left = await updateLeft(async () => (await db.manga.count()) > 0)
                      if (left && !(await afterUpdate(left))) throw new Error("the update is not finished")
                  })
              )
            : Promise.resolve(true)
    const onceUpdated = (run: () => unknown) => void updateDone.then(done => done && run())
    // The steps after an update may have asked the store at this very start.
    const askStore = (force?: boolean) =>
        void updateDone.then(() => storeAsked || startStep("extension-update check", () => checkExtensionUpdate(force)))
    // The repair reads only the library, never a site. It still waits for a start where the added sources loaded,
    // so it never removes anything while the worker started broken.
    void startStep("site-wide placeholder repair", async () => {
        const [registered, updated] = await Promise.all([userSourcesRegistered(), updateDone])
        if (registered && updated) await repairSiteWideStubs()
    })

    // Without a listener Firefox installs an update the moment it is there: it closes the open StoryHoard pages
    // and cuts off an import, restore or sync. Nothing is stopped for the update meanwhile, so chapter checks go on.
    void startStep("update-available listener", () =>
        browser.runtime.onUpdateAvailable.addListener(
            details => void startStep("waiting update", () => noteWaitingUpdate(details))
        )
    )
    // Chromium installs it by itself once no StoryHoard page is open and the worker has stopped. Firefox waits for the
    // promise this listener returns before it stops the background.
    if (import.meta.env.BROWSER === "firefox")
        void startStep("suspend listener", () => {
            browser.runtime.onSuspend.addListener(() =>
                startStep("install before sleep", () => installBeforeSleep(hiddenTabOpen, keepNotice))
            )
            browser.runtime.onSuspendCanceled.addListener(stopTakenBack)
        })

    void startStep("install listener", () =>
        browser.runtime.onInstalled.addListener(details => {
            armAlarms()
            if (details.reason === "install" || details.reason === "update")
                void startStep("start record", () => noteStart(details.reason as "install", details.previousVersion))
            if (details.reason === "install") {
                // H34 onboarding funnel + welcome flow, on a genuine first install only (never a browser
                // or shared-module update). openWelcomeOnInstall is itself gated on the linkHandoff flag
                // and skips a reinstall over an existing linked profile.
                void startStep("install event", () => recordAnalyticsEvent({ event: "install", ts: Date.now() }))
                void startStep("welcome page", openWelcomeOnInstall)
                void startStep("first version", noteFirstVersion)
                if (import.meta.env.FIREFOX) void startStep("install data choice", noteInstallDataChoice)
            }
            if (details.reason === "update") {
                void afterUpdate()
            } else {
                askStore(true)
                onceUpdated(migrationSeed)
                onceUpdated(genreBackfill)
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
    // A site that was off when this worker started is read again as soon as its access is back, not only at the next start.
    void startStep("returned site listener", () =>
        browser.permissions.onAdded.addListener(added => {
            if (!added.origins?.length) return
            void startStep("returned sites", async () => {
                await userSourcesReady()
                await registerReturnedSites()
            })
        })
    )
    // The site-off titles are kept until the library or site access changes.
    void startStep("site access added listener", () => browser.permissions.onAdded.addListener(siteAccessChanged))
    void startStep("site access removed listener", () => browser.permissions.onRemoved.addListener(siteAccessChanged))

    // Re-arm alarms on browser startup in case they were cleared (profile wipe,
    // browser crash, edge-case alarm storage corruption). onInstalled only fires
    // on install/update, so without this, a lost alarm silently breaks until the
    // next extension update.
    void startStep("browser startup listener", () =>
        browser.runtime.onStartup.addListener(() => {
            void startStep("start record", () => noteStart("browser start"))
            void startStep("leftover fetch tabs", closeLeftoverInternalTabs)
            armAlarms()
            askStore()
            onceUpdated(genreBackfill)
            onceUpdated(migrationSeed)
            // Clear any "ADD" badge left stuck by a capture whose clear-timeout never ran
            // because the worker was suspended.
            void startStep("added badge clear", clearAddedBadge)
        })
    )

    // Turned off and on again in the browser, StoryHoard starts without either event and without its alarms.
    void startStep("lost alarms", async () => {
        if (await alarmsLost()) armAlarms()
    })

    void startStep("alarm listener", () =>
        browser.alarms.onAlarm.addListener(alarm => {
            // Every alarm dispatch is a fire-and-forget async call in the service worker: a
            // rejection (e.g. a transient IndexedDB/storage read failing before the routine's own
            // try) would otherwise surface as an unhandled promise rejection. Wrap each uniformly
            // so one flaky read is logged, not thrown into the SW's global handler. `whileBusy` hands on an argument,
            // which the work of an alarm must not take for one of its own.
            const guard = (name: string, run: () => Promise<unknown>) =>
                void whileBusy(() => doing(name, run)).catch(error =>
                    console.error(`[StoryHoard] Scheduled ${name} crashed`, error)
                )
            void startStep("start record", () => noteStart("alarm"))
            const rangAt = Date.now()
            const job = (name: string, run: () => Promise<unknown>) =>
                guard(name, async () => {
                    if ((await run()) !== false) await noteJobRun(alarm.name, rangAt)
                    else diag.info("jobs", `${name} did not finish`)
                })
            if (alarm.name === updateAlarmName) guard("update check", checkScheduledUpdates)
            if (alarm.name === updateContinueAlarmName) guard("update check", () => checkScheduledUpdates(true))
            if (alarm.name === communityAlarmName) job("community sync", runCommunitySync)
            if (alarm.name === accountAlarmName) job("account sync", runAccountSync)
            if (alarm.name === syncAlarmName) job("gist auto-push", autoPush)
            if (alarm.name === anilistAlarmName) guard("AniList sync", runDueAniListSync)
            if (alarm.name === extensionUpdateAlarmName) job("extension-update check", checkExtensionUpdate)
            if (alarm.name === backupAlarmName) job("auto-backup", runAutoBackup)
            if (alarm.name === analyticsAlarmName) job("usage analytics", runAnalyticsAlarm)
            if (alarm.name === officialSitesAlarmName) job("official-sites refresh", refreshOfficialSites)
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
            if (changeInfo.status === "complete") void whileBusy(() => closeRestoredTab(tabId, tab)).catch(() => {})
            void whileBusy(() => doing("visit", () => handleTabUpdated(tabId, changeInfo, tab))).catch(error => {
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
