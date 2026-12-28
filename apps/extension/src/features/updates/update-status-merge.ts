import { isRetryCause, relinkRows, type RelinkRow } from "../sources"

// A check of some sites, or a scheduled run of the titles that were due, replaces only its own part of the
// stored library-wide status. The fix-it page then sees problems clear (or stay) for what was re-checked,
// without the rest of the last full check being thrown away.

type Row = { sourceId?: string; mangaId?: string; [key: string]: unknown }
type Counts = Record<string, number>
// Every title behind a count, by site. The rows are capped for display; these are not, so a merge knows
// which titles a count is made of and can take a re-checked title out of it exactly once.
export type TitleIds = Record<string, string[]>

export type MergeableStatus = {
    checked: number
    updated: number
    failed: number
    checkedAt: number
    errors?: Row[]
    relinkTitles?: Row[]
    // Titles whose last list came back empty or stopped short, behind the counts by site, and titles that only
    // update when the reader visits ("visit"), counted in trackingOnly.
    listTitles?: Row[]
    // One row per site that asked for a browser check, with its titles in titleIds.
    needsVerify?: Row[]
    // The titles behind skippedSources.
    skippedTitleIds?: TitleIds
    failedTitleIds?: TitleIds
    relinkTitleIds?: TitleIds
    failedUnlisted?: Counts
    relinkUnlisted?: Counts
    // Titles a run left out because their site asked for a pause, and when each site's pause ends.
    notReachedIds?: TitleIds
    pausedUntil?: Counts
    failuresBySource?: Counts
    needsRelink?: Counts
    causesBySource?: Record<string, Counts>
    skippedSources?: Counts
    trackingOnly?: Counts
    emptyLists?: Counts
    shortLists?: Counts
    [key: string]: unknown
}

function replaceKeys<T>(
    map: Record<string, T> | undefined,
    sourceIds: ReadonlySet<string>,
    next: Record<string, T> | undefined
) {
    const out = { ...(map ?? {}) }
    for (const sourceId of sourceIds) {
        delete out[sourceId]
        if (next?.[sourceId] !== undefined) out[sourceId] = next[sourceId]
    }
    return out
}

const inSources = (row: Row, sourceIds: ReadonlySet<string>) =>
    row.sourceId !== undefined && sourceIds.has(row.sourceId)

function replaceRows<T extends Row>(rows: T[] | undefined, sourceIds: ReadonlySet<string>, next: T[] | undefined): T[] {
    return [
        ...(rows ?? []).filter(row => !inSources(row, sourceIds)),
        ...(next ?? []).filter(row => inSources(row, sourceIds))
    ]
}

// Per-site notices that carry no title, so a run can only refresh them for the sites it reached.
const NOTICES = ["causesBySource", "trackingOnly", "emptyLists", "shortLists"]

function replaceFields<T extends MergeableStatus>(
    previous: T,
    run: T,
    sourceIds: ReadonlySet<string>,
    fields: readonly string[] = NOTICES
) {
    const of = (status: T, field: string) => status[field] as Record<string, unknown> | undefined
    return Object.fromEntries(fields.map(field => [field, replaceKeys(of(previous, field), sourceIds, of(run, field))]))
}

const sum = (counts: Counts | undefined, sourceIds: ReadonlySet<string>) =>
    [...sourceIds].reduce((total, sourceId) => total + (counts?.[sourceId] ?? 0), 0)

// A status stored before the id lists existed only names the titles in its rows.
function titleIds(ids: TitleIds | undefined, rows: Row[] | undefined): TitleIds {
    if (ids) return ids
    const out: Record<string, Set<string>> = {}
    for (const row of rows ?? []) {
        if (!row.mangaId || row.sourceId === undefined) continue
        ;(out[row.sourceId] ??= new Set()).add(row.mangaId)
    }
    return Object.fromEntries(Object.entries(out).map(([sourceId, set]) => [sourceId, [...set]]))
}

// The part of each site's count that no id names. A status stored before the id lists existed names only the
// titles in its capped rows, so the rest of its counts lives here until a check of that site replaces it.
function unlistedCounts(
    ids: TitleIds | undefined,
    rows: Row[] | undefined,
    counts: Counts | undefined,
    stored: Counts | undefined
): Counts {
    return ids ? (stored ?? {}) : unnamed(counts, titleIds(undefined, rows))
}

