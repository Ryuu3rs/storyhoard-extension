import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { cpuMs } from "../../test-support/cpu-time"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { recordMetadataLookup } = await import("../../core/repositories/titles")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { toSyncItem } = await import("../account-sync/account")
const { importHandlers } = await import("../imports/handlers")
const { libraryHandlers } = await import("../library/handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { titleSourcesHandlers } = await import("./handlers")
const { storedKeysIn, storedSitesOf } = await import("./stored-sites")
const { ensureOwnSourceVersions } = await import("./work-versions")
const ctx = { sender: {} as never }

const title = (site: string, over: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `${site}:manga:moon`,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: site,
    sourceMangaId: "moon",
    sourceUrl: `https://${site}.example/moon/ch-1`,
    mangaUrl: `https://${site}.example/moon`,
    ...over
})
const ID = title("alpha").id

type Sources = { preferredSourceId?: string; rows: { id: string; sourceId: string }[] }
const sources = async (mangaId = ID) => {
    const found = (await titleSourcesHandlers["title:sources"]!({ type: "title:sources", mangaId }, ctx)) as Sources
    return { preferred: found.preferredSourceId, sites: found.rows.map(row => row.sourceId).sort() }
}
const prefer = (sourceId: string | null, mangaId = ID) =>
    titleSourcesHandlers["title:source-prefer"]!({ type: "title:source-prefer", mangaId, sourceId }, ctx)
const linkTo = (site: string, mangaId = ID) =>
    readerHandlers["work:record-mirrors"]!(
        {
            type: "work:record-mirrors",
            mangaId,
            mirrors: [{ sourceId: site, sourceMangaId: `${mangaId}@`, url: `https://${site}.example/moon` }]
        } as never,
        ctx
    )
// What every opening of the library runs, waited for.
const openLibrary = async () => ensureOwnSourceVersions(await db.manga.toArray())
const LINKED = { preferred: "beta", sites: ["alpha", "beta"] }

const NUMBER = 222
const importNumber = () =>
    importHandlers["import:reader"]!(
        {
            type: "import:reader",
            format: "tachiyomi-json",
            preview: false,
            dataB64: btoa(
                JSON.stringify({
                    version: 2,
                    mangas: [{ manga: ["/moon", "Moon Garden", 1, 0, 0], track: [{ s: 2, r: NUMBER, l: 0 }] }]
                })
            )
        },
        ctx
    )
