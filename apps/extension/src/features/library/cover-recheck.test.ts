import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAniList } from "../../test-support/fake-anilist"
import { moveClockTo, skipPauses } from "../../test-support/skip-pauses"

// Until 0.35.1 a title took the cover of whichever series AniList ranked first for its name. The cover pass looks at
// such covers again. Only the network is faked.
skipPauses(4000)

vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.stubGlobal("browser", {
    ...fakeBrowser,
    scripting: { executeScript: async () => [] },
    permissions: { ...fakeBrowser.permissions, contains: async () => true },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() }
})

type Entry = {
    id: number
    title: { english: string | null; romaji?: string }
    synonyms: string[]
    format: "MANGA" | "NOVEL" | "ONE_SHOT"
    popularity: number
    coverImage: { extraLarge: string }
    isAdult?: boolean
}
const coverOfEntry = (id: number) => `https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx${id}-aB3.jpg`
const entry = (id: number, name: string, extra: Partial<Entry> = {}): Entry => ({
    id,
    title: { english: name },
    synonyms: [],
    format: "MANGA",
    popularity: 4200,
    coverImage: { extraLarge: coverOfEntry(id) },
    ...extra
})

let list = new FakeAniList()
const net = {
    entries: [] as Entry[],
    aniListStatus: 200,
    aniListAsks: [] as string[],
    siteAsks: 0,
    siteStatus: 200,
    siteCover: "",
    imageStatus: 200,
    weebCover: null as string | null,
    onAniList: async () => {}
}
const SITE = "https://reader.example"
vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const answer = async (): Promise<Response> => {
        if (url.startsWith("https://graphql.anilist.co")) {
            const { query, variables } = JSON.parse(String(init?.body)) as {
                query: string
                variables: { search?: string; ids?: number[] }
            }
            if (!query.includes("$search")) return await list.answer(init)
            const { search = "", ids = [] } = variables
            net.aniListAsks.push(search)
            await net.onAniList()
            if (net.aniListStatus !== 200) return new Response("{}", { status: net.aniListStatus })
            const held = net.entries.filter(media => ids.includes(media.id))
            return Response.json({ data: { Page: { media: net.entries }, held: { media: held } } })
        }
        if (url.includes("/api/cover/find")) return Response.json({ coverUrl: net.weebCover })
        if (/\.(jpg|png)$/.test(url)) {
            if (net.imageStatus !== 200) return new Response("", { status: net.imageStatus })
            const image = new Blob([`img:${url}`], { type: "image/jpeg" })
            return new Response(image, { headers: { "content-type": "image/jpeg" } })
        }
        if (url.startsWith(`${SITE}/comics/`)) {
            net.siteAsks++
            if (net.siteStatus !== 200) return new Response("Just a moment...", { status: net.siteStatus })
            const image = net.siteCover && `<meta property="og:image" content="${net.siteCover}"/>`
            return new Response(`<html><head><meta property="og:title" content="A Name"/>${image}</head></html>`, {
                headers: { "content-type": "text/html" }
            })
        }
        return new Response("", { status: 404 })
    }
    return Object.defineProperty(await answer(), "url", { value: url })
})
const { db } = await import("../../core/db/database")
const { formerIdsUnder } = await import("../../core/repositories/former-ids")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { coverRecheckSettled } = await import("./cover-recheck")
const { readLinkDoubts } = await import("../../core/repositories/link-doubts")
const { readCoverRechecks } = await import("../../core/repositories/covers")
const { linkHandlers } = await import("../anilist/link-question")
const { _resetProtectedStoreForTests } = await import("../../core/protected-store")
const { setAniListConfig } = await import("../anilist/anilist")
const { libraryHandlers } = await import("./handlers")
const { noteWaitingUpdate } = await import("../self-update")
const { updatesSourcesHandlers } = await import("../updates/handlers")

const chapterUrl = (slug: string) => `${SITE}/comics/${slug}/chapter-1`
const parsed = parseProfile(
    draftProfileFromChapterPage({
        url: chapterUrl("lantern-keeper"),
        ogTitle: "The Lantern Keeper's Oath Chapter 1",
        ogImage: `${SITE}/covers/lantern.jpg`,
        links: [{ href: chapterUrl("lantern-keeper"), text: "Chapter 1" }]
    } as never)!.profile
)
if (!parsed.ok) throw new Error(`draft rejected ${JSON.stringify(parsed)}`)
const SOURCE = parsed.profile.id

