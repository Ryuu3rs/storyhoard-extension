import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"

vi.stubGlobal("browser", fakeBrowser)

const { db, trackTitles } = await import("../../core/db/database")
const { removeManga } = await import("../../core/repositories/library")
const { exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const { putArchProfile } = await import("../../core/repositories/sources")
const { getRankedSourceOrder, listSourceLabels, listSourcePingTargets, moveSource, setSourceName, labelForSource } =
    await import("./source-prefs")
const { addSourceHandlers } = await import("./add-source-handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { invalidateAllViews } = await import("../../core/views/keyed-view")
import type { LibraryManga } from "../../core/db/database"

const adapter = (id: string, name: string, domains: string[]) =>
    ({ manifest: { id, name, domains } }) as unknown as ReturnType<typeof sourceRegistry.list>[number]

const REGISTRY = [
    adapter("alpha", "Alpha Scans", ["alpha.example"]),
    adapter("mangadex", "MangaDex", ["mangadex.org"]),
    adapter("zeta", "Zeta Reader", ["zeta.example"])
]

function row(id: string, sourceId: string): LibraryManga {
    return {
        id,
        sourceId,
        sourceUrl: `https://${sourceId}.example/${id}`,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1
    }
}

const extensionCtx = (): HandlerContext => ({
    sender: { url: fakeBrowser.runtime.getURL("/app.html") } as HandlerContext["sender"]
})

beforeEach(async () => {
    fakeBrowser.reset()
    vi.spyOn(sourceRegistry, "list").mockReturnValue(REGISTRY)
    beginUserSourcesInit(async () => undefined)
    await db.sourcePrefs.clear()
    await db.manga.clear()
    await db.versions.clear()
    await db.archProfiles.clear()
    // The stores are seeded and cleared directly, with no change events, so the views start from scratch.
    invalidateAllViews()
})

describe("listSourceLabels", () => {
    it("numbers the sources the user has, most used first, and never uses a manifest name as a label", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "zeta"), row("t3", "alpha")])
        const infos = await listSourceLabels()
        const used = infos.filter(i => i.used)
        expect(used.map(i => [i.id, i.label])).toEqual([
            ["zeta", "Source 1"],
            ["alpha", "Source 2"]
        ])
        for (const info of infos) expect(info.label).toMatch(/^Source \d+$/)
        expect(infos.find(i => i.id === "alpha")?.suggestion).toBe("Alpha Scans")
    })

    it("flags a verified official site by its domain, and neither an overlay-only listed site nor a normal one", async () => {
        vi.mocked(sourceRegistry.list).mockReturnValue([
            ...REGISTRY,
            adapter("webtoons", "Official Comics", ["webtoons.com"])
        ])
        await db.manga.bulkPut([row("t1", "mangadex"), row("t2", "alpha"), row("t3", "webtoons")])
        const infos = await listSourceLabels()
        expect(infos.find(i => i.id === "webtoons")?.official).toBe(true)
        expect(infos.find(i => i.id === "mangadex")?.official).toBe(false)
        expect(infos.find(i => i.id === "alpha")?.official).toBe(false)
    })

    it("never shows an official site's address or suggests it as a name", async () => {
        await db.manga.bulkPut([
            { ...row("t1", "mangadex"), mangaUrl: "https://mangadex.org/title/abc" },
            { ...row("t2", "alpha"), mangaUrl: "https://alpha.example/manga/x" }
        ])
        const infos = await listSourceLabels()
        const official = infos.find(i => i.id === "mangadex")
        expect(official?.host).toBeUndefined()
        expect(official?.suggestion).toBeUndefined()
        expect(infos.find(i => i.id === "alpha")?.host).toBe("alpha.example")
    })

    it("appends a source seen later without renumbering the others", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        const before = await listSourceLabels()
        await db.manga.put(row("t3", "mangadex"))
        const after = await listSourceLabels()
        for (const info of before.filter(i => i.used)) {
            expect(after.find(i => i.id === info.id)?.label).toBe(info.label)
        }
        expect(after.find(i => i.id === "mangadex")?.label).toBe("Source 3")
    })

    it("is stable across repeated calls", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        const first = await listSourceLabels()
        const second = await listSourceLabels()
        expect(second).toEqual(first)
    })

    it("labels an added site that has no host access (not in the registry) and marks it", async () => {
        await putArchProfile("added.example", {
            id: "added.example",
            name: "Added Example",
            domains: ["added.example"]
        })
        const infos = await listSourceLabels()
        const added = infos.find(i => i.id === "added.example")
        expect(added).toMatchObject({ registered: false, used: true, suggestion: "Added Example" })
        expect(added?.label).toMatch(/^Source \d+$/)
    })

    it("labels a detected site from its host without registering anything", async () => {
        await db.manga.put(row("t1", "detected:reader.example"))
        const info = (await listSourceLabels()).find(i => i.id === "detected:reader.example")
        expect(info?.label).toBe("Source 1")
        expect(info?.domains).toEqual(["reader.example"])
    })

    it("does not list a detected site that only a leftover ranking row refers to", async () => {
        await putArchProfile("reader.example", { id: "reader.example", name: "Reader", domains: ["reader.example"] })
        await db.manga.put(row("reader.example:manga:demo", "reader.example"))
        await db.versions.put({
            id: "detected:reader.example:demo",
            workKey: "demo",
            sourceId: "detected:reader.example",
            sourceMangaId: "demo",
            url: "https://reader.example/manga/demo",
            languages: [],
            health: "unknown",
            numberingKind: "chapter",
            lastSeenAt: 1,
            observedVia: "own-source"
        })
        await db.sourcePrefs.put({ sourceId: "detected:reader.example", position: 0, updatedAt: 1 })
        const used = (await listSourceLabels()).filter(i => i.used)
        expect(used.map(i => [i.id, i.position])).toEqual([["reader.example", 1]])
    })

    it("does not list a source whose only reference is a removed title's own ranking row", async () => {
        await db.manga.put(row("t1", "zeta"))
        await db.versions.bulkPut(
            (["alpha", "zeta"] as const).map(sourceId => ({
                id: `${sourceId}:t`,
                workKey: "t",
                sourceId,
                sourceMangaId: "t",
                url: `https://${sourceId}.example/t`,
                languages: [],
                health: "unknown" as const,
                numberingKind: "chapter" as const,
                lastSeenAt: 1,
                observedVia: "own-source" as const
            }))
        )
        const used = (await listSourceLabels()).filter(i => i.used)
        expect(used.map(i => [i.id, i.position])).toEqual([["zeta", 1]])
    })

    it("hides a source nothing refers to any more but keeps its place if it returns", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t1b", "zeta"), row("t2", "alpha")])
        await listSourceLabels()
        await removeManga("t1")
        await removeManga("t1b")
        vi.spyOn(sourceRegistry, "list").mockReturnValue(REGISTRY.filter(a => a.manifest.id !== "zeta"))
        const gone = await listSourceLabels()
        expect(gone.some(i => i.id === "zeta")).toBe(false)
        expect(gone.find(i => i.id === "alpha")?.label).toBe("Source 1")
        vi.spyOn(sourceRegistry, "list").mockReturnValue(REGISTRY)
        await trackTitles(["t1"], () => db.manga.put(row("t1", "zeta")))
        expect((await listSourceLabels()).find(i => i.id === "zeta")?.label).toBe("Source 1")
    })
})

