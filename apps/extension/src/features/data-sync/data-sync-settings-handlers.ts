import { db } from "../../core/db/database"
import { seedDatabase } from "../../core/repositories/library"
import { forgetRemovedPlaces, noteRemovedPlaces } from "../../core/repositories/removed-places"
import {
    type AccountSide,
    createBackup,
    exportDatabase,
    importDatabase,
    libraryChangeSignature,
    listBackups,
    previewImport,
    restoreBackup
} from "../../core/repositories/backups"
import { getSettings, updateSettings, withSearch } from "../../settings"
import {
    exportContentSignature,
    getSyncConfig,
    getSyncStatus,
    notePulled,
    pullFromGist,
    pushToGist,
    setSyncConfig
} from "./sync"
import { configureBackupAlarm, configureSyncAlarm, configureUpdateAlarm } from "../../background/alarms"
import { forgetOpened, joinOlderNames, resyncStoredArchProfiles, runSourceMigrationSeed } from "../sources"
import { removeReturnedSamples } from "../library"
import type { HandlerMap } from "../../background/handler-types"
import { beginUserSourcesInit, userSourcesReady } from "../../background/user-sources-ready"
import { resetSyncBaseline } from "../account-sync"
import { noteTitlesRemoved } from "../on-page"
import { LAB_BUILD } from "../../build-flavor"
import { sampleEntries } from "../../lab/sample-library"

const autoBackupSigKey = "autoBackupSig"

// An import, restore or sync pull replaces library rows and source profiles wholesale. The account sync starts over
// from a full pull, so restored values are weighed against the account instead of all being sent as new edits.
// Samples it brought back with their sample covers go first (store builds), then the sources the new
// library uses are seeded (a restore may have wiped the profile rows) and the live registry is brought in
// line with the stored rows, dropping sources the restore removed. A sync that was running starts over at once, so
// anything that needs the library's sites waits for them as it does when the worker starts. A series the rows name as
// releases up to 0.35.3 did joins its title here.
async function rewriteLibrary(rewrite: (account: AccountSide) => ReturnType<typeof importDatabase>) {
    let sources: Promise<void> | undefined
    const { manga, chapters, skipped, leftOut, strays, stayed } = await resetSyncBaseline(async account => {
        const result = await rewrite(account)
        sources = reapplyStoredSources()
        return result
    })
    await sources
    for (const id of await db.manga.orderBy("sourceId").uniqueKeys()) {
        await joinOlderNames(String(id)).catch(() => undefined)
    }
    return {
        manga,
        chapters,
        skipped,
        ...(leftOut > 0 ? { leftOut } : {}),
        ...(strays > 0 ? { strays } : {}),
        ...(stayed ? { stayed } : {})
    }
}

function reapplyStoredSources(): Promise<void> {
    const sources = (async () => {
        await forgetOpened()
        await removeReturnedSamples().catch(error =>
            console.error("[StoryHoard] Removing returned samples failed", error)
        )
        await runSourceMigrationSeed().catch(error => console.error("[StoryHoard] Source migration seed failed", error))
        await resyncStoredArchProfiles()
    })()
    void beginUserSourcesInit(() => sources)
    return sources
}