const NAME = "Quiet Baker"
const title = (slug: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `${SOURCE}:manga:${slug}`,
    title: NAME,
    normalizedTitle: NAME.toLowerCase(),
    sourceId: SOURCE,
    sourceMangaId: slug,
    mangaUrl: `${SITE}/comics/${slug}`,
    sourceUrl: chapterUrl(slug),
    authors: [],
    status: "completed",
    genres: ["x"],
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
// A title with a cover and its saved image, as the old lookup left it.
async function hold(coverUrl: string, extra: Partial<LibraryManga> = {}): Promise<string> {
    const row = title("quiet-baker", { coverUrl, ...extra })
    await db.manga.put(row)
    await db.covers.put({ mangaId: row.id, blob: new Blob([`img:${coverUrl}`]), cachedAt: 1, fetchedFrom: coverUrl })
    return row.id
}
const coverPass = () =>
    libraryHandlers["library:covers:backfill"]!(
        { type: "library:covers:backfill", automatic: true } as never,
        { sender: {} } as never
    ) as Promise<{ updated: number }>
async function pass() {
    await coverPass()
    await coverRecheckSettled()
}
async function shown(id: string) {
    const cover = await db.covers.get(id)
    return { coverUrl: (await db.manga.get(id))?.coverUrl, image: await cover?.blob.text() }
}
const showing = (coverUrl: string) => ({ coverUrl, image: `img:${coverUrl}` })
const HOUR = 3_600_000
const later = (ms: number) => moveClockTo(Date.now() + ms)

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    clearSourceResponseCaches()
    Object.assign(net, {
        entries: [],
        aniListStatus: 200,
        aniListAsks: [],
        siteAsks: 0,
        siteStatus: 200,
        siteCover: "",
        imageStatus: 200,
        weebCover: null,
        onAniList: async () => {}
    })
    registerProfile(parsed.profile)
})

describe("an old cover of another series", () => {
    it("gives way to the cover of the series that has the title's name", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher", { popularity: 90_000 }), entry(1, NAME)]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        expect((await db.manga.get(id))?.updatedAt).toBe(1)
    })

    it("also when the title is linked to a third one, and stays so", async () => {
        const id = await hold(coverOfEntry(2), { anilistId: 3 })
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        expect((await db.manga.get(id))?.anilistId).toBe(3)
    })

    it("also when it came by way of weeb.ltd", async () => {
        const id = await hold(`https://weeb.ltd/api/cover?u=${encodeURIComponent(coverOfEntry(2))}&s=x`)
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    })

    it("is looked at anew when a restore or an older device brings it back", async () => {
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        for (let i = 0; i < 2; i++) {
            const id = await hold(coverOfEntry(2))
            await pass()
            expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        }
        const asks = net.aniListAsks.length
        await pass()
        const right = net.aniListAsks.length
        await pass()
        expect([right - asks, net.aniListAsks.length - right]).toEqual([0, 0])
    })
})