describe("source addresses", () => {
    it("shows the host the user's own titles point at, even for a source with no adapter left", async () => {
        await db.manga.bulkPut([
            { ...row("t1", "gone"), sourceUrl: "https://www.old-reader.example/series/1" },
            { ...row("t2", "gone"), sourceUrl: "https://old-reader.example/series/2" },
            { ...row("t3", "gone"), sourceUrl: "https://mirror.example/series/3" }
        ])
        const info = (await listSourceLabels()).find(i => i.id === "gone")!
        expect(info.label).toBe("Source 1")
        expect(info.host).toBe("old-reader.example")
        expect(info.domains).toContain("old-reader.example")
    })

    it("offers the host as the rename suggestion when the site has no name, and never saves it", async () => {
        await db.manga.put({ ...row("t1", "gone"), sourceUrl: "https://old-reader.example/x" })
        const info = (await listSourceLabels()).find(i => i.id === "gone")!
        expect(info.suggestion).toBe("old-reader.example")
        expect(info.name).toBeUndefined()
        expect((await db.sourcePrefs.get("gone"))?.name).toBeUndefined()
    })

    it("keeps the site's own name as the suggestion when there is one", async () => {
        await db.manga.put(row("t1", "alpha"))
        const info = (await listSourceLabels()).find(i => i.id === "alpha")!
        expect(info.suggestion).toBe("Alpha Scans")
        expect(info.host).toBe("alpha.example")
        expect(info.label).toBe("Source 1")
    })

    it("ignores addresses that are not web pages", async () => {
        await db.manga.put({ ...row("t1", "gone"), sourceUrl: "javascript:alert(1)" })
        const info = (await listSourceLabels()).find(i => i.id === "gone")!
        expect(info.host).toBeUndefined()
        expect(info.suggestion).toBeUndefined()
    })
})

