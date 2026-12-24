import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../../core/db/database"
import { chapterPage } from "../../core/chapter-urls"
import { misreadFrom } from "../../core/chapter-number"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))

storageReturnsCopies()

const { trackExternalChapter } = await import("../../core/repositories/chapters")
const { recordObservedChapters } = await import("./observed-chapter-list")
const { unreadChapterCount } = await import("../library/reading-status")

const SITE = "detected:reader.example"
const SITE_URL = "https://reader.example"

// Ways a site can write the address of chapter `n` of the series `slug`. A new way is one more line here.
const dashed = (n: number) => String(n).replace(".", "-")
const hexId = (n: number) => `9f2b4c6d8e0a1b3c5d7e${String(n * 10).padStart(4, "0")}`
const uuid = (n: number) => `0b6a8d55-0002-4005-8333-44444444${String(n * 10).padStart(4, "0")}`
const FORMS: Record<string, (slug: string, n: number) => string> = {
    keyword: (slug, n) => `/manga/${slug}/chapter-${dashed(n)}`,
    "keyword, slash at the end": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}/`,
    "keyword, decimal point": (slug, n) => `/manga/${slug}/chapter-${n}`,
    "keyword, file": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}.html`,
    "keyword, first page": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}/1`,
    "keyword, page word": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}/page-1`,
    "keyword and tracking": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}?utm_source=x`,
    "keyword and view": (slug, n) => `/manga/${slug}/chapter-${dashed(n)}?style=list`,
    "keyword folder": (slug, n) => `/manga/${slug}/chapter/${dashed(n)}`,
    "series behind the keyword": (slug, n) => `/chapter/${slug}/${dashed(n)}`,
    "short keyword": (slug, n) => `/manga/${slug}/c${dashed(n)}`,
    "one part": (slug, n) => `/${slug}-chapter-${dashed(n)}/`,
    "one part, no keyword": (slug, n) => `/${slug}-${dashed(n)}/`,
    "bare number": (slug, n) => `/manga/${slug}/${dashed(n)}`,
    "bare number, first page": (slug, n) => `/manga/${slug}/${dashed(n)}/1`,
    "number as id": (slug, n) => `/manga/${slug}/${98000 + n * 10}`,
    "short number as id": (slug, n) => `/manga/${slug}/${800 + n * 10}`,
    "hex id": (slug, n) => `/manga/${slug}/${hexId(n)}`,
    uuid: (slug, n) => `/manga/${slug}/${uuid(n)}`,
    "uuid behind a keyword": (slug, n) => `/manga/${slug}/chapter/${uuid(n)}/1`,
    query: (slug, n) => `/manga/${slug}?chapter=${n}`,
    "query behind a slash": (slug, n) => `/manga/${slug}/?ch=${n}`,
    "query behind an id": (slug, n) => `/manga/${slug}?id=555&ch=${n}`,
    "query, reader folder": (slug, n) => `/viewer/${slug}?ch=${n}`,
    "query, episode number": (slug, n) => `/manga/${slug}/viewer?title_no=555&episode_no=${n}`,
    "query, number as id": (slug, n) => `/manga/${slug}?cid=${98000 + n * 10}`,
    "query, hex id": (slug, n) => `/manga/${slug}?id=${hexId(n)}`,
    "query, id of letters": (slug, n) => `/manga/${slug}?id=${"abcdefghijklmnop"[n * 2]}`,
    "query, reader page": (slug, n) => `/read.php?manga=${slug}&chapter=${n}`,
    "hash route": (slug, n) => `/manga/${slug}#/chapter/${n}`,
    "hash route, dashed": (slug, n) => `/manga/${slug}#/chapter-${dashed(n)}`,
    "hash route, bang": (slug, n) => `/manga/${slug}#!/read/${n}`,
    "hash route, bare number": (slug, n) => `/manga/${slug}#/${n}`,
    "hash route, uuid": (slug, n) => `/manga/${slug}#/read/${uuid(n)}`,
    "hash route with the series": (slug, n) => `/#/manga/${slug}/${dashed(n)}`,
    "hash keyword": (slug, n) => `/manga/${slug}#chapter-${n}`,
    "hash keyword and value": (slug, n) => `/manga/${slug}#chapter=${n}`,
    "hash number": (slug, n) => `/manga/${slug}#${n}`,
    "id, series": (slug, n) => `/read/${98000 + n * 10}/${slug}`,
    "id, series, slash": (slug, n) => `/read/${98000 + n * 10}/${slug}/`,
    "id, series file": (slug, n) => `/read/${98000 + n * 10}/${slug}.html`,
    "id, series, first page": (slug, n) => `/read/${98000 + n * 10}/${slug}/1`,
    "short id, series": (slug, n) => `/view/${800 + n * 10}/${slug}`,
    "id of letters and digits, series": (slug, n) => `/read/x${n * 10}kq/${slug}`,
    "id of letters, series": (slug, n) => `/read/${"abcdefghijklmnop"[n * 2]}kqzw/${slug}`,
    "chapter folder, id, series": (slug, n) => `/chapter/${98000 + n * 10}/${slug}`,
    "uuid, series": (slug, n) => `/read/${uuid(n)}/${slug}`,
    "hex id, series": (slug, n) => `/view/${hexId(n)}/${slug}`,
    "series, id, series": (slug, n) => `/manga/${slug}/${98000 + n * 10}/${slug}`,
    "id joined to the series": (slug, n) => `/read/${98000 + n * 10}-${slug}`,
    "id joined to the series, file": (slug, n) => `/read/${98000 + n * 10}-${slug}.html`,
    "hex id joined to the series": (slug, n) => `/read/${hexId(n)}-${slug}`,
    "uuid joined to the series": (slug, n) => `/read/${uuid(n)}-${slug}`,
    "series joined to the id": (slug, n) => `/read/${slug}-${98000 + n * 10}`,
    "series joined to the id, own folder": (slug, n) => `/read-online/${slug}-${98000 + n * 10}`,
    "series joined to a uuid": (slug, n) => `/view/${slug}-${uuid(n)}`,
    "folder of its own, series, id": (slug, n) => `/library/${slug}/${98000 + n * 10}`,
    "hash route, id, series": (slug, n) => `/#/read/${98000 + n * 10}/${slug}`,
    "query, id and series": (slug, n) => `/reader?id=${98000 + n * 10}&title=${slug}`,
    "query, id under a short name": (slug, n) => `/viewer/${slug}?c=${98000 + n * 10}`,
    "query, hex id under a short name": (slug, n) => `/viewer/${slug}?c=${hexId(n)}`,
    "query, hex id under a short name, series folder": (slug, n) => `/manga/${slug}?c=${hexId(n)}`,
    "chapter, series": (slug, n) => `/read/chapter-${dashed(n)}/${slug}`,
    "chapter, series, series folder": (slug, n) => `/manga/chapter-${dashed(n)}/${slug}`,
    "chapter, series, slash": (slug, n) => `/en/chapter-${dashed(n)}/${slug}/`,
    "chapter with a title, series": (slug, n) => `/read/chapter-${dashed(n)}-the-start/${slug}`,
    "chapter, language, series": (slug, n) => `/read/chapter-${dashed(n)}/en/${slug}`,
    "volume and chapter, series": (slug, n) => `/read/vol-1-chapter-${dashed(n)}/${slug}`,
    "short chapter word, series": (slug, n) => `/read/ch-${dashed(n)}/${slug}`,
    "chapter word and id, series": (slug, n) => `/read/chapter-${98000 + n * 10}/${slug}`,
    "short id joined at the root": (slug, n) => `/${slug}-${800 + n * 10}/`,
    "short id in front at the root": (slug, n) => `/${800 + n * 10}-${slug}`,
    "hash c": (slug, n) => `/comics/action/${slug}#c${n}`,
    "hash volume and c": (slug, n) => `/comics/action/${slug}#v1c${n}`,
    ...Object.fromEntries(
        ["t", "p", "from", "img", "page", "ref"].flatMap(name => [
            [`query, chapter in ${name}`, (slug: string, n: number) => `/manga/${slug}?${name}=${n}`],
            [`query at the root, chapter in ${name}`, (slug: string, n: number) => `/${slug}/?${name}=${n}`]
        ])
    )
}
const SERIES = ["demo-title", "2-5-dimensional-demo", "demo-2-5-title", "episode-2-5-demo", "2-105-demo"]