describe("a cover that may be right", () => {
    // Looked at once, and never again.
    const stays = async (id: string, looks = 1, coverUrl = coverOfEntry(2)) => {
        const before = net.aniListAsks.length
        for (let i = 0; i < 3; i++) {
            await pass()
            later(48 * HOUR)
        }
        expect(await shown(id)).toEqual(showing(coverUrl))
        expect(net.aniListAsks.length - before).toBe(looks)
    }

    it("stays when its series has the title's name too, though another one is read more", async () => {
        net.entries = [entry(1, NAME, { popularity: 90_000 }), entry(2, "Shizuka na Panya", { synonyms: [NAME] })]
        await stays(await hold(coverOfEntry(2)))
    })

    it("stays when its series has the name the account shows for the title, or another name of it", async () => {
        net.entries = [entry(1, NAME), entry(2, "Shizuka na Panya")]
        await stays(await hold(coverOfEntry(2), { displayTitle: "Shizuka na Panya" }))
        await stays(await hold(coverOfEntry(2), { id: `${SOURCE}:manga:b`, altTitles: ["Shizuka na Panya"] }))
    })

    it("stays when the two series share a name", async () => {
        net.entries = [
            entry(1, NAME, { title: { english: NAME, romaji: "Shizuka na Panya" } }),
            entry(2, "", { title: { english: null, romaji: "Shizuka na Panya" } })
        ]
        await stays(await hold(coverOfEntry(2)))
    })

    it("stays when only the novel of the work has the title's name", async () => {
        net.entries = [entry(1, NAME, { format: "NOVEL" }), entry(2, "Shizuka na Panya")]
        await stays(await hold(coverOfEntry(2)))
    })

    it("stays when the title is a part of its series' name, or written nearly like it", async () => {
        const names = [`${NAME}: The Lost Recipe`, `The Lost Recipe - ${NAME}`, "The Quiet Bakers", "Quiet Bakery"]
        for (const [i, name] of names.entries()) {
            net.entries = [
                entry(2, name, { popularity: 300_000 }),
                entry(1, NAME, { popularity: 12, format: "ONE_SHOT" })
            ]
            await stays(await hold(coverOfEntry(2), { id: `${SOURCE}:manga:${i}` }))
        }
    })

    it("stays when the title is part of a longer name that is as short as one letter", async () => {
        net.entries = [entry(2, "X: The Lost Recipe"), entry(1, "X")]
        await stays(await hold(coverOfEntry(2), { title: "X" }))
    })

    it("stays when its series' name begins with a title of one character", async () => {
        net.entries = [entry(2, "\u5f71 ~\u65b0\u7ae0~"), entry(1, "\u5f71")]
        await stays(await hold(coverOfEntry(2), { title: "\u5f71" }))
    })

    it("stays when no series has the name, whatever the title's site shows", async () => {
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        await stays(await hold(coverOfEntry(2)))
        expect(net.siteAsks).toBe(0)
    })

    it("stays when the series that has the name has no picture there", async () => {
        const standIn = "https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/default.jpg"
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME, { coverImage: { extraLarge: standIn } })]
        await stays(await hold(coverOfEntry(2)))
    })

    it("stays when AniList no longer has its series", async () => {
        net.entries = [entry(1, NAME)]
        await stays(await hold(coverOfEntry(2)))
    })

    it("is not asked about when the title is linked to its series", async () => {
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        await stays(await hold(coverOfEntry(2), { anilistId: 2 }), 0)
    })

    it("is not asked about when the reader picked the series in Discover, a search or their AniList list", async () => {
        const id = `anilist:manga:2`
        const formerIds = formerIdsUnder("x", { id, sourceId: "anilist.co" } as LibraryManga)
        expect(formerIds).toEqual([id])
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        await stays(await hold(coverOfEntry(2), { id }), 0)
        await stays(await hold(coverOfEntry(2), { id: `${SOURCE}:manga:other`, formerIds: formerIds! }), 0)
        await stays(await hold(coverOfEntry(2), { id: "anilist:manga:9", sourceId: "anilist.co" }), 0)
    })

    it("is not asked about when its address does not say which series it is of", async () => {
        const cover = "https://cdn.myanimelist.net/images/manga/3/216464.jpg"
        net.entries = [entry(1, NAME)]
        await stays(await hold(cover), 0, cover)
    })

    it("is not written over by a name the title no longer has", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        net.onAniList = async () => void (await db.manga.update(id, { title: "Loud Butcher" }))
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
    })

    it("is not written over when another one came in meanwhile", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        const synced = coverOfEntry(7)
        net.onAniList = async () => void (await db.manga.update(id, { coverUrl: synced }))
        await pass()
        expect((await db.manga.get(id))?.coverUrl).toBe(synced)
    })
})