// The same title as another device holds it, once that device knows the number.
const pullNumber = async () => {
    const theirs = { ...(await db.manga.get(ID))!, anilistId: NUMBER, updatedAt: Date.now() + 1 }
    await applyRemoteItem(toSyncItem(theirs))
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("the other sites and the preferred site of a title whose AniList number becomes known", () => {
    beforeEach(async () => {
        await db.manga.put(title("alpha"))
        await openLibrary()
        await linkTo("beta")
        await prefer("beta")
        expect(await sources()).toEqual(LINKED)
    })

    it.each([
        ["the look-up of its details", () => recordMetadataLookup(ID, { anilistId: NUMBER, genres: ["Drama"] }, 5000)],
        ["another device", pullNumber],
        ["a file from another reader", importNumber]
    ])("stay when %s brings the number", async (_name, bring) => {
        await bring()
        expect((await db.manga.get(ID))?.anilistId).toBe(NUMBER)
        expect(await sources()).toEqual(LINKED)
        await openLibrary()
        expect(await sources()).toEqual(LINKED)
        await db.manga.update(ID, { workId: "w1" })
        expect(await sources()).toEqual(LINKED)
    })

    it("stay when another work of the same name is added later", async () => {
        await recordMetadataLookup(ID, { anilistId: NUMBER }, 5000)
        await openLibrary()
        const novel = title("gamma", { anilistId: 9 })
        await db.manga.put(novel)
        await openLibrary()
        expect(await sources()).toEqual(LINKED)
        expect(await sources(novel.id)).toEqual({ preferred: undefined, sites: ["gamma"] })
    })

    it("are changed and cleared as before", async () => {
        await recordMetadataLookup(ID, { anilistId: NUMBER }, 5000)
        await linkTo("delta")
        await prefer("delta")
        expect(await sources()).toEqual({ preferred: "delta", sites: ["alpha", "beta", "delta"] })
        await prefer(null)
        expect(await sources()).toEqual({ preferred: undefined, sites: ["alpha", "beta", "delta"] })
        expect(await db.workOverrides.count()).toBe(0)
    })

    it("can still be taken off", async () => {
        await recordMetadataLookup(ID, { anilistId: NUMBER }, 5000)
        const [beta] = (await storedSitesOf((await db.manga.get(ID))!)).versions.filter(v => v.sourceId === "beta")
        await titleSourcesHandlers["title:source-remove"]!(
            { type: "title:source-remove", mangaId: ID, versionId: beta!.id },
            ctx
        )
        expect((await sources()).sites).toEqual(["alpha"])
    })
})

// Version 0.35.3 filed the sites and the pin under the name only, and stopped finding them once the number came.
describe("a library in which they were lost already", () => {
    beforeEach(async () => {
        await db.manga.put(title("alpha", { anilistId: NUMBER }))
        await db.versions.bulkPut([
            {
                id: "beta:b1",
                workKey: "title:moon garden",
                sourceId: "beta",
                sourceMangaId: "b1",
                url: "https://beta.example/moon",
                languages: ["en"],
                health: "unknown",
                numberingKind: "chapter",
                lastSeenAt: 5,
                observedVia: "mirror-check"
            }
        ])
        await db.workOverrides.put({
            id: "prefer:title:moon garden",
            type: "merge",
            members: ["title:moon garden"],
            preferredSourceId: "beta",
            updatedAt: 5
        })
    })

    it("finds them again, also before and after the library is opened", async () => {
        expect(await sources()).toEqual(LINKED)
        await libraryHandlers["library:list"]!({ type: "library:list" }, ctx)
        await openLibrary()
        expect(await sources()).toEqual(LINKED)
        const written = [await db.versions.toArray(), await db.workOverrides.toArray()]
        await openLibrary()
        expect([await db.versions.toArray(), await db.workOverrides.toArray()]).toEqual(written)
    })

    it("leaves a choice cleared while the library opens cleared", async () => {
        const opened = openLibrary()
        await prefer(null)
        await opened
        expect(await db.workOverrides.count()).toBe(0)
        expect((await sources()).preferred).toBeUndefined()
    })

    it("does not give them to one of two works that share the name, and keeps them stored", async () => {
        await db.manga.put(title("gamma", { anilistId: 9 }))
        await openLibrary()
        expect(await sources()).toEqual({ preferred: undefined, sites: ["alpha"] })
        expect(await db.versions.get("beta:b1")).toMatchObject({ workKey: "title:moon garden" })
        expect(await db.workOverrides.count()).toBe(1)
    })

    it("leaves them with a title of that name whose number is not known yet", async () => {
        const untracked = title("gamma")
        await db.manga.put(untracked)
        await openLibrary()
        expect(await db.versions.get("beta:b1")).toMatchObject({ workKey: "title:moon garden" })
        expect((await sources(untracked.id)).preferred).toBe("beta")
        expect((await sources()).preferred).toBe("beta")
    })
})

it("tells a short name shared by two titles apart from one title's own", () => {
    const short = title("alpha", { title: "86", anilistId: 1 })
    expect(storedKeysIn([short])(short)).toEqual(["anilist:1", "title:86"])
    expect(storedKeysIn([short, title("gamma", { title: "86" })])(short)).toEqual(["anilist:1"])
})

it("takes linear time over a library of one name", () => {
    const library = Array.from({ length: 50_000 }, (_, i) => title(`site-${i}`, i % 2 ? { anilistId: 7 } : {}))
    const start = cpuMs()
    const keysOf = storedKeysIn(library)
    for (const one of library) keysOf(one)
    expect(cpuMs() - start).toBeLessThan(3000)
})
