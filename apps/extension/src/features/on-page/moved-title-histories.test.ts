import "fake-indexeddb/auto"
import { expect, it, vi } from "vitest"
import { folderShape, movedSites, NOVEL, type SiteShape } from "../../test-support/moved-sites"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
for (const level of ["info", "warn", "debug"] as const) vi.spyOn(console, level).mockImplementation(() => {})
const sites = await movedSites()
const { addSite, capture, changeSource, chapterOf, db, linkTo, pageOf, reset, titles, visitUnknown } = sites
const { mergeMangaRecords } = await import("../../core/repositories/library")

const HOSTS = ["one.example", "two.example", "three.example"]
type Place = readonly [host: string, series: string]

function seeded(seed: number) {
    const random = () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return { random, pick: <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]! }
}

const SHAPES: Record<string, SiteShape> = {
    manga: folderShape("/manga"),
    novel: NOVEL,
    "a language": folderShape("/en"),
    "a language and a section": folderShape("/en/novel"),
    "a genre": folderShape("/comics/action"),
    "the root": folderShape(""),
    "a language behind the series": folderShape("/read", "/en"),
    "a number": folderShape("/title/12"),
    episodes: folderShape("/series", "", "episode-"),
    "short chapters": folderShape("/novels", "", "ch-"),
    "chapters at the root": {
        page: series => `/manga/${series}`,
        chapter: (series, number) => `/${series}-chapter-${number}/`,
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/([^/]+)-chapter-([0-9]+)/?$" },
        template: "/manga/{slug}"
    }
}
const SLUGS = ["quiet-garden", "quiet-garden-1a2b3c4d", "qg", "the-quiet-garden", "4821", "quiet_garden"]
const OTHER = "iron-harbor"

// The reader changes the source of one title, links it, merges it with a copy and reads on at every site it was at, while
// sites change the hash behind its name. One of them is also read at an address that is never added.
async function readsOnEverywhere(seed: number, shape: SiteShape): Promise<string | undefined> {
    const { random, pick } = seeded(seed)
    await reset()
    for (const host of HOSTS) addSite(host, shape)
    const slugs = new Map(HOSTS.map(host => [host, pick(SLUGS)]))
    slugs.set("read.two.example", slugs.get("two.example")!)
    const at = (host: string): Place => [host, slugs.get(host)!]
    const log: string[] = []
    let read = 5
    let now = at(pick([...HOSTS, "read.two.example"]))
    const places = [now]
    const visit = async ([host, series]: Place, number: number) => {
        log.push(`read ${host} ${series} ${number}`)
        await (HOSTS.includes(host) ? capture : visitUnknown)(chapterOf(host, series, number, shape))
    }
    const mine = async () => (await titles()).filter(title => title.sourceMangaId !== OTHER)
    await visit(now, read)
    if ((await mine()).length === 0) return undefined
    await visit(["one.example", OTHER], 70)
    for (let step = 0; step < 9; step++) {
        const what = random()
        const next = at(pick(HOSTS.filter(host => host !== now[0])))
        const { id } = (await mine())[0]!
        if (what < 0.35) {
            log.push(`change source to ${next}`)
            await changeSource(id, ...next, shape)
            places.push((now = next))
            await visit(now, ++read)
        } else if (what < 0.45 && HOSTS.includes(now[0]) && /-[0-9a-f]{8}$/.test(slugs.get(now[0])!)) {
            slugs.set(now[0], `quiet-garden-${(0x1a2b3c00 + Math.floor(random() * 255)).toString(16)}`)
            places.push((now = at(now[0])))
            await visit(now, ++read)
        } else if (what < 0.55) {
            log.push(`link to ${next}`)
            await linkTo(id, ...next, shape)
            places.push((now = next))
        } else if (what < 0.62 && places.length < 6) {
            const host = `four${step}.example`
            slugs.set(host, pick(SLUGS))
            await visit(at(host), 2)
            const copy = (await mine()).find(title => title.id !== id)
            if (!copy) continue
            log.push(`merge with ${at(host)}`)
            places.push(at(host))
            await mergeMangaRecords(id, [copy.id])
        } else {
            const place = pick(places)
            await visit(place, ++read)
            // Another hash on the site it is on is the site's own new address.
            const plain = (series: string) => series.replace(/-[0-9a-f]{8}$/, "")
            if (place[0] === now[0] && plain(place[1]) === plain(now[1])) now = place
        }
        const [title, second] = await mine()
        const wrong = [
            second && "a second title",
            log.at(-1)!.startsWith("read") && title?.lastReadChapterNumber !== read && "reading lost",
            title?.sourceId.replace("detected:", "") !== now[0] && "another site",
            title?.sourceMangaId !== now[1] &&
                !log.slice(0, -1).some(line => line.includes(now[1])) &&
                "another address",
            (await db.manga.get(`one.example:manga:${OTHER}`))?.lastReadChapterNumber !== 70 && "the other title read"
        ].filter(Boolean)
        if (wrong.length > 0) return [...wrong, ...log, JSON.stringify(title)].join("\n")
    }
    return undefined
}

