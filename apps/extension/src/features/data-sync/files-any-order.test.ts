import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../../core/db/database"
import { setMangaNote } from "../../core/repositories/library"
import { changeCategories, setOnHold, setRating, setReadingStatus } from "../../core/repositories/titles"

// Random rich libraries, saved in a file and read again, and restore points put back in any order with edits, imports,
// removals and clearings in between. Every table and every field is compared.
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", async () => new Response("", { status: 404 }))
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const { libraryHandlers } = await import("../library/handlers")

type Row = Record<string, any>
type Library = Record<string, Row[]>
const TABLES = [
    ...["manga", "sourceLinks", "chapters", "progress", "historyEvents", "pageBookmarks"],
    ...["versions", "workOverrides", "sourcePrefs", "archProfiles"]
]
// Counted from what happened on this device, so a file has none of them.
const OF_THIS_DEVICE = new Set([
    ...["autoAddedAt", "placedAt", "restoredAt", "actedAt", "takenOff", "imported", "fileNote", "putBack", "pageName"]
])
const T0 = 1_790_000_000_000
const TEXTS = [
    "Paper Kite",
    "紙の凧",
    "Read <b>me</b>",
    `O'Neil & "Sons"`,
    "\u{1f680} up",
    "__proto__",
    "x".repeat(3000)
]

const handlers = { ...dataSyncSettingsHandlers, ...libraryHandlers } as Record<string, (...args: any[]) => any>
const ask = (type: string, more: Row = {}) => handlers[type]!({ type, ...more }, { sender: {} })
const throughAFile = (envelope: unknown) => JSON.parse(JSON.stringify(envelope))

function dice(seed: number) {
    let state = seed
    const next = () => {
        state = (state + 0x6d2b79f5) | 0
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
    }
    return {
        next,
        upTo: (most: number) => Math.floor(next() * most),
        pick: <T>(from: readonly T[]) => from[Math.floor(next() * from.length)]!,
        maybe: (fields: Row) => (next() < 0.5 ? fields : {}),
        time: () => T0 + Math.floor(next() * 1e9)
    }
}

function randomLibrary(seed: number): Library {
    const { next, upTo, pick, maybe, time } = dice(seed)
    const library: Library = Object.fromEntries(TABLES.map(table => [table, []]))
    for (let i = 0; i <= upTo(4); i++) {
        const site = pick(["one.example", "two.example", "detected:three.example"])
        const slug = `series-${i}`
        const id = `${site}:manga:${slug}`
        const url = `https://${site.replace("detected:", "")}/${slug}`
        const chapters = [0, 1, 1.5, 2, 10.5, 12, Infinity]
            .filter(() => next() < 0.6)
            .map(number => ({
                ...{ id: `${site}:chapter:${slug}:${number}`, mangaId: id, sourceId: site, title: pick(TEXTS) },
                ...{ url: `${url}/${number}`, sortKey: number },
                ...maybe({ volumeNumber: 2 }),
                ...maybe({ sourceChapterId: String(number), language: "en" }),
                ...maybe({ publishedAt: time() })
            }))
        const numbered = chapters.filter(({ sortKey }) => Number.isFinite(sortKey))
        const read = chapters.filter(() => next() < 0.5)
        for (const { id: chapterId, url: chapterUrl } of read) {
            const at = time()
            const of = { mangaId: id, chapterId }
            library["progress"]!.push({
                ...{ ...of, pageIndex: upTo(9), pageCount: 9, completed: next() < 0.5, updatedAt: at }
            })
            for (const type of ["started", "completed"]) library["historyEvents"]!.push({ ...of, type, occurredAt: at })
            if (next() < 0.4)
                library["pageBookmarks"]!.push({
                    ...{ ...of, id: `${chapterId}:3`, pageIndex: 3, addedAt: at },
                    ...{ mangaTitle: "a", chapterTitle: "b", chapterUrl }
                })
        }
        const last = numbered.findLast(row => read.includes(row))
        const latest = numbered.at(-1)
        library["chapters"]!.push(...chapters)
        library["manga"]!.push({
            ...{
                id,
                title: pick(TEXTS),
                normalizedTitle: `name ${i}`,
                authors: ["A"],
                status: pick(["ongoing", "hiatus"])
            },
            ...{
                sourceId: site,
                sourceUrl: url,
                mangaUrl: url,
                sourceMangaId: slug,
                addedAt: time(),
                updatedAt: time()
            },
            ...(last && { lastReadChapterNumber: last.sortKey, lastReadChapterId: last.id, lastReadAt: time() }),
            ...(latest && { latestChapterNumber: latest.sortKey, latestChapterId: latest.id }),
            ...maybe({ rating: 1 + upTo(5) }),
            ...maybe({ notes: pick(TEXTS) }),
            ...maybe({ categories: ["Weekly", "constructor", "Größe"] }),
            ...maybe({ genres: ["Drama"], altTitles: ["Drei"], description: "text" }),
            ...maybe({ nsfw: true, onHold: true, manualTracking: true }),
            ...maybe({ readingStatus: pick(["paused", "dropped"]), readingStatusUpdatedAt: time() }),
            ...maybe({ anilistId: 1 + upTo(1e6), metadataUpdatedAt: time() }),
            ...maybe({ readingDirection: "rtl", pageFit: "height", pageWidthPct: 70, continuousScroll: true }),
            ...maybe({ chapterNumberingUnreliable: true, listBaselinePending: true }),
            ...maybe({ displayTitle: "Shown", coverUrl: "https://c.example/2.jpg" }),
            ...maybe({ progressResetAt: time() }),
            ...maybe({ latestResetAt: time(), latestWas: { number: 1, left: 12, given: true } }),
            ...maybe({ formerIds: [`old.example:manga:${slug}`] }),
            ...maybe({ actedAt: { rating: time() }, takenOff: { "t:Gone": time() }, autoAddedAt: time() })
        })
        library["sourceLinks"]!.push({
            ...{
                mangaId: id,
                sourceId: site,
                url,
                sourceMangaId: slug,
                title: "link",
                addedAt: time(),
                updatedAt: time()
            }
        })
        library["versions"]!.push({
            ...{
                id: `two.example:v-${i}`,
                workKey: `title:name ${i}`,
                sourceId: "two.example",
                sourceMangaId: `v-${i}`
            },
            ...{ url: `https://two.example/v-${i}`, languages: ["en"], latestChapterNumber: 3, health: "unknown" },
            ...{ numberingKind: "chapter", lastSeenAt: time(), observedVia: "mirror-check" }
        })
        library["workOverrides"]!.push({
            ...{ id: `prefer:title:${i}`, type: "merge", members: [`title:${i}`, id], updatedAt: time() }
        })
    }
    library["sourcePrefs"]!.push({ sourceId: "one.example", position: 0, updatedAt: time(), name: "Mine" })
    library["archProfiles"]!.push({ id: "one.example", profile: { id: "one.example" }, importedAt: T0, origin: "user" })
    return library
}

