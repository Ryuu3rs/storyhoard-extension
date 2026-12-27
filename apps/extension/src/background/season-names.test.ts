import { beforeAll, describe, expect, it } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { addFrom } from "../test-support/folder-sites"
import { seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A site with a page for each season or part of a series, all of which say only the name of the series.

const ENTRY = () => import("../../entrypoints/background")
// Loading the background is no part of a test's time.
beforeAll(() => startWorker(ENTRY, { page: () => undefined }), 600_000)
const HOST = "seasons.example"

const pieceAt = (folder: string): WebSeries => ({
    title: "Lantern Keeper",
    page: `/manga/lantern-keeper/${folder}`,
    chapter: n => `/manga/lantern-keeper/${folder}/chapter-${n}`,
    out: upTo(5)
})
const chapterOf = (piece: WebSeries) => `https://${HOST}${piece.chapter(1)}`
const namesIn = (device: SavedDevice) =>
    rowsOf<LibraryManga>(device, "manga")
        .map(({ title }) => title)
        .sort()

const WAYS = {
    "are read": (worker: WholeWorker, url: string) => worker.visit(url),
    "are given by their address": (worker: WholeWorker, url: string) => worker.ask({ type: "chapter:track", url })
}

describe.each(["season", "part"])("each %s of a series on an added site", kind => {
    const pieces = [1, 2, 3].map(n => pieceAt(`${kind}-${n}`))
    const names = [1, 2, 3].map(n => `Lantern Keeper ${kind === "season" ? "Season" : "Part"} ${n}`)

    it.each(Object.entries(WAYS))(
        "has its number in its name when they %s",
        async (_, open) => {
            const account = new FakeAccount()
            const web: Web = {
                page: seriesWeb(HOST, () => pieces),
                api: (url, init) => accountAnswer(account, url, init)
            }
            const link = async (worker: WholeWorker) => {
                await worker.ask({ type: "account:link", token: "made-up-token" })
                await worker.ask({ type: "account:sync" })
            }
            const first = await startWorker(ENTRY, web)
            await addFrom(first, chapterOf(pieces[0]!))
            for (const piece of pieces.slice(1)) await open(first, chapterOf(piece))
            expect(namesIn(await first.save())).toEqual(names)
            await link(first)

            // Another device, which names them itself, in another order, before it knows them from the account.
            const second = await startWorker(ENTRY, web)
            await addFrom(second, chapterOf(pieces[2]!))
            for (const piece of [pieces[1]!, pieces[0]!]) await second.visit(chapterOf(piece))
            await link(second)
            await first.ask({ type: "account:sync" })
            expect(namesIn(await second.save())).toEqual(names)
            expect(namesIn(await first.save())).toEqual(names)
        },
        120_000
    )
})

// The page writes the name in its own way, or has a number of its own that a season can have too.
describe.each([
    ["The Lantern Keeper", "lantern-keeper", [1, 2, 3]],
    ["7 Seeds", "7-seeds", [1, 2, 7]],
    ["Lantern Keeper 2", "lantern-keeper-2", [1, 2, 3]]
] as const)("the seasons of %s", (title, folder, numbers) => {
    const seasons = numbers.map((n): WebSeries => {
        const page = `/manga/${folder}/season-${n}`
        return { title, page, chapter: at => `${page}/chapter-${at}`, out: upTo(5) }
    })
    const names = numbers.map(n => `${title} Season ${n}`)
    const start = () => {
        const account = new FakeAccount()
        return {
            page: seriesWeb(HOST, () => seasons),
            api: (url: URL, init?: RequestInit) => accountAnswer(account, url, init)
        }
    }
    const link = async (worker: WholeWorker) => {
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await worker.ask({ type: "account:sync" })
    }
    const idsIn = (device: SavedDevice) =>
        rowsOf<LibraryManga>(device, "manga")
            .map(({ id }) => id.split(":manga:")[1])
            .sort()

    it("have one name each on a device that added the site and on one that only reads there", async () => {
        const web = start()
        const first = await startWorker(ENTRY, web)
        for (const season of seasons) await first.visit(chapterOf(season))
        expect(namesIn(await first.save())).toEqual(names)
        await link(first)
        const second = await startWorker(ENTRY, web)
        await addFrom(second, chapterOf(seasons[1]!))
        for (const season of seasons) await second.visit(chapterOf(season))
        expect(namesIn(await second.save())).toEqual(names)
        await link(second)
        await first.ask({ type: "account:sync" })
        for (const device of [first, second]) {
            await device.visit(chapterOf(seasons[2]!))
            await device.ask({ type: "account:sync" })
            const saved = await device.save()
            expect(namesIn(saved)).toEqual(names)
            expect(idsIn(saved)).toEqual(numbers.map(n => `${folder}-season-${n}`))
        }
    }, 120_000)

    it("get their name under the short id and name an earlier release gave them", async () => {
        const web = start()
        const before = await startWorker(ENTRY, web)
        await addFrom(before, chapterOf(seasons[1]!))
        const older = await before.save()
        const [row] = rowsOf<LibraryManga>(older, "manga")
        const short = JSON.parse(
            JSON.stringify(older)
                .replaceAll(`"${folder}-season-2"`, '"season-2"')
                .replaceAll(new RegExp(`(:(?:manga|chapter):)${folder}-season-2`, "g"), "$1season-2")
                .replaceAll(`"title":"${row!.title}"`, '"title":"Season 2"')
                .replaceAll(`"normalizedTitle":"${row!.normalizedTitle}"`, '"normalizedTitle":"season 2"')
        ) as SavedDevice
        expect([namesIn(short), idsIn(short)]).toEqual([["Season 2"], ["season-2"]])

        const first = await startWorker(ENTRY, web, short)
        for (const season of seasons) await first.visit(chapterOf(season))
        await link(first)
        const second = await startWorker(ENTRY, web)
        await addFrom(second, chapterOf(seasons[0]!))
        for (const season of seasons) await second.visit(chapterOf(season))
        await link(second)
        await first.ask({ type: "account:sync" })
        const ids = [`${folder}-season-${numbers[0]}`, `${folder}-season-${numbers[2]}`, "season-2"].sort()
        for (const device of [first, second]) {
            const saved = await device.save()
            expect(namesIn(saved)).toEqual(names)
            expect(idsIn(saved)).toEqual(ids)
        }
    }, 120_000)
})

// The page writes the words of its site around the name of the series, or the name has such a word of its own. Either way
// the name of the series alone is what the address has to show.
describe.each([
    ["Read Lantern Keeper Manga Online for Free", "lantern-keeper", "Lantern Keeper"],
    ["[Manga] Sword World Online", "sword-world-online", "Sword World Online"],
    ["Lantern Keeper", "lantern-keeper", "Lantern Keeper"]
])("the pieces of a series whose pages say %s", (title, folder, name) => {
    const KINDS = [
        ["season-2", "Season 2", "/chapter-"],
        ["part-2", "Part 2", "/chapter-"],
        ["volume-2", "Volume 2", "/"]
    ] as const
    const FIRST = {
        "a chapter that is read": (worker: WholeWorker, piece: WebSeries) => worker.visit(chapterOf(piece)),
        "the address of a chapter": (worker: WholeWorker, piece: WebSeries) =>
            worker.ask({ type: "chapter:track", url: chapterOf(piece) }),
        "the address of its page": (worker: WholeWorker, piece: WebSeries) =>
            worker.ask({ type: "library:add-series", url: `https://${HOST}${piece.page}` })
    }
    const pieceIn = (series: string, title: string, piece: string, chapter: string): WebSeries => {
        const page = `/manga/${series}/${piece}`
        return { title, page, also: [`/manga/${series}`], chapter: n => `${page}${chapter}${n}`, out: upTo(5) }
    }

    it.each(KINDS.flatMap(kind => Object.keys(FIRST).map(first => [...kind, first as keyof typeof FIRST] as const)))(
        "%s is called %s (chapters behind %s) when it is added by %s",
        async (piece, called, chapter, first) => {
            const own = pieceIn(folder, title, piece, chapter)
            const other = pieceIn("iron-harbor", "Iron Harbor", piece, chapter)
            const worker = await startWorker(ENTRY, { page: seriesWeb(HOST, () => [own, other]) })
            await addFrom(worker, chapterOf(other))
            await FIRST[first](worker, own)
            const names = [`Iron Harbor ${called}`, `${name} ${called}`].sort()
            expect(namesIn(await worker.save())).toEqual(names)
            await worker.visit(chapterOf(own))
            expect(namesIn(await worker.save())).toEqual(names)
        },
        120_000
    )

    it.each(KINDS)(
        "%s is called %s on a site that is only read",
        async (piece, called, chapter) => {
            const own = pieceIn(folder, title, piece, chapter)
            const worker = await startWorker(ENTRY, { page: seriesWeb(HOST, () => [own]) })
            await worker.visit(chapterOf(own))
            expect(namesIn(await worker.save())).toEqual([`${name} ${called}`])
        },
        120_000
    )
})