// "/episode-2-5-demo-2" is written like episode 2.5 of a series with no name in its address, and
// "/read/ekqzw/episode-2-5-demo" like episode 2.5 of a series "ekqzw".
const CANNOT_BE_TOLD = [
    "one part, no keyword",
    "id of letters, series",
    "short id joined at the root",
    "short id in front at the root"
]
const cannotBeTold = (form: string, slug: string) => slug === "episode-2-5-demo" && CANNOT_BE_TOLD.includes(form)

const everyForm = SERIES.flatMap(slug =>
    Object.entries(FORMS)
        .filter(([form]) => !cannotBeTold(form, slug))
        .map(([form, path]) => [form, slug, (n: number) => `${SITE_URL}${path(slug, n)}`] as const)
)

describe.each(everyForm)("chapter addresses: %s, series %s", (_form, slug, address) => {
    const mangaId = `${SITE}:manga:${slug}`
    const row = (n: number, url = address(n), id = `${SITE}:chapter:${slug}:${n}`) => ({
        id,
        mangaId,
        sourceId: SITE,
        title: `Chapter ${n}`,
        url,
        sortKey: n
    })
    const elsewhere = (n: number) => row(n, `https://other.example/x/chapter-${n}`, `other:${n}`)

    async function library(rows: ReturnType<typeof row>[]): Promise<void> {
        await db.manga.put({
            id: mangaId,
            title: "Demo",
            normalizedTitle: "demo",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 5,
            sourceId: SITE,
            sourceMangaId: slug,
            sourceUrl: `${SITE_URL}/manga/${slug}`,
            mangaUrl: `${SITE_URL}/manga/${slug}`,
            latestChapterNumber: 2.5,
            lastReadChapterNumber: 1
        })
        await db.chapters.bulkPut(rows)
    }
    const read = (n: number) =>
        trackExternalChapter({
            url: address(n),
            sourceId: SITE,
            createIfMissing: false,
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: `${SITE_URL}/manga/${slug}` }
        })
    const position = async () => {
        const title = (await db.manga.get(mangaId))!
        return [title.lastReadChapterNumber, unreadChapterCount(title)]
    }
    const numbersHere = async () =>
        (await db.chapters.toArray())
            .filter(chapter => chapter.url.startsWith(SITE_URL))
            .map(chapter => chapter.sortKey)
            .sort((a, b) => a - b)

    beforeEach(async () => {
        fakeBrowser.reset()
        for (const table of db.tables) await table.clear()
    })

    it("leaves chapter 2.5 new when chapter 2 is read", async () => {
        await library([row(1), row(2), row(2.5)])
        await read(2)
        expect(await position()).toEqual([2, 1])
        expect(await numbersHere()).toEqual([1, 2, 2.5])
    })

    it("leaves chapter 2.5 new when only its number is known", async () => {
        await library([row(1), row(2)])
        await read(2)
        expect(await position()).toEqual([2, 1])
    })

    it("keeps chapter 2 as itself when another site has one too", async () => {
        await library([row(1), row(2.5), elsewhere(2)])
        await read(2)
        expect(await position()).toEqual([2, 1])
        expect(await db.progress.get(row(2.5).id)).toBeUndefined()
    })

    it("keeps every chapter of a list when another site has chapter 2 too", async () => {
        await library([row(1), row(2.5), elsewhere(2)])
        await recordObservedChapters({ mangaId, chapters: [1, 2, 2.5, 3].map(n => row(n)) })
        expect(await numbersHere()).toEqual([1, 2, 2.5, 3])
    })

    it("has nothing new once chapter 2.5 is read", async () => {
        await library([row(1), row(2), row(2.5)])
        await read(2.5)
        expect(await position()).toEqual([2.5, 0])
    })
})

