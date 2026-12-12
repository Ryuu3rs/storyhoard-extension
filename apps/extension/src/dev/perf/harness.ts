import type Dexie from "dexie"

// Measurement hooks for the perf harness (tooling/browser-tests/perf). Every call site sits behind
// `if (import.meta.env.PERF_HARNESS)`, which is false outside `wxt build --mode perf`, so a release build
// drops the calls and this module with them. The ship guard in wxt.config.ts and the manifest policy test
// fail if any of it reaches a release build.

const RING_SIZE = 5000
const FRAME_GAP_MS = 50

type HandlerSample = { type: string; ms: number; bytes: number; ok: boolean; at: number }

type WorkerCounters = {
    messages: Record<string, number>
    idbRows: Record<string, number>
    idbMs: Record<string, number>
    storageLocalWrites: number
    storageLocalBytes: number
    ipc: Record<string, number>
}

type WorkerState = {
    handlers: HandlerSample[]
    next: number
    total: number
    counters: WorkerCounters
    ipcAtGate: Record<string, number> | null
}

const emptyCounters = (): WorkerCounters => ({
    messages: {},
    idbRows: {},
    idbMs: {},
    storageLocalWrites: 0,
    storageLocalBytes: 0,
    ipc: {}
})

let worker: WorkerState | undefined

const bump = (record: Record<string, number>, key: string, by = 1) => {
    record[key] = (record[key] ?? 0) + by
}

const encodedLength = (value: unknown): number => {
    try {
        const text = JSON.stringify(value)
        return text === undefined ? 0 : new TextEncoder().encode(text).byteLength
    } catch {
        return 0
    }
}

// Extension API namespaces whose calls cross to the browser process. Each call is counted as one IPC.
const IPC_NAMESPACES = [
    "permissions",
    "storage.local",
    "storage.session",
    "declarativeNetRequest",
    "alarms",
    "tabs",
    "scripting",
    "action",
    "notifications"
]

// Own and inherited method names: a storage area keeps its methods on its prototype.
function methodNames(object: object): string[] {
    const names = new Set<string>()
    for (let node: object | null = object; node && node !== Object.prototype; node = Object.getPrototypeOf(node)) {
        for (const name of Object.getOwnPropertyNames(node)) if (name !== "constructor") names.add(name)
    }
    return [...names]
}

function countApiCalls(api: Record<string, unknown>, state: WorkerState): void {
    for (const namespace of IPC_NAMESPACES) {
        const target = namespace
            .split(".")
            .reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], api)
        if (!target || typeof target !== "object") continue
        const object = target as Record<string, unknown>
        for (const name of methodNames(object)) {
            let original: unknown
            try {
                original = object[name]
            } catch {
                continue
            }
            if (typeof original !== "function" || name.startsWith("on")) continue
            const key = `${namespace}.${name}`
            const isLocalWrite = namespace === "storage.local" && name === "set"
            const wrapped = function (this: unknown, ...args: unknown[]) {
                bump(state.counters.ipc, key)
                if (isLocalWrite) {
                    state.counters.storageLocalWrites += 1
                    state.counters.storageLocalBytes += encodedLength(args[0])
                }
                return (original as (...a: unknown[]) => unknown).apply(this ?? object, args)
            }
            try {
                Object.defineProperty(object, name, { value: wrapped, configurable: true, writable: true })
            } catch {
                // A binding that cannot be replaced is simply not counted.
            }
        }
    }
}

type DbCoreTable = Record<string, (...args: never[]) => unknown>

function timeIdb(state: WorkerState, db: Dexie): void {
    db.use({
        stack: "dbcore",
        name: "amr-perf-harness",
        create(down) {
            return {
                ...down,
                table(tableName: string) {
                    const table = down.table(tableName)
                    const timed =
                        (operation: string) =>
                        (request: unknown): Promise<unknown> => {
                            const started = performance.now()
                            if (operation === "mutate") {
                                const mutation = request as { type: string; values?: unknown[]; keys?: unknown[] }
                                const rows =
                                    mutation.type === "add" || mutation.type === "put"
                                        ? (mutation.values?.length ?? 0)
                                        : mutation.type === "delete"
                                          ? (mutation.keys?.length ?? 0)
                                          : 1
                                bump(state.counters.idbRows, tableName, rows)
                            }
                            const operate = (table as unknown as DbCoreTable)[operation] as (
                                r: unknown
                            ) => Promise<unknown>
                            return operate.call(table, request).finally(() => {
                                bump(state.counters.idbMs, tableName, performance.now() - started)
                            })
                        }
                    return {
                        ...table,
                        mutate: timed("mutate"),
                        get: timed("get"),
                        getMany: timed("getMany"),
                        query: timed("query"),
                        count: timed("count")
                    } as typeof table
                }
            }
        }
    })
}