describe("setSourceName", () => {
    beforeEach(async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t1b", "zeta"), row("t2", "alpha")])
    })

    it("shows the typed name and returns to the number when cleared", async () => {
        await setSourceName("alpha", "  My   mirror ")
        expect(await labelForSource("alpha")).toBe("My mirror")
        await setSourceName("alpha", "   ")
        expect(await labelForSource("alpha")).toBe("Source 2")
        await setSourceName("alpha", "Again")
        await setSourceName("alpha", null)
        expect(await labelForSource("alpha")).toBe("Source 2")
    })

    it("stores a name as plain text and caps it", async () => {
        await setSourceName("alpha", `<b>${"x".repeat(100)}</b>`)
        const label = await labelForSource("alpha")
        expect(label).not.toMatch(/[<>]/)
        expect(label.length).toBeLessThanOrEqual(40)
    })

    it("rejects an unknown source", async () => {
        await expect(setSourceName("nope", "x")).rejects.toThrow("Unknown source")
    })

    it("lets the user name a source they have not used yet", async () => {
        await setSourceName("mangadex", "Official one")
        expect(await labelForSource("mangadex")).toBe("Official one")
        expect((await listSourceLabels()).find(i => i.id === "mangadex")?.position).toBe(3)
    })
})

describe("moveSource and the ranker order", () => {
    beforeEach(async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "zeta"), row("t3", "alpha"), row("t4", "mangadex")])
    })

    it("has no ranked order until the user moves something", async () => {
        await listSourceLabels()
        expect(await getRankedSourceOrder()).toEqual([])
    })

    it("moves a source, renumbers the rest, and then ranks in the user's order", async () => {
        await moveSource("mangadex", 1)
        const used = (await listSourceLabels()).filter(i => i.used)
        expect(used.map(i => [i.id, i.label])).toEqual([
            ["mangadex", "Source 1"],
            ["zeta", "Source 2"],
            ["alpha", "Source 3"]
        ])
        expect((await getRankedSourceOrder()).slice(0, 3)).toEqual(["mangadex", "zeta", "alpha"])
    })

    it("keeps a typed name on the source as it moves", async () => {
        await setSourceName("alpha", "Mine")
        await moveSource("alpha", 1)
        expect(await labelForSource("alpha")).toBe("Mine")
        expect((await listSourceLabels())[0]?.id).toBe("alpha")
    })

    it("does not rank a source seen after the user's order was set", async () => {
        await moveSource("alpha", 1)
        await db.manga.put(row("t5", "detected:new.example"))
        await listSourceLabels()
        expect(await getRankedSourceOrder()).not.toContain("detected:new.example")
    })

    it("rejects an unknown source", async () => {
        await expect(moveSource("nope", 1)).rejects.toThrow("Unknown source")
    })
})

