import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createAdapterFromProfile, parseProfile } from "@amr/source-engine"
import { db, type LibraryManga } from "../../core/db/database"
import { databaseQuiet, skipPauses } from "../../test-support/skip-pauses"

skipPauses(5000)

const SOURCE_ID = "reader-demo.net"
const ORIGIN = "https://reader-demo.net"

const parsed = parseProfile({
    profileFormat: 2,
    id: SOURCE_ID,
    name: "Reader Demo",
    engine: "generic",
    numberingKind: "chapter",
    origin: ORIGIN,
    domains: ["reader-demo.net"],
    languages: ["en"],
    capabilities: ["manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`${ORIGIN}/*`],
    match: {
        manga: "^/comics/([a-zA-Z0-9][a-zA-Z0-9-]*)/?$",
        chapter: "^/comics/([a-zA-Z0-9][a-zA-Z0-9-]*)/chapter/(\\d+(?:[.-]\\d+)?)/?$"
    },
    series: { urlTemplate: "/comics/{slug}/", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
})
if (!parsed.ok) throw new Error("test profile rejected")
const adapter = createAdapterFromProfile(parsed.profile)

const sources = vi.hoisted(() => ({ resolveMangaMetadata: vi.fn() }))

vi.mock("../sources/sources", () => ({
    findSource: (url: URL) => (adapter.match(url) === "none" ? undefined : adapter),
    resolveChapterUrl: async (url: string) =>
        adapter.resolveChapter(
            { url: new URL(url) },
            {
                request: {} as never,
                now: () => Date.now(),
                logger: { debug: () => undefined, warn: () => undefined }
            }
        ),
    resolveMangaMetadata: sources.resolveMangaMetadata,
    resolveCoverFor: vi.fn(async () => undefined)
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => true }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ autoAdd: true, markReadOnVisit: true }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))

const {
    captureChapter,
    cleanSavedNames,
    nameTitleFromPage,
    joinCutNames,
    nameTitleFromTab,
    refreshExternalMangaMetadata
} = await import("./capture")

const TAB_ID = 7
const chapterAt = (slug: string, n: number) => `${ORIGIN}/comics/${slug}/chapter/${n}`
const mangaIdOf = (slug: string) => `${SOURCE_ID}:manga:${slug}`

type Page = { url: string; ogTitle?: string; docTitle?: string; heading?: string; siteName?: string }
const executeScript = vi.fn<(input: unknown) => Promise<Array<{ result: Page }>>>()

function showPage(page: Page): void {
    executeScript.mockResolvedValue([{ result: page }])
}

async function seedTitle(slug: string, title: string, more: Partial<LibraryManga> = {}): Promise<void> {
    const manga: LibraryManga = {
        id: mangaIdOf(slug),
        title,
        normalizedTitle: title.toLocaleLowerCase("en"),
        sourceId: SOURCE_ID,
        sourceMangaId: slug,
        mangaUrl: `${ORIGIN}/comics/${slug}/`,
        sourceUrl: chapterAt(slug, 1),
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...more
    }
    await db.manga.put(manga)
}

beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        scripting: { executeScript }
    })
    sources.resolveMangaMetadata.mockRejectedValue(new Error("series page blocked"))
    executeScript.mockResolvedValue([])
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a title captured on a followed site whose series page cannot be fetched", () => {
    it("is named from the slug without its per-series hash, title cased", async () => {
        const slug = "lantern-keeper-3f9c2b71"
        await captureChapter(chapterAt(slug, 1))

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Lantern Keeper")
    })

    it("takes the series name the reader's own page shows", async () => {
        const slug = "lantern-keeper-1f2e3d4c"
        showPage({
            url: chapterAt(slug, 1),
            ogTitle: "The Lantern Keeper's Oath Chapter 1",
            docTitle: "The Lantern Keeper's Oath Chapter 1 - Reader Demo"
        })
        await captureChapter(chapterAt(slug, 1))

        await nameTitleFromTab(TAB_ID, chapterAt(slug, 1))

        const stored = await db.manga.get(mangaIdOf(slug))
        expect(stored?.title).toBe("The Lantern Keeper's Oath")
        expect(stored?.normalizedTitle).toBe("the lantern keeper's oath")
        expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: TAB_ID } }))
    })

    it("keeps the page's name on the next chapter's capture", async () => {
        const slug = "lantern-keeper-2a3b4c5d"
        showPage({ url: chapterAt(slug, 1), docTitle: "Lantern Keeper: Embers - Chapter 1 | Reader Demo" })
        await captureChapter(chapterAt(slug, 1))
        await nameTitleFromTab(TAB_ID, chapterAt(slug, 1))

        await captureChapter(chapterAt(slug, 2))

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Lantern Keeper: Embers")
    })
})

