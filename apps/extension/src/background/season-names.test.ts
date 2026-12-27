import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { addFrom } from "../test-support/folder-sites"
import { seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A site with a page for each season or part of a series, all of which say only the name of the series.

const ENTRY = () => import("../../entrypoints/background")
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
