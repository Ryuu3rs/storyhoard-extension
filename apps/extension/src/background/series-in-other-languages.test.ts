import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { chapterOf, folderWeb, HARBOR, LANTERN, SITES, titlesOn } from "../test-support/folder-sites"
import { addressesOf, read, readTo, seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// A site with the language behind the name of a series, added from a chapter in one of them.

const ENTRY = () => import("../../entrypoints/background")
const HOST = "tongues.example"
type Form = {
    area: string
    page: (name: string, language: string) => string
    chapter?: (n: number) => string
    // What stands behind the name of a series in the one of its title: a volume is a title of its own.
    behind?: string
    // What stands between that name and the language.
    before?: string
}
const FORMS: Record<string, Form> = {
    "one page for all languages": { area: "/read", page: name => `/read/${name}` },
    "a page for each language": { area: "/read", page: (name, language) => `/read/${name}/${language}` },
    "series at the root": { area: "", page: (name, language) => `/${name}/${language}` },
    "a volume behind the language": {
        area: "/read",
        page: name => `/read/${name}`,
        chapter: n => `volume-1/${n}`,
        behind: "-volume-1"
    },
    "a volume in front of the language": { area: "/read", page: name => `/read/${name}`, before: "volume-1/" },
    "a volume in front of the language, bare numbers": {
        area: "/read",
        page: name => `/read/${name}`,
        chapter: n => `${n}`,
        before: "vol-1/"
    },
    "bare numbers": { area: "/read", page: name => `/read/${name}`, chapter: n => `${n}` }
}

let out: { en: number; fr: number }
beforeEach(() => {
    vi.restoreAllMocks()
    out = { en: 12, fr: 4 }
})

const TITLES = { "lantern-keeper": "Lantern Keeper", "iron-harbor": "Iron Harbor", "quiet-orchard": "Quiet Orchard" }
type Name = keyof typeof TITLES
const LANGUAGES = ["en", "fr"] as const

describe.each(Object.entries(FORMS))(
    "a site with %s",
    (_, { area, page, chapter = n => `chapter-${n}`, behind = "", before = "" }) => {
        const [LANTERN_ID, HARBOR_ID, ORCHARD_ID] = Object.keys(TITLES).map(name => name + behind) as [
            string,
            string,
            string
        ]
        const seriesOf = (name: Name, language: (typeof LANGUAGES)[number]): WebSeries => {
            const inIt = (folder: string) => (n: number) => `${area}/${name}/${before}${folder}/${chapter(n)}`
            const isShared = page(name, "en") === page(name, "fr")
            const listed = LANGUAGES.filter(folder => isShared || folder === language)
            return {
                title: TITLES[name],
                page: page(name, language),
                chapter: inIt(language),
                out: upTo(out[language]),
                lists: listed.flatMap(folder =>
                    upTo(out[folder]).map(n => ({ href: inIt(folder)(n), text: `Chapter ${n}` }))
                )
            }
        }
        const nameOf = (name: Name) => TITLES[name] + (behind ? " Volume 1" : "")
        const names = Object.keys(TITLES) as Name[]
        const web = {
            page: seriesWeb(HOST, () => names.flatMap(name => LANGUAGES.map(language => seriesOf(name, language))))
        }
        const open = (worker: WholeWorker, name: Name, language: "en" | "fr", ...numbers: number[]) =>
            read(worker, HOST, seriesOf(name, language), ...numbers)
        const start = (device?: SavedDevice) => startWorker(ENTRY, web, device)
        const add = async (worker: WholeWorker, name: Name, language: "en" | "fr", n: number) => {
            await open(worker, name, language, n)
            expect(await worker.add(`https://${HOST}${seriesOf(name, language).chapter(n)}`)).toMatchObject({
                ok: true
            })
        }

        it("goes on with the series read in another language before, and records new ones", async () => {
            const worker = await start()
            await open(worker, "iron-harbor", "fr", 3)
            await add(worker, "lantern-keeper", "en", 2)
            await open(worker, "iron-harbor", "fr", 4)
            await open(worker, "quiet-orchard", "fr", 1)
            expect(readTo(await worker.save())).toEqual({ [HARBOR_ID]: 4, [LANTERN_ID]: 2, [ORCHARD_ID]: 1 })

            const { status } = await worker.check()
            expect(status).toMatchObject({ failed: 0, emptyLists: {} })
            out.fr = 6
            const { announced } = await worker.check()
            expect(announced).toEqual(expect.arrayContaining([nameOf("iron-harbor"), nameOf("quiet-orchard")]))
            expect(announced).not.toContain(nameOf("lantern-keeper"))

            const device = await worker.save()
            const french = seriesOf("iron-harbor", "fr")
            expect(addressesOf(device, HARBOR_ID)).toEqual(
                upTo(6)
                    .map(n => `${french.chapter(n)}=${n}`)
                    .sort()
            )
            const [harbor] = rowsOf<Record<string, unknown>>(device, "manga").filter(
                ({ title }) => title === nameOf("iron-harbor")
            )
            const address = behind ? "/read/iron-harbor/fr/volume-1" : french.page
            expect(harbor!["mangaUrl"]).toBe(`https://${HOST}${address}`)
        })

        it("follows a series in the language it was last read in, as one title", async () => {
            const worker = await start()
            await add(worker, "lantern-keeper", "en", 2)
            await open(worker, "lantern-keeper", "fr", 3)
            await worker.check()
            const french = await worker.save()
            expect(readTo(french)).toEqual({ [LANTERN_ID]: 3 })
            expect(addressesOf(french, LANTERN_ID)).toContain(`${seriesOf("lantern-keeper", "fr").chapter(4)}=4`)

            await open(worker, "lantern-keeper", "en", 5)
            await worker.check()
            const english = await worker.save()
            expect(readTo(english)).toEqual({ [LANTERN_ID]: 5 })
            expect(addressesOf(english, LANTERN_ID)).toContain(`${seriesOf("lantern-keeper", "en").chapter(12)}=12`)
        })
    }
)

it("a list that names the chapters in several languages adds those of the page alone", async () => {
    const at = (language: string, n: number) => `https://${HOST}/read/lantern-keeper/${language}/chapter-${n}`
    const page = (url: string) => {
        const [, , , , chapter] = new URL(url).pathname.split("/")
        if (!chapter) return { title: "Lantern Keeper", links: [{ href: at("en", 2), text: "Chapter 2" }] }
        return { title: `Lantern Keeper ${chapter.replace("chapter-", "Chapter ")}`, links: [], reader: true }
    }
    const worker = await startWorker(ENTRY, { page })
    await worker.visit(at("en", 2))
    expect(await worker.add(at("en", 2))).toMatchObject({ ok: true })
    const report = async (url: string) => {
        const items = LANGUAGES.flatMap(language => [1, 2, 3].map(n => ({ url: at(language, n), text: `${n}` })))
        await worker.ask({ type: "work:record-chapter-list", url, items }, { tab: { id: 7, url }, url })
        const rows = rowsOf<{ url: string }>(await worker.save(), "chapters")
        return [...new Set(rows.map(row => row.url.split("/")[5]))]
    }
    expect(await report(at("en", 2))).toEqual(["en"])
    await worker.visit(at("fr", 3))
    expect((await report(at("fr", 3))).sort()).toEqual(["fr"])
})

it("a series in a genre of its own is one title in each of its languages", async () => {
    const at = (genre: string, name: string, language: string): WebSeries => ({
        title: name,
        page: `/comics/${genre}/${name}/${language}`,
        chapter: n => `/comics/${genre}/${name}/${language}/chapter-${n}`,
        out: upTo(9)
    })
    const drama = LANGUAGES.map(language => at("drama", "iron-harbor", language))
    const action = at("action", "lantern-keeper", "en")
    const worker = await startWorker(ENTRY, { page: seriesWeb(HOST, () => [action, ...drama]) })
    await read(worker, HOST, action, 2)
    expect(await worker.add(`https://${HOST}${action.chapter(2)}`)).toMatchObject({ ok: true })
    await read(worker, HOST, drama[1]!, 3)
    await read(worker, HOST, drama[0]!, 4)
    await read(worker, HOST, drama[1]!, 5)
    const { status } = await worker.check()
    expect(status).toMatchObject({ failed: 0, emptyLists: {} })
    const device = await worker.save()
    expect(readTo(device)).toEqual({ "iron-harbor": 5, "lantern-keeper": 2 })
    expect(addressesOf(device, "iron-harbor")).toContain(`${drama[1]!.chapter(9)}=9`)
})

// 0.35.3 took the language of the first series for the name of all of them.
it("a site 0.35.3 added goes on with series in another language too", async () => {
    const released = JSON.parse(
        readFileSync(new URL("../../fixtures/released-0.35.3/folders.json", import.meta.url), "utf8")
    ) as SavedDevice
    const site = SITES.find(({ shape, use }) => shape === "language" && use === "added")!
    const english = folderWeb(() => 5)
    const page = (url: string) => {
        const shown = english(url.replace("/fr", "/en"))
        if (!shown || !url.includes("/fr")) return shown
        return { ...shown, links: shown.links.map(link => ({ ...link, href: link.href.replace("/en", "/fr") })) }
    }
    const worker = await startWorker(ENTRY, { page }, released)
    for (const n of [3, 4]) await worker.visit(chapterOf(site, HARBOR, n).replace("/en/", "/fr/"))
    await worker.visit(chapterOf(site, LANTERN, 4))
    const { status } = await worker.check()
    expect(status).toMatchObject({ failed: 0, emptyLists: {} })
    expect(titlesOn(await worker.save(), site)).toMatchObject([
        { id: `${site.host}:manga:en`, read: 4, latest: 5 },
        { id: `${site.host}:manga:iron-harbor`, read: 4, latest: 5 }
    ])
})