// The service worker (or Firefox background page) side: counts extension API calls and IndexedDB work from
// here on, and keeps a ring buffer of message handler durations. Read through globalThis.__amrPerf.
export function installWorkerPerf(db: Dexie, api: unknown): void {
    if (worker) return
    const state: WorkerState = { handlers: [], next: 0, total: 0, counters: emptyCounters(), ipcAtGate: null }
    worker = state
    if (api && typeof api === "object") countApiCalls(api as Record<string, unknown>, state)
    timeIdb(state, db)
    ;(globalThis as Record<string, unknown>).__amrPerf = {
        snapshot: () => ({
            now: performance.now(),
            timeOrigin: performance.timeOrigin,
            handlers: orderedHandlers(state),
            handlerTotal: state.total,
            counters: structuredClone(state.counters),
            ipcAtGate: state.ipcAtGate ? { ...state.ipcAtGate } : null,
            marks: amrMarks()
        }),
        reset: () => {
            state.handlers = []
            state.next = 0
            state.counters = emptyCounters()
        }
    }
}

function orderedHandlers(state: WorkerState): HandlerSample[] {
    if (state.handlers.length < RING_SIZE) return [...state.handlers]
    return [...state.handlers.slice(state.next), ...state.handlers.slice(0, state.next)]
}

function amrMarks(): { name: string; startTime: number }[] {
    return performance
        .getEntriesByType("mark")
        .filter(mark => mark.name.startsWith("amr:"))
        .map(mark => ({ name: mark.name, startTime: mark.startTime }))
}

export function recordHandler(type: string, ms: number, response: unknown, ok: boolean): void {
    if (!worker) return
    const sample = { type, ms, bytes: encodedLength(response), ok, at: performance.now() }
    if (worker.handlers.length < RING_SIZE) worker.handlers.push(sample)
    else worker.handlers[worker.next] = sample
    worker.next = (worker.next + 1) % RING_SIZE
    worker.total += 1
    bump(worker.counters.messages, type)
}

export function perfMark(name: string): void {
    performance.mark(name)
}

// The source-registration gate opened: marks it and keeps the IPC count up to this point.
export function markGateOpen(name: string): void {
    performance.mark(name)
    if (worker) worker.ipcAtGate = { ...worker.counters.ipc }
}

type PageState = { longTasks: { start: number; duration: number }[]; objectUrls: number }

// Extension page side: long tasks (where the browser reports them) and object URLs created. Read through
// globalThis.__amrPerfPage.
export function installPagePerf(): void {
    const state: PageState = { longTasks: [], objectUrls: 0 }
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries())
                state.longTasks.push({ start: entry.startTime, duration: entry.duration })
        }).observe({ type: "longtask", buffered: true })
    } catch {
        // Firefox reports no long tasks; markWhenQuiet falls back to frame gaps.
    }
    const createObjectURL = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (object: Blob | MediaSource) => {
        state.objectUrls += 1
        return createObjectURL(object)
    }
    ;(globalThis as Record<string, unknown>).__amrPerfPage = { state, marks: amrMarks }
}

function pageState(): PageState | undefined {
    return ((globalThis as Record<string, unknown>).__amrPerfPage as { state: PageState } | undefined)?.state
}

// Marks `name` once the next frame after now has been painted.
export function markAfterPaint(name: string): void {
    requestAnimationFrame(() => setTimeout(() => performance.mark(name), 0))
}

// Marks `name` at the start of the first `quietMs` window with no long task (or, where long tasks are not
// reported, no frame gap over FRAME_GAP_MS), counting from now. `readyName` marks now.
export function markWhenQuiet(readyName: string, name: string, quietMs = 200): void {
    const ready = performance.now()
    performance.mark(readyName)
    let busyUntil = ready
    let lastFrame = ready
    let done = false
    const onFrame = (time: number) => {
        if (done) return
        if (time - lastFrame > FRAME_GAP_MS) busyUntil = Math.max(busyUntil, time)
        lastFrame = time
        requestAnimationFrame(onFrame)
    }
    requestAnimationFrame(onFrame)
    const check = () => {
        for (const task of pageState()?.longTasks ?? []) busyUntil = Math.max(busyUntil, task.start + task.duration)
        if (performance.now() - busyUntil >= quietMs) {
            done = true
            performance.mark(name, { startTime: busyUntil })
            return
        }
        setTimeout(check, 25)
    }
    setTimeout(check, 25)
}