describe("an address misread by an older release", () => {
    const MISREAD: [string, (slug: string) => string][] = [
        ["keyword", slug => `/manga/${slug}/chapter-14-2-years-later`],
        ["keyword folder", slug => `/manga/${slug}/chapter/14-2-years-later`],
        ["one part", slug => `/${slug}-chapter-14-2-years-later/`],
        ["bare number", slug => `/manga/${slug}/14-2-years-later`],
        ["first page", slug => `/manga/${slug}/chapter-14-2-years-later/1`],
        ["viewer", slug => `/manga/${slug}/ep-14-2-years-later/viewer`],
        ["the number twice", slug => `/manga/${slug}/chapter-14-2-years-and-14-days`],
        ["series by its id", () => `/manga/98020/chapter-14-2-years-later`],
        ["volume folder", slug => `/manga/${slug}/2/chapter-14-2-years-later`],
        ["bare number, series of one word", () => `/manga/lantern/14-2-years-later`],
        ["bare number, series at the root", slug => `/${slug}/14-2-years-later`]
    ]
    const SHOWN = ["", "#page-3", "?page=3", "?style=list", "?utm_source=x#top", "?sid=a17", "?quality=720&from=home2"]

    it.each(
        [...SERIES, "14-2-demo"].flatMap(slug =>
            MISREAD.flatMap(([form, path]) => SHOWN.map(shown => [form, slug, shown, path(slug)] as const))
        )
    )("is still recognised: %s, series %s, opened as '%s'", (_form, _slug, shown, path) => {
        expect(misreadFrom(`${SITE_URL}${path}${shown}`, 14.2, 14)).toBe("title")
    })
})

