import Dexie, { type Table, type Transaction } from "dexie"
import { afterCommit, type ChangeEvent, type ChangeTable } from "../events"

type Row = Record<string, unknown>
type Rows = Map<string, Row | undefined>

// A store to compare around a write:
// - keys: the rows with these primary keys;
// - titles: every row of these titles, through the store's mangaId index (or primary key);
// - all: the whole store, for rare whole-library writes only;
// - broad: no comparison at all, the store is reported as broadly changed once the write commits. Only for
//   rare bulk writes to stores too large to read twice (import, restore, clear).
// An all or broad watch inside the write's transaction also stands in for every tracked write nested in it on
// the same store, so a clear-and-refill reports once.
export type Watch = {
    table: Table<any, any>
    keys?: readonly string[]
    titles?: readonly string[]
    all?: boolean
    broad?: boolean
}

// The rows of one store before and after a write, for the event log of the support feature. `whole`: all of its rows.
export type RowWrite = { name: string; before: Rows; after: Rows; whole: boolean }
let watcher: ((writes: RowWrite[]) => void) | undefined
export const watchRowWrites = (tell: typeof watcher): void => void (watcher = tell)

// What the watcher is told once a transaction has committed, in the order it was written.
const toTell = new WeakMap<Transaction, RowWrite[][]>()

// Once the write has committed, and outside its transaction. It can neither break nor hold up the write.
function tellWatcher(writes: RowWrite[], outer: Transaction | undefined): void {
    const tell = (all: RowWrite[][]) => {
        for (const one of all)
            try {
                Dexie.ignoreTransaction(() => watcher?.(one))
            } catch (error) {
                console.warn("[StoryHoard] The event log missed a change", error)
            }
    }
    if (!outer) return tell([writes])
    const waiting = toTell.get(outer)
    if (waiting) return void waiting.push(writes)
    // One listener for each transaction: Dexie calls them nested in each other and the last one first.
    const all = [writes]
    toTell.set(outer, all)
    outer.on("complete", () => tell(all))
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
    return JSON.stringify(a) === JSON.stringify(b)
}

// The fields whose stored value differs between two versions of one row. A row that appeared or went away
// changed every field it holds.
export function changedFields(before: object | undefined, after: object | undefined): string[] {
    if (before === undefined && after === undefined) return []
    const was = (before ?? {}) as Row
    const now = (after ?? {}) as Row
    const fields = new Set([...Object.keys(was), ...Object.keys(now)])
    if (before === undefined || after === undefined) return [...fields]
    return [...fields].filter(field => !sameValue(was[field], now[field]))
}

// One event naming the rows of `table` that really changed, the union of their changed fields and, for a
// store other than the titles themselves, the titles those rows belong to. Null when no row changed.
export function changeEventFor(
    table: ChangeTable,
    before: ReadonlyMap<string, object | undefined>,
    after: ReadonlyMap<string, object | undefined>
): ChangeEvent | null {
    const ids: string[] = []
    const fields = new Set<string>()
    const titleIds = new Set<string>()
    let allTitled = true
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const changed = changedFields(before.get(id), after.get(id))
        if (changed.length === 0) continue
        ids.push(id)
        for (const field of changed) fields.add(field)
        // A row that moved to another title belongs to both.
        for (const row of [before.get(id), after.get(id)] as (Row | undefined)[]) {
            if (row === undefined) continue
            const mangaId = row["mangaId"]
            if (typeof mangaId === "string") titleIds.add(mangaId)
            else allTitled = false
        }
    }
    if (ids.length === 0) return null
    return {
        table,
        ids,
        ...(table !== "manga" && allTitled ? { titleIds: [...titleIds] } : {}),
        fields: [...fields]
    }
}

// Stores a whole-store track covers, per outermost transaction.
const wholeStoreTracked = new WeakMap<Transaction, Set<string>>()

function outermostTransaction(): Transaction | undefined {
    let root = Dexie.currentTransaction ?? undefined
    while (root?.parent) root = root.parent
    return root
}

// A store needs its own track unless the current transaction cannot write it or a whole-store track around
// this write already covers it.
function needsOwnTrack(table: Table<any, any>): boolean {
    const outer = outermostTransaction()
    if (!outer) return true
    return Dexie.currentTransaction!.storeNames.includes(table.name) && !wholeStoreTracked.get(outer)?.has(table.name)
}

function keyOf(table: Table<any, any>, row: Row): string {
    return String(row[table.schema.primKey.keyPath as string])
}

// Built from Dexie's own promises, not async functions or native Promise.all: inside a transaction those can
// let it commit before the write runs.
function snapshot(watch: Watch): Promise<Rows> {
    const { table } = watch
    if (watch.broad) return Dexie.Promise.resolve(new Map())
    const byKey = (rows: readonly Row[]): Rows => new Map(rows.map(row => [keyOf(table, row), row]))
    if (watch.all) return table.toArray().then(byKey)
    const keys = watch.keys ?? []
    const titles = watch.titles ?? []
    const index = table.schema.primKey.keyPath === "mangaId" ? ":id" : "mangaId"
    return Dexie.Promise.all([
        keys.length > 0 ? table.bulkGet([...keys]) : Dexie.Promise.resolve([]),
        // One equals read per title is a single getAll; anyOf walks a cursor row by row, which a title with
        // thousands of chapters pays for twice per write.
        Dexie.Promise.all([...new Set(titles)].map(title => table.where(index).equals(title).toArray())).then(
            (lists: Row[][]) => lists.flat()
        )
    ]).then(([found, owned]: [(Row | undefined)[], Row[]]) => {
        const rows: Rows = new Map(keys.map((key, at) => [key, found[at]]))
        for (const [key, row] of byKey(owned)) rows.set(key, row)
        return rows
    })
}

function snapshots(watches: readonly Watch[]): Promise<Rows[]> {
    return Dexie.Promise.all(watches.map(snapshot))
}

function isEmpty(watch: Watch): boolean {
    return !watch.all && !watch.broad && !watch.keys?.length && !watch.titles?.length
}

// Runs a write and, once it commits, reports for each watched store the rows that really changed with their
// changed fields. Reports nothing for a store the write left as it was, and nothing at all when the write
// threw or its outer transaction rolled back. A row moved in from a title that is not watched shows up as new.
export function trackRowWrites<T>(watches: readonly Watch[], write: () => Promise<T>): Promise<T> {
    const active = watches.filter(watch => !isEmpty(watch) && needsOwnTrack(watch.table))
    if (active.length === 0) return write()
    const outer = outermostTransaction()
    const covering = active.filter(watch => watch.all || watch.broad).map(watch => watch.table.name)
    return afterCommit(async record => {
        const before = await snapshots(active)
        const covered = outer ? (wholeStoreTracked.get(outer) ?? new Set<string>()) : undefined
        if (outer && covered && covering.length > 0) {
            for (const name of covering) covered.add(name)
            wholeStoreTracked.set(outer, covered)
        }
        let result: T
        try {
            result = await write()
        } finally {
            if (covered) for (const name of covering) covered.delete(name)
        }
        const after = await snapshots(active)
        active.forEach((watch, index) => {
            const table = watch.table.name as ChangeTable
            const event = watch.broad ? { table } : changeEventFor(table, before[index]!, after[index]!)
            if (event) record(event)
        })
        const seen = active.flatMap(({ table: { name }, broad, all }, index) =>
            broad ? [] : [{ name, before: before[index]!, after: after[index]!, whole: !!all }]
        )
        if (watcher && seen.length > 0) tellWatcher(seen, outer)
        return result
    })
}
