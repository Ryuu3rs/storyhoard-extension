import type { ChangeBatch, ChangeEvent, ChangeTable } from "./types"

export type ChangeListener = (batch: ChangeBatch) => void

export type ChangeBus = {
    // Queue committed changes. Call only after the write committed (see afterCommit).
    emit(events: ChangeEvent | readonly ChangeEvent[]): void
    // Listen for merged batches; with `tables`, only those stores are delivered and a batch
    // touching none of them is skipped. Returns an unsubscribe function.
    subscribe(listener: ChangeListener, tables?: readonly ChangeTable[]): () => void
    // Deliver whatever is queued now instead of at the end of the window.
    flush(): void
}

// A burst inside this window reaches subscribers as one batch.
export const CHANGE_WINDOW_MS = 16

type Merged = { table: ChangeTable; ids: Set<string> | null; titleIds: Set<string> | null; fields: Set<string> | null }

// An event naming no rows or no fields changed nothing.
function isNoOp(event: ChangeEvent): boolean {
    return event.ids?.length === 0 || event.fields?.length === 0
}

function widen(into: Set<string> | null, values: readonly string[] | undefined): Set<string> | null {
    if (into === null || values === undefined) return null
    for (const value of values) into.add(value)
    return into
}

// Merges events per store. A broad part stays broad; otherwise ids, titleIds and fields are
// unions. Stores keep the order they were first touched in.
export function mergeChanges(events: readonly ChangeEvent[]): ChangeEvent[] {
    const byTable = new Map<ChangeTable, Merged>()
    for (const event of events) {
        if (isNoOp(event)) continue
        const seen = byTable.get(event.table)
        if (!seen) {
            byTable.set(event.table, {
                table: event.table,
                ids: event.ids ? new Set(event.ids) : null,
                titleIds: event.titleIds ? new Set(event.titleIds) : null,
                fields: event.fields ? new Set(event.fields) : null
            })
            continue
        }
        seen.ids = widen(seen.ids, event.ids)
        seen.titleIds = widen(seen.titleIds, event.titleIds)
        seen.fields = widen(seen.fields, event.fields)
    }
    return [...byTable.values()].map(({ table, ids, titleIds, fields }) => ({
        table,
        ...(ids ? { ids: [...ids] } : {}),
        ...(titleIds ? { titleIds: [...titleIds] } : {}),
        ...(fields ? { fields: [...fields] } : {})
    }))
}

export function createChangeBus(windowMs = CHANGE_WINDOW_MS): ChangeBus {
    const listeners = new Set<{ listener: ChangeListener; tables: ReadonlySet<ChangeTable> | null }>()
    let pending: ChangeEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined

    function flush(): void {
        if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
        }
        const batch = mergeChanges(pending)
        pending = []
        if (batch.length === 0) return
        for (const { listener, tables } of [...listeners]) {
            const wanted = tables ? batch.filter(event => tables.has(event.table)) : batch
            if (wanted.length === 0) continue
            try {
                listener(wanted)
            } catch (error) {
                console.error("[StoryHoard] A change listener failed", error)
            }
        }
    }

    return {
        emit(events) {
            const list = "table" in events ? [events] : events
            const real = list.filter(event => !isNoOp(event))
            if (real.length === 0) return
            pending.push(...real)
            if (timer === undefined) timer = setTimeout(flush, windowMs)
        },
        subscribe(listener, tables) {
            const entry = { listener, tables: tables ? new Set(tables) : null }
            listeners.add(entry)
            return () => {
                listeners.delete(entry)
            }
        },
        flush
    }
}

// The background's bus. Repository writes emit here; page forwarding and background listeners hear them.
export const changeBus = createChangeBus()