async function store(library: Library): Promise<void> {
    await Promise.all(db.tables.map(table => table.clear()))
    for (const table of TABLES) await db.table(table).bulkPut(structuredClone(library[table]!))
}
const asText = (row: Row) =>
    JSON.stringify(
        Object.entries(row)
            .filter(([key, value]) => value !== undefined && !OF_THIS_DEVICE.has(key))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        (_key, value) => (value === Infinity ? "Infinity" : value)
    )
const stored = async (): Promise<Library> =>
    Object.fromEntries(await Promise.all(TABLES.map(async table => [table, await db.table(table).toArray()])))
// `but` are titles to leave out.
function plain(library: Library, but: ReadonlySet<string> = new Set()): Record<string, string[]> {
    const isIn = (table: string, { id, mangaId, members = [] }: Row) =>
        !but.has(table === "manga" ? id : mangaId) && !members.some((member: string) => but.has(member))
    const row = (table: string, { id, ...rest }: Row) => asText(table === "historyEvents" ? rest : { id, ...rest })
    return Object.fromEntries(
        TABLES.map(table => [
            table,
            library[table]!.filter(held => isIn(table, held))
                .map(held => row(table, held))
                .sort()
        ])
    )
}
const idsIn = (library: Library) => new Set(library["manga"]!.map(({ id }) => id as string))

beforeEach(() => fakeBrowser.reset())

describe("a random library", { timeout: 60_000 }, () => {
    it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
        "%i is the same after a file, also taken twice",
        async seed => {
            await store(randomLibrary(seed))
            const before = plain(await stored())
            const file = throughAFile(await ask("data:export"))
            await Promise.all(db.tables.map(table => table.clear()))
            for (const _time of ["on an empty device", "again"]) {
                const answer = await ask("data:import", { envelope: file, resolutions: {} })
                expect(answer).toMatchObject({ manga: file.data.manga.length, skipped: [] })
                expect(plain(await stored())).toEqual(before)
            }
        }
    )

    it.each(Array.from({ length: 16 }, (_, i) => i + 1))(
        "%i is back at every restore point, in any order",
        async seed => {
            const { next, upTo, pick } = dice(seed * 7919)
            await store(randomLibrary(seed))
            const points = new Map<number, Library>()
            const steps: string[] = []
            // Keeps what the library was when the step made its restore point.
            const doing = async (step: () => Promise<unknown>) => {
                const was = await stored()
                const known = new Set(await db.backups.toCollection().primaryKeys())
                await step()
                for (const id of await db.backups.toCollection().primaryKeys()) if (!known.has(id)) points.set(id!, was)
            }
            const edits: Record<string, (id: string) => Promise<unknown>> = {
                rating: id => setRating(id, 1 + upTo(5)),
                note: id => setMangaNote(id, `note ${upTo(99)}`),
                tag: id => changeCategories(id, { add: [`tag ${upTo(99)}`], remove: ["Weekly"] }),
                status: id => setReadingStatus(id, "dropped"),
                hold: id => setOnHold(id, next() < 0.5),
                removal: id => doing(() => ask("library:remove", { mangaId: id }))
            }
            for (let step = 0; step < 9; step++) {
                const ids = [...idsIn(await stored())]
                const kept = await db.backups.toArray()
                const what = next()
                if (what < 0.35 && ids.length > 0) {
                    const edit = pick(Object.keys(edits))
                    steps.push(edit)
                    await edits[edit]!(pick(ids))
                } else if (what < 0.6 || kept.length === 0) {
                    steps.push("import")
                    const data = throughAFile(randomLibrary(1000 + upTo(50)))
                    const envelope = { format: "all-mangas-reader", version: 1, exportedAt: Date.now() - 1000, data }
                    await doing(() => ask("data:import", { envelope, resolutions: {} }))
                } else if (what < 0.68) {
                    steps.push("clearing")
                    await doing(() => ask("library:clear"))
                } else {
                    const point = pick(kept)
                    steps.push(point.marksAdded ? "undo" : "restore")
                    const was = points.get(point.id!)!
                    await doing(() => ask("data:backup:restore", { id: point.id }))
                    const now = await stored()
                    // Undoing an import leaves what it added and the reader has changed since.
                    const stayed = idsIn(now).difference(idsIn(was))
                    if (!point.marksAdded) expect(stayed, steps.join()).toEqual(new Set())
                    expect(plain(now, stayed), steps.join()).toEqual(plain(was))
                }
            }
        }
    )
})
