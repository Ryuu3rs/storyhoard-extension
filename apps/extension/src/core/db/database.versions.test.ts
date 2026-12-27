import "fake-indexeddb/auto"
import { readFileSync } from "node:fs"
import Dexie from "dexie"
import { beforeEach, describe, expect, it } from "vitest"
import { AmrDatabase } from "./database"

// The tables of every version of the library, as the released versions wrote them out: from which version on a table
// has which key and indexes. A library can come from any of them, so each version must keep exactly these.
const HISTORY: Record<string, [since: number, spec: string][]> = {
    manga: [
        [1, "id, normalizedTitle, sourceId, addedAt, updatedAt"],
        [16, "id, normalizedTitle, sourceId, addedAt, updatedAt, *formerIds"]
    ],
    chapters: [
        [1, "id, mangaId, sourceId, sortKey"],
        [8, "id, mangaId, sourceId, sortKey, url"]
    ],
    progress: [[1, "chapterId, mangaId, updatedAt, completed"]],
    sourceLinks: [[2, "mangaId, sourceId, sourceMangaId, updatedAt"]],
    historyEvents: [[2, "++id, mangaId, chapterId, type, occurredAt"]],
    downloads: [[3, "chapterId, mangaId, downloadedAt"]],
    covers: [[4, "mangaId"]],
    pageBookmarks: [[5, "id, mangaId, chapterId, addedAt"]],
    analyticsEvents: [[6, "++id, event, ts, sourceId"]],
    backups: [[7, "++id, createdAt, reason"]],
    logs: [[10, "++id, ts, level"]],
    archProfiles: [[12, "id, importedAt"]],
    versions: [[13, "id, workKey, sourceId, lastSeenAt"]],
    workOverrides: [[13, "id, updatedAt"]],
    sourcePrefs: [[14, "sourceId, position"]],
    syncShadow: [[15, "clientId"]]
}
const NEWEST = 16
const VERSIONS = Array.from({ length: NEWEST }, (_, index) => index + 1)
const tablesOf = (version: number): Record<string, string> =>
    Object.fromEntries(
        Object.entries(HISTORY).flatMap(([table, specs]) => {
            const spec = specs.findLast(([since]) => since <= version)?.[1]
            return spec === undefined ? [] : [[table, spec]]
        })
    )

const LIBRARY = "all-mangas-reader"
beforeEach(() => Dexie.delete(LIBRARY))

// What Dexie goes by when it brings a library from one version to the next.
type Index = { src: string }
type Declared = {
    _versions: {
        _cfg: {
            version: number
            storesSource: Record<string, string>
            dbschema: Record<string, { primKey: Index; indexes: Index[] }>
        }
    }[]
}
const declared = (db: Dexie) => (db as unknown as Declared)._versions.map(({ _cfg }) => _cfg)
const inWords = ({ version, dbschema }: ReturnType<typeof declared>[number]) => [
    version,
    Object.fromEntries(
        Object.entries(dbschema).map(([table, { primKey, indexes }]) => [
            table,
            [primKey, ...indexes].map(index => index.src).join(", ")
        ])
    )
]

// What the browser holds, without the library in between.
async function stored() {
    const library = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(LIBRARY)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
    const names = [...library.objectStoreNames]
    const transaction = library.transaction(names)
    const stores = names.map(name => {
        const { keyPath, autoIncrement, indexNames } = transaction.objectStore(name)
        const indexes = [...indexNames].map(indexName => {
            const index = transaction.objectStore(name).index(indexName)
            return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }
        })
        return { name, keyPath, autoIncrement, indexes }
    })
    const { version } = library
    library.close()
    return { version, stores }
}

async function openedNow() {
    const db = new AmrDatabase()
    await db.open()
    return db
}

describe("the tables of the library", () => {
    it("are after each version what the released versions had", () => {
        expect(declared(new AmrDatabase()).map(inWords)).toEqual(VERSIONS.map(version => [version, tablesOf(version)]))
    })

    it("are named by a version only where it adds or changes them", () => {
        const repeated = declared(new AmrDatabase()).flatMap(({ version, storesSource }) =>
            Object.keys(storesSource).filter(table => tablesOf(version - 1)[table] === storesSource[table])
        )
        expect(repeated).toEqual([])
    })

    it("are those of a library 0.35.3 wrote, and the places a title was at", async () => {
        const file = new URL("../../../fixtures/released-0.35.3/library.json", import.meta.url)
        const { databases } = JSON.parse(readFileSync(file, "utf8")) as {
            databases: { name: string; version: number; stores: ({ rows?: unknown } & Record<string, unknown>)[] }[]
        }
        const { version, stores } = databases.find(({ name }) => name === LIBRARY)!
        expect(version).toBe(150)
        ;(await openedNow()).close()
        const now = await stored()
        const titles = now.stores.find(({ name }) => name === "manga")!
        const isNew = ({ name }: { name: string }) => name === "formerIds"
        expect(titles.indexes.filter(isNew)).toMatchObject([{ keyPath: "formerIds", multiEntry: true, unique: false }])
        titles.indexes = titles.indexes.filter(index => !isNew(index))
        expect(now).toEqual({ version: 160, stores: stores.map(({ rows: _rows, ...store }) => store) })
    })

    it.each(VERSIONS)("come out the same for a library of version %i, with every row it had", async version => {
        ;(await openedNow()).close()
        const fresh = await stored()
        await Dexie.delete(LIBRARY)

        const old = new Dexie(LIBRARY)
        old.version(version).stores(tablesOf(version))
        const tables = Object.keys(tablesOf(version))
        for (const table of tables) {
            const { keyPath, auto } = old.table(table).schema.primKey
            await old.table(table).add({ ...(auto ? {} : { [keyPath as string]: "kept" }), title: `a row of ${table}` })
        }
        old.close()

        const db = await openedNow()
        for (const table of tables) {
            expect(await db.table(table).toArray(), table).toMatchObject([{ title: `a row of ${table}` }])
        }
        db.close()
        expect(await stored()).toEqual(fresh)
    })
})