function unnamed(counts: Counts | undefined, ids: TitleIds = {}): Counts {
    return without(counts, Object.fromEntries(Object.entries(ids).map(([sourceId, list]) => [sourceId, list.length])))
}

// A title a run names for the first time in a site that still has unnamed titles is most likely one of them,
// so it moves from the unnamed part to the named part instead of being counted twice.
function remainingUnlisted(unlisted: Counts, previous: TitleIds, merged: TitleIds): Counts {
    const known = new Set(idsIn(previous))
    const out: Counts = {}
    for (const [sourceId, count] of Object.entries(unlisted)) {
        const named = (merged[sourceId] ?? []).filter(id => !known.has(id)).length
        if (count - named > 0) out[sourceId] = count - named
    }
    return out
}

export function countIds(ids: TitleIds, unlisted: Counts = {}): Counts {
    const sourceIds = new Set([...Object.keys(ids), ...Object.keys(unlisted)])
    return Object.fromEntries(
        [...sourceIds]
            .map(sourceId => [sourceId, (ids[sourceId]?.length ?? 0) + (unlisted[sourceId] ?? 0)] as const)
            .filter(([, n]) => n > 0)
            .sort((a, b) => b[1] - a[1])
    )
}

const totalCounts = (counts: Counts) => Object.values(counts).reduce((total, n) => total + n, 0)

export function mergeSourceStatus<T extends MergeableStatus>(
    previous: T | undefined,
    run: T,
    sourceIds: readonly string[],
    checkedIds: ReadonlySet<string> = new Set()
): T {
    if (!previous) return run
    const ids = new Set(sourceIds)
    return {
        ...previous,
        checkedAt: run.checkedAt,
        updated: previous.updated + run.updated,
        failed: Math.max(0, previous.failed - sum(previous.failuresBySource, ids)) + sum(run.failuresBySource, ids),
        errors: replaceRows(previous.errors, ids, run.errors),
        relinkTitles: replaceRows(previous.relinkTitles, ids, run.relinkTitles),
        listTitles: replaceRows(previous.listTitles, ids, run.listTitles),
        failedTitleIds: replaceKeys(
            titleIds(previous.failedTitleIds, previous.errors),
            ids,
            titleIds(run.failedTitleIds, run.errors)
        ),
        relinkTitleIds: replaceKeys(
            titleIds(previous.relinkTitleIds, previous.relinkTitles),
            ids,
            titleIds(run.relinkTitleIds, run.relinkTitles)
        ),
        failedUnlisted: replaceKeys(
            unlistedCounts(
                previous.failedTitleIds,
                previous.errors,
                previous.failuresBySource,
                previous.failedUnlisted
            ),
            ids,
            run.failedUnlisted
        ),
        relinkUnlisted: replaceKeys(
            unlistedCounts(
                previous.relinkTitleIds,
                previous.relinkTitles,
                previous.needsRelink,
                previous.relinkUnlisted
            ),
            ids,
            run.relinkUnlisted
        ),
        ...mergeStopped(previous, run, checkedIds, ids),
        ...replaceFields(previous, run, ids, ["failuresBySource", "needsRelink", "notReachedIds", ...NOTICES])
    }
}

// The previous titles minus the ones the run checked, plus what the run found. A title is in at most one
// site's list, so a count never holds it twice however many runs re-check it.
function mergeTitleIds(previous: TitleIds = {}, checked: ReadonlySet<string>, run: TitleIds = {}): TitleIds {
    const out: Record<string, Set<string>> = {}
    const placed = new Set<string>()
    const add = (sourceId: string, id: string) => {
        if (placed.has(id)) return
        placed.add(id)
        ;(out[sourceId] ??= new Set()).add(id)
    }
    for (const [sourceId, list] of Object.entries(run)) for (const id of list) add(sourceId, id)
    for (const [sourceId, list] of Object.entries(previous)) {
        for (const id of list) if (!checked.has(id)) add(sourceId, id)
    }
    return Object.fromEntries(Object.entries(out).map(([sourceId, set]) => [sourceId, [...set]]))
}

const verifyIds = (row: Row | undefined) => (row?.["titleIds"] ?? {}) as TitleIds
const verifyCount = (row: Row) => (typeof row["count"] === "number" ? row["count"] : 1)
const idsIn = (...lists: Array<TitleIds | undefined>) => lists.flatMap(ids => Object.values(ids ?? {}).flat())
const unnamedIn = (row: Row) => verifyCount(row) - idsIn(verifyIds(row)).length

