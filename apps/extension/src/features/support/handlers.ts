import type { HandlerMap } from "../../background/handler-types"
import { userSourcesReady } from "../../background/user-sources-ready"
import { savedTraces } from "../../core/check-trace"
import { isVisitRow } from "../../core/chapter-urls"
import { db } from "../../core/db/database"
import { getLogs } from "../../core/repositories/logs"
import { rowOrigin } from "../sources"
import type { SupportRows } from "./facts"

// Every row of a title's chapters is read for it, so only for the titles whose latest number could be wrong.
const HIGH_LATEST = 100
const MAX_READ = 100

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
            stored[id] = { count: numbers.length, first, last }
        }
        const rules = (await db.archProfiles.toArray()).map(row => [
            row.id,
            { at: row.importedAt, added: rowOrigin(row) === "user" }
        ])
        return { logs: await getLogs(), latest, stored, rules: Object.fromEntries(rules) }
    }
}
