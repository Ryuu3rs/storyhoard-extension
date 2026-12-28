import { isVisitRow } from "../../core/chapter-urls"
import { onTraceEnd, tracedTitle } from "../../core/check-trace"
import { db, type LibraryManga } from "../../core/db/database"
import { nowDoing } from "../../core/doing"
import { diag } from "../../core/log"
import { changedFields, watchRowWrites, type RowWrite } from "../../core/repositories/row-changes"
import type { RuntimeRequest } from "../../runtime"

// The lines the event log gets for changes of the library that explain a wrong number later: one per event, and a count
// where many come at once. An ordinary new chapter has its line from the check, so it gets none here.

const JUMP = 10
const ORDINARY_CHAPTERS = 3
// Lines of one kind in a row before the rest is only counted, and how long it is counted before the count is written.
const IN_A_ROW = 5
const COUNT_MS = 3_000
// One action writes the chapters of a title in several steps. They are told as one.
const TOGETHER_MS = 500

const ASKED_BY: Partial<Record<RuntimeRequest["type"], string>> = {
    "library:numbers": "typed",
    "updates:use-listed-number": "chosen from the list",
    "data:import": "import",
    "data:backup:restore": "restore",
    "import:reader": "import",
    "account:link": "account sync",
    "account:sync": "account sync",
    "sync:pull": "gist",
    "anilist:sync": "AniList sync",
    "anilist:import": "AniList import",
    "library:merge": "merged by the reader",
    "library:remove": "removed by the reader",
    "library:clear": "library emptied",
    "library:cleanup:apply": "clean-up",
    "library:relink": "new link",
    "library:link-url": "new link",
    "library:switch": "source changed",
    "title:source-change": "source changed",
    "title:source-undo": "source changed",
    "title:source-link": "source changed",
    "library:add": "added by the reader",
    "library:quick-add": "added by the reader",
    "source:add-from-tab": "added by the reader",
    "source:add-found": "added by the reader",
    "source:turn-on": "site turned on",
    "chapter:track": "visit",
    "library:add-series": "pasted series page",
    "work:track-detected": "visit",
    "work:record-chapter-list": "visit",
    "page:capture": "visit",
    "reader:progress": "reading"
}

export const askedBy = (type: RuntimeRequest["type"]): string | undefined => ASKED_BY[type]

// `latest`: the id of the chapter that is the title's latest now. A visit is stored a while after the page opened.
function writtenBy(mangaId: string, latest = ""): string {
    if (tracedTitle() === mangaId) return "check"
    const others = nowDoing().filter(what => what !== "update check")
    if (others.length > 0) return others.join(" or ")
    if (isVisitRow(latest)) return "visit"
    return nowDoing().length > 0 ? "check" : "unknown"
}

type Run = { kind: string; by: string; at: number; lines: number; more: number; timer?: ReturnType<typeof setTimeout> }
const counted = new Map<string, Run>()

function tellCount(key: string): void {
    const { more = 0, kind, by } = counted.get(key) ?? {}
    counted.delete(key)
    if (more > 0) diag.info("library", `and ${more} more: ${kind}`, { by })
}

// A timer only runs while there is a line to write at its end. What a check does is counted until its run ends.
function write(kind: string, by: string, message: string, detail: Record<string, unknown>): void {
    const key = `${kind} (${by})`
    const at = Date.now()
    const last = counted.get(key)
    const isOn = last && (by === "check" || at - last.at < COUNT_MS)
    const run: Run = isOn ? last : { kind, by, at, lines: 0, more: 0 }
    counted.set(key, run)
    run.at = at
    if (++run.lines <= IN_A_ROW) return diag.info("library", message, { ...detail, by })
    run.more += 1
    if (by === "check") return
    clearTimeout(run.timer)
    run.timer = setTimeout(() => tellCount(key), COUNT_MS)
}

const rowsOf = (writes: readonly RowWrite[], table: string) => writes.find(({ name }) => name === table)

