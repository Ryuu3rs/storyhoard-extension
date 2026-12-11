import Dexie, { type EntityTable, type Transaction } from "dexie"
import { afterCommit, type ChangeEvent } from "../events"
import type { LibraryManga } from "../../database"

type Row = Record<string, unknown>

function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
    return JSON.stringify(a) === JSON.stringify(b)
}

// The fields whose stored value differs between two versions of one title row. A row that appeared or
// went away changed every field it holds.
export function changedTitleFields(before: object | undefined, after: object | undefined): string[] {
    if (before === undefined && after === undefined) return []
    const was = (before ?? {}) as Row
    const now = (after ?? {}) as Row
    const fields = new Set([...Object.keys(was), ...Object.keys(now)])
    if (before === undefined || after === undefined) return [...fields]
    return [...fields].filter(field => !sameValue(was[field], now[field]))
}

// One manga event naming the rows that really changed and the union of their changed fields, or null
// when no row changed.
export function titleChangeEvent(
    before: ReadonlyMap<string, object | undefined>,
    after: ReadonlyMap<string, object | undefined>
): ChangeEvent | null {
    const ids: string[] = []
    const fields = new Set<string>()
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const changed = changedTitleFields(before.get(id), after.get(id))
        if (changed.length === 0) continue
        ids.push(id)
        for (const field of changed) fields.add(field)
    }
    return ids.length === 0 ? null : { table: "manga", ids, fields: [...fields] }
}

type TitleTable = EntityTable<LibraryManga, "id">

// Transactions a whole-table track already covers: a write nested in one reports through it, once.
const wholeTableTracked = new WeakSet<object>()

function outermostTransaction(): Transaction | undefined {
    let root = Dexie.currentTransaction ?? undefined
    while (root?.parent) root = root.parent
    return root
}

function needsOwnTrack(table: TitleTable): boolean {
    const outer = outermostTransaction()
    if (!outer) return true
    return Dexie.currentTransaction!.storeNames.includes(table.name) && !wholeTableTracked.has(outer)
}

async function rowsById(table: TitleTable, ids: readonly string[]): Promise<Map<string, LibraryManga | undefined>> {
    const rows = await table.bulkGet([...ids])
    return new Map(ids.map((id, index) => [id, rows[index]]))
}

async function allRows(table: TitleTable): Promise<Map<string, LibraryManga>> {
    return new Map((await table.toArray()).map(row => [row.id, row]))
}

// Runs a write that may change the given title rows and, once it commits, reports the rows that really
// changed with their changed fields. Reports nothing when the write changed nothing, threw, or ran inside
// an outer transaction that does not hold the titles table (it cannot write titles there). Inside a
// whole-table track the outer track reports it instead.
export async function trackTitleWrites<T>(
    table: TitleTable,
    ids: Iterable<string>,
    write: () => Promise<T>
): Promise<T> {
    const watched = [...new Set(ids)]
    if (watched.length === 0 || !needsOwnTrack(table)) return write()
    return afterCommit(async record => {
        const before = await rowsById(table, watched)
        const result = await write()
        const event = titleChangeEvent(before, await rowsById(table, watched))
        if (event) record(event)
        return result
    })
}

// trackTitleWrites for bulk writes that may touch any title: compares the whole table before and after.
// Only for rare whole-library writes (import, restore, clear, sweeps), never a per-title path. Run inside the
// write's own transaction, it also stands in for every title write nested in it, so a restore that clears
// and refills the table reports only the rows that end up different.
export async function trackAllTitleWrites<T>(table: TitleTable, write: () => Promise<T>): Promise<T> {
    if (!needsOwnTrack(table)) return write()
    const outer = outermostTransaction()
    return afterCommit(async record => {
        const before = await allRows(table)
        if (outer) wholeTableTracked.add(outer)
        let result: T
        try {
            result = await write()
        } finally {
            if (outer) wholeTableTracked.delete(outer)
        }
        const event = titleChangeEvent(before, await allRows(table))
        if (event) record(event)
        return result
    })
}