// The titles whose site stopped the check, with a browser check or a block: the run's, but for those `standing` with a
// problem of their own that it did not ask about, and the earlier ones it did not `check` and that do not wait for
// something else now. One row per origin. A status stored before their ids were kept only has a count, which stays
// until a run reaches the site.
function mergeStopped(
    previous: MergeableStatus,
    run: Partial<MergeableStatus>,
    checked: Iterable<string>,
    reachedSources: ReadonlySet<string> = new Set(),
    standing: ReadonlySet<string> = new Set()
) {
    const gone = new Set([
        ...checked,
        ...idsIn(run.notReachedIds, run.skippedTitleIds, ...(run.needsVerify ?? []).map(verifyIds))
    ])
    const rows = new Map<unknown, Row>()
    const add = (row: Row, drop: ReadonlySet<string>, uncounted: number) => {
        const into = rows.get(row["origin"])
        const titleIds = mergeTitleIds(verifyIds(row), drop, verifyIds(into))
        const count = idsIn(titleIds).length + uncounted + (into ? unnamedIn(into) : 0)
        rows.set(row["origin"], !into && count === verifyCount(row) ? row : { ...(into ?? row), count, titleIds })
    }
    for (const row of run.needsVerify ?? []) add(row, standing, unnamedIn(row))
    for (const row of previous.needsVerify ?? [])
        add(row, gone, reachedSources.has(row.sourceId ?? "") ? 0 : unnamedIn(row))
    const skippedTitleIds = mergeTitleIds(previous.skippedTitleIds, gone, mergeTitleIds(run.skippedTitleIds, standing))
    return {
        needsVerify: [...rows.values()].filter(verifyCount),
        skippedTitleIds,
        skippedSources: countIds(
            skippedTitleIds,
            replaceKeys(
                unnamed(previous.skippedSources, previous.skippedTitleIds),
                reachedSources,
                unnamed(run.skippedSources, run.skippedTitleIds)
            )
        )
    }
}

// Which titles keep a row when there are more than `most`: the first of each site and `field`, so that no site goes
// missing, then those a page cannot tell from the others of their site. The id lists still name every title.
function capRows<T extends Row>(rows: T[], most: number, field: string, isUsual: (value: unknown) => boolean): T[] {
    if (rows.length <= most) return rows
    const firstOf = new Map<string, T>()
    for (const row of rows) {
        const kind = `${row[field]} ${row.sourceId}`
        if (!firstOf.has(kind)) firstOf.set(kind, row)
    }
    const firsts = new Set(firstOf.values())
    const rest = rows.filter(row => !firsts.has(row))
    const ordered = [...firsts, ...rest.filter(row => !isUsual(row[field])), ...rest.filter(row => isUsual(row[field]))]
    return ordered.slice(0, Math.max(most, firsts.size))
}

export const capRelinkRows = <T extends Row>(rows: T[], most: number) =>
    capRows(rows, most, "reason", reason => reason === "site-off")
export const capErrorRows = <T extends Row>(rows: T[], most: number) =>
    capRows(rows, most, "cause", cause => isRetryCause(String(cause)))

const dropChecked = <T extends Row>(rows: T[] | undefined, checked: ReadonlySet<string>) =>
    (rows ?? []).filter(row => row.mangaId === undefined || !checked.has(row.mangaId))

// Which titles wait for their site is known locally, before any check has run (right after the update that
// stopped bundling the user's sites, say). The titles found are the status's site-off titles from now on, and a
// title listed as site-off before, with a row or past them, that is not any more is taken out. Everything else is left as it was. With no
// status yet, one is started that no check has filled in (checkedAt 0).
export function mergeSiteOffTitles(previous: MergeableStatus | undefined, run: Row[]): MergeableStatus {
    const base = previous ?? { checked: 0, updated: 0, failed: 0, checkedAt: 0 }
    const previousRelink = titleIds(base.relinkTitleIds, base.relinkTitles)
    const listed = relinkRows({
        relinkTitles: (base.relinkTitles ?? []) as RelinkRow[],
        relinkTitleIds: previousRelink
    }).filter(row => row.reason === "site-off")
    const touched = new Set([...run, ...listed].flatMap(row => (row.mangaId ? [row.mangaId] : [])))
    const relinkTitleIds = mergeTitleIds(previousRelink, touched, titleIds(undefined, run))
    const relinkUnlisted = remainingUnlisted(
        unlistedCounts(base.relinkTitleIds, base.relinkTitles, base.needsRelink, base.relinkUnlisted),
        previousRelink,
        relinkTitleIds
    )
    return {
        ...base,
        ...(base.notReachedIds ? { notReachedIds: mergeTitleIds(base.notReachedIds, touched) } : {}),
        ...mergeStopped(base, {}, touched),
        relinkTitles: [...run, ...dropChecked(base.relinkTitles, touched)],
        relinkTitleIds,
        relinkUnlisted,
        needsRelink: countIds(relinkTitleIds, relinkUnlisted)
    }
}