it.each(Object.keys(SHAPES))("one title in every history on sites with series under: %s", async name => {
    const first = 13 + 1_000_003 * Object.keys(SHAPES).indexOf(name)
    for (let run = 0; run < 4; run++) expect(await readsOnEverywhere(first + run * 7919, SHAPES[name]!)).toBeUndefined()
})

// The reader also picks another series by mistake and puts that right, with nothing or one chapter read there, and reads
// the series picked by mistake later.
async function picksWrongSeries(seed: number): Promise<string | undefined> {
    const { random, pick } = seeded(seed)
    await reset()
    for (const host of HOSTS) addSite(host)
    const log: string[] = []
    const visit = async ([host, series]: Place, number: number) => {
        log.push(`read ${host} ${series} ${number}`)
        await capture(chapterOf(host, series, number))
    }
    let read = 5
    let id = "one.example:manga:garden"
    let now: Place = ["one.example", "garden"]
    await visit(now, read)
    let places = [now]
    const picked: Place[] = []
    const others = new Map<string, number>()
    const move = async (place: Place) => {
        log.push(`change source to ${place}`)
        const { sourceId, sourceMangaId } = (await db.manga.get(id))!
        // Two picks on one site: the first was a mistake, also when it was read.
        const isMistake = sourceId === place[0] && id !== `${sourceId}:manga:${sourceMangaId}`
        if (isMistake) places = places.filter(([host, series]) => host !== sourceId || series !== sourceMangaId)
        await changeSource(id, ...place)
    }
    for (let step = 0; step < 10; step++) {
        const what = random()
        if (what < 0.2) {
            await move((now = [pick(HOSTS), `garden-n${step}`]))
            if (random() < 0.6) {
                places.push(now)
                await visit(now, ++read)
            }
        } else if (what < 0.45) {
            const mistake: Place = [pick(HOSTS), `harbor-w${step}`]
            await move(mistake)
            const isOpened = random() < 0.3
            if (isOpened) await visit(mistake, ++read)
            if (random() < 0.3) await visit(pick(places), ++read)
            await move((now = [isOpened ? mistake[0] : pick(HOSTS), `garden-r${step}`]))
            picked.push(mistake)
        } else if (what < 0.55) {
            now = [pick(HOSTS), `garden-l${step}`]
            log.push(`link to ${now}`)
            id = await linkTo(id, ...now)
            places.push(now)
        } else if (what < 0.75 && picked.length > 0) {
            const place = pick(picked)
            const other = place.join(":manga:")
            others.set(other, (others.get(other) ?? 100) + 1)
            await visit(place, others.get(other)!)
        } else await visit(pick(places), ++read)

        const rows = new Map((await titles()).map(title => [title.id, title]))
        const title = rows.get(id)
        const isLast = log.at(-1)!.startsWith("read") && !log.at(-1)!.includes("harbor")
        const wrong = [
            !title && "title gone",
            [...rows.keys()].some(other => other !== id && !others.has(other)) && "a second title",
            (title?.lastReadChapterNumber ?? 0) > read && "another series counted",
            title?.mangaUrl !== pageOf(...now) && "moved by a visit",
            [...others].some(([other, number]) => rows.get(other)?.lastReadChapterNumber !== number) && "other not read"
        ].filter(Boolean)
        if (isLast && title?.lastReadChapterNumber !== read) wrong.push("reading lost")
        if (wrong.length > 0) return [...wrong, ...log, JSON.stringify(title)].join("\n")
    }
    return undefined
}

it.each([0, 1, 2, 3, 4, 5])("a series picked by mistake never counts in the title, in any history (%i)", async part => {
    for (let run = part * 10; run < part * 10 + 10; run++)
        expect(await picksWrongSeries(run * 7919 + 13)).toBeUndefined()
})