describe("a series whose name has a reading word in it", () => {
    const show = (slug: string) =>
        showPage({
            url: chapterAt(slug, 1),
            ogTitle: "Sword World Online Chapter 1 - Reader Demo",
            heading: "Sword World Online",
            siteName: "Reader Demo"
        })
    const read = async (slug: string) => {
        show(slug)
        await captureChapter(chapterAt(slug, 1))
        await nameTitleFromTab(TAB_ID, chapterAt(slug, 1))
        return (await db.manga.get(mangaIdOf(slug)))?.title
    }

    it("is stored under its whole name", async () => {
        expect(await read("4821-sword-world-online")).toBe("Sword World Online")
        expect(await db.manga.count()).toBe(1)
    })

    it("keeps the name an older release cut, with nothing written for the sync to send", async () => {
        const slug = "4822-sword-world-online"
        await seedTitle(slug, "Sword World")
        show(slug)
        await nameTitleFromTab(TAB_ID, chapterAt(slug, 1))
        expect(await db.manga.toArray()).toEqual([expect.objectContaining({ title: "Sword World", updatedAt: 1 })])
        await captureChapter(chapterAt(slug, 2))
        await nameTitleFromTab(TAB_ID, chapterAt(slug, 2))
        expect((await db.manga.toArray()).map(row => row.title)).toEqual(["Sword World"])
    })

    it("takes the cut name another site's title already has, so both stay one entry", async () => {
        await seedTitle("777", "Sword World")
        expect(await read("4823-sword-world-online")).toBe("Sword World")
    })

    it.each(["55511", "4825-sword-world-online"])(
        "takes the cut name when a title under it arrives later: %s",
        async slug => {
            expect(await read(slug)).toBe("Sword World Online")
            await seedTitle("777", "Sword World")
            await captureChapter(chapterAt(slug, 2))
            await nameTitleFromTab(TAB_ID, chapterAt(slug, 2))
            expect((await db.manga.toArray()).map(row => row.title)).toEqual(["Sword World", "Sword World"])
        }
    )

    it("two titles named in full by their pages both take a cut name that arrives", async () => {
        await read("55512")
        await read("55513")
        await seedTitle("777", "Sword World")
        await joinCutNames()
        expect((await db.manga.toArray()).map(row => row.title)).toEqual(["Sword World", "Sword World", "Sword World"])
    })

    it("a second site whose page does not say brings both under one name", async () => {
        await read("55514")
        showPage({ url: chapterAt("55515", 1), ogTitle: "Read Sword World Online Chapter 1 - Reader Demo" })
        await captureChapter(chapterAt("55515", 1))
        await nameTitleFromTab(TAB_ID, chapterAt("55515", 1))
        expect((await db.manga.toArray()).map(row => row.title)).toEqual(["Sword World", "Sword World"])
    })

    it("nor one that gets another name while the library is read", async () => {
        await read("55519")
        await seedTitle("777", "Sword World")
        const readAll = db.manga.toArray.bind(db.manga)
        const spy = vi.spyOn(db.manga, "toArray").mockImplementationOnce((async () => {
            const rows = await readAll()
            await db.manga.update(mangaIdOf("55519"), { title: "Sword World: Online" })
            return rows
        }) as never)
        await joinCutNames()
        expect(spy).toHaveBeenCalled()
        spy.mockRestore()
        expect((await db.manga.get(mangaIdOf("55519")))!.title).toBe("Sword World: Online")
    })

    it("stays one entry with a title no page can have named, after a sync too", async () => {
        await read("55520")
        await seedTitle("778", "Sword World Online")
        await db.manga.update(mangaIdOf("778"), { sourceMangaId: undefined } as never)
        await seedTitle("777", "Sword World")
        await joinCutNames({ synced: true })
        expect((await db.manga.get(mangaIdOf("55520")))!.title).toBe("Sword World Online")
    })

    it("the note of which name the page gave stays on this device", async () => {
        await read("55518")
        const { exportDatabase } = await import("../../core/repositories/backups")
        expect((await db.manga.toArray())[0]).toMatchObject({ pageName: "Sword World Online" })
        expect((await exportDatabase()).data.manga[0]).not.toHaveProperty("pageName")
    })

    it("never renames a title its page did not name", async () => {
        await seedTitle("55516", "Sword World Online")
        await seedTitle("777", "Sword World")
        const before = await db.manga.toArray()
        await joinCutNames()
        show("55516")
        await nameTitleFromTab(TAB_ID, chapterAt("55516", 1))
        expect(await db.manga.toArray()).toEqual(before)
    })

    it("nor one that got another name since", async () => {
        await read("55517")
        await db.manga.update(mangaIdOf("55517"), { title: "Sword World: Online" })
        await seedTitle("777", "Sword World")
        await joinCutNames()
        expect((await db.manga.get(mangaIdOf("55517")))!.title).toBe("Sword World: Online")
    })

    it("takes the whole name when the library already holds it", async () => {
        await seedTitle("777", "Sword World")
        await seedTitle("778", "Sword World Online")
        expect(await read("4824-sword-world-online")).toBe("Sword World Online")
    })

    it("does not trade a name the address spells for a cut one", async () => {
        await seedTitle("777", "Sword World")
        expect(await read("sword-world-online-3f9c2b71")).toBe("Sword World Online")
    })
})