// A scheduled run checks only the titles that were due. Their rows are replaced by what the run found;
// every other title's problems stay until a run checks it again. The run's own rows come first, so a
// caller capping the lists keeps the newest. Counts come from the id lists plus any unnamed remainder a legacy
// status carried, never from the capped rows alone.
export function mergeTitleStatus<T extends MergeableStatus>(
    previous: T | undefined,
    run: T,
    checkedIds: ReadonlySet<string>,
    reachedSources: ReadonlySet<string>
): T {
    if (!previous) return run
    const previousFailed = titleIds(previous.failedTitleIds, previous.errors)
    const previousRelink = titleIds(previous.relinkTitleIds, previous.relinkTitles)
    // A title that had a problem before and is now waiting for its site is only waiting.
    const answered = new Set([...checkedIds, ...idsIn(run.notReachedIds)])
    const failedTitleIds = mergeTitleIds(previousFailed, answered, titleIds(run.failedTitleIds, run.errors))
    const relinkTitleIds = mergeTitleIds(previousRelink, answered, titleIds(run.relinkTitleIds, run.relinkTitles))
    const failedUnlisted = remainingUnlisted(
        unlistedCounts(previous.failedTitleIds, previous.errors, previous.failuresBySource, previous.failedUnlisted),
        previousFailed,
        failedTitleIds
    )
    const relinkUnlisted = remainingUnlisted(
        unlistedCounts(previous.relinkTitleIds, previous.relinkTitles, previous.needsRelink, previous.relinkUnlisted),
        previousRelink,
        relinkTitleIds
    )
    const failuresBySource = countIds(failedTitleIds, failedUnlisted)
    const notReachedIds = mergeTitleIds(previous.notReachedIds, checkedIds, run.notReachedIds)
    const listTitles = [...(run.listTitles ?? []), ...dropChecked(previous.listTitles, checkedIds)]
    const standing = new Set([
        ...idsIn(failedTitleIds, relinkTitleIds, notReachedIds),
        ...listTitles.map(row => (row["kind"] === "visit" && row.mangaId) || "")
    ])
    return {
        ...previous,
        ...run,
        failed: totalCounts(failuresBySource),
        errors: [...(run.errors ?? []), ...dropChecked(previous.errors, answered)],
        relinkTitles: [...(run.relinkTitles ?? []), ...dropChecked(previous.relinkTitles, answered)],
        listTitles,
        failedTitleIds,
        relinkTitleIds,
        failedUnlisted,
        relinkUnlisted,
        failuresBySource,
        needsRelink: countIds(relinkTitleIds, relinkUnlisted),
        notReachedIds,
        ...mergeStopped(previous, run, checkedIds, reachedSources, standing),
        ...replaceFields(previous, run, reachedSources)
    }
}

// The count each kind of row in listTitles belongs to.
const LIST_COUNTS = { empty: "emptyLists", short: "shortLists", visit: "trackingOnly" } as const
type ListKind = keyof typeof LIST_COUNTS

