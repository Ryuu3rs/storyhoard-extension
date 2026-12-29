<script module lang="ts">
    import type { ImportConflict, ImportResolution } from "../../../src/ui/row-types"
    import { IMPORT_FORMATS } from "../../../src/features/imports"
    let syncToken = $state("")

    let anilistToken = $state("")
    let anilistMessage = $state("")
    let anilistSyncing = $state(false)
    let anilistImporting = $state(false)
    // AniList setup helper: the user pastes their Client ID and we build the
    // implicit-grant authorize link for them, so they don't have to hand-assemble the URL.
    const ANILIST_PIN_REDIRECT = "https://anilist.co/api/v2/oauth/pin"
    let anilistClientId = $state("")
    let anilistRedirectCopied = $state(false)
    let anilistAuthorizeCopied = $state(false)

    let dataMessage = $state("")
    let importConflicts = $state<ImportConflict[]>([])
    let importEnvelope = $state<unknown>(null)
    let importMigrationMeta = $state<{
        migrated: boolean
        converted: number
        skipped: number
        needsAttention: string[]
    } | null>(null)
    let importResolutions = $state<Record<string, ImportResolution>>({})
    let importError = $state("")
    // Encrypted-backup passphrases (optional AES-GCM envelope via backup-crypto). Export
    // encrypts only when a passphrase is set; import holds the ciphertext until the user
    // supplies the passphrase to decrypt.
    let exportPassphrase = $state("")
    let importPassphrase = $state("")
    let pendingEncryptedText = $state<string | null>(null)

    // --- Repair auto-tracked entries (library:cleanup:scan / library:cleanup:apply) ---
    type CleanupMatchedBy = "adapter" | "pathname" | "scrape"
    type CleanupCandidateRecord = {
        mangaId: string
        title: string
        sourceUrl: string
        matchedChapterNumbers: number[]
        matchedBy: CleanupMatchedBy
    }
    type CleanupGroup = {
        canonicalId: string
        canonicalTitle: string
        canonicalCoverUrl?: string
        sourceId: string
        sourceMangaId: string
        mangaUrl: string
        representativeChapterUrl: string
        inLibrary: boolean
        selfHeal: boolean
        records: CleanupCandidateRecord[]
        overflowCount?: number
    }
    type CleanupUnresolved = { mangaId: string; title: string; sourceId: string; sourceUrl: string; reason: string }
    type CleanupScanResult = { groups: CleanupGroup[]; unresolved: CleanupUnresolved[]; candidateCount: number }
    type CleanupApplyResponse = {
        merged: number
        groups: number
        enriched: number
        skippedStale: number
        skippedUnverified: number
        failed: Array<{ canonicalId: string; reason: string }>
        backupId: number
    }

    let cleanupScanning = $state(false)
    let cleanupResult = $state<CleanupScanResult | null>(null)
    let cleanupSelected = $state<Record<string, boolean>>({})
    let cleanupExpanded = $state<Record<string, boolean>>({})
    let cleanupApplying = $state(false)
    let cleanupMessage = $state("")
    let cleanupBackupId = $state<number | null>(null)

    // --- Backups list + restore (Data section) ---
    type BackupSummary = { id: number; createdAt: number; reason: string }
    let backupsList = $state<BackupSummary[]>([])
    let backupsFailed = $state(false)
    let backupRestoreConfirm = $state<number | null>(null)
    let backupRestoring = $state(false)
    let backupMessage = $state("")
    // What the last undone import left in the library.
    let restoreStayed = ""

    // --- Data page: safety band, service cards, one open settings panel ---
    let dataOpen = $state<"weeb" | "anilist" | "gist" | null>(null)
    let snapshotsOpen = $state(false)
    let dataNow = $state(Date.now())
    // Snapshots reloaded for a pull started outside this page.
    let backupsSeenVersion = 0

    // A one-off "make an account to auto-back-up" hint shown right after a manual import - the
    // highest-intent moment to convert. Not persisted; clears when they act or leave Data.
    let showImportBackupHint = $state(false)

    // --- Import from another reader (Mihon/Tachiyomi/...) ---
    type ReaderImportGroup = "new" | "progress" | "updated" | "unchanged" | "possible" | "invalid"
    type ReaderImportRow = { title: string; group: ReaderImportGroup; from?: number; to?: number }
    type ReaderImportPreview = {
        total: number
        notInLibrary: number
        withAniList: number
        withProgress: number
        counts: Record<ReaderImportGroup, number>
        samples: Partial<Record<ReaderImportGroup, ReaderImportRow[]>>
        snapshotId?: number
    }
    const READER_IMPORT_GROUPS: ReadonlyArray<{ group: ReaderImportGroup; label: string }> = [
        { group: "new", label: "New to your library (tracked until you link a source)" },
        { group: "progress", label: "Already in your library, progress moves up" },
        { group: "updated", label: "Already in your library, gets categories or notes" },
        { group: "unchanged", label: "Already in your library, nothing to change" },
        { group: "possible", label: "Possible match with a short name, left alone" },
        { group: "invalid", label: "Could not be read, skipped" }
    ]
    let readerImportRaiseProgress = $state(true)
    let readerImportFile = $state<File | null>(null)
    let readerImportUndoId = $state<number | null>(null)
    let readerImportFormat = $state<string>(IMPORT_FORMATS[0]?.id ?? "")
    let readerImportPreview = $state<ReaderImportPreview | null>(null)
    let readerImportB64 = $state<string | null>(null)
    let readerImportWorking = $state(false)
    let readerImportMessage = $state("")
</script>