describe("listSourceLabels work", () => {
    it("keeps the known-source order: title sources sorted, then ranked sources, then the registry", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "detected:b.example"), row("t3", "alpha")])
        await db.versions.put({
            id: "ranked:t",
            workKey: "t",
            sourceId: "ranked",
            sourceMangaId: "t",
            url: "https://ranked.example/t",
            languages: [],
            health: "unknown",
            numberingKind: "chapter",
            lastSeenAt: 1,
            observedVia: "search"
        })
        expect((await listSourcePingTargets()).map(t => t.id)).toEqual([
            "alpha",
            "detected:b.example",
            "zeta",
            "ranked",
            "mangadex"
        ])
        expect((await listSourceLabels()).map(i => [i.id, i.label])).toEqual([
            ["alpha", "Source 1"],
            ["detected:b.example", "Source 2"],
            ["ranked", "Source 3"],
            ["zeta", "Source 4"],
            ["mangadex", "Source 5"]
        ])
    })

    it("reads the library once and shares one build between callers that ask at the same time", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        const mangaToArray = vi.spyOn(db.manga, "toArray")

        const [first, second] = await Promise.all([listSourceLabels(), listSourceLabels()])

        expect(second).toBe(first)
        expect(mangaToArray).toHaveBeenCalledTimes(1)
        await listSourceLabels()
        expect(mangaToArray).toHaveBeenCalledTimes(1)
    })

    it("reads again only the title a change names, never the whole library", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha"), row("t3", "alpha")])
        expect((await listSourceLabels()).filter(i => i.used).map(i => i.id)).toEqual(["alpha", "zeta"])
        await trackTitles(["t1"], () => db.manga.update("t1", { sourceUrl: "https://www.zeta.example/t1" }))
        await trackTitles(["t3"], () => db.manga.update("t3", { sourceId: "zeta" }))
        const scans = [
            vi.spyOn(db.manga, "toArray"),
            vi.spyOn(db.versions, "toArray"),
            vi.spyOn(db.archProfiles, "toArray")
        ]
        const titleReads = vi.spyOn(db.manga, "bulkGet")
        for (const spy of [...scans, titleReads]) spy.mockClear()

        const infos = await listSourceLabels()
        expect(infos.filter(i => i.used).map(i => i.id)).toEqual(["alpha", "zeta"])
        expect(infos.find(i => i.id === "zeta")?.host).toBe("zeta.example")
        for (const scan of scans) expect(scan).not.toHaveBeenCalled()
        expect(titleReads.mock.calls.map(([ids]) => [...ids].sort())).toEqual([["t1", "t3"]])
    })

    it("reads nothing again for a write that changes nothing", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        const first = await listSourceLabels()
        await trackTitles(["t1"], () => db.manga.update("t1", { sourceId: "zeta" }))
        const reads = [
            vi.spyOn(db.manga, "toArray"),
            vi.spyOn(db.manga, "bulkGet"),
            vi.spyOn(db.versions, "toArray"),
            vi.spyOn(db.versions, "bulkGet"),
            vi.spyOn(db.archProfiles, "toArray"),
            vi.spyOn(db.archProfiles, "bulkGet")
        ]
        for (const read of reads) read.mockClear()

        expect(await listSourceLabels()).toEqual(first)
        for (const read of reads) expect(read).not.toHaveBeenCalled()
    })

    it("builds again when an added site or a ranking row changes, from that row alone", async () => {
        await db.manga.bulkPut([row("t1", "zeta")])
        expect((await listSourceLabels()).some(i => i.id === "mine")).toBe(false)
        const profileScan = vi.spyOn(db.archProfiles, "toArray")
        profileScan.mockClear()

        await putArchProfile("mine", { id: "mine", name: "Mine", domains: ["mine.example"] })

        expect((await listSourceLabels()).find(i => i.id === "mine")).toMatchObject({
            used: true,
            host: "mine.example"
        })
        expect(profileScan).not.toHaveBeenCalled()
    })

    it("takes the write lock only when a source needs a new stored place", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        const transaction = vi.spyOn(db, "transaction")
        await listSourceLabels()
        expect(transaction).toHaveBeenCalledTimes(1)
        transaction.mockClear()

        await listSourceLabels()

        expect(transaction).not.toHaveBeenCalled()
        expect(await db.sourcePrefs.count()).toBe(2)
    })

    it("answers a rename with the new name even while another list is being built", async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t2", "alpha")])
        await listSourceLabels()
        const pending = listSourceLabels()

        const renamed = (await addSourceHandlers["source:rename"]!(
            { type: "source:rename", id: "alpha", name: "Mine" },
            extensionCtx()
        )) as { id: string; label: string }[]

        expect(renamed.find(i => i.id === "alpha")?.label).toBe("Mine")
        await pending
        expect((await listSourceLabels()).find(i => i.id === "alpha")?.label).toBe("Mine")
    })
})

describe("source label handlers", () => {
    beforeEach(async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t1b", "zeta"), row("t2", "alpha")])
    })

    it("source:labels lists the ordered labels", async () => {
        const infos = (await addSourceHandlers["source:labels"]!({ type: "source:labels" }, extensionCtx())) as {
            id: string
            label: string
        }[]
        expect(infos.filter(i => ["zeta", "alpha"].includes(i.id)).map(i => i.label)).toEqual(["Source 1", "Source 2"])
    })

    it("source:rename and source:move change the stored prefs and return the new list", async () => {
        await addSourceHandlers["source:rename"]!({ type: "source:rename", id: "alpha", name: "Mine" }, extensionCtx())
        const moved = (await addSourceHandlers["source:move"]!(
            { type: "source:move", id: "alpha", to: 1 },
            extensionCtx()
        )) as { id: string; label: string; position: number }[]
        expect(moved[0]).toMatchObject({ id: "alpha", label: "Mine", position: 1 })
    })

    it("refuses to change the order from anything but an extension page", async () => {
        const webPage = { sender: { url: "https://evil.example/" } } as HandlerContext
        await expect(
            addSourceHandlers["source:rename"]!({ type: "source:rename", id: "alpha", name: "x" }, webPage)
        ).rejects.toThrow("Not allowed")
        await expect(
            addSourceHandlers["source:move"]!({ type: "source:move", id: "alpha", to: 1 }, webPage)
        ).rejects.toThrow("Not allowed")
    })
})