// "Retry now" checks only the titles that failed or were not reached, so what the last check found for the other
// titles of their sites stays.
export function mergeRetryStatus<T extends MergeableStatus>(
    previous: T | undefined,
    run: T,
    checkedIds: ReadonlySet<string>
): T {
    if (!previous) return run
    const counts: Record<string, Counts> = {}
    const add = (key: string, sourceId = "", n = 1) => {
        const next = (counts[key] ??= { ...(previous[key] as Counts | undefined) })
        next[sourceId] = (next[sourceId] ?? 0) + n
        if (next[sourceId] <= 0) delete next[sourceId]
    }
    for (const row of previous.listTitles ?? []) {
        if (checkedIds.has(row.mangaId ?? "")) add(LIST_COUNTS[row["kind"] as ListKind], row.sourceId, -1)
    }
    for (const key of ["emptyLists", "shortLists"]) {
        for (const [sourceId, n] of Object.entries((run[key] ?? {}) as Counts)) add(key, sourceId, n)
    }
    return {
        ...mergeTitleStatus(previous, run, checkedIds, new Set()),
        checked: previous.checked,
        updated: previous.updated + run.updated,
        checkedAt: checkedIds.size > 0 ? run.checkedAt : previous.checkedAt,
        ...counts
    }
}

// What an earlier check found about a chapter list stays until the list is read again. `unread` are the titles a run
// set out to read and got no list for, `unreadSites` the sites it read no title of, whose count names no titles.
// That a title updates on a visit is no such finding: a run that `checked` the title says anew what it came to.
export function keepUnreadLists<T extends MergeableStatus>(
    merged: T,
    previous: MergeableStatus,
    unread: ReadonlySet<string>,
    unreadSites: ReadonlySet<string>,
    checked: ReadonlySet<string> = unread
): T {
    const listed = new Set((merged.listTitles ?? []).map(row => row.mangaId))
    const listTitles = [
        ...(merged.listTitles ?? []),
        ...(previous.listTitles ?? []).filter(
            row =>
                unread.has(row.mangaId ?? "") &&
                !listed.has(row.mangaId) &&
                !(row["kind"] === "visit" && checked.has(row.mangaId ?? ""))
        )
    ]
    const visited = new Set(
        listTitles.filter(row => row["kind"] === "visit" && checked.has(row.mangaId ?? "")).map(row => row.sourceId)
    )
    const counts = (kind: ListKind) => {
        const key = LIST_COUNTS[kind]
        const named: Counts = {}
        for (const row of listTitles) {
            if (row["kind"] === kind && row.sourceId) named[row.sourceId] = (named[row.sourceId] ?? 0) + 1
        }
        for (const id of unreadSites) {
            if (kind !== "visit" && !visited.has(id)) named[id] = Math.max(named[id] ?? 0, previous[key]?.[id] ?? 0)
        }
        const out = { ...merged[key] }
        for (const [id, n] of Object.entries(named)) if (n > (out[id] ?? 0)) out[id] = n
        return out
    }
    return {
        ...merged,
        listTitles,
        emptyLists: counts("empty"),
        shortLists: counts("short"),
        trackingOnly: counts("visit")
    }
}

const without = (counts: Counts | undefined, gone: Counts): Counts =>
    Object.fromEntries(
        Object.entries(counts ?? {})
            .map(([sourceId, count]) => [sourceId, count - (gone[sourceId] ?? 0)] as const)
            .filter(([, count]) => count > 0)
    )

// What the library holds now, as far as the stored problems are concerned.
export type CheckedLibrary = {
    // The sites a title is checked on. Undefined for a title that is gone, on hold or tracked by hand.
    sitesOf(mangaId: string): readonly string[] | undefined
    // How many titles are checked on a site.
    titlesOn(sourceId: string): number
    // The highest chapter known of a title whose latest one was taken back. Undefined for any other.
    loweredTo?(mangaId: string): number | undefined
    // What a row about a browser check shows for a title: its name and the page to open.
    sampleOf?(mangaId: string, origin: unknown): Record<string, string> | undefined
}