<script lang="ts">
    import { sources } from "../../../src/ui/stores/sources.svelte"
    import { tick, untrack } from "svelte"
    import type { LibraryManga } from "../../../src/ui/row-types"
    import { SITE_BASE } from "../../../src/core/config"
    import { LabSampleRow } from "../../../src/lab-ui"
    import { readableError, readableReadError, sendRuntimeMessage } from "../../../src/runtime"
    import { syncOrigins } from "../../../src/features/sources/permissions"
    import { migrateLegacyImport } from "../../../src/features/imports/legacy-import"
    import { needsLiveSource } from "../../../src/features/titles/source-issues"
    import { encryptBackup, decryptBackup } from "../../../src/features/data-sync/backup-crypto"
    import {
        aniListSyncText,
        dataSafety,
        GIST_HELD_BACK,
        plural,
        whenText
    } from "../../../src/features/data-sync/data-safety"
    import { leftOutText, strayText } from "../../../src/features/data-sync/left-out"
    import { requestSyncData } from "../../../src/features/account-sync/sync-data-permission"
    import { copyText } from "../../../src/ui/copy-text"
    import { account, type AniListStatus, type SyncStatus } from "../../../src/ui/stores/account.svelte"
    import { nav } from "../../../src/ui/stores/nav.svelte"
    import { updateSetting } from "../../../src/ui/save-setting"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"
    import ImportReconcile from "../ImportReconcile.svelte"

    let {
        library,
        load,
        refresh,
        backfillCovers,
        scheduleLoad,
        startSignIn,
        openAccount,
        pullSync,
        openSourcesPage,
        backupsVersion,
        importWorking = $bindable(),
        reconcileIds = $bindable(),
        libScanIds = $bindable()
    }: {
        library: LibraryManga[]
        load: () => Promise<void>
        refresh: () => Promise<void>
        backfillCovers: () => Promise<void>
        scheduleLoad: () => void
        startSignIn: () => void
        openAccount: () => void
        pullSync: () => Promise<void>
        openSourcesPage: (page: "sites" | "fix" | "relink") => void
        backupsVersion: number
        importWorking: boolean
        reconcileIds: string[]
        libScanIds: string[]
    } = $props()
    const sourceName = sources.name

    const settings = $derived(settingsStore.value)
    $effect(() => {
        if (backupsVersion === backupsSeenVersion) return
        backupsSeenVersion = backupsVersion
        void loadBackups()
    })
    const anilistAuthorizeUrl = $derived(
        anilistClientId.trim()
            ? `https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(anilistClientId.trim())}&response_type=token`
            : ""
    )
    const copyAniListRedirect = () => copyText(ANILIST_PIN_REDIRECT, v => (anilistRedirectCopied = v))
    const copyAniListAuthorize = () => copyText(anilistAuthorizeUrl, v => (anilistAuthorizeCopied = v))

    const cleanupSelectedGroups = $derived(
        cleanupResult ? cleanupResult.groups.filter(g => cleanupSelected[g.canonicalId] !== false) : []
    )
    const cleanupSelectedEntryCount = $derived(cleanupSelectedGroups.reduce((sum, g) => sum + g.records.length, 0))

    async function runCleanupScan() {
        cleanupScanning = true
        cleanupMessage = ""
        cleanupBackupId = null
        try {
            cleanupResult = await sendRuntimeMessage<CleanupScanResult>({ type: "library:cleanup:scan" })
            cleanupSelected = Object.fromEntries(cleanupResult.groups.map(g => [g.canonicalId, true]))
            cleanupExpanded = {}
        } catch (cause) {
            cleanupMessage = readableReadError(cause, "Scan failed.")
        } finally {
            cleanupScanning = false
        }
    }

    function cancelCleanup() {
        cleanupResult = null
        cleanupSelected = {}
        cleanupExpanded = {}
    }

    async function applyCleanup() {
        if (!cleanupResult || cleanupSelectedGroups.length === 0) return
        cleanupApplying = true
        try {
            const payload = cleanupSelectedGroups.map(g => ({
                canonicalId: g.canonicalId,
                sourceId: g.sourceId,
                sourceMangaId: g.sourceMangaId,
                mangaUrl: g.mangaUrl,
                representativeChapterUrl: g.representativeChapterUrl,
                losers: g.records
                    .filter(r => r.mangaId !== g.canonicalId)
                    .map(r => ({ mangaId: r.mangaId, matchedBy: r.matchedBy }))
            }))
            const result = await sendRuntimeMessage<CleanupApplyResponse>({
                type: "library:cleanup:apply",
                groups: payload
            })
            cleanupBackupId = result.backupId
            cleanupMessage =
                `Merged ${result.merged} entries into ${result.groups} titles. ${result.enriched} enriched in place.` +
                ` ${result.skippedStale} skipped (stale). ${result.skippedUnverified} skipped (unverified).`
            cleanupResult = null
            cleanupSelected = {}
            cleanupExpanded = {}
            await load()
            await loadBackups()
        } catch (cause) {
            cleanupMessage = readableError(cause, "Cleanup apply failed.")
        } finally {
            cleanupApplying = false
        }
    }

    async function loadBackups() {
        try {
            backupsList = await sendRuntimeMessage<BackupSummary[]>({ type: "data:backup:list" })
            backupsFailed = false
        } catch {
            backupsFailed = true
        }
    }

    async function restoreBackupById(id: number): Promise<boolean> {
        backupRestoring = true
        try {
            const result = await sendRuntimeMessage<{
                skipped?: unknown[]
                leftOut?: number
                strays?: number
                stayed?: number
            }>({
                type: "data:backup:restore",
                id
            })
            const skipped = result?.skipped?.length ?? 0
            const stayed = result?.stayed ?? 0
            restoreStayed = stayed
                ? ` Kept ${stayed} ${stayed === 1 ? "title" : "titles"} added or changed since. The ones you already had are back as they were then.`
                : ""
            backupMessage =
                `Backup restored.${skipped ? ` ${skipped} skipped (invalid records).` : ""}` +
                leftOutText(result?.leftOut) +
                strayText(result?.strays) +
                restoreStayed
            backupRestoreConfirm = null
            await load()
            await loadBackups()
            // The restored library may no longer match a cleanup preview computed
            // against the pre-restore snapshot - drop it so a stale preview can
            // never survive past a restore. Also clear the cleanup backup id and
            // message so a stale "Merged N entries... Undo" banner from an earlier
            // cleanup can never point at the wrong backup after a manual restore.
            cancelCleanup()
            cleanupBackupId = null
            cleanupMessage = ""
            return true
        } catch (cause) {
            backupMessage = readableError(cause, "Restore failed.")
            return false
        } finally {
            backupRestoring = false
        }
    }

    async function undoCleanup() {
        if (cleanupBackupId === null) return
        const id = cleanupBackupId
        cleanupBackupId = null
        const restored = await restoreBackupById(id)
        cleanupMessage = restored
            ? "Cleanup undone - backup restored."
            : "Undo failed - the backup could not be restored. See the Backups panel for details."
    }

    async function saveSyncToken() {
        const token = syncToken.trim()
        if (!token) return
        const granted = await requestSyncData(syncOrigins())
        if (!granted) {
            account.gistMessage = import.meta.env.FIREFOX
                ? "Firefox did not allow GitHub access and sending your library."
                : "GitHub access was not granted."
            return
        }
        account.syncDataGranted = true
        try {
            account.syncStatus = await sendRuntimeMessage<SyncStatus>({ type: "sync:config", config: { token } })
        } catch (cause) {
            account.gistMessage = readableError(cause, "The token could not be saved.")
            return
        }
        syncToken = ""
        account.gistMessage = "Token saved."
    }

    async function saveGistId() {
        try {
            account.syncStatus = await sendRuntimeMessage<SyncStatus>({
                type: "sync:config",
                config: { gistId: account.gistIdInput.trim() }
            })
        } catch (cause) {
            account.gistMessage = readableError(cause, "The Gist ID could not be saved.")
        }
    }

    async function toggleAutoSync(on: boolean) {
        if (on) account.syncDataGranted = await requestSyncData()
        try {
            account.syncStatus = await sendRuntimeMessage<SyncStatus>({ type: "sync:config", config: { autoSync: on } })
        } catch {
            if (account.syncStatus) account.syncStatus = { ...account.syncStatus }
        }
    }

    let dataStatusEl = $state<HTMLElement | undefined>()
    // The band judges freshness against the clock, so the state it reads is reloaded on every visit
    // and every minute while Data is open: background alarms sync, snapshot and fail on their own. Also when Firefox
    // allows sending or no longer does, which is part of what the background says of AniList.
    function refreshDataState(): void {
        dataNow = Date.now()
        void loadBackups()
        void account.loadSync(dataOpen === "gist")
        void account.loadAniList()
        void account.loadAccount()
    }
    $effect(() => {
        void account.syncDataGranted
        untrack(refreshDataState)
        const timer = setInterval(refreshDataState, 60_000)
        return () => clearInterval(timer)
    })
    const safetyReport = $derived(
        dataSafety(
            {
                titles: library.length,
                snapshots: { count: backupsList.length, newestAt: backupsList[0]?.createdAt },
                autoBackup: settings?.autoBackup !== false,
                account: {
                    linked: account.linked,
                    invalid: account.profile?.invalid,
                    problem: account.profile?.syncProblem,
                    lastSyncAt: account.profile?.lastSyncAt
                },
                gist: {
                    hasToken: Boolean(account.syncStatus?.hasToken),
                    autoSync: Boolean(account.syncStatus?.autoSync),
                    lastPushedAt: account.syncStatus?.lastPushedAt,
                    heldBack: account.syncStatus?.heldBack
                },
                anilist: {
                    ...account.anilistStatus,
                    hasToken: Boolean(account.anilistStatus?.hasToken),
                    autoSync: Boolean(account.anilistStatus?.autoSync)
                },
                syncBlocked: account.showSyncDataPrompt
            },
            dataNow
        )
    )
    async function showSnapshots(): Promise<void> {
        snapshotsOpen = true
        await tick()
        document.getElementById("data-snapshots")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    function toggleDataPanel(id: "weeb" | "anilist" | "gist"): void {
        dataOpen = dataOpen === id ? null : id
    }
    function shortGistId(id: string): string {
        return id.length > 12 ? `${id.slice(0, 4)}...${id.slice(-4)}` : id
    }
    // Import, restore and export results all land in one status area under the band, which may
    // be off screen when the action started from the Files list. Bring it into view when it fills.
    const dataStatusShown = $derived(
        Boolean(pendingEncryptedText) ||
            importWorking ||
            importConflicts.length > 0 ||
            Boolean(dataMessage) ||
            reconcileIds.length > 0 ||
            libScanIds.length > 0
    )
    $effect(() => {
        if (dataStatusShown) {
            void tick().then(() => dataStatusEl?.scrollIntoView({ behavior: "smooth", block: "nearest" }))
        }
    })

    async function saveAniListToken() {
        const token = anilistToken.trim()
        if (!token) return
        account.syncDataGranted = await requestSyncData()
        anilistMessage = ""
        try {
            // graphql.anilist.co is a required host permission, so no runtime grant needed.
            account.anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { token }
            })
            anilistToken = ""
            anilistMessage = account.anilistStatus.viewerName
                ? `Connected as ${account.anilistStatus.viewerName}.`
                : "Token saved."
        } catch (cause) {
            anilistMessage = readableError(cause, "That token was not accepted.")
        }
    }

    async function disconnectAniList() {
        try {
            account.anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { token: "" }
            })
            anilistMessage = "Disconnected."
        } catch (cause) {
            anilistMessage = readableError(cause, "AniList could not be disconnected. Try again in a moment.")
        }
    }

    // On a failed config write, reassign account.anilistStatus (unchanged values) so Svelte
    // re-asserts the checkbox to its true state instead of leaving it visually flipped
    // from the user's click.
    async function toggleAniListAutoSync(on: boolean) {
        if (on) account.syncDataGranted = await requestSyncData()
        try {
            account.anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { autoSync: on }
            })
        } catch (cause) {
            anilistMessage = readableError(cause, "Could not update auto-sync.")
            if (account.anilistStatus) account.anilistStatus = { ...account.anilistStatus }
        }
    }

    async function toggleAniListMembership(on: boolean) {
        if (on) account.syncDataGranted = await requestSyncData()
        try {
            account.anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { syncMembership: on }
            })
        } catch (cause) {
            anilistMessage = readableError(cause, "Could not update membership sync.")
            if (account.anilistStatus) account.anilistStatus = { ...account.anilistStatus }
        }
    }

    async function toggleAniListStatusSync(dir: "statusPush" | "statusPull", on: boolean) {
        if (on && dir === "statusPush") account.syncDataGranted = await requestSyncData()
        try {
            account.anilistStatus = await sendRuntimeMessage<AniListStatus>({
                type: "anilist:config",
                config: { [dir]: on }
            })
        } catch (cause) {
            anilistMessage = readableError(cause, "Could not update status sync.")
            if (account.anilistStatus) account.anilistStatus = { ...account.anilistStatus }
        }
    }

    async function syncAniListNow() {
        account.syncDataGranted = await requestSyncData()
        anilistSyncing = true
        anilistMessage = ""
        try {
            await sendRuntimeMessage<{ started: boolean }>({ type: "anilist:sync" })
            anilistMessage = "Syncing in the background. You can close this page."
            // By then the sync has counted its titles, so the card says how far it is.
            setTimeout(() => void account.loadAniList(), 2000)
        } catch (cause) {
            anilistMessage = readableError(cause, "Sync failed.")
        } finally {
            anilistSyncing = false
        }
    }

    async function importAniListNow() {
        anilistImporting = true
        anilistMessage = ""
        try {
            const result = await sendRuntimeMessage<{ imported: number; skipped: number; total: number }>({
                type: "anilist:import"
            })
            anilistMessage = `Imported ${result.imported}, skipped ${result.skipped}.`
            await refresh()
        } catch (cause) {
            anilistMessage = readableError(cause, "Import failed.")
        } finally {
            anilistImporting = false
        }
    }

    async function exportData() {
        dataMessage = ""
        try {
            const envelope = await sendRuntimeMessage<unknown>({ type: "data:export" })
            const pass = exportPassphrase.trim()
            const stamp = new Date().toISOString().slice(0, 10)
            let text: string
            let filename: string
            if (pass) {
                text = await encryptBackup(JSON.stringify(envelope), pass)
                filename = `st-backup-${stamp}.encrypted.json`
            } else {
                text = JSON.stringify(envelope, null, 2)
                filename = `st-backup-${stamp}.json`
            }
            const blob = new Blob([text], { type: "application/json" })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = filename
            a.click()
            URL.revokeObjectURL(url)
            exportPassphrase = ""
            dataMessage = pass ? "Encrypted backup exported." : "Backup exported."
        } catch (cause) {
            dataMessage = readableReadError(cause, "Backup export failed.")
        }
    }

    async function exportLog() {
        dataMessage = ""
        try {
            const { text } = await sendRuntimeMessage<{ text: string }>({ type: "log:export" })
            const blob = new Blob([text], { type: "text/plain" })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = `st-diagnostic-log-${new Date().toISOString().slice(0, 10)}.txt`
            a.click()
            URL.revokeObjectURL(url)
            dataMessage = "Diagnostic log exported."
        } catch (cause) {
            dataMessage = readableReadError(cause, "Log export failed.")
        }
    }

    // An AMR encrypted backup is the self-describing backup-crypto envelope, distinct from a
    // plaintext export (which carries `format: "all-mangas-reader"` + `data`).
    function isEncryptedEnvelope(v: unknown): boolean {
        return (
            typeof v === "object" &&
            v !== null &&
            (v as { kdf?: unknown }).kdf === "PBKDF2" &&
            typeof (v as { ct?: unknown }).ct === "string"
        )
    }

    async function importData(file: File) {
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        dataMessage = ""
        importError = ""
        pendingEncryptedText = null
        importWorking = true
        try {
            const text = await file.text()
            let raw: unknown
            try {
                raw = JSON.parse(text)
            } catch {
                throw new Error("The backup could not be read.")
            }
            if (isEncryptedEnvelope(raw)) {
                // Hold the ciphertext and wait for the passphrase; don't touch the DB yet.
                pendingEncryptedText = text
                importWorking = false
                return
            }
            await processImport(raw)
        } catch (cause) {
            dataMessage = readableError(cause, "The backup could not be imported.")
        } finally {
            importWorking = false
        }
    }

    async function decryptAndImport() {
        if (!pendingEncryptedText) return
        importError = ""
        importWorking = true
        try {
            // decryptBackup tries the trimmed passphrase (what export uses) and then the raw one.
            const json = await decryptBackup(pendingEncryptedText, importPassphrase)
            let raw: unknown
            try {
                raw = JSON.parse(json)
            } catch {
                throw new Error("Decrypted data is not a valid backup.")
            }
            pendingEncryptedText = null
            importPassphrase = ""
            await processImport(raw)
        } catch (cause) {
            importError = readableError(cause, "Could not decrypt this backup.")
        } finally {
            importWorking = false
        }
    }

    async function processImport(raw: unknown) {
        const { envelope, migrated, converted, skipped, needsAttention } = migrateLegacyImport(raw)
        const conflicts = await sendRuntimeMessage<ImportConflict[]>({
            type: "data:import:preview",
            envelope
        })
        importEnvelope = envelope
        importMigrationMeta = { migrated, converted, skipped, needsAttention }
        if (conflicts.length > 0) {
            importConflicts = conflicts
            // Merge keeps the further read progress on both sides; overwrite would silently lose it.
            importResolutions = Object.fromEntries(conflicts.map(c => [c.mangaId, "merge" as ImportResolution]))
        } else {
            await applyImport(envelope, {}, { migrated, converted, skipped, needsAttention })
        }
    }

    async function applyImport(
        envelope: unknown,
        resolutions: Record<string, ImportResolution>,
        meta: { migrated: boolean; converted: number; skipped: number; needsAttention: string[] }
    ) {
        const result = await sendRuntimeMessage<{
            manga: number
            chapters: number
            skipped?: unknown[]
            leftOut?: number
            strays?: number
        }>({
            type: "data:import",
            // envelope/resolutions can be $state proxies (importEnvelope/importResolutions) when
            // called from confirmImport() - extension messaging structurally clones the payload,
            // which throws on a Proxy ("Proxy object could not be cloned"). Snapshot to plain data.
            envelope: $state.snapshot(envelope),
            resolutions: $state.snapshot(resolutions)
        })
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        await load()
        await loadBackups()
        const invalidSkipped = result.skipped?.length ?? 0
        const invalidNote =
            (invalidSkipped > 0 ? ` ${invalidSkipped} skipped (invalid records).` : "") +
            leftOutText(result.leftOut) +
            strayText(result.strays)
        if (meta.migrated) {
            reconcileIds = meta.needsAttention
            dataMessage =
                `Imported ${meta.converted} manga from an older backup.` +
                (meta.skipped > 0 ? ` ${meta.skipped} entries skipped (no title or URL).` : "") +
                invalidNote +
                (meta.needsAttention.length > 0
                    ? ` ${plural(meta.needsAttention.length, "title needs", "titles need")} a live source - see below.`
                    : "")
            if (meta.needsAttention.length > 0) nav.section = "Data"
        } else {
            dataMessage = `Imported ${result.manga} manga and ${plural(result.chapters, "chapter", "chapters")}.${invalidNote}`
        }
        // Highest-intent moment to convert: they just showed they care about their list. Nudge a
        // free account for automatic cloud backup - only if they aren't already linked.
        if (!account.linked) showImportBackupHint = true
        void backfillCovers()
    }

    async function confirmImport() {
        if (!importEnvelope || !importMigrationMeta) return
        importWorking = true
        importError = ""
        try {
            await applyImport(importEnvelope, importResolutions, importMigrationMeta)
        } catch (cause) {
            importError = readableError(cause, "Import failed.")
        } finally {
            importWorking = false
        }
    }

    const readerImportAccept = $derived(IMPORT_FORMATS.find(f => f.id === readerImportFormat)?.accept ?? "")

    async function fileToBase64(file: File): Promise<string> {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ""
        const CHUNK = 0x8000
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
        }
        return btoa(binary)
    }

    async function previewReaderImport(file: File) {
        readerImportPreview = null
        readerImportB64 = null
        readerImportMessage = ""
        readerImportUndoId = null
        readerImportFile = file
        readerImportWorking = true
        try {
            const dataB64 = await fileToBase64(file)
            const preview = await sendRuntimeMessage<ReaderImportPreview>({
                type: "import:reader",
                format: readerImportFormat,
                dataB64,
                preview: true,
                raiseProgress: readerImportRaiseProgress
            })
            if (preview.total === 0) {
                readerImportMessage =
                    preview.notInLibrary > 0
                        ? `That backup only holds ${preview.notInLibrary} titles that were not in your library there, so there is nothing to import.`
                        : "No titles found in that file. Is it the right backup and format?"
                return
            }
            readerImportB64 = dataB64
            readerImportPreview = preview
        } catch (cause) {
            readerImportMessage = readableReadError(cause, "That file could not be read.")
        } finally {
            readerImportWorking = false
        }
    }

    async function confirmReaderImport() {
        if (!readerImportB64) return
        readerImportWorking = true
        try {
            const result = await sendRuntimeMessage<ReaderImportPreview>({
                type: "import:reader",
                format: readerImportFormat,
                dataB64: readerImportB64,
                preview: false,
                raiseProgress: readerImportRaiseProgress
            })
            readerImportPreview = null
            readerImportB64 = null
            readerImportFile = null
            readerImportUndoId = result.snapshotId ?? null
            await load()
            await loadBackups()
            const c = result.counts
            const parts = [
                `Added ${plural(c.new, "title", "titles")}`,
                ...(c.progress > 0 ? [`moved progress up on ${c.progress}`] : []),
                ...(c.updated > 0 ? [`updated ${c.updated}`] : []),
                ...(c.unchanged > 0 ? [`${c.unchanged} already up to date`] : []),
                ...(c.possible > 0 ? [`${plural(c.possible, "possible match", "possible matches")} left alone`] : []),
                ...(c.invalid > 0 ? [`${c.invalid} could not be read`] : [])
            ]
            const importedMsg = `${parts.join(", ")}.`
            readerImportMessage = importedMsg
            // High-intent moment (they just brought a whole library across) - nudge a free account
            // for automatic cloud backup, same as a normal import.
            if (!account.linked) showImportBackupHint = true
            void backfillCovers()
            // Auto-resolve sources in the background: adopt a live reader source for the
            // tracking-only rows the import left behind, but only on a high-confidence
            // exact match (the handler enforces this). Best-effort - failures are silent,
            // the titles are already tracked either way. Refresh + note how many linked.
            void (async () => {
                try {
                    const auto = await sendRuntimeMessage<{ scanned: number; resolved: number; remaining: number }>({
                        type: "import:resolve"
                    })
                    if (auto.resolved > 0) await load()
                    const linked = auto.resolved > 0 ? ` Linked ${auto.resolved} to one of your sources.` : ""
                    const left =
                        auto.remaining > 0
                            ? ` ${plural(auto.remaining, "title still needs", "titles still need")} a source: use Find source on each, or open one on a site you read it on.`
                            : ""
                    if (linked || left) readerImportMessage = `${importedMsg}${linked}${left}`
                } catch {
                    // leave the plain imported message; the titles are still tracked
                }
            })()
        } catch (cause) {
            readerImportMessage = readableError(cause, "Import failed.")
        } finally {
            readerImportWorking = false
        }
    }

    function cancelReaderImport() {
        readerImportPreview = null
        readerImportB64 = null
        readerImportFile = null
        readerImportMessage = ""
    }

    async function undoReaderImport() {
        if (readerImportUndoId === null) return
        if (await restoreBackupById(readerImportUndoId)) {
            readerImportUndoId = null
            readerImportMessage = `Import undone.${restoreStayed || " Your library is back to how it was before."}`
        }
    }

    function setReaderImportRaiseProgress(on: boolean) {
        readerImportRaiseProgress = on
        if (readerImportFile && readerImportPreview) void previewReaderImport(readerImportFile)
    }

    function cancelImport() {
        importConflicts = []
        importEnvelope = null
        importMigrationMeta = null
        importResolutions = {}
        importError = ""
    }

    function setAllResolutions(resolution: ImportResolution) {
        importResolutions = Object.fromEntries(importConflicts.map(c => [c.mangaId, resolution]))
    }

    async function sampleDataLoaded(message: string) {
        await load()
        dataMessage = message
    }