// The same lookup linked titles to that series. Only the reader can tell whether a link is theirs, so nothing is changed.
// What the reader marked adult is blurred, as far as the settings say so. Nothing else tells that a cover is.
describe("the cover of an adult series", () => {
    const adult = entry(1, NAME, { isAdult: true })
    const backfill = async () => {
        await libraryHandlers["library:metadata:backfill"]!(
            { type: "library:metadata:backfill" } as never,
            { sender: {} } as never
        )
        await vi.waitFor(async () => expect((await db.manga.toArray())[0]?.metadataUpdatedAt).toBeDefined())
    }

    const mark = async (mangaId: string, nsfw: boolean) =>
        void (await libraryHandlers["library:nsfw"]!(
            { type: "library:nsfw", mangaId, nsfw } as never,
            { sender: {} } as never
        ))

    it.each([
        ["a title without a cover", undefined],
        ["the wrong cover of a title", coverOfEntry(2)]
    ])("does not come to %s that is unmarked while a pass waits for the answer", async (_which, coverUrl) => {
        const row = title("quiet-baker", { nsfw: true })
        if (coverUrl) await hold(coverUrl, { nsfw: true })
        else await db.manga.put(row)
        net.entries = [entry(2, "Loud Butcher"), adult]
        net.onAniList = () => mark(row.id, false)
        await pass()
        expect(net.aniListAsks.length).toBeGreaterThan(0)
        expect((await db.manga.get(row.id))?.coverUrl).toBe(coverUrl)
    })

    it("does not replace the cover of a title that is not marked adult", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), adult]
        const before = await db.manga.get(id)
        await pass()
        expect(net.aniListAsks).toHaveLength(1)
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        expect(await db.manga.get(id)).toEqual(before)
    })

    it("does not fill in for one either, also not by way of weeb.ltd", async () => {
        const row = title("quiet-baker")
        await db.manga.put(row)
        net.entries = [adult]
        net.weebCover = `/api/cover?u=${encodeURIComponent(coverOfEntry(1))}&s=x`
        await pass()
        expect(await db.manga.get(row.id)).toEqual(row)
        await backfill()
        expect(await db.manga.get(row.id)).not.toHaveProperty("coverUrl")
        expect(await db.manga.get(row.id)).not.toHaveProperty("nsfw")
    })

    it("is taken by a title that is marked adult, which stays so", async () => {
        const id = await hold(coverOfEntry(2), { nsfw: true })
        net.entries = [entry(2, "Loud Butcher"), adult]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        expect(await db.manga.get(id)).toMatchObject({ nsfw: true })
    })

    it.each([
        ["the cover pass", pass],
        ["the metadata pass", backfill]
    ])("fills in for a title that is marked adult, through %s", async (_which, look) => {
        const row = title("quiet-baker", { nsfw: true })
        await db.manga.put(row)
        net.entries = [adult]
        await look()
        expect(await db.manga.get(row.id)).toMatchObject({ nsfw: true, coverUrl: coverOfEntry(1) })
    })

    it("comes once the reader marks the title", async () => {
        const row = title("quiet-baker")
        await db.manga.put(row)
        net.entries = [adult]
        await pass()
        await db.manga.update(row.id, { nsfw: true })
        await pass()
        expect(await shown(row.id)).toEqual(showing(coverOfEntry(1)))
    })

    describe("of a title without a cover", () => {
        const asksOf = async (look: () => Promise<unknown>) => {
            const before = net.aniListAsks.length
            await look()
            return net.aniListAsks.length - before
        }
        const coversOf = async (request: object) =>
            await libraryHandlers["library:covers:backfill"]!(
                { type: "library:covers:backfill", ...request } as never,
                { sender: {} } as never
            )
        const wholePass = async () => {
            while (((await coverPass()) as { updated: number; remaining: number }).remaining > 0);
            await coverRecheckSettled()
        }

        it("is asked about once in three passes of a day, and again the next day", async () => {
            const rows = Array.from({ length: 45 }, (_, i) => title(`t${i}`))
            await db.manga.bulkPut(rows)
            net.entries = [adult]
            const counts = [await asksOf(wholePass)]
            for (let i = 0; i < 2; i++) {
                later(9 * HOUR)
                counts.push(await asksOf(wholePass))
            }
            expect(counts).toEqual([45, 0, 0])
            later(9 * HOUR)
            expect(await asksOf(wholePass)).toBe(45)
            expect((await db.manga.toArray()).filter(row => row.coverUrl)).toEqual([])
        })

        it("is not asked about again after a look at its link either", async () => {
            await setAniListConfig({ token: "reader" })
            await db.manga.put(title("quiet-baker", { anilistId: 1 }))
            net.entries = [adult]
            await pass()
            expect(await asksOf(pass)).toBe(0)
        })

        it.each<[string, Partial<LibraryManga>]>([
            ["renamed", { title: "Stone Garden", normalizedTitle: "stone garden" }],
            ["linked to another series", { anilistId: 5 }]
        ])("is asked about again once the title is %s", async (_what, change) => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            net.entries = [adult]
            await pass()
            await db.manga.update(row.id, change)
            net.entries = [entry(5, change.title ?? NAME)]
            expect(await asksOf(coverPass)).toBe(1)
            expect(await shown(row.id)).toEqual(showing(coverOfEntry(5)))
        })

        it("comes as soon as the reader marks the title, without another pass", async () => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            net.entries = [adult]
            await pass()
            await mark(row.id, true)
            await vi.waitFor(async () => expect(await shown(row.id)).toEqual(showing(coverOfEntry(1))))
        })

        it("does not come when the reader takes the mark back before the answer", async () => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            net.entries = [adult]
            net.onAniList = () => mark(row.id, false)
            await mark(row.id, true)
            await vi.waitFor(async () =>
                expect((await db.logs.toArray()).filter(({ scope }) => scope === "cover-backfill")).toHaveLength(1)
            )
            expect(await shown(row.id)).toEqual({ coverUrl: undefined, image: undefined })
        })

        it("is asked about again when the reader refreshes the covers, or that of the title", async () => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            net.entries = [adult]
            await pass()
            expect(await asksOf(() => coversOf({}))).toBe(1)
            expect(await asksOf(() => coversOf({ mangaId: row.id }))).toBe(1)
            expect(await asksOf(pass)).toBe(0)
        })

        it("is looked for at the next pass when the look after marking got no answer", async () => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            net.entries = [adult]
            net.aniListStatus = 500
            await mark(row.id, true)
            await vi.waitFor(async () =>
                expect((await db.logs.toArray()).filter(({ scope }) => scope === "cover-backfill")).toHaveLength(1)
            )
            net.aniListStatus = 200
            await pass()
            expect(await shown(row.id)).toEqual(showing(coverOfEntry(1)))
        })

        it("asks a site that wants to be left alone nothing when many titles are marked", async () => {
            const rows = Array.from({ length: 30 }, (_, i) => title(`t${i}`))
            await db.manga.bulkPut(rows)
            net.siteStatus = 429
            await coverPass()
            const before = net.siteAsks
            await Promise.all(rows.map(row => mark(row.id, true)))
            await pass()
            expect(net.siteAsks).toBe(before)
        })
    })

    it("leaves a cover that several titles share as it is", async () => {
        const shared = `${SITE}/covers/none.jpg`
        const rows = ["Quiet Baker", "Stone Garden", "Paper Harbour"].map((name, i) =>
            title(`t${i}`, { title: name, normalizedTitle: name.toLowerCase(), coverUrl: shared })
        )
        await db.manga.bulkPut(rows)
        net.entries = rows.map((row, i) => entry(i + 1, row.title, { isAdult: true }))
        await pass()
        expect((await db.manga.toArray()).map(row => row.coverUrl)).toEqual([shared, shared, shared])
    })

    describe("that has an obscure ordinary namesake", () => {
        const popular = entry(3, NAME, { isAdult: true, popularity: 90_000 })
        const namesake = entry(1, NAME, { popularity: 12, format: "ONE_SHOT" })
        beforeEach(() => {
            Object.assign(popular, { status: "RELEASING" })
            Object.assign(namesake, { status: "FINISHED" })
            net.entries = [namesake, entry(2, "Loud Butcher"), popular]
        })

        it("leaves the link and the status of the title as they are", async () => {
            const id = await hold(coverOfEntry(3), { anilistId: 3, status: "ongoing" })
            await backfill()
            expect(await db.manga.get(id)).toMatchObject({ anilistId: 3, status: "ongoing" })
            expect(await shown(id)).toEqual(showing(coverOfEntry(3)))
        })

        it.each([
            ["the cover pass", pass],
            ["the metadata pass", backfill]
        ])("gives an unmarked title no cover of either through %s", async (_which, look) => {
            const row = title("quiet-baker")
            await db.manga.put(row)
            await look()
            expect(await db.manga.get(row.id)).not.toHaveProperty("coverUrl")
        })

        it("is the one a question about the link is of", async () => {
            await setAniListConfig({ token: "reader" })
            const id = await hold(coverOfEntry(2), { anilistId: 2 })
            await pass()
            expect((await readLinkDoubts()).titles[id]).toMatchObject({ from: { id: 2 }, to: { id: 3 } })
        })
    })
    it.each([[false], [true]])(
        "takes the place of a wrong one once the reader marks the title (%s)",
        async linksToo => {
            const id = await hold(coverOfEntry(2), { anilistId: 5 })
            net.entries = [entry(2, "Loud Butcher"), entry(5, "Stone Garden"), adult]
            const asksOf = async (look: () => Promise<unknown>) => {
                const before = net.aniListAsks.length
                await look()
                return net.aniListAsks.length - before
            }
            expect(await asksOf(pass)).toBe(1)
            // Connected later: only the link is looked at, which does not settle the cover.
            if (linksToo) {
                await setAniListConfig({ token: "reader" })
                expect(await asksOf(pass)).toBe(1)
            }
            expect(await asksOf(pass)).toBe(0)
            expect((await db.manga.get(id))?.coverUrl).toBe(coverOfEntry(2))
            await db.manga.update(id, { nsfw: true })
            expect(await asksOf(pass)).toBe(1)
            expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
            expect(await asksOf(pass)).toBe(0)
        }
    )

    it("is asked about once more, and no more, when the marked title keeps its cover", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), adult]
        await pass()
        await db.manga.update(id, { nsfw: true })
        net.entries = [entry(2, "Loud Butcher")]
        for (let i = 0; i < 3; i++) await pass()
        expect(net.aniListAsks).toHaveLength(2)
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
    })

    it("does not keep the cover of another series away", async () => {
        const row = title("quiet-baker")
        await db.manga.put(row)
        net.entries = [entry(1, NAME, { isAdult: false }), entry(3, "Loud Butcher", { isAdult: true })]
        await pass()
        expect(await db.manga.get(row.id)).toEqual({ ...row, coverUrl: coverOfEntry(1) })
    })
})