describe("upgrading a title still named after its address", () => {
    it("renames an existing row named from the slug and its hash on the next visit", async () => {
        const slug = "harbor-lights-3c4d5e6f"
        await seedTitle(slug, "harbor lights 3c4d5e6f")
        showPage({ url: chapterAt(slug, 4), ogTitle: "Harbor Lights at Dusk Chapter 4", siteName: "Reader Demo" })

        await nameTitleFromTab(TAB_ID, chapterAt(slug, 4))

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Harbor Lights at Dusk")
    })

    it("never touches a title that is not a placeholder", async () => {
        const slug = "harbor-lights-4d5e6f7a"
        await seedTitle(slug, "My Harbor Book")
        showPage({ url: chapterAt(slug, 4), ogTitle: "Harbor Lights at Dusk Chapter 4" })

        await nameTitleFromTab(TAB_ID, chapterAt(slug, 4))

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("My Harbor Book")
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("keeps the placeholder when the page does not name this series", async () => {
        const slug = "harbor-lights-5e6f7a8b"
        await seedTitle(slug, "Harbor Lights")
        showPage({ url: chapterAt(slug, 4), ogTitle: "Reader Demo", docTitle: "Just a moment..." })

        const result = await nameTitleFromPage({
            tabId: TAB_ID,
            pageUrl: chapterAt(slug, 4),
            mangaId: mangaIdOf(slug),
            sourceMangaId: slug
        })

        expect(result.outcome).toBe("unread")
        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Harbor Lights")
    })

    it("ignores a tab that has already moved to another page", async () => {
        const slug = "harbor-lights-6f7a8b9c"
        await seedTitle(slug, "Harbor Lights")
        showPage({ url: chapterAt("tide-singer-1a2b3c4d", 2), ogTitle: "Harbor Lights at Dusk Chapter 4" })

        const result = await nameTitleFromPage({
            tabId: TAB_ID,
            pageUrl: chapterAt(slug, 4),
            mangaId: mangaIdOf(slug),
            sourceMangaId: slug
        })

        expect(result.outcome).toBe("unread")
        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Harbor Lights")
    })
})

describe("the series page fetch after the page named the title", () => {
    it("does not trade the page's name for the slug fallback", async () => {
        const slug = "tide-singer-7a8b9c0d"
        await seedTitle(slug, "Tide Singer of the North")
        sources.resolveMangaMetadata.mockResolvedValue({ title: "Tide Singer" })

        await refreshExternalMangaMetadata(
            SOURCE_ID,
            { sourceMangaId: slug, mangaUrl: `${ORIGIN}/comics/${slug}/` },
            mangaIdOf(slug)
        )

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Tide Singer of the North")
    })

    it("still fills a real series-page name over a placeholder", async () => {
        const slug = "tide-singer-8b9c0d1e"
        await seedTitle(slug, "tide singer 8b9c0d1e")
        sources.resolveMangaMetadata.mockResolvedValue({ title: "Tide Singer of the North" })

        await refreshExternalMangaMetadata(
            SOURCE_ID,
            { sourceMangaId: slug, mangaUrl: `${ORIGIN}/comics/${slug}/` },
            mangaIdOf(slug)
        )

        expect((await db.manga.get(mangaIdOf(slug)))?.title).toBe("Tide Singer of the North")
    })
})

describe("a name saved with the site's words around it", () => {
    const saved = (name: string) => `[Manga]: Manga ${name} Read`
    const row = (slug: string) => db.manga.get(mangaIdOf(slug))
    const nameOf = async (slug: string) => (await row(slug))?.title
    const visit = async (slug: string, chapter: number, page: Omit<Page, "url"> = {}) => {
        showPage({ url: chapterAt(slug, chapter), ...page })
        await captureChapter(chapterAt(slug, chapter))
        await databaseQuiet()
        await nameTitleFromTab(TAB_ID, chapterAt(slug, chapter))
        await databaseQuiet()
    }
    // How a page of such a site shares a chapter.
    const shared = (name: string, heading: string) => ({
        ogTitle: `${name} Chapter 2 - Reader Demo`,
        docTitle: `${name} Chapter 2 - Reader Demo`,
        siteName: "Reader Demo",
        heading
    })

    it("gets its real name at the next visit, though the page still shares it the old way", async () => {
        await seedTitle("lantern-keeper", saved("Lantern Keeper"))
        await visit("lantern-keeper", 2, shared(saved("Lantern Keeper"), "Chapter 2"))
        expect(await row("lantern-keeper")).toMatchObject({
            title: "Lantern Keeper",
            normalizedTitle: "lantern keeper",
            lastReadChapterNumber: 2
        })
    })

    it("keeps its own capitals from then on, whatever the page and the series page show", async () => {
        await seedTitle("keeper-of-abc", saved("Keeper of ABC"))
        await cleanSavedNames()
        expect(await nameOf("keeper-of-abc")).toBe("Keeper of ABC")
        const seriesPage = [undefined, "Read Keeper of ABC Manga Online", "The Keeper of ABC"]
        for (const [index, title] of seriesPage.entries()) {
            if (title) sources.resolveMangaMetadata.mockResolvedValue({ title })
            await visit("keeper-of-abc", index + 2, shared(saved("Keeper of ABC"), `Chapter ${index + 2}`))
            await cleanSavedNames()
            expect(await nameOf("keeper-of-abc"), String(title)).toBe("Keeper of ABC")
        }
        expect(sources.resolveMangaMetadata).not.toHaveBeenCalled()
    })

    it("keeps its capitals when the name came from another device", async () => {
        await seedTitle("keeper-of-abc", "Keeper of ABC")
        await visit("keeper-of-abc", 2)
        expect(await nameOf("keeper-of-abc")).toBe("Keeper of ABC")
    })

    it("a title named after its address still takes the name of its series page or its own page", async () => {
        await seedTitle("keeper-of-abc", "Keeper Of Abc")
        sources.resolveMangaMetadata.mockResolvedValueOnce({ title: "The Keeper of ABC" })
        await visit("keeper-of-abc", 2)
        expect(await nameOf("keeper-of-abc")).toBe("The Keeper of ABC")
        await seedTitle("lantern-keeper", "Lantern Keeper")
        await visit("lantern-keeper", 2, shared("The Lantern Keeper", "The Lantern Keeper"))
        expect(await nameOf("lantern-keeper")).toBe("The Lantern Keeper")
    })

    it.each(["Blade Song Online Chapter 2", "Blade Song Online", "Chapter 2", ""])(
        "a real name whose address leaves its last word out is kept, main heading '%s'",
        async heading => {
            await seedTitle("blade-song", "Blade Song Online")
            await visit("blade-song", 2, shared("Blade Song Online", heading))
            expect(await nameOf("blade-song")).toBe("Blade Song Online")
        }
    )

    it("loses a last site word its page's main heading leaves out, and that page is read once", async () => {
        await seedTitle("tide-singer", "Tide Singer Webtoon")
        await visit("tide-singer", 2, shared("Tide Singer Webtoon", "Tide Singer"))
        expect(await row("tide-singer")).toMatchObject({ title: "Tide Singer", pageName: "Tide Singer" })

        await seedTitle("harbor-lights", "Harbor Lights Webtoon")
        const page = shared("Harbor Lights Webtoon", "Harbor Lights Webtoon")
        executeScript.mockClear()
        for (const chapter of [2, 3, 4]) await visit("harbor-lights", chapter, page)
        expect(await nameOf("harbor-lights")).toBe("Harbor Lights Webtoon")
        expect(executeScript).toHaveBeenCalledTimes(1)
    })

    it.each([
        ["blade-song-online-4821", "Blade Song Online Manga"],
        ["read-blade-song-online", "Blade Song Online Manga"],
        ["blade-song-online-manga", saved("Blade Song Online")],
        ["48213", "Blade Song Online Manga"],
        ["blade-song", "Blade Song Online Manga"]
    ])("keeps the 'Online' its page's main heading writes, at the address %s", async (slug, name) => {
        await seedTitle(slug, name)
        await cleanSavedNames()
        for (const chapter of [2, 3])
            await visit(slug, chapter, shared(name.replace(/^\[Manga\]: /, ""), `Blade Song Online Chapter ${chapter}`))
        expect(await nameOf(slug)).toBe("Blade Song Online")
    })

    it("a name from a catalogue keeps the 'Online' that a site's titles have only among other words", async () => {
        await seedTitle("blade-song", "Blade Song Online", { anilistId: 555 })
        await visit("blade-song", 2, shared("Read Blade Song Manga Online Free", "Blade Song"))
        expect(await nameOf("blade-song")).toBe("Blade Song Online")
    })

    it("a name the account shows is put right at the visit too, once the page tells its words from the name", async () => {
        const more = { displayTitle: "Tide Singer Manga" }
        await seedTitle("tide-singer", "Tide Singer Manga - Paper Lamp Scans", more)
        await cleanSavedNames()
        expect(await row("tide-singer")).toMatchObject(more)
        await visit("tide-singer", 2, shared("Tide Singer Manga", "Tide Singer"))
        expect(await nameOf("tide-singer")).toBe("Tide Singer")
        expect(await row("tide-singer")).not.toHaveProperty("displayTitle")
    })

    it("tries again when the page could not be read yet", async () => {
        await seedTitle("ember-road", "Ember Road Manga")
        const { ogTitle, heading } = shared("Ember Road Manga", "Ember Road")
        executeScript.mockResolvedValue([])
        await nameTitleFromTab(TAB_ID, chapterAt("ember-road", 2))
        expect(await nameOf("ember-road")).toBe("Ember Road Manga")
        await visit("ember-road", 2, { ogTitle, heading })
        expect(await nameOf("ember-road")).toBe("Ember Road")
    })

    it.each([
        ["a title the account has another name for", { displayTitle: "My Keeper" }],
        ["a title from a catalog", { id: "anilist:9", sourceId: "anilist.co" }],
        ["an imported title", { id: "import:9", sourceId: "import" }],
        ["a title found on the account's site", { id: "weeb:9", sourceId: "weeb.ltd" }],
        ["a title without an address of its own", { sourceMangaId: undefined as never }],
        ["a name longer than any page text", { title: `[Manga]: ${"Lantern Keeper ".repeat(40)}` }]
    ] satisfies [string, Partial<LibraryManga>][])("leaves %s alone", async (_, more) => {
        await seedTitle("lantern-keeper", saved("Lantern Keeper"), more)
        const before = await db.manga.toArray()
        await cleanSavedNames()
        expect(await db.manga.toArray()).toEqual(before)
    })

    it("a name that changed while it was looked at is not written over", async () => {
        await seedTitle("lantern-keeper", saved("Lantern Keeper"))
        const stale = await db.manga.toArray()
        await db.manga.update(mangaIdOf("lantern-keeper"), { title: "Another Name", normalizedTitle: "another name" })
        const looked = vi.spyOn(db.manga, "filter").mockReturnValueOnce({ toArray: async () => stale } as never)
        await cleanSavedNames()
        expect(looked).toHaveBeenCalledTimes(1)
        expect(await nameOf("lantern-keeper")).toBe("Another Name")
        looked.mockRestore()
    })
})
