import { beforeEach, describe, expect, it, vi } from "vitest"
import { addressesOf, read, readTo, seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Sites that write the name of the series in front of the chapter word and not in a folder of its own.

const ENTRY = () => import("../../entrypoints/background")
const HOST = "flat.example"
const WORDS = ["the-calm", "a-raw-deal", "2-years-later", "en-route", "the-end-of-it", "seven", "it-begins", "home"]
const titled = (n: number) => `${n}-${WORDS[n % WORDS.length]}`
type Form = { folder: string; ending: (n: number) => string }
const FORMS: Record<string, Form> = {
    "with a title behind the number": { folder: "", ending: titled },
    "with a title and a page file": { folder: "", ending: n => `${titled(n)}.html` },
    "with a title on some of them": { folder: "", ending: n => (n % 3 === 0 ? `${n}` : titled(n)) },
    "in one folder, with a title": { folder: "/manga", ending: titled },
    "behind a language in a folder of the site": { folder: "/webcomics/en", ending: n => `${n}` },
    "behind such a language, with a title": { folder: "/webcomics/en", ending: titled }
}

beforeEach(() => {
    vi.restoreAllMocks()
})

const seriesIn = ({ folder, ending }: Form, title: string, last: number): WebSeries => {
    const page = `${folder}/${title.toLowerCase().replace(" ", "-")}`
    return { title, page, chapter: n => `${page}-chapter-${ending(n)}`, out: upTo(last) }
}

describe.each(Object.entries(FORMS))("chapters %s", (_, form) => {
    let last = 8
    beforeEach(() => void (last = 8))
    const [LANTERN, HARBOR] = ["Lantern Keeper", "Iron Harbor"].map(title => () => seriesIn(form, title, last)) as [
        () => WebSeries,
        () => WebSeries
    ]
    const web = { page: seriesWeb(HOST, () => [LANTERN(), HARBOR()]) }
    const add = async (worker: WholeWorker, n: number) => {
        await read(worker, HOST, LANTERN(), n)
        expect(await worker.add(`https://${HOST}${LANTERN().chapter(n)}`)).toMatchObject({ ok: true })
    }

    it("are read on under their own series before and after the site is added", async () => {
        const worker = await startWorker(ENTRY, web)
        await read(worker, HOST, HARBOR(), 1, 2)
        await add(worker, 1)
        await read(worker, HOST, LANTERN(), 2, 3)
        await read(worker, HOST, HARBOR(), 4)
        expect(readTo(await worker.save())).toEqual({ "iron-harbor": 4, "lantern-keeper": 3 })
    }, 90_000)

    it("are all in the list of an added site, and a new one is told", async () => {
        const worker = await startWorker(ENTRY, web)
        await add(worker, 1)
        await read(worker, HOST, HARBOR(), 5)
        await worker.check()
        last = 10
        const { status, announced } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(announced.sort()).toEqual(["Iron Harbor", "Lantern Keeper"])
        const device = await worker.save()
        for (const series of [LANTERN(), HARBOR()])
            expect(addressesOf(device, series.page.split("/").at(-1)!)).toEqual(
                upTo(10)
                    .map(n => `${series.chapter(n)}=${n}`)
                    .sort()
            )
    })
})

// 0.35.3 took the language for the series of all of them.
it("a title 0.35.3 named after the language goes on with the series read in it, and others get their own", async () => {
    const [lantern, harbor] = ["Lantern Keeper", "Iron Harbor"].map(title =>
        seriesIn(FORMS["behind a language in a folder of the site"]!, title, 8)
    ) as [WebSeries, WebSeries]
    const web = { page: seriesWeb(HOST, () => [lantern, harbor]) }
    const first = await startWorker(ENTRY, web)
    await read(first, HOST, lantern, 2, 3)
    const older = JSON.parse(
        JSON.stringify(await first.save())
            .replaceAll("manga:lantern-keeper", "manga:en")
            .replaceAll('"sourceMangaId":"lantern-keeper"', '"sourceMangaId":"en"')
            .replaceAll(`https://${HOST}/webcomics/en/lantern-keeper"`, `https://${HOST}/webcomics/en"`)
    ) as SavedDevice
    const worker = await startWorker(ENTRY, web, older)
    await read(worker, HOST, lantern, 4)
    await read(worker, HOST, harbor, 6)
    await read(worker, HOST, lantern, 5)
    expect(readTo(await worker.save())).toEqual({ en: 5, "iron-harbor": 6 })
})