function tellTitles({ before, after, whole }: RowWrite): Set<string> {
    const at = (rows: ReadonlyMap<string, object | undefined>, id: string) => rows.get(id) as LibraryManga | undefined
    const ids = [...new Set([...before.keys(), ...after.keys()])]
    const gone = ids.filter(id => at(before, id) && !at(after, id))
    const come = ids.filter(id => !at(before, id) && at(after, id))
    const isChanged = (id: string) => changedFields(before.get(id), after.get(id)).length > 0
    const stays = whole ? undefined : ids.find(id => at(before, id) && at(after, id) && isChanged(id))
    if (gone.length === 1 && come.length === 1) {
        const [from, to] = [at(before, gone[0]!)!, at(after, come[0]!)!]
        write("title moved to another address", writtenBy(to.id), `title moved to another address: ${to.title}`, {
            mangaId: to.id,
            was: from.latestChapterNumber,
            now: to.latestChapterNumber
        })
        return new Set([...gone, ...come])
    }
    for (const id of gone) {
        const { title } = at(before, id)!
        const into = stays === undefined ? undefined : at(after, stays)
        const message = into ? `title merged: ${title}, into: ${into.title}` : `title removed: ${title}`
        write(into ? "title merged" : "title removed", writtenBy(id), message, { mangaId: into?.id ?? id })
    }
    for (const id of come) {
        const { title, latestChapterNumber: latest, latestChapterId } = at(after, id)!
        write("title added", writtenBy(id, latestChapterId), `title added: ${title}`, { mangaId: id, latest })
    }
    for (const id of ids) {
        const { latestChapterNumber: was, title } = at(before, id) ?? {}
        const { latestChapterNumber: now, latestChapterId } = at(after, id) ?? {}
        if (was === undefined || !at(after, id) || (now !== undefined && now >= was && now <= was + JUMP)) continue
        write("latest number jumped", writtenBy(id, latestChapterId), `latest number jumped: ${title}`, {
            mangaId: id,
            was,
            now: now ?? "none"
        })
    }
    return new Set([...gone, ...come])
}

type Changed = { at: number; by: string; was: Set<string>; now: Set<string> }
const changed = new Map<string, Changed>()
let isToTell = false
const isOrdinary = ({ was, now }: Changed) => was.size === 0 && now.size <= ORDINARY_CHAPTERS

function noteChapters({ before, after }: RowWrite, isOther: ReadonlySet<string>): void {
    const at = Date.now()
    if (!isToTell) for (const [id, { at: since }] of changed) if (at - since >= TOGETHER_MS) changed.delete(id)
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const [was, now] = [before.get(id), after.get(id)] as ({ mangaId: string } | undefined)[]
        const mangaId = (now ?? was)?.mangaId
        if (!mangaId || isOther.has(mangaId) || !was === !now) continue
        const of = changed.get(mangaId) ?? { at, by: writtenBy(mangaId), was: new Set(), now: new Set() }
        changed.set(mangaId, of)
        // Gone and back again, or the other way round, is no change.
        if (was && !of.now.delete(id)) of.was.add(id)
        if (now && !of.was.delete(id)) of.now.add(id)
    }
    // What a check changed is told when it is through with the title.
    if (isToTell || [...changed].every(([id, change]) => id === tracedTitle() || isOrdinary(change))) return
    isToTell = true
    setTimeout(() => void tellChapters().catch(() => undefined), TOGETHER_MS)
}

async function tellChapters(checked?: string): Promise<void> {
    const all = [...changed].filter(([id]) => checked === undefined || id === checked)
    for (const [id] of all) changed.delete(id)
    if (checked === undefined) isToTell = false
    for (const [mangaId, change] of all) {
        if (isOrdinary(change)) continue
        const { by, was, now } = change
        const title = (await db.manga.get(mangaId))?.title
        const detail = { mangaId, added: now.size, removed: was.size }
        if (title) write("chapters changed", by, `chapters changed: ${title}`, detail)
    }
}

export function watchLibrary(): void {
    let told = Promise.resolve()
    onTraceEnd(id => {
        const tell = () => {
            if (id !== undefined) return tellChapters(id)
            for (const [key, { by }] of [...counted]) if (by === "check") tellCount(key)
        }
        told = told.then(tell).catch(() => undefined)
    })
    watchRowWrites(writes => {
        const [titles, chapters] = [rowsOf(writes, "manga"), rowsOf(writes, "chapters")]
        const others = titles ? tellTitles(titles) : new Set<string>()
        if (chapters) noteChapters(chapters, others)
    })
}