export const dataSyncSettingsHandlers: HandlerMap = {
    "data:export": async () => {
        return await exportDatabase()
    },
    "data:import:preview": async request => {
        return await previewImport(request.envelope)
    },
    "data:import": async request => {
        // Pre-import safety net: snapshot the current library before applying any
        // mutation, so a bad import/merge can always be undone via data:backup:restore.
        const point = await createBackup("pre-import", true)
        return rewriteLibrary(account => importDatabase(request.envelope, request.resolutions, { account, point }))
    },
    ...(LAB_BUILD ? { "data:seed": () => seedDatabase(sampleEntries(Date.now())) } : {}),
    // Response: BackupSummary[] = { id, createdAt, reason }[] - small and safe to
    // render directly in a list; call data:backup:restore with the chosen `id` to
    // apply it. See listBackups in core/repositories/backups.ts for the full contract.
    "data:backup:list": async () => {
        return await listBackups()
    },
    "data:backup:restore": async request => {
        return rewriteLibrary(async account => {
            const before = await db.manga.toArray()
            // Before anything is deleted, in case the worker stops midway. Pages of titles that stay lose nothing.
            await noteTitlesRemoved(before).catch(() => undefined)
            const result = await restoreBackup(request.id, account)
            const kept = new Set(await db.manga.toCollection().primaryKeys())
            const removed = before.filter(title => !kept.has(title.id))
            await noteTitlesRemoved(removed).catch(() => undefined)
            await forgetRemovedPlaces(kept).catch(() => undefined)
            await noteRemovedPlaces(removed)
            return result
        })
    },
    "sync:status": async () => {
        return await getSyncStatus()
    },
    "sync:config": async request => {
        const patch = Object.fromEntries(Object.entries(request.config).filter(([, v]) => v !== undefined))
        await setSyncConfig(patch)
        await configureSyncAlarm()
        return await getSyncStatus()
    },
    "sync:push": async () => {
        const envelope = await exportDatabase()
        return await pushToGist(envelope)
    },
    "sync:pull": async () => {
        const envelope = await pullFromGist()
        // Same pre-mutation safety net as data:import - a pull overwrites/merges local
        // data too, so it deserves the same undo-via-backup guarantee.
        await createBackup("pre-sync-pull")
        const result = await rewriteLibrary(account => importDatabase(envelope, {}, { account }))
        // What could not be read is still only in the gist, so no automatic push may write over it.
        if (result.skipped.length === 0 && !result.leftOut) await notePulled()
        return result
    },
    "settings:get": async () => {
        return await getSettings()
    },
    "settings:update": async request => {
        const settings = await updateSettings(
            Object.fromEntries(Object.entries(request.settings).filter(([, value]) => value !== undefined)) as Partial<
                Awaited<ReturnType<typeof getSettings>>
            >
        )
        await configureUpdateAlarm()
        await configureBackupAlarm(settings.autoBackup)
        return settings
    },
    "settings:search": ({ ids, on }) => updateSettings(now => withSearch(now, ids, on))
}

// A job of an alarm answers false when it failed, so that the next start of the browser tries it again.
export async function autoPush(): Promise<void | false> {
    await userSourcesReady()
    const config = await getSyncConfig()
    if (!config.autoSync || !config.token) return
    try {
        // A fresh device (or a wiped profile) has an empty library; pushing it would replace the
        // cloud copy the user is about to pull from. Same guard as runAutoBackup.
        if ((await db.manga.count()) === 0) return
        const envelope = await exportDatabase()
        if (config.gistId && config.lastPushedSig === `${config.gistId}:${await exportContentSignature(envelope)}`) {
            return
        }
        await pushToGist(envelope, true)
    } catch (error) {
        console.warn("[StoryHoard] Auto sync push failed", error)
        return false
    }
}

// Daily automatic library restore-point. Driven by the backup alarm. Skips when the
// setting is off, the library is empty, or nothing has changed since the last auto
// snapshot (so idle days add no churn to the bounded backups table). Never throws -
// an alarm listener has no caller to catch a rejection.
export async function runAutoBackup(): Promise<void | false> {
    try {
        const settings = await getSettings()
        if (!settings.autoBackup) return
        if ((await db.manga.count()) === 0) return
        const signature = await libraryChangeSignature()
        const stored = (await browser.storage.local.get(autoBackupSigKey))[autoBackupSigKey] as string | undefined
        if (stored === signature) return
        await createBackup("auto")
        await browser.storage.local.set({ [autoBackupSigKey]: signature })
    } catch (error) {
        console.warn("[StoryHoard] Auto backup failed", error)
        return false
    }
}
