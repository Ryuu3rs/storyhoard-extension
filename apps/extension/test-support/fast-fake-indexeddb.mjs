// Stands in for "fake-indexeddb/auto" in tests (see vitest.config.ts). Same behaviour, without what made large test
// libraries slow: each update or delete walked every row of every index, each transaction walked every transaction the
// database had ever run, and each row read went through Node's structuredClone. What is written still does, so a value
// the real database refuses is refused here too.
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

const auto = pathToFileURL(createRequire(import.meta.url).resolve("fake-indexeddb/auto"))
const load = path => import(/* @vite-ignore */ new URL(path, auto).href)

const { default: RecordStore } = await load("../build/esm/lib/RecordStore.js")
const { default: Database } = await load("../build/esm/lib/Database.js")
const { default: ObjectStore } = await load("../build/esm/lib/ObjectStore.js")

const MARK = Symbol.for("amr:fast-fake-indexeddb")

// One string per distinct key, or null for the binary keys this does not index.
function idOf(key) {
    if (typeof key === "string") return `s${key}`
    if (typeof key === "number") return `n${key}`
    if (key instanceof Date) return `d${key.getTime()}`
    if (!Array.isArray(key)) return null
    const parts = key.map(idOf)
    return parts.includes(null) ? null : `a${JSON.stringify(parts)}`
}

// A copy of a stored value. Plain rows are copied by hand, anything else the way the database does.
function copyOf(value) {
    if (typeof value !== "object" || value === null) return value
    if (Array.isArray(value)) {
        if (Object.keys(value).length !== value.length) return structuredClone(value)
        return value.map(copyOf)
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value)
    const copy = {}
    for (const key of Object.keys(value)) {
        if (key === "__proto__") return structuredClone(value)
        copy[key] = copyOf(value[key])
    }
    return copy
}

class RowsByValue {
    rows = new Map()
    usable = true

    add(record) {
        const id = idOf(record.value)
        if (id === null) {
            this.usable = false
            return
        }
        const same = this.rows.get(id)
        if (same) same.add(record)
        else this.rows.set(id, new Set([record]))
    }

    remove(record) {
        const id = idOf(record.value)
        const same = this.rows.get(id)
        if (same?.delete(record) && same.size === 0) this.rows.delete(id)
    }
}

if (!RecordStore[MARK]) {
    RecordStore[MARK] = true
    const original = { ...methods(RecordStore.prototype, ["put", "delete", "deleteByValue", "clear"]) }

    // Only index stores are ever asked to delete by value, so only they build the lookup, on first use.
    RecordStore.prototype.deleteByValue = function (key) {
        if (!this.rowsByValue) {
            this.rowsByValue = new RowsByValue()
            for (const record of this.records.getAllRecords()) this.rowsByValue.add(record)
        }
        const id = this.rowsByValue.usable ? idOf(key) : null
        if (id === null) {
            const deleted = original.deleteByValue.call(this, key)
            for (const record of deleted) this.rowsByValue.remove(record)
            return deleted
        }
        const deleted = [...(this.rowsByValue.rows.get(id) ?? [])]
        for (const record of deleted) this.records.delete(record)
        this.rowsByValue.rows.delete(id)
        return deleted
    }
    RecordStore.prototype.put = function (record, noOverwrite) {
        const overwritten = original.put.call(this, record, noOverwrite)
        if (this.rowsByValue) {
            if (overwritten) this.rowsByValue.remove(overwritten)
            this.rowsByValue.add(record)
        }
        return overwritten
    }
    RecordStore.prototype.delete = function (key) {
        const deleted = original.delete.call(this, key)
        if (this.rowsByValue) for (const record of deleted) this.rowsByValue.remove(record)
        return deleted
    }
    RecordStore.prototype.clear = function () {
        this.rowsByValue = undefined
        return original.clear.call(this)
    }

    ObjectStore.prototype.getValue = function (key) {
        return copyOf(this.records.get(key)?.value)
    }
    ObjectStore.prototype.getAllValues = function (range, count, direction) {
        const values = []
        for (const record of this.records.values(range, direction)) {
            values.push(copyOf(record.value))
            if (values.length >= (count || Infinity)) break
        }
        return values
    }

    // Finished transactions are never looked at again, except upgrades, which connections search for.
    const { processTransactions } = Database.prototype
    Database.prototype.processTransactions = function () {
        this.transactions = this.transactions.filter(tx => tx._state !== "finished" || tx.mode === "versionchange")
        return processTransactions.call(this)
    }
}

function methods(from, names) {
    return Object.fromEntries(names.map(name => [name, from[name]]))
}

await load("./index.mjs")
