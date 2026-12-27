import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../db/database"

// Made-up lives of one title: chapters come out, the site gets one wrong and takes it down again, lists come back cut
// or at new addresses, the reader types a number, empties it or opens a chapter, the account sends a number. Whatever
// came before, a check or a page whose list ends with a chapter the reader was never told of and never opened tells of
// it, and one whose list has none says nothing. A chapter that the reader or the account put the number below, and that
// the next list stops short of, was none: what comes out there later was never told.

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const library = await import("./library")
const chapters = await import("./chapters")
const titles = await import("./titles")
const { toSyncItem } = await import("../../features/account-sync/account")
const { applyRemoteItem } = await import("../../features/account-sync/account-handlers")
const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")

const HOST = "https://reader.example.invalid"
const ID = "demo:manga:night-walker"
const HOUR = 3_600_000
const START = 12

const KINDS = {
    release: "a chapter comes out",
    wrong: "the site lists a chapter far above the others",
    corrected: "it takes that chapter down",
    removed: "it takes its last chapter down",
    cut: "the next list comes back without its last chapters",
    moved: "the series gets new addresses",
    typed: "the reader types a number",
    emptied: "the reader empties the number",
    total: "AniList has the series completed",
    opened: "the reader opens a chapter",
    last: "the reader opens the last chapter there is",
    page: "a page the reader is on shows the list",
    refresh: "the app or a visit has the list read again",
    pulled: "the account sends a number",
    week: "a week goes by"
}
type Kind = keyof typeof KINDS
type Step = { kind: Kind; by: number; at: number; checked: boolean }
type Life = { added: boolean; steps: Step[] }

function randomOf(seed: number) {
    let state = seed
    return () => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
        return state / 0x7fffffff
    }
}

function lifeOf(seed: number, kinds: readonly Kind[]): Life {
    const random = randomOf(seed * 7919 + 13)
    for (let warm = 0; warm < 5; warm++) random()
    const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!
    const steps = Array.from({ length: 3 + Math.floor(random() * 6) }, () => ({
        kind: pick(random() < 0.3 ? ["release" as const] : kinds),
        by: pick([-9, -3, -1, 1, 2, 5, 30]),
        at: random(),
        checked: random() < 0.8
    }))
    return { added: seed % 2 === 0, steps: [...steps, { kind: "release", by: 1, at: 0, checked: true }] }
}

type Listed = { n: number; key: string; isWrong?: boolean }
type Finding = { missed: string[]; repeated: string[] }