</script>

<h1>Data</h1>
<section class="dc-band" aria-label="Library safety">
    <div class="dc-verdict">
        <p class="eyebrow">Library safety</p>
        <h2>{safetyReport.headline}</h2>
        <p class="muted">{safetyReport.summary}</p>
        <div class="dc-band-acts">
            {#if account.showSyncDataPrompt}
                <button type="button" onclick={() => void account.allowSyncData()}>Allow sending</button>
            {/if}
            <button
                type="button"
                class={account.showSyncDataPrompt ? "btn-outline" : ""}
                onclick={() => void exportData()}>
                <svg class="dc-ic" viewBox="0 0 24 24" aria-hidden="true"
                    ><path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path></svg>
                Back up to a file
            </button>
            <label class="file-label">
                Restore
                <input
                    type="file"
                    accept="application/json,.json"
                    aria-label="Restore from a backup file"
                    onchange={e => {
                        const input = e.currentTarget
                        const f = input.files?.[0]
                        input.value = ""
                        if (f) void importData(f)
                    }} />
            </label>
        </div>
    </div>
    <div class="dc-places">
        {#each [{ key: "device", label: "This device", place: safetyReport.device }, { key: "cloud", label: "Cloud copy", place: safetyReport.cloud }, { key: "sync", label: "Sync", place: safetyReport.sync }] as p (p.key)}
            <div class="dc-place {p.place.tone}" data-place={p.key} data-tone={p.place.tone}>
                <p class="pl"><span class="dot"></span>{p.label}</p>
                <p class="pv">{p.place.value}</p>
                <p class="muted tiny">
                    {p.place.detail}
                    {#if p.key === "device" && backupsList.length > 0}
                        <button type="button" class="link-btn" onclick={showSnapshots}>See all</button>
                    {/if}
                </p>
            </div>
        {/each}
    </div>
</section>

<div class="dc-status" bind:this={dataStatusEl}>
    {#if pendingEncryptedText}
        <div class="dc-panel">
            <div>
                <p class="row-label">Encrypted backup</p>
                <p class="muted">This file is encrypted. Enter its passphrase to restore.</p>
            </div>
            <div style="display:flex;gap:8px;align-items:center;width:100%;flex-wrap:wrap">
                <input
                    type="password"
                    class="passphrase-input"
                    style="flex:1;margin-top:0"
                    placeholder="Passphrase"
                    autocomplete="off"
                    bind:value={importPassphrase}
                    onkeydown={e => {
                        if (e.key === "Enter") void decryptAndImport()
                    }} />
                <button
                    type="button"
                    disabled={importWorking || !importPassphrase}
                    onclick={() => void decryptAndImport()}>
                    {importWorking ? "Decrypting…" : "Decrypt & import"}
                </button>
                <button
                    type="button"
                    class="btn-outline"
                    onclick={() => {
                        pendingEncryptedText = null
                        importPassphrase = ""
                        importError = ""
                    }}>Cancel</button>
            </div>
            {#if importError}<p class="muted" style="color:var(--color-warn)">{importError}</p>{/if}
        </div>
    {/if}
    {#if importWorking && importConflicts.length === 0}
        <p class="notice muted" role="status" aria-live="polite">Working…</p>
    {:else if importConflicts.length > 0}
        <div class="conflict-panel">
            <p class="conflict-title">
                {plural(importConflicts.length, "conflict", "conflicts")} - {plural(
                    importConflicts.length,
                    "title already exists",
                    "titles already exist"
                )} in your library.
            </p>
            <div class="conflict-bulk">
                <span class="muted">Apply to all:</span>
                <button type="button" class="btn-sm" onclick={() => setAllResolutions("overwrite")}
                    >Overwrite all</button>
                <button type="button" class="btn-sm" onclick={() => setAllResolutions("merge")}>Merge all</button>
                <button type="button" class="btn-sm" onclick={() => setAllResolutions("skip")}>Skip all</button>
            </div>
            <div class="conflict-list">
                {#each importConflicts as conflict}
                    <div class="conflict-row">
                        <span class="conflict-name" title={conflict.mangaId}>{conflict.existingTitle}</span>
                        <span class="conflict-hint muted">
                            {#if conflict.importedTitle !== conflict.existingTitle}
                                "{conflict.importedTitle}" in backup ·
                            {/if}
                            {new Date(conflict.importedUpdatedAt).toLocaleDateString()} in backup
                        </span>
                        <select class="conflict-select" bind:value={importResolutions[conflict.mangaId]}>
                            <option value="overwrite">Overwrite</option>
                            <option value="merge">Merge</option>
                            <option value="skip">Skip</option>
                        </select>
                    </div>
                {/each}
            </div>
            {#if importError}
                <p class="notice" role="alert" style="color:var(--error,#f87171);margin:0">{importError}</p>
            {/if}
            <div class="conflict-actions">
                <button type="button" class="btn-outline" onclick={cancelImport}>Cancel</button>
                <button type="button" disabled={importWorking} onclick={() => void confirmImport()}>
                    {importWorking ? "Importing…" : "Import"}
                </button>
            </div>
        </div>
    {:else if dataMessage}
        <p class="notice" role="status" aria-live="polite">{dataMessage}</p>
    {/if}
    {#if showImportBackupHint && !account.linked}
        <div class="import-backup-hint">
            <span
                >Keep this safe: a free weeb.ltd account backs your library up automatically and syncs it across
                devices.</span>
            <div class="account-nudge-actions">
                <button type="button" onclick={startSignIn}>Create a free account</button>
                <button type="button" class="btn-outline" onclick={() => (showImportBackupHint = false)}>
                    Not now
                </button>
            </div>
        </div>
    {/if}

    <ImportReconcile
        mangas={library.filter(m => reconcileIds.includes(m.id) && needsLiveSource(m))}
        onLinked={id => {
            reconcileIds = reconcileIds.filter(rid => rid !== id)
            if (reconcileIds.length === 0 && dataMessage.includes("need a live source")) {
                dataMessage = dataMessage.replace(/\s*\d+ titles? need a live source[^.]*\.?/i, "").trim()
            }
            scheduleLoad()
        }} />

    <ImportReconcile
        mangas={library.filter(m => libScanIds.includes(m.id))}
        heading="Find better sources - {libScanIds.length} {libScanIds.length === 1 ? 'title' : 'titles'}"
        hint="Looks for each title on the sources StoryHoard can search. Use this to find one with more chapters or better availability."
        isLibraryScan={true}
        onLinked={id => {
            libScanIds = libScanIds.filter(lid => lid !== id)
            scheduleLoad()
        }} />
</div>

<div class="dc-h">
    <h2>Connected services</h2>
    <p class="muted">Each one keeps its token on this device only.</p>
</div>
<div class="dc-services">
    <article class="dc-svc" class:open={dataOpen === "weeb"} data-service="weeb">
        <div class="top">
            <span class="logo" aria-hidden="true">w</span>
            <span class="name">weeb.ltd account</span>
            {#if safetyReport.services.account === "off"}
                <span class="dc-pill warn">Not linked</span>
            {:else if safetyReport.services.account === "warn"}
                <span class="dc-pill warn"><span class="dot"></span>Needs a look</span>
            {:else}
                <span class="dc-pill ok"><span class="dot"></span>Linked</span>
            {/if}
        </div>
        {#if account.linked && account.profile}
            <dl class="dc-facts">
                <dt>Account</dt>
                <dd>{account.profile.name ?? "Linked"}</dd>
                <dt>On the account</dt>
                <dd>{plural(account.profile.itemCount ?? 0, "title", "titles")}</dd>
                <dt>Last sync</dt>
                <dd>
                    {account.profile.lastSyncAt ? whenText(account.profile.lastSyncAt, dataNow) : "Not yet"}
                </dd>
            </dl>
            <div class="acts">
                <button
                    type="button"
                    class="btn-sm"
                    onclick={() => void account.syncNow(load)}
                    disabled={account.busy || account.profile.invalid}>
                    {account.busy ? "Syncing…" : "Sync now"}
                </button>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    aria-expanded={dataOpen === "weeb"}
                    onclick={() => toggleDataPanel("weeb")}>
                    {dataOpen === "weeb" ? "Close settings" : "Settings"}
                </button>
            </div>
        {:else}
            <p class="muted pitch">Backs your library up automatically and syncs it across your devices. Free.</p>
            <div class="acts">
                <button type="button" class="btn-sm" onclick={startSignIn}>Create a free account</button>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    aria-expanded={dataOpen === "weeb"}
                    onclick={() => toggleDataPanel("weeb")}>
                    {dataOpen === "weeb" ? "Close" : "I have a code"}
                </button>
            </div>
        {/if}
    </article>

    <article class="dc-svc" class:open={dataOpen === "anilist"} data-service="anilist">
        <div class="top">
            <span class="logo" aria-hidden="true">A</span>
            <span class="name">AniList</span>
            {#if safetyReport.services.anilist === "off"}
                <span class="dc-pill idle">Not connected</span>
            {:else if safetyReport.services.anilist === "warn"}
                <span class="dc-pill warn"><span class="dot"></span>Connected</span>
            {:else}
                <span class="dc-pill ok"><span class="dot"></span>Connected</span>
            {/if}
        </div>
        {#if account.anilistStatus?.hasToken}
            <dl class="dc-facts">
                <dt>Account</dt>
                <dd>{account.anilistStatus.viewerName ?? "Connected"}</dd>
                <dt>Progress</dt>
                <dd>{account.anilistStatus.autoSync ? "Auto, every few hours" : "When you sync"}</dd>
                <dt>Status</dt>
                <dd>
                    Push {account.anilistStatus.statusPush ? "on" : "off"}, pull {account.anilistStatus.statusPull
                        ? "on"
                        : "off"}
                </dd>
                <dt>Last sync</dt>
                <dd>{aniListSyncText(account.anilistStatus, dataNow)}</dd>
            </dl>
            <div class="acts">
                <button type="button" class="btn-sm" onclick={() => void syncAniListNow()} disabled={anilistSyncing}>
                    {anilistSyncing ? "Syncing…" : "Sync now"}
                </button>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    aria-expanded={dataOpen === "anilist"}
                    onclick={() => toggleDataPanel("anilist")}>
                    {dataOpen === "anilist" ? "Close settings" : "Settings"}
                </button>
            </div>
        {:else}
            <p class="muted pitch">
                Connect AniList to sync your read progress. Your token is stored locally on this device only and never
                sent anywhere but AniList.
            </p>
            <div class="acts">
                <button
                    type="button"
                    class="btn-sm"
                    aria-expanded={dataOpen === "anilist"}
                    onclick={() => toggleDataPanel("anilist")}>
                    {dataOpen === "anilist" ? "Close" : "Connect"}
                </button>
            </div>
        {/if}
    </article>

    <article class="dc-svc" class:open={dataOpen === "gist"} data-service="gist">
        <div class="top">
            <span class="logo" aria-hidden="true">G</span>
            <span class="name">GitHub Gist</span>
            {#if safetyReport.services.gist === "off"}
                <span class="dc-pill idle">Not set up</span>
            {:else if safetyReport.services.gist === "warn"}
                <span class="dc-pill warn"
                    ><span class="dot"></span>{account.syncStatus?.autoSync ? "Auto-sync" : "Manual"}</span>
            {:else if account.syncStatus?.autoSync}
                <span class="dc-pill ok"><span class="dot"></span>Auto-sync</span>
            {:else}
                <span class="dc-pill idle">Manual</span>
            {/if}
        </div>
        {#if account.syncStatus?.hasToken}
            <dl class="dc-facts">
                <dt>Gist</dt>
                <dd>
                    {account.syncStatus.gistId ? shortGistId(account.syncStatus.gistId) : "New on first push"}
                </dd>
                <dt>Auto-sync</dt>
                <dd>{account.syncStatus.autoSync ? "Hourly" : "Off"}</dd>
                <dt>Last push</dt>
                <dd>
                    {account.syncStatus.lastPushedAt ? whenText(account.syncStatus.lastPushedAt, dataNow) : "Not yet"}
                </dd>
            </dl>
            {#if account.syncStatus.heldBack}<p class="pitch" role="status">{GIST_HELD_BACK}</p>{/if}
            <div class="acts">
                <button type="button" class="btn-sm" onclick={() => void account.pushGist()} disabled={account.gistBusy}
                    >Push</button>
                {#if account.syncStatus.heldBack}
                    <button type="button" class="btn-sm" onclick={pullSync} disabled={account.gistBusy}>Pull</button>
                {/if}
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    aria-expanded={dataOpen === "gist"}
                    onclick={() => toggleDataPanel("gist")}>
                    {dataOpen === "gist" ? "Close settings" : "Settings"}
                </button>
            </div>
        {:else}
            <p class="muted pitch">
                Push a backup to a private gist with a GitHub token. Stored locally on this device only.
            </p>
            <div class="acts">
                <button
                    type="button"
                    class="btn-sm"
                    aria-expanded={dataOpen === "gist"}
                    onclick={() => toggleDataPanel("gist")}>
                    {dataOpen === "gist" ? "Close" : "Set up"}
                </button>
            </div>
        {/if}
    </article>
</div>

{#if dataOpen === "weeb"}
    <section class="dc-panel" aria-label="weeb.ltd account settings">
        <div class="ph">
            <h3>weeb.ltd account</h3>
            {#if account.linked && account.profile}
                <span class="muted">
                    Linked{account.profile.name ? ` as ${account.profile.name}` : ""}
                    {#if account.profile.invalid}· token revoked{/if}
                    {#if account.profile.syncProblem === "suspended"}
                        · account suspended, sync paused
                    {:else if account.profile.syncProblem === "failed"}
                        · last sync failed
                    {:else if account.profile.syncProblem === "permission"}
                        · waiting for Firefox to allow sending
                    {/if}
                </span>
                <div class="end">
                    <button type="button" class="btn-sm btn-outline" onclick={() => void openAccount()}
                        >More in Settings</button>
                    <button type="button" class="btn-sm btn-outline" onclick={() => void account.unlink()}
                        >Unlink</button>
                </div>
            {/if}
        </div>
        {#if account.linked && account.profile}
            <p class="muted">
                {account.profile.lastSyncAt
                    ? `Last synced ${new Date(account.profile.lastSyncAt).toLocaleString()} · ${plural(account.profile.itemCount ?? 0, "title", "titles")} on the account.`
                    : "Not synced yet."}
            </p>
            {#if account.notTaken}<p class="muted refused-values">{account.notTaken}</p>{/if}
        {:else}
            <div class="dc-trow">
                <div>
                    <p class="row-label">Link this device</p>
                    <p class="muted">
                        Sync your library across browsers and devices. Create a link token at
                        <a href={`${SITE_BASE}/account`} target="_blank" rel="noopener noreferrer">weeb.ltd/account</a>
                        and paste it here. Stored locally on this device only.
                    </p>
                </div>
                <div class="sync-token">
                    <input
                        type="password"
                        placeholder="weeb_…"
                        aria-label="weeb.ltd link token"
                        bind:value={account.linkToken}
                        onkeydown={e => {
                            if (e.key === "Enter") void account.link()
                        }} />
                    <button
                        type="button"
                        onclick={() => void account.link()}
                        disabled={!account.linkToken.trim() || account.busy}>
                        {account.busy ? "Linking…" : "Link"}
                    </button>
                </div>
            </div>
        {/if}
    </section>
{/if}

{#if dataOpen === "anilist"}
    <section class="dc-panel" aria-label="AniList settings">
        <div class="ph">
            <h3>AniList settings</h3>
            {#if account.anilistStatus?.hasToken}
                <span class="muted">
                    {account.anilistStatus.viewerName
                        ? `Connected as ${account.anilistStatus.viewerName}.`
                        : "Connected."} Token stored locally on this device only.
                </span>
                <div class="end">
                    <button type="button" class="btn-sm btn-outline" onclick={() => void disconnectAniList()}
                        >Disconnect</button>
                </div>
            {/if}
        </div>
        {#if !account.anilistStatus?.hasToken}
            <ol class="anilist-steps" style="margin:0;padding-left:20px;line-height:1.9;max-width:640px">
                <li>
                    Open
                    <a href="https://anilist.co/settings/developer" target="_blank" rel="noopener noreferrer"
                        >anilist.co/settings/developer</a>
                    and click <strong>Create New Client</strong>.
                </li>
                <li><strong>Name:</strong> anything, for example <code>StoryHoard</code>.</li>
                <li>
                    <strong>Redirect URL:</strong> paste this exactly:
                    <span class="copy-field" style="display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap">
                        <code>{ANILIST_PIN_REDIRECT}</code>
                        <button type="button" class="btn-sm" onclick={() => void copyAniListRedirect()}>
                            {anilistRedirectCopied ? "Copied" : "Copy"}
                        </button>
                    </span>
                </li>
                <li>
                    Click <strong>Save</strong>, then copy the <strong>Client ID</strong> it shows (a number, e.g.
                    <code>47574</code>).
                </li>
                <li>
                    Paste your <strong>Client ID</strong> here:
                    <input
                        type="text"
                        inputmode="numeric"
                        class="anilist-clientid"
                        style="margin-left:6px;width:200px;max-width:100%"
                        placeholder="Client ID, e.g. 47574"
                        bind:value={anilistClientId} />
                </li>
                {#if anilistAuthorizeUrl}
                    <li>
                        Copy this URL, open it in your browser, and approve. AniList then shows your
                        <strong>access token</strong> - copy that.
                        <span
                            class="copy-field"
                            style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:4px">
                            <code style="word-break:break-all">{anilistAuthorizeUrl}</code>
                            <button type="button" class="btn-sm" onclick={() => void copyAniListAuthorize()}>
                                {anilistAuthorizeCopied ? "Copied" : "Copy"}
                            </button>
                            <a href={anilistAuthorizeUrl} target="_blank" rel="noopener noreferrer"> Open </a>
                        </span>
                    </li>
                {:else}
                    <li class="muted">Enter your Client ID above to get your authorize URL.</li>
                {/if}
                <li>Paste the token in the box below and click <strong>Connect</strong>.</li>
            </ol>
            <div class="sync-token">
                <input
                    type="password"
                    placeholder="AniList token"
                    aria-label="AniList token"
                    bind:value={anilistToken} />
                <button type="button" onclick={() => void saveAniListToken()} disabled={!anilistToken.trim()}>
                    Connect
                </button>
            </div>
        {:else}
            <div class="dc-tgrid">
                <div class="dc-trow">
                    <div>
                        <p class="row-label">Auto-sync</p>
                        <p class="muted">Push read progress to AniList every few hours when enabled.</p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Auto-sync progress to AniList"
                            checked={account.anilistStatus?.autoSync ?? false}
                            onchange={e => void toggleAniListAutoSync(e.currentTarget.checked)} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="dc-trow">
                    <div>
                        <p class="row-label">Push status to AniList</p>
                        <p class="muted">
                            When you mark a title paused, dropped, planning, or completed here, set the same status on
                            its AniList entry.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Push status to AniList"
                            checked={account.anilistStatus?.statusPush ?? false}
                            onchange={e => void toggleAniListStatusSync("statusPush", e.currentTarget.checked)} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="dc-trow">
                    <div>
                        <p class="row-label">Pull status from AniList</p>
                        <p class="muted">
                            Apply the status you set on AniList back onto your library here. With both push and pull on,
                            the side you changed most recently wins.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Pull status from AniList"
                            checked={account.anilistStatus?.statusPull ?? false}
                            onchange={e => void toggleAniListStatusSync("statusPull", e.currentTarget.checked)} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="dc-trow">
                    <div>
                        <p class="row-label">Sync library membership</p>
                        <p class="muted">
                            Also add titles to your AniList list (unread as Planning) and remove a title's entry when
                            you remove it here. This changes your AniList list, not just progress.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Sync library membership with AniList"
                            checked={account.anilistStatus?.syncMembership ?? false}
                            onchange={e => void toggleAniListMembership(e.currentTarget.checked)} />
                        <span class="track"></span>
                    </label>
                </div>
            </div>
            <div class="dc-trow">
                <div>
                    <p class="row-label">Sync now</p>
                    <p class="muted">
                        Pushes each title's chapter progress (whole numbers). Never lowers your AniList progress. A big
                        library is done in parts.
                        {account.anilistStatus ? `Last sync: ${aniListSyncText(account.anilistStatus, dataNow)}` : ""}
                    </p>
                </div>
                <button type="button" onclick={() => void syncAniListNow()} disabled={anilistSyncing}>
                    {anilistSyncing ? "Syncing…" : "Sync now"}
                </button>
            </div>
            <div class="dc-trow">
                <div>
                    <p class="row-label">Import my AniList list</p>
                    <p class="muted">
                        Pull your AniList manga into the library. New titles are added without a source, then appear in
                        the reconcile panel so you can attach a mirror. Existing titles are skipped.
                    </p>
                    <p class="muted" style="margin-top:8px">
                        Unchecking skips those entries from your AniList lists on import.
                    </p>
                    <div class="detail-toggles" style="margin-top:8px">
                        <label class="menu-toggle">
                            <input
                                type="checkbox"
                                checked={settings?.anilistImportPaused ?? true}
                                onchange={e => void updateSetting({ anilistImportPaused: e.currentTarget.checked })} />
                            Import paused titles
                        </label>
                        <label class="menu-toggle">
                            <input
                                type="checkbox"
                                checked={settings?.anilistImportDropped ?? true}
                                onchange={e =>
                                    void updateSetting({
                                        anilistImportDropped: e.currentTarget.checked
                                    })} />
                            Import dropped titles
                        </label>
                        <label class="menu-toggle">
                            <input
                                type="checkbox"
                                checked={settings?.anilistImportPlanning ?? false}
                                onchange={e =>
                                    void updateSetting({
                                        anilistImportPlanning: e.currentTarget.checked
                                    })} />
                            Import planning titles
                        </label>
                    </div>
                </div>
                <button type="button" onclick={() => void importAniListNow()} disabled={anilistImporting}>
                    {anilistImporting ? "Importing…" : "Import"}
                </button>
            </div>
        {/if}
    </section>
{/if}

{#if dataOpen === "gist"}
    <section class="dc-panel" aria-label="GitHub Gist settings">
        <div class="ph">
            <h3>GitHub Gist sync</h3>
            <span class="muted">
                {account.syncStatus?.lastPushedAt
                    ? `Last pushed ${new Date(account.syncStatus.lastPushedAt).toLocaleString()}.`
                    : "Not pushed yet."}
            </span>
            <div class="end">
                <button
                    type="button"
                    class="btn-sm"
                    onclick={() => void account.pushGist()}
                    disabled={!account.syncStatus?.hasToken || account.gistBusy}>
                    Push
                </button>
                <button
                    type="button"
                    class="btn-sm btn-outline"
                    onclick={pullSync}
                    disabled={!account.syncStatus?.hasToken || !account.syncStatus?.gistId || account.gistBusy}>
                    Pull
                </button>
            </div>
        </div>
        <div class="dc-tgrid">
            <div class="dc-trow">
                <div>
                    <p class="row-label">Personal access token</p>
                    <p class="muted">
                        A token with the <code>gist</code> scope. Stored locally on this device only.
                        {account.syncStatus?.hasToken ? " A token is saved." : ""}
                    </p>
                </div>
                <div class="sync-token">
                    <input
                        type="password"
                        aria-label="GitHub personal access token"
                        placeholder={account.syncStatus?.hasToken ? "••••••• (saved)" : "ghp_…"}
                        bind:value={syncToken} />
                    <button type="button" onclick={saveSyncToken} disabled={!syncToken.trim()}>Save</button>
                </div>
            </div>
            <div class="dc-trow">
                <div>
                    <p class="row-label">Gist ID</p>
                    <p class="muted">Leave blank to create a new private gist on first push.</p>
                </div>
                <input
                    class="sync-gist"
                    aria-label="Gist ID"
                    placeholder="(auto)"
                    bind:value={account.gistIdInput}
                    onchange={saveGistId} />
            </div>
            <div class="dc-trow">
                <div>
                    <p class="row-label">Auto-sync</p>
                    <p class="muted">Push the backup to the gist hourly when enabled.</p>
                </div>
                <label class="toggle">
                    <input
                        type="checkbox"
                        aria-label="Auto-sync to the gist"
                        checked={account.syncStatus?.autoSync ?? false}
                        disabled={!account.syncStatus?.hasToken}
                        onchange={e => void toggleAutoSync(e.currentTarget.checked)} />
                    <span class="track"></span>
                </label>
            </div>
        </div>
    </section>
{/if}
{#if account.message}<p class="notice">{account.message}</p>{/if}
{#if account.gistMessage}<p class="notice">{account.gistMessage}</p>{/if}
{#if anilistMessage}<p class="notice">{anilistMessage}</p>{/if}

<div class="dc-h dc-h-files"><h2>Files</h2></div>
<div class="dc-files">
    <div class="dc-frow">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path></svg></span>
        <div>
            <p class="row-label">Backup library</p>
            <p class="muted">
                Export manga, chapters, progress, and history as JSON. Add a passphrase to encrypt it (AES-GCM) - you'll
                need the same passphrase to restore.
            </p>
            <input
                type="password"
                class="passphrase-input"
                placeholder="Optional passphrase to encrypt"
                autocomplete="new-password"
                bind:value={exportPassphrase} />
        </div>
        <button type="button" class="btn-outline" onclick={() => void exportData()}>Export</button>
    </div>
    <div class="dc-frow">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M12 20V9M7 14l5-5 5 5M5 4h14"></path></svg></span>
        <div>
            <p class="row-label">Restore backup</p>
            <p class="muted">Import a previously exported StoryHoard backup file (plain or encrypted).</p>
        </div>
        <label class="file-label">
            Import
            <input
                type="file"
                accept="application/json,.json"
                onchange={e => {
                    const input = e.currentTarget
                    const f = input.files?.[0]
                    // Reset so selecting the same file again (e.g. after a
                    // cancelled/failed import) still fires a change event.
                    input.value = ""
                    if (f) void importData(f)
                }} />
        </label>
    </div>
    <div class="dc-frow dc-frow-wide">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"><path d="M4 8h13l-3-3M20 16H7l3 3"></path></svg></span>
        <div>
            <p class="row-label">Import from another reader</p>
            <p class="muted">
                Bring a library across from Mihon, Tachiyomi (SY, J2K, Aniyomi, Neko, older .json backups) or Mangayomi.
                Titles, read progress, categories and AniList links come across; each new title is tracked until it is
                linked to one of your sources. You see what will change before anything is written, and a restore point
                is saved first so you can undo it.
            </p>
            {#if readerImportPreview}
                <div
                    class="reader-import-preview"
                    style="display:flex;flex-direction:column;gap:8px;width:100%;margin-top:10px">
                    <p class="muted">
                        {plural(readerImportPreview.total, "title", "titles")} in this file, {readerImportPreview.withProgress}
                        with read progress,
                        {readerImportPreview.withAniList} with an AniList link.
                        {#if readerImportPreview.notInLibrary > 0}
                            {readerImportPreview.notInLibrary} were not in your library there and are left out.
                        {/if}
                    </p>
                    <label style="display:flex;gap:6px;align-items:center">
                        <input
                            type="checkbox"
                            checked={readerImportRaiseProgress}
                            disabled={readerImportWorking}
                            onchange={e => setReaderImportRaiseProgress(e.currentTarget.checked)} />
                        Move progress up where the file is further ahead (never moves it back)
                    </label>
                    {#each READER_IMPORT_GROUPS as g (g.group)}
                        {@const count = readerImportPreview.counts[g.group]}
                        {@const sample = readerImportPreview.samples[g.group] ?? []}
                        {#if count > 0}
                            <details class="reader-import-group">
                                <summary>{count} · {g.label}</summary>
                                <ul class="muted">
                                    {#each sample as row, i (i)}
                                        <li>
                                            {row.title}{#if row.group === "progress"}: chapter {row.from ?? "none"} to {row.to}{/if}
                                        </li>
                                    {/each}
                                    {#if count > sample.length}<li>
                                            and {count - sample.length} more
                                        </li>{/if}
                                </ul>
                            </details>
                        {/if}
                    {/each}
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                        <button type="button" disabled={readerImportWorking} onclick={() => void confirmReaderImport()}>
                            {readerImportWorking ? "Importing…" : "Import"}
                        </button>
                        <button type="button" class="btn-outline" onclick={cancelReaderImport}>Cancel</button>
                    </div>
                </div>
            {/if}
            {#if readerImportMessage}<p class="muted" style="margin-top:8px">{readerImportMessage}</p>{/if}
            {#if readerImportUndoId !== null}
                <button
                    type="button"
                    class="btn-outline"
                    style="margin-top:8px"
                    disabled={backupRestoring}
                    onclick={() => void undoReaderImport()}>
                    Undo this import
                </button>
            {/if}
        </div>
        <div class="dc-frow-ctl">
            <select bind:value={readerImportFormat} aria-label="Backup format">
                {#each IMPORT_FORMATS as f}
                    <option value={f.id}>{f.label}</option>
                {/each}
            </select>
            <label class="file-label">
                Choose file
                <input
                    type="file"
                    accept={readerImportAccept}
                    onchange={e => {
                        const input = e.currentTarget
                        const f = input.files?.[0]
                        input.value = ""
                        if (f) void previewReaderImport(f)
                    }} />
            </label>
            {#if readerImportWorking && !readerImportPreview}<span class="muted">Reading…</span>{/if}
        </div>
    </div>
    <div class="dc-frow" id="data-snapshots">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"
                ><path d="M9 14L4 9l5-5"></path><path d="M4 9h10a6 6 0 0 1 0 12h-3"></path></svg
            ></span>
        <div>
            <p class="row-label">Snapshots</p>
            <p class="muted">
                Automatic safety-net snapshots taken before imports, syncs, clears, and repairs. Restoring replaces the
                current library with the snapshot (and itself takes a snapshot first, so a restore is always undoable).
            </p>
            {#if snapshotsOpen}
                {#if backupsList.length === 0}
                    <p class="muted" style="margin-top:8px">
                        {backupsFailed
                            ? "Your backups could not be read. Open this page again in a moment."
                            : "No backups yet."}
                    </p>
                {:else}
                    <div class="conflict-list" style="width:100%;max-height:none;margin-top:10px">
                        {#each backupsList as backup (backup.id)}
                            <div class="conflict-row" style="grid-template-columns:1fr auto;grid-template-rows:auto">
                                <span class="conflict-name" style="grid-row:1">{backup.reason}</span>
                                <span class="conflict-hint muted" style="grid-row:2">
                                    {new Date(backup.createdAt).toLocaleString()}
                                </span>
                                <div style="grid-column:2;grid-row:1 / 3;display:flex;gap:6px">
                                    {#if backupRestoreConfirm === backup.id}
                                        <button
                                            type="button"
                                            class="btn-outline"
                                            onclick={() => (backupRestoreConfirm = null)}>Cancel</button>
                                        <button
                                            type="button"
                                            class="btn-danger"
                                            disabled={backupRestoring}
                                            onclick={() => void restoreBackupById(backup.id)}>
                                            {backupRestoring ? "Restoring…" : "Yes, restore"}
                                        </button>
                                    {:else}
                                        <button
                                            type="button"
                                            class="btn-sm"
                                            onclick={() => (backupRestoreConfirm = backup.id)}>Restore</button>
                                    {/if}
                                </div>
                            </div>
                        {/each}
                    </div>
                {/if}
            {/if}
            {#if backupMessage}
                <p class="notice" role="status" aria-live="polite">{backupMessage}</p>
            {/if}
        </div>
        <button
            type="button"
            class="btn-outline"
            aria-expanded={snapshotsOpen}
            onclick={() => (snapshotsOpen = !snapshotsOpen)}>
            {snapshotsOpen ? "Hide" : `View (${backupsList.length})`}
        </button>
    </div>
    <div class="dc-frow">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"
                ><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path><path
                    d="M14 3v5h5M9 13h6M9 17h6"></path
                ></svg
            ></span>
        <div>
            <p class="row-label">Export diagnostic log</p>
            <p class="muted">
                A redacted text log of recent activity (chapter fetches, update checks, errors) to help diagnose a
                problem. Includes your library's titles/sources but no tokens.
            </p>
        </div>
        <button type="button" class="btn-outline" onclick={() => void exportLog()}>Export log</button>
    </div>
    <div class="dc-frow">
        <span class="fic" aria-hidden="true"
            ><svg class="dc-ic" viewBox="0 0 24 24"
                ><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"></path
                ></svg
            ></span>
        <div>
            <p class="row-label">Repair auto-tracked entries</p>
            <p class="muted">
                Finds library titles that were created as a fallback when a chapter couldn't be matched to a real source
                page (e.g. during a period a source was broken), and merges the duplicates into one properly-linked
                title.
            </p>
        </div>
        <button type="button" class="btn-outline" disabled={cleanupScanning} onclick={() => void runCleanupScan()}>
            {cleanupScanning ? "Scanning…" : "Scan"}
        </button>
    </div>
    {#if LabSampleRow}
        <LabSampleRow onloaded={sampleDataLoaded} />
    {/if}
</div>
{#if cleanupResult}
    <div class="conflict-panel">
        <p class="conflict-title">
            {cleanupResult.groups.length} title{cleanupResult.groups.length !== 1 ? "s" : ""} found from
            {cleanupResult.candidateCount} auto-tracked entr{cleanupResult.candidateCount !== 1 ? "ies" : "y"}
            {#if cleanupResult.unresolved.length > 0}
                · {cleanupResult.unresolved.length} could not be resolved
            {/if}
        </p>
        <div class="conflict-list" style="max-height:360px">
            {#each cleanupResult.groups as group (group.canonicalId)}
                <div
                    style="display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:6px;background:var(--surface-raised, rgba(255,255,255,0.03))">
                    <div style="display:flex;align-items:center;gap:8px">
                        <input
                            type="checkbox"
                            checked={cleanupSelected[group.canonicalId] !== false}
                            onchange={e =>
                                (cleanupSelected = {
                                    ...cleanupSelected,
                                    [group.canonicalId]: e.currentTarget.checked
                                })} />
                        <span class="conflict-name" style="max-width:none">{group.canonicalTitle}</span>
                        <span class="conflict-hint muted" style="max-width:none">
                            {sourceName(group.sourceId)} · {group.records.length} entr{group.records.length !== 1
                                ? "ies"
                                : "y"}{group.selfHeal ? " · self-heal" : ""}{group.inLibrary
                                ? " · already in library"
                                : ""}
                        </span>
                        <button
                            type="button"
                            class="btn-sm"
                            style="margin-left:auto"
                            onclick={() =>
                                (cleanupExpanded = {
                                    ...cleanupExpanded,
                                    [group.canonicalId]: !cleanupExpanded[group.canonicalId]
                                })}>
                            {cleanupExpanded[group.canonicalId] ? "Hide" : "Show"} entries
                        </button>
                    </div>
                    {#if cleanupExpanded[group.canonicalId]}
                        <div style="padding-left:26px;display:flex;flex-direction:column;gap:4px">
                            {#each group.records as record (record.mangaId)}
                                <p class="muted" style="font-size:12px;margin:0">
                                    {record.title} - {record.sourceUrl} - ch.
                                    {record.matchedChapterNumbers.join(", ") || "?"} ({record.matchedBy})
                                </p>
                            {/each}
                            {#if group.overflowCount}
                                <p class="muted" style="font-size:12px;margin:0">
                                    …and {group.overflowCount} more (picked up on a later scan)
                                </p>
                            {/if}
                        </div>
                    {/if}
                </div>
            {/each}
        </div>
        {#if cleanupResult.unresolved.length > 0}
            <p class="conflict-hint muted" style="margin:0">Unresolved:</p>
            <div class="conflict-list">
                {#each cleanupResult.unresolved as u (u.mangaId)}
                    <div class="conflict-row">
                        <span class="conflict-name">{u.title}</span>
                        <span class="conflict-hint muted">{sourceName(u.sourceId)} · {u.reason}</span>
                    </div>
                {/each}
            </div>
        {/if}
        <div class="conflict-actions">
            <button type="button" class="btn-outline" onclick={cancelCleanup}>Cancel</button>
            <button
                type="button"
                disabled={cleanupApplying || cleanupSelectedGroups.length === 0}
                onclick={() => void applyCleanup()}>
                {cleanupApplying
                    ? "Merging…"
                    : `Merge ${cleanupSelectedEntryCount} entries into ${cleanupSelectedGroups.length} titles`}
            </button>
        </div>
    </div>
{:else if cleanupMessage}
    <p class="notice" role="status" aria-live="polite">
        {cleanupMessage}
        {#if cleanupBackupId !== null}
            <button type="button" class="btn-sm" onclick={() => void undoCleanup()}>Undo</button>
        {/if}
    </p>
{/if}
<div class="dc-pointer">
    <span>Titles not updating? Fixes for update problems live in <strong>Sources &gt; Fix updates</strong>.</span>
    <button type="button" class="btn-sm btn-outline" onclick={() => openSourcesPage("fix")}>Open</button>
</div>