// Problems are written by a check and stay until the next one that reaches the title. A title the reader removed,
// moved to another source, put on hold or tracks by hand is never reached there again, so its part of the status
// is taken out here. The same status comes back when nothing in it is out of date.
export function dropSettledTitles<T extends MergeableStatus>(status: T, library: CheckedLibrary): T {
    let changed = false
    const settled = (mangaId: string, sourceId: string | undefined) => {
        if (!mangaId) return false
        const sites = library.sitesOf(mangaId)
        return !sites || (sourceId !== undefined && !sites.includes(sourceId))
    }
    const keepRows = (rows: Row[] | undefined) =>
        rows?.filter(row => row.mangaId === undefined || !settled(row.mangaId, row.sourceId))
    // A list that ended short does so no longer once the title was taken back to a chapter it has.
    const settledList = ({ mangaId = "", sourceId, listed }: Row) =>
        settled(mangaId, sourceId) || (library.loweredTo?.(mangaId) ?? Infinity) <= Number(listed)
    const prune = (stored: TitleIds = {}) => {
        const ids: TitleIds = {}
        const gone: Counts = {}
        for (const [sourceId, list] of Object.entries(stored)) {
            const kept = list.filter(id => !settled(id, sourceId))
            if (kept.length > 0) ids[sourceId] = kept
            if (kept.length < list.length) gone[sourceId] = list.length - kept.length
        }
        if (Object.keys(gone).length > 0) changed = true
        return { ids, gone }
    }
    const failed = prune(titleIds(status.failedTitleIds, status.errors))
    const relink = prune(titleIds(status.relinkTitleIds, status.relinkTitles))
    const waiting = prune(status.notReachedIds)
    const skipped = prune(status.skippedTitleIds)
    const errors = keepRows(status.errors)
    const relinkTitles = keepRows(status.relinkTitles)
    const listTitles = status.listTitles?.filter(row => !settledList(row))
    if (
        errors?.length !== status.errors?.length ||
        relinkTitles?.length !== status.relinkTitles?.length ||
        listTitles?.length !== status.listTitles?.length
    ) {
        changed = true
    }

    const goneRows = (kind: ListKind): Counts => {
        const gone: Counts = {}
        for (const row of status.listTitles ?? []) {
            if (row["kind"] === kind && row.sourceId && settledList(row))
                gone[row.sourceId] = (gone[row.sourceId] ?? 0) + 1
        }
        return gone
    }
    // A site's count is never more than the titles it has now.
    const atMost = (counts: Counts | undefined): Counts | undefined => {
        if (!counts) return undefined
        const out: Counts = {}
        for (const [sourceId, count] of Object.entries(counts)) {
            const left = Math.min(count, library.titlesOn(sourceId))
            if (left > 0) out[sourceId] = left
            if (left !== count) changed = true
        }
        return out
    }
    const notices = {
        skippedSources: atMost(status.skippedSources && without(status.skippedSources, skipped.gone)),
        trackingOnly: atMost(status.trackingOnly && without(status.trackingOnly, goneRows("visit"))),
        emptyLists: atMost(status.emptyLists && without(status.emptyLists, goneRows("empty"))),
        shortLists: atMost(status.shortLists && without(status.shortLists, goneRows("short")))
    }
    const needsVerify = status.needsVerify?.flatMap(row => {
        const { ids } = prune(verifyIds(row))
        const named = idsIn(ids).length
        const site = row.sourceId ?? ""
        const count = Math.max(named, Math.min(named + unnamedIn(row), library.titlesOn(site)))
        // The row names a title that still waits, on a site that still has one.
        const sourceId = ids[site] || count > named ? site : Object.keys(ids)[0]!
        const sample = ids[sourceId]?.[0]
        const next = {
            ...row,
            sourceId,
            count,
            ...(row["titleIds"] ? { titleIds: ids } : {}),
            ...(sample && library.sampleOf?.(sample, row["origin"]))
        }
        if (JSON.stringify(next) !== JSON.stringify({ ...row, count: verifyCount(row) })) changed = true
        return count > 0 ? [next] : []
    })
    if (!changed) return status
    return {
        ...status,
        ...(errors ? { errors } : {}),
        ...(relinkTitles ? { relinkTitles } : {}),
        ...(listTitles ? { listTitles } : {}),
        failedTitleIds: failed.ids,
        relinkTitleIds: relink.ids,
        notReachedIds: waiting.ids,
        skippedTitleIds: skipped.ids,
        failedUnlisted: unlistedCounts(
            status.failedTitleIds,
            status.errors,
            status.failuresBySource,
            status.failedUnlisted
        ),
        relinkUnlisted: unlistedCounts(
            status.relinkTitleIds,
            status.relinkTitles,
            status.needsRelink,
            status.relinkUnlisted
        ),
        failuresBySource: without(status.failuresBySource, failed.gone),
        needsRelink: without(status.needsRelink, relink.gone),
        failed: Math.max(0, status.failed - totalCounts(failed.gone)),
        ...Object.fromEntries(Object.entries(notices).filter(([, counts]) => counts !== undefined)),
        ...(needsVerify ? { needsVerify } : {})
    }
}
