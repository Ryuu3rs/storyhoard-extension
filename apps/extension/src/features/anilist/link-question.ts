import { db, type LibraryManga } from "../../core/db/database"
import { pairOf, readLinkDoubts, updateLinkDoubts, type LinkedSeries } from "../../core/repositories/link-doubts"
import { changeAnilistLink } from "../../core/repositories/titles"
import { hasNoSite } from "../../core/work-identity"
import type { HandlerMap } from "../../background/handler-types"
import { SyncDataPermissionError, syncDataAllowed } from "../account-sync"
import { neverRead } from "../library"
import {
    getAniListConfig,
    getViewerListEntry,
    localStatusToAniList,
    saveMediaStatus,
    saveViewerProgress,
    setAniListConfig,
    type AniListConfig
} from "./anilist"
import { inSync, localStatusKind, numberHere } from "./handlers"

// An old lookup linked titles to a series that only has a similar name. The cover pass notes such a link (see
// cover-recheck.ts), and the title's own page asks the reader about it: only they know who chose it.
const NOT_CHANGED =
    "AniList did not accept this, so nothing was changed. Try again in a few minutes. If it keeps failing, connect AniList again under Data."
const UNDO_FOR_MS = 7 * 24 * 60 * 60_000

// What the title's page asks about its AniList link, or, for a week after the reader changed it, what they can take back.
export type LinkQuestion = { from: LinkedSeries; to: LinkedSeries; isChanged: boolean }

async function linkQuestion(mangaId: string): Promise<LinkQuestion | null> {
    const [{ token }, { titles, kept }, manga] = await Promise.all([
        getAniListConfig(),
        readLinkDoubts(),
        db.manga.get(mangaId)
    ])
    const doubt = titles[mangaId]
    if (!token || !doubt || !manga || doubt.name !== manga.title || hasNoSite(manga)) return null
    const { from, to, changedAt } = doubt
    if (changedAt !== undefined && manga.anilistId === to.id) {
        return Math.abs(Date.now() - changedAt) < UNDO_FOR_MS ? { from, to, isChanged: true } : null
    }
    if (manga.anilistId !== from.id || kept.includes(pairOf(doubt))) return null
    // The reader has that series as a title of its own, off their list. The two would become one, with its status.
    const isHere = await db.manga.filter(m => m.anilistId === to.id && hasNoSite(m)).count()
    return isHere > 0 ? null : { from, to, isChanged: false }
}

// Gives the entry a title is about to be linked to the chapters read here when the reader has none for it yet, and tells
// the status of the one they have. An older version of StoryHoard on another device drops a title whose entry is not on
// the list, so it is there before the link is. Throws when AniList did not answer or refused.
async function readyEntry(manga: LibraryManga, anilistId: number, config: AniListConfig, token: string) {
    const entry = await getViewerListEntry(token, anilistId)
    if (entry) return entry.status ?? null
    const kind = localStatusKind(manga)
    const isOff = config.syncMembership && kind === "dropped"
    if (kind === "unread" || neverRead(manga) || isOff || !inSync(manga, config)) return null
    if (config.statusPush) {
        await saveMediaStatus(token, anilistId, localStatusToAniList(kind), numberHere(manga))
        return null
    }
    await saveViewerProgress(token, anilistId, numberHere(manga))
    return undefined
}

async function changeLink(mangaId: string, from: number, to: number): Promise<void> {
    const config = await getAniListConfig()
    const manga = await db.manga.get(mangaId)
    const { token } = config
    if (!token || !manga) return
    if (!(await syncDataAllowed())) throw new SyncDataPermissionError()
    let status: string | null | undefined
    try {
        status = await readyEntry(manga, to, config, token)
    } catch (error) {
        console.warn("[StoryHoard] AniList link not changed", error)
        throw new Error(NOT_CHANGED)
    }
    const at = await changeAnilistLink(mangaId, from, to)
    if (at === undefined) return
    await setAniListConfig(held => ({ relinked: { ...held.relinked, [to]: { at, status } } }), token)
}

export const linkHandlers: HandlerMap = {
    "anilist:link": async request => await linkQuestion(request.mangaId),
    // Answers with what the page shows from then on. A click on a page that shows another question does nothing.
    "anilist:link-answer": async ({ mangaId, from, to, answer }) => {
        const doubt = (await readLinkDoubts()).titles[mangaId]
        const isSame = doubt?.from.id === from && doubt.to.id === to
        const shown = await linkQuestion(mangaId)
        if (isSame && answer === "keep" && shown?.isChanged === false) {
            await updateLinkDoubts(({ kept }) => void kept.push(pairOf(doubt)))
        } else if (isSame && answer === "change" && shown?.isChanged === false) {
            await updateLinkDoubts(({ titles }) => void (titles[mangaId]!.changedAt = Date.now()))
            await changeLink(mangaId, from, to)
        } else if (isSame && answer === "undo") {
            if (shown?.isChanged) await changeLink(mangaId, to, from)
            await updateLinkDoubts(doubts => {
                doubts.kept = doubts.kept.filter(pair => pair !== pairOf(doubt))
                delete doubts.titles[mangaId]?.changedAt
            })
        }
        return await linkQuestion(mangaId)
    }
}