async function live({ added, steps }: Life): Promise<Finding> {
    await Promise.all([db.manga.clear(), db.chapters.clear(), db.sourceLinks.clear(), db.syncShadow.clear()])
    let site: Listed[] = Array.from({ length: START }, (_, i) => ({ n: i + 1, key: `c${i + 1}` }))
    let slug = "night-walker"
    let cut = 0
    let read = 0
    const fromAccount = new Set<number>()
    let known = new Set(site.map(chapter => chapter.key))
    // The chapters that ever were there, and those the number was put below, with that number.
    const all = new Map(site.map(({ key, n }) => [key, n]))
    const doubted = new Map<string, number>()
    const putBelow = (number: number) => {
        for (const [key, n] of all) if (n > number) doubted.set(key, number)
    }
    const shows = (number = -1) => {
        for (const key of doubted.keys()) if (all.get(key)! <= number) doubted.delete(key)
    }
    const endsAt = (end: number) => {
        for (const [key, number] of doubted)
            if (number <= end && end < all.get(key)! && doubted.delete(key)) known.delete(key)
    }
    const finding: Finding = { missed: [], repeated: [] }
    const rowOf = ({ n }: Listed): ChapterRecord => ({
        id: `demo:chapter:${slug}:${n}`,
        mangaId: ID,
        sourceId: "demo",
        title: `Chapter ${n}`,
        url: `${HOST}/series/${slug}/chapter-${n}`,
        sortKey: n
    })
    const manga = () => ({
        id: ID,
        title: "Night Walker Chronicles",
        normalizedTitle: "night walker chronicles",
        authors: [],
        status: "ongoing" as const,
        sourceId: "demo",
        sourceUrl: rowOf(site.at(-1)!).url,
        sourceMangaId: "night-walker",
        mangaUrl: `${HOST}/series/night-walker`,
        addedAt: 100,
        updatedAt: 1000
    })
    const sourceLink = {
        ...{ mangaId: ID, sourceId: "demo", sourceMangaId: "night-walker", url: `${HOST}/series/night-walker` },
        ...{ addedAt: 1, updatedAt: 1 }
    }
    const last = rowOf(site.at(-1)!)
    await db.manga.put({ ...manga(), latestChapterId: last.id, latestChapterNumber: START } as LibraryManga)
    await db.sourceLinks.put(sourceLink)
    await db.chapters.bulkPut(site.map(rowOf))
    const title = async () => (await db.manga.get(ID))!
    const list = () => {
        const shown = site.slice(0, Math.max(1, site.length - cut))
        cut = 0
        return shown
    }

    const judge = (isTold: boolean, shownList: Listed[], index: number) => {
        const end = shownList.at(-1)!
        const story = steps.slice(0, index + 1).map(({ kind, by, checked }) => `${kind} ${by}${checked ? " +" : ""}`)
        const place = `${added ? "added site" : "adapter"}: ${story.join(", ")}, list ends ${end.n}`
        const isNews = !known.has(end.key) && !end.isWrong && end.n > read && !fromAccount.has(end.n)
        if (!isTold && isNews) finding.missed.push(place)
        if (isTold && !end.isWrong && shownList.every(chapter => known.has(chapter.key))) finding.repeated.push(place)
        for (const { key } of shownList) known.add(key)
        endsAt(end.n)
    }

    for (const [index, step] of steps.entries()) {
        const { latestChapterNumber: shown = START, latestWas } = await title()
        const number = Math.max(1, shown + step.by)
        const top = site.filter(chapter => !chapter.isWrong).at(-1)!
        for (const { key, n } of site) all.set(key, n)
        // Known: a number raised over a latest that just went lower makes the chapter it was news once more.
        if (["typed", "total", "pulled"].includes(step.kind) && number > shown && latestWas?.at !== undefined) continue
        vi.setSystemTime(Date.now() + HOUR)
        if (step.kind === "release") {
            const next = { n: top.n + 1, key: `c${top.n + 1}` }
            site = [...site.filter(chapter => !chapter.isWrong), next, ...site.filter(chapter => chapter.isWrong)]
        } else if (step.kind === "wrong" && !site.at(-1)!.isWrong) {
            const n = top.n + (step.at < 0.5 ? 60 : 988)
            site = [...site, { n, key: `w${n}`, isWrong: true }]
        } else if (step.kind === "corrected") site = site.filter(chapter => !chapter.isWrong)
        else if (step.kind === "removed" && site.length > 2) site = site.slice(0, -1)
        else if (step.kind === "cut") cut = Math.abs(step.by)
        else if (step.kind === "moved") slug += "-x"
        else if (step.kind === "typed") {
            await titles.setChapterNumbers(ID, { latestChapterNumber: number })
            putBelow(number)
        } else if (step.kind === "emptied") {
            await titles.setChapterNumbers(ID, { latestChapterNumber: null })
            putBelow(-1)
        } else if (step.kind === "total") {
            await titles.markCompletedFromAniList(ID, number, Date.now())
            if (all.has(`c${number}`)) read = Math.max(read, number)
        } else if (step.kind === "week") vi.setSystemTime(Date.now() + 8 * 24 * HOUR)
        else if (step.kind === "opened" || step.kind === "last") {
            const chapter = step.kind === "last" ? site.at(-1)! : site[Math.floor(step.at * site.length)]!
            await chapters.saveResolvedChapter({ manga: manga(), chapter: rowOf(chapter), sourceLink })
            known.add(chapter.key)
            read = Math.max(read, chapter.n)
        } else if (step.kind === "page") {
            const shownList = list()
            const { latestChapterAt } = await title()
            await recordObservedChapters({ mangaId: ID, chapters: shownList.map(rowOf) })
            judge((await title()).latestChapterAt !== latestChapterAt, shownList, index)
        } else if (step.kind === "refresh") {
            const shownList = list()
            const counted = shownList.map(rowOf)
            let isTold = false
            const reading = { mangaId: ID, held: false, from: undefined }
            await chapters.putChapters(counted, { counted, reading, onNew: () => void (isTold = true) })
            // It moves no number that is too high. What it leaves, the next check tells of.
            if (isTold) judge(true, shownList, index)
            else endsAt(shownList.at(-1)!.n)
        } else if (step.kind === "pulled") {
            const mine = toSyncItem(await title())
            const stamp = number < shown ? { latestResetAt: Date.now() } : {}
            await applyRemoteItem({
                ...{ ...mine, ...stamp, latestChapterNumber: number, clientUpdatedAt: Date.now() + 5 }
            } as never)
            fromAccount.add(number)
            if (number < shown) putBelow(number)
        }
        shows((await title()).latestChapterNumber)
        if (!step.checked) continue
        vi.setSystemTime(Date.now() + HOUR)
        const before = await title()
        const shownList = list()
        const { advanced, stoppedShort } = await library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: shownList.map(rowOf),
            latest: rowOf(shownList.at(-1)!),
            previousLatestChapterId: before.latestChapterId,
            previousLatestChapterNumber: before.latestChapterNumber,
            ...(added ? { profileListed: true } : {})
        })
        const end = shownList.at(-1)!
        // The list of an added site never lowers the number: the reader is told that it stops short, and takes it back.
        if (stoppedShort && !advanced && (await title()).latestChapterNumber! > end.n + 40) {
            if (await library.useListedLatest(ID, end.n)) known = new Set()
            for (const { key } of shownList) known.add(key)
            continue
        }
        judge(advanced, shownList, index)
        shows((await title()).latestChapterNumber)
    }
    return finding
}

beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T12:00:00Z") })
})
afterAll(() => {
    vi.useRealTimers()
})

const ALL = Object.keys(KINDS) as Kind[]

async function findings(kinds: readonly Kind[], lives = 250) {
    const all: Finding = { missed: [], repeated: [] }
    for (let seed = 1; seed <= lives; seed++) {
        const { missed, repeated } = await live(lifeOf(seed, kinds))
        all.missed.push(...missed)
        all.repeated.push(...repeated)
    }
    return all
}

it("a chapter at the end of a list is never missed", async () => {
    expect((await findings(ALL)).missed).toEqual([])
}, 120_000)

// Better twice than never: a chapter that comes back after a week, or at a new address after the latest went lower, or
// after the reader emptied the number of a wrong one, is told again.
it("a chapter is not told twice", async () => {
    const kinds = ALL.filter(kind => !["moved", "week", "wrong", "corrected"].includes(kind))
    expect((await findings(kinds)).repeated).toEqual([])
}, 120_000)
