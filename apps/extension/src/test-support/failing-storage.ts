import { fakeBrowser } from "wxt/testing"

// Makes the browser's storage fail. Counted are the transactions that write to a database and the calls that change
// browser.storage.local, or with `reads` the transactions that begin with a read and the calls that read. A transaction
// that fails takes back all its rows and ends with an error. Needs "fake-indexeddb/auto" to be imported first.

type Transaction = IDBTransaction & { _abort: (name: string) => void; _state: string; _isCounted?: boolean }
type Failure = {
    // The first one that fails, counted from 1.
    at: number
    // Every one after it fails too.
    always?: boolean
    reads?: boolean
    // Whether one is counted at all. `what` is the names of the tables it may write, or the keys of storage.local.
    counts?: (where: "database" | "storage", what: readonly string[]) => boolean
}

let failure: Failure | undefined
let seen: string[] = []
let isInstalled = false

function isToFail(where: "database" | "storage", what: readonly string[]): boolean {
    if (!failure || failure.counts?.(where, what) === false) return false
    seen.push(`${where}: ${what.join(", ")}`)
    return failure.always ? seen.length >= failure.at : seen.length === failure.at
}

function install(): void {
    if (isInstalled) return
    isInstalled = true
    // The first write of a transaction is the one that finds the disk full.
    const failOnce = (transaction: Transaction, isRead: boolean) => {
        if (transaction._isCounted || !failure || isRead !== !!failure.reads) return
        transaction._isCounted = true
        if (!isToFail("database", [...transaction.objectStoreNames])) return
        transaction._abort(isRead ? "UnknownError" : "QuotaExceededError")
    }
    const watch = (prototype: object, names: string[], isRead: boolean) => {
        const methods = prototype as Record<string, (...args: unknown[]) => unknown>
        for (const name of names) {
            const real = methods[name]!
            methods[name] = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
                const request = real.apply(this, args)
                failOnce(("objectStore" in this ? this.objectStore : this).transaction as Transaction, isRead)
                return request
            }
        }
    }
    const reads = ["get", "getKey", "getAll", "getAllKeys", "count", "openCursor", "openKeyCursor"]
    watch(IDBObjectStore.prototype, ["add", "put", "delete", "clear"], false)
    watch(IDBObjectStore.prototype, reads, true)
    watch(IDBIndex.prototype, reads, true)
    const area = fakeBrowser.storage.local as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    for (const name of ["get", "set", "remove"]) {
        const real = area[name]!.bind(area)
        area[name] = async (...args: unknown[]) => {
            const [what] = args
            const keys = typeof what === "string" ? [what] : Array.isArray(what) ? what : Object.keys(what ?? {})
            if ((name === "get") === !!failure?.reads && isToFail("storage", keys))
                throw new Error(name === "get" ? "storage.local cannot be read" : "QuotaExceededError: storage is full")
            return real(...args)
        }
    }
}

// Runs `act` with failing storage. Answers what it threw, and what was counted while it ran, in order.
export async function whileStorageFails(
    how: Failure,
    act: () => Promise<unknown>
): Promise<{ error: unknown; writes: string[] }> {
    install()
    failure = how
    seen = []
    let error: unknown
    try {
        await act()
    } catch (cause) {
        error = cause
    } finally {
        failure = undefined
    }
    return { error, writes: seen }
}
