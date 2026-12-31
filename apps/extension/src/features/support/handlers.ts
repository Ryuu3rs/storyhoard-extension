import type { HandlerMap } from "../../background/handler-types"
import { userSourcesReady } from "../../background/user-sources-ready"
import { savedTraces } from "../../core/check-trace"
import { isVisitRow } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { getLogs } from "../../core/repositories/logs"
import { inSlowLane, readProfileHealth, rowOrigin } from "../sources"
import { isWaiting, PAGES_PER_DAY, PAGES_PER_SITE, readPageBudget, titlesSharing } from "../updates"
import type { SupportRows } from "./facts"

// Every row of a title's chapters is read for it, so only for the titles whose latest number could be wrong.
const HIGH_LATEST = 100
const MAX_READ = 100

// The titles that want a page in a background tab and had none, by what they wait for, and what is used up of the pages.
async function pagesOf(titles: LibraryManga[]): Promise<Pick<SupportRows, "waits" | "pages">> {
    const { looks, pages } = await readPageBudget()
    const used: Record<string, number> = {}
    for (const { key, cost } of pages) {
        const site = key.slice(0, key.indexOf(":"))
        used[site] = (used[site] ?? 0) + cost
    }
    const waits: SupportRows["waits"] = {}
    const links = await db.sourceLinks.bulkGet(titles.map(({ id }) => id))
    links.forEach((link, index) => {
        const [key] = link ? titlesSharing([link]) : []
        if (!link || !key || !isWaiting(looks[key])) return
        const isUsedUp = (used[link.sourceId] ?? 0) >= PAGES_PER_SITE
        waits[titles[index]!.id] = isUsedUp ? "site" : pages.length >= PAGES_PER_DAY ? "day" : "turn"
    })
    return { waits, pages: { used, perSite: PAGES_PER_SITE, all: pages.length, perDay: PAGES_PER_DAY } }
}

// The titles the checks on the schedule leave alone for a day.
async function restsOf(titles: LibraryManga[]): Promise<SupportRows["rests"]> {
    const health = await readProfileHealth()
    const stored = (await browser.storage.local.get("updateLastChecked"))["updateLastChecked"]
    const lastChecked = (stored ?? {}) as Record<string, number>
    const rests: SupportRows["rests"] = {}
    for (const { id, sourceId } of titles) {
        const record = health[sourceId]
        if (!inSlowLane(record, Date.now(), id, lastChecked[id])) continue
        rests[id] = [...(record?.bad ?? []), ...(record?.behind ?? [])].includes(id) ? "own" : "site"
    }
    return rests
}

export const supportHandlers: HandlerMap = {
    // Reads only, and only when the reader copies a support log.
    "support:rows": async ({ mangaId }): Promise<SupportRows> => {
        await userSourcesReady()
        const titles = mangaId ? await db.manga.bulkGet([mangaId]) : await db.manga.toArray()
        const known = titles.filter(title => title !== undefined)
        const latest: SupportRows["latest"] = {}
        const chapters = await db.chapters.bulkGet(known.map(title => title.latestChapterId ?? ""))
        chapters.forEach((row, index) => {
            if (!row) return
            const { id, url, sourceId, sortKey } = row
            latest[known[index]!.id] = { url, sourceId, number: sortKey, visit: isVisitRow(id) }
        })
        const { titles: checked } = await savedTraces()
        const unread = known
            .filter(
                ({ id, latestChapterNumber = 0 }) =>
                    !checked[id]?.count && (mangaId || latestChapterNumber > HIGH_LATEST)
            )
            .sort((a, b) => (b.latestChapterNumber ?? 0) - (a.latestChapterNumber ?? 0))
        const stored: SupportRows["stored"] = {}
        for (const { id } of unread.slice(0, MAX_READ)) {
            const rows = await db.chapters.where("mangaId").equals(id).toArray()
            const numbers = rows
                .filter(row => !isVisitRow(row.id) && Number.isFinite(row.sortKey))
                .map(row => row.sortKey)
            if (numbers.length === 0) continue
            const [first, last] = [numbers.reduce((a, b) => Math.min(a, b)), numbers.reduce((a, b) => Math.max(a, b))]
            const below = numbers.reduce((a, b) => (b < last ? Math.max(a, b) : a), -Infinity)
            stored[id] = { count: numbers.length, first, last, ...(below > -Infinity ? { below } : {}) }
        }
        const rules = (await db.archProfiles.toArray()).map(row => [
            row.id,
            { at: row.importedAt, added: rowOrigin(row) === "user" }
        ])
        return {
            logs: await getLogs(),
            latest,
            stored,
            rules: Object.fromEntries(rules),
            ...(await pagesOf(known)),
            rests: await restsOf(known)
        }
    }
}