it.each(["?page=14", "?t=14.2", "?ref=chapter-14", "#c14", "#v2c14"])(
    "an address that has the chapter's number behind its path as well is not judged: %s",
    shown => {
        expect(misreadFrom(`${SITE_URL}/manga/demo-title/chapter-14-2-years-later${shown}`, 14.2, 14)).toBeUndefined()
    }
)

describe("chapterPage", () => {
    const base = `${SITE_URL}/manga/demo-title/chapter-2`

    it.each([
        "#page-2",
        "#p2",
        "#2",
        "#/page/2",
        "#top",
        "#/",
        "?page=2",
        "?p=2",
        "?style=list",
        "?utm_source=x1",
        "?sid=a17",
        "?session=1001",
        "?PHPSESSID=9f2b4c",
        "?token=9f1",
        "?t=1766000001",
        "?ts=1766000001",
        "?ref=u1",
        "?from=home2",
        "?_=1766000001",
        "?quality=720",
        "/"
    ])("is the same page with %s", shown => {
        expect(chapterPage(`${base}${shown}`)).toBe(chapterPage(base))
    })

    it.each([
        ["?chapter=2", "?chapter=2.5"],
        ["?id=555&ch=2", "?id=555&ch=3"],
        ["?episode_no=2", "?episode_no=3"],
        ["?id=abcdef", "?id=abcdeg"],
        [`?cid=${uuid(2)}`, `?cid=${uuid(3)}`],
        [`?c=${hexId(2)}`, `?c=${hexId(3)}`],
        ["?n=2&sid=a1", "?n=3&sid=a1"],
        ["#/chapter/2", "#/chapter/2.5"],
        ["#!/read/2", "#!/read/3"],
        [`#/read/${uuid(2)}`, `#/read/${uuid(3)}`],
        ["#chapter-2", "#chapter-3"],
        ["#c2", "#c2.5"],
        ["#v1c2", "#v1c3"]
    ])("tells %s from %s", (one, other) => {
        expect(chapterPage(`${base}${one}`)).not.toBe(chapterPage(`${base}${other}`))
    })

    it("does not depend on the order of the parameters", () => {
        expect(chapterPage(`${base}?id=5&ch=2&page=4`)).toBe(chapterPage(`${base}?ch=2&id=5`))
    })
})