describe("an AniList link that may be to another series", () => {
    const connect = (token = "reader") => setAniListConfig({ token })
    const doubt = async (id: string) => (await readLinkDoubts()).titles[id]
    const butcher = entry(2, "Loud Butcher")
    beforeEach(async () => {
        net.entries = [butcher, entry(1, NAME)]
        await connect()
    })

    it("is noted, with the same request that looks at the cover", async () => {
        const id = await hold(coverOfEntry(3), { anilistId: 2 })
        net.entries.push(entry(3, "Stone Garden"))
        await pass()
        expect(await doubt(id)).toEqual({
            name: NAME,
            from: { id: 2, title: "Loud Butcher" },
            to: { id: 1, title: NAME }
        })
        expect(await db.manga.get(id)).toMatchObject({ anilistId: 2, coverUrl: coverOfEntry(1), updatedAt: 1 })
        expect(net.aniListAsks).toHaveLength(1)
    })

    it("is looked at once, whatever comes out, and anew when the title has another one", async () => {
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2 })
        await pass()
        await pass()
        expect(net.aniListAsks).toHaveLength(1)
        await db.manga.update(id, { anilistId: 1 })
        await pass()
        await pass()
        expect(net.aniListAsks).toHaveLength(2)
    })

    it("leaves the cover of the linked series as it is until the reader has answered", async () => {
        const id = await hold(coverOfEntry(2), { anilistId: 2 })
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        expect(await doubt(id)).toBeDefined()
        await db.manga.update(id, { anilistId: 1 })
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    })

    it("is not asked for without an AniList account, and is once there is one", async () => {
        await connect("")
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2 })
        await pass()
        expect(net.aniListAsks).toEqual([])
        await connect()
        await pass()
        expect(await doubt(id)).toBeDefined()
    })

    it.each<[string, Entry[], Partial<LibraryManga>]>([
        ["has the title's name too", [entry(2, NAME), entry(1, NAME)], {}],
        [
            "shares a name with the other",
            [entry(2, "Loud Butcher", { synonyms: ["Pan"] }), entry(1, NAME, { synonyms: ["Pan"] })],
            {}
        ],
        ["is nearly named like the title", [entry(2, "The Quiet Baker Returns"), entry(1, NAME)], {}],
        ["is a comic, and only a novel has the name", [butcher, entry(1, NAME, { format: "NOVEL" })], {}],
        ["is the only one AniList has", [butcher], {}],
        ["is gone from AniList", [entry(1, NAME)], {}],
        ["was picked by the reader", [butcher, entry(1, NAME)], { formerIds: ["anilist:manga:2"] }]
    ])("is not doubted when its series %s", async (_why, entries, extra) => {
        net.entries = entries
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2, ...extra })
        await pass()
        expect(await doubt(id)).toBeUndefined()
    })

    it("is looked at again a day later when AniList did not answer", async () => {
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2 })
        net.aniListStatus = 500
        await pass()
        net.aniListStatus = 200
        await pass()
        expect(await doubt(id)).toBeUndefined()
        later(25 * HOUR)
        await pass()
        expect(await doubt(id)).toBeDefined()
    })

    it("is told with the name AniList gives the series, also when the title has another of its names", async () => {
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2 })
        net.entries = [butcher, entry(1, "Shizuka na Panya", { synonyms: [NAME] })]
        await pass()
        expect(await doubt(id)).toMatchObject({ name: NAME, to: { id: 1, title: "Shizuka na Panya" } })
    })

    it("is not doubted when AniList has no name for the linked series, nor is its cover replaced", async () => {
        const id = await hold(coverOfEntry(3), { anilistId: 2 })
        net.entries = [entry(2, " "), entry(3, ""), entry(1, NAME)]
        await pass()
        expect(await doubt(id)).toBeUndefined()
        expect(await shown(id)).toEqual(showing(coverOfEntry(3)))
    })

    it("does not end the wait of a cover whose better image did not come", async () => {
        await connect("")
        const id = await hold(coverOfEntry(2))
        net.imageStatus = 503
        await pass()
        await connect()
        await db.manga.update(id, { anilistId: 3 })
        net.entries.push(entry(3, "Stone Garden"))
        later(HOUR)
        await pass()
        expect(await doubt(id)).toBeDefined()
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        net.imageStatus = 200
        // A day after the image did not come, not after the link was looked at.
        later(23.5 * HOUR)
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        const asked = net.aniListAsks.length
        later(72 * HOUR)
        await pass()
        expect(net.aniListAsks).toHaveLength(asked)
    })

    it("waits its turn: 40 titles a pass, those with a cover to look at first", async () => {
        await db.manga.bulkPut(
            Array.from({ length: 60 }, (_, i) =>
                title(`t${i}`, {
                    title: `Tale Number ${i}`,
                    anilistId: 500 + i,
                    coverUrl: i < 50 ? `${SITE}/covers/${i}.jpg` : coverOfEntry(900 + i)
                })
            )
        )
        await db.covers.bulkPut(
            (await db.manga.toArray()).map(row => ({
                mangaId: row.id,
                blob: new Blob([row.id]),
                cachedAt: 1,
                fetchedFrom: row.coverUrl!
            }))
        )
        await pass()
        expect(net.aniListAsks).toHaveLength(40)
        expect(net.aniListAsks.slice(0, 10).map(name => Number(name.split(" ")[2]))).toEqual(
            Array.from({ length: 10 }, (_, i) => 50 + i)
        )
        await pass()
        expect(new Set(net.aniListAsks).size).toBe(60)
    })

    it("is forgotten with the title", async () => {
        const id = await hold(`${SITE}/covers/own.jpg`, { anilistId: 2 })
        await pass()
        await db.manga.delete(id)
        await db.manga.put(title("another", { title: "Another", anilistId: 9 }))
        await pass()
        expect(await doubt(id)).toBeUndefined()
    })

    it("is forgotten with the whole library, although nothing is left to look at", async () => {
        const id = await hold(coverOfEntry(2), { anilistId: 2 })
        await pass()
        expect(await doubt(id)).toBeDefined()
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, { sender: {} } as never)
        await pass()
        expect([await readCoverRechecks(), (await readLinkDoubts()).titles]).toEqual([{}, {}])
    })

    describe("and that the reader changes", () => {
        const say = (mangaId: string, answer: "change" | "undo") =>
            linkHandlers["anilist:link-answer"]!(
                { type: "anilist:link-answer", mangaId, from: 2, to: 1, answer } as never,
                { sender: {} as never }
            )
        const READ = { anilistId: 2, lastReadChapterNumber: 9, lastReadAt: 5 }
        const change = async (coverUrl: string) => {
            const id = await hold(coverUrl, READ)
            await pass()
            await say(id, "change")
            return id
        }
        beforeEach(async () => {
            await _resetProtectedStoreForTests()
            list = new FakeAniList()
            list.account("reader")
            await connect()
        })

        it("gets its cover back with Undo, and all comes to rest", async () => {
            const id = await change(coverOfEntry(2))
            await pass()
            expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
            await say(id, "undo")
            expect(await shown(id)).toEqual({ coverUrl: coverOfEntry(2), image: undefined })
            await pass()
            const asked = net.aniListAsks.length
            for (let i = 0; i < 3; i++) {
                await pass()
                later(48 * HOUR)
            }
            expect(await db.manga.get(id)).toMatchObject({ anilistId: 2, title: NAME, lastReadChapterNumber: 9 })
            expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
            expect(net.aniListAsks).toHaveLength(asked)
        })

        it("gets it back also after a second Change and Undo", async () => {
            const id = await change(coverOfEntry(2))
            for (const answer of ["undo", "change"] as const) {
                await pass()
                await say(id, answer)
            }
            await pass()
            expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
            await say(id, "undo")
            await pass()
            expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        })

        it("keeps its cover when Undo comes while the look waits for AniList", async () => {
            const id = await change(coverOfEntry(2))
            let undone: Promise<unknown> | undefined
            net.onAniList = async () => void (await (undone ??= say(id, "undo") as Promise<unknown>))
            await pass()
            await undone
            expect((await db.manga.get(id))?.anilistId).toBe(2)
            expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        })

        it("does not get a cover back that was gone or of a third series", async () => {
            for (const before of [`${SITE}/covers/gone.jpg`, coverOfEntry(3)]) {
                const id = await change(before)
                await db.manga.update(id, { coverUrl: coverOfEntry(1) })
                await say(id, "undo")
                expect((await db.manga.get(id))?.coverUrl).toBe(coverOfEntry(1))
            }
        })

        it("keeps a cover that is not from the change when it is undone", async () => {
            const own = `${SITE}/covers/own.jpg`
            const id = await change(own)
            await pass()
            await say(id, "undo")
            expect(await shown(id)).toEqual(showing(own))
            await say(id, "change")
            const later = await hold(`${SITE}/covers/new.jpg`, { ...READ, anilistId: 1 })
            await say(later, "undo")
            expect(await shown(later)).toEqual(showing(`${SITE}/covers/new.jpg`))
        })
    })
})