describe("backup round trip", () => {
    beforeEach(async () => {
        await db.manga.bulkPut([row("t1", "zeta"), row("t1b", "zeta"), row("t2", "alpha")])
        await setSourceName("alpha", "Mine")
        await moveSource("alpha", 1)
    })

    it("exports the prefs and restores them after a wipe", async () => {
        const envelope = await exportDatabase()
        expect(envelope.data.sourcePrefs?.find(p => p.sourceId === "alpha")).toMatchObject({
            name: "Mine",
            position: 0,
            ranked: true
        })
        await db.sourcePrefs.clear()
        expect(await db.sourcePrefs.count()).toBe(0)
        await importDatabase(JSON.parse(JSON.stringify(envelope)))
        await db.manga.bulkPut([row("t1", "zeta"), row("t1b", "zeta"), row("t2", "alpha")])
        expect(await labelForSource("alpha")).toBe("Mine")
        expect((await listSourceLabels())[0]?.id).toBe("alpha")
    })

    it("sanitises imported names and drops malformed rows", async () => {
        const envelope = JSON.parse(JSON.stringify(await exportDatabase()))
        envelope.data.sourcePrefs = [
            { sourceId: "alpha", position: 0, name: "<script>alert(1)</script>" + "y".repeat(100), updatedAt: 99 },
            { sourceId: "zeta", position: -3, updatedAt: 99 },
            { sourceId: "", position: 1, updatedAt: 99 },
            { sourceId: "x", position: 1.5, updatedAt: 99 },
            "junk"
        ]
        await importDatabase(envelope)
        const rows = await db.sourcePrefs.toArray()
        const alpha = rows.find(r => r.sourceId === "alpha")!
        expect(alpha.name).not.toMatch(/[<>]/)
        expect(alpha.name!.length).toBeLessThanOrEqual(40)
        expect(rows.some(r => r.sourceId === "x" || r.sourceId === "")).toBe(false)
        expect(rows.find(r => r.sourceId === "zeta")?.position).not.toBe(-3)
    })

    it("keeps the fresher row when an import meets an existing one", async () => {
        const envelope = JSON.parse(JSON.stringify(await exportDatabase()))
        envelope.data.sourcePrefs = [{ sourceId: "alpha", position: 0, name: "Old", updatedAt: 1 }]
        await importDatabase(envelope)
        expect(await labelForSource("alpha")).toBe("Mine")
    })

    it("accepts an older backup that has no prefs", async () => {
        const envelope = JSON.parse(JSON.stringify(await exportDatabase()))
        delete envelope.data.sourcePrefs
        await expect(importDatabase(envelope)).resolves.toBeDefined()
    })
})

describe("listSourceLabels after a source the user had goes away", () => {
    it("keeps each source's label number equal to its place, and an untouched bundled source behind the user's own", async () => {
        // zeta (3 titles) -> place 0, "gone-site" (2 titles) -> place 1, mangadex (1 title) -> place 2.
        await db.manga.bulkPut([
            row("z1", "zeta"),
            row("z2", "zeta"),
            row("z3", "zeta"),
            row("g1", "gone-site"),
            row("g2", "gone-site"),
            row("m1", "mangadex")
        ])
        const before = await listSourceLabels()
        expect(before.find(i => i.id === "mangadex")?.label).toBe("Source 3")

        // The user deletes every title of the site they dropped. Its pref row stays stored (by design).
        await db.manga.bulkDelete(["g1", "g2"])
        const after = await listSourceLabels()

        const view = after.map(i => ({ id: i.id, position: i.position, label: i.label }))
        for (const info of after) {
            expect(info.label, JSON.stringify(view)).toBe(`Source ${info.position}`)
        }
        const mangadex = after.find(i => i.id === "mangadex")!
        const alpha = after.find(i => i.id === "alpha")!
        expect(alpha.used).toBe(false)
        expect(mangadex.position, "the never-used bundled 'alpha' jumped ahead of the user's own source").toBeLessThan(
            alpha.position
        )
    })
})