describe("a look that gets no answer", () => {
    const isFixedLater = async (id: string) => {
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        const asked = net.aniListAsks.length
        expect(asked).toBeGreaterThan(0)
        await pass()
        expect(net.aniListAsks.length, "asked again at once").toBe(asked)
        Object.assign(net, { aniListStatus: 200, imageStatus: 200 })
        later(25 * HOUR)
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    }
    beforeEach(() => {
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
    })

    it("from AniList is made again a day later", async () => {
        const id = await hold(coverOfEntry(2))
        net.aniListStatus = 500
        await pass()
        await isFixedLater(id)
    })

    it("from the image host is made again a day later", async () => {
        const id = await hold(coverOfEntry(2))
        net.imageStatus = 503
        await pass()
        await isFixedLater(id)
    })

    it("does not wait for a time that a corrected clock put in the future", async () => {
        const id = await hold(coverOfEntry(2))
        net.aniListStatus = 500
        await pass()
        net.aniListStatus = 200
        later(-365 * 24 * HOUR)
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    })
})

describe("a large library", () => {
    const fill = async (count: number) => {
        const rows = Array.from({ length: count }, (_, i) =>
            title(`t${i}`, { title: `Tale Number ${i}`, coverUrl: coverOfEntry(100_000 + i) })
        )
        await db.manga.bulkPut(rows)
        await db.covers.bulkPut(
            rows.map(row => ({ mangaId: row.id, blob: new Blob([row.id]), cachedAt: 1, fetchedFrom: row.coverUrl! }))
        )
    }

    it("is looked at a few titles a pass, no title twice, with time for other requests in between", async () => {
        await fill(100)
        const perPass: number[] = []
        const times: number[] = []
        net.onAniList = async () => void times.push(Date.now())
        for (let i = 0; i < 4; i++) {
            const before = net.aniListAsks.length
            await pass()
            perPass.push(net.aniListAsks.length - before)
        }
        expect(perPass).toEqual([40, 40, 20, 0])
        expect(new Set(net.aniListAsks).size).toBe(100)
        const gaps = times.slice(1, 40).map((time, i) => time - times[i]!)
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(3900)
    })

    it("stops at once while AniList gives no answers, and gets to every title after", async () => {
        await fill(10)
        net.aniListStatus = 500
        await pass()
        expect(net.aniListAsks.length).toBeLessThanOrEqual(3)
        net.aniListStatus = 200
        later(25 * HOUR)
        await pass()
        expect(new Set(net.aniListAsks).size).toBe(10)
    })

    it("lets the reader update now, and goes on with the rest in the next pass", async () => {
        const reload = vi.fn()
        Object.assign(browser, { runtime: { ...fakeBrowser.runtime, reload } })
        await fill(20)
        await noteWaitingUpdate({ version: "9.9.9" })
        await coverPass()
        const from = Date.now()
        const install = updatesSourcesHandlers["extension-update:install"]!
        expect(await install({ type: "extension-update:install" } as never, { sender: {} } as never)).toEqual({
            started: true
        })
        expect(reload).toHaveBeenCalled()
        // Not even the pause between two looks is sat out.
        expect(Date.now() - from).toBeLessThan(2000)
        expect(net.aniListAsks.length).toBeLessThan(5)
        await pass()
        expect(new Set(net.aniListAsks).size).toBe(20)
    })

    it("does not hold up the pass that a title added meanwhile needs", async () => {
        await fill(10)
        net.siteCover = `${SITE}/covers/new.jpg`
        let added: Promise<unknown> | undefined
        const row = title("added", { title: "Added Meanwhile" })
        net.onAniList = async () => {
            added ??= (async () => {
                await db.manga.put(row)
                await coverPass()
                expect((await db.manga.get(row.id))?.coverUrl).toBe(net.siteCover)
                expect(net.aniListAsks.length).toBeLessThan(10)
            })()
        }
        await pass()
        await added
        expect.assertions(2)
    })
})
