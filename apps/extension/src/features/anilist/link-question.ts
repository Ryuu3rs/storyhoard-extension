import { db, type LibraryManga } from "../../core/db/database"
import { pairOf, readLinkDoubts, updateLinkDoubts, type LinkedSeries } from "../../core/repositories/link-doubts"
import { changeAnilistLink } from "../../core/repositories/titles"
import { hasNoSite } from "../../core/work-identity"
import type { HandlerMap } from "../../background/handler-types"
import { SyncDataPermissionError, syncDataAllowed, tellOtherDevices } from "../account-sync"
import { neverRead, takeCoverBack } from "../library"
import { isSameName } from "../metadata"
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
import { problemOf } from "./round"

// An old lookup linked titles to a series that only has a similar name. The cover pass notes such a link (see
// cover-recheck.ts), and the title's own page asks the reader about it: only they know who chose it.
const NOT_CHANGED =
    "AniList did not accept this, so nothing was changed. Try again in a few minutes. If it keeps failing, connect AniList again under Data."
const noClearAnswer = (series: string) =>
    `AniList did not answer clearly, so the link was not changed. ${series} may be on your AniList list now all the same. Try again in a few minutes.`
const UNDO_FOR_MS = 30 * 24 * 60 * 60_000

// What the title's page asks about its AniList link, or what the reader can take back until `undoUntil`. `alsoKnownAs`: the
// title's name, when AniList has the series `to` under another one first. `isAdded`: Change put it on their list.
export type LinkQuestion = {
    from: LinkedSeries
    to: LinkedSeries
    isChanged: boolean
    undoUntil?: number
    alsoKnownAs?: string
    isAdded?: true
}

// `undone`: Undo changed the link back, and whether that put the series `from` back on their list.
export type LinkAnswer = { question: LinkQuestion | null; undone?: { isPutBack: boolean } }

async function linkQuestion(mangaId: string): Promise<LinkQuestion | null> {
    const [{ token }, { titles, kept }, manga] = await Promise.all([
        getAniListConfig(),
        readLinkDoubts(),
        db.manga.get(mangaId)
    ])
    const doubt = titles[mangaId]
    if (!token || !doubt || !manga || hasNoSite(manga)) return null
    const { name, from, to, changedAt, isAdded } = doubt
    const shown = { from, to, ...(isAdded ? { isAdded } : {}) }
    if (changedAt !== undefined && manga.anilistId === to.id) {
        const isOver = Math.abs(Date.now() - changedAt) >= UNDO_FOR_MS
        return isOver ? null : { ...shown, isChanged: true, undoUntil: changedAt + UNDO_FOR_MS }
    }
    if (name !== manga.title || manga.anilistId !== from.id || kept.includes(pairOf(doubt))) return null
    // The reader has that series as a title of its own, off their list. The two would become one, with its status.
    const isHere = await db.manga.filter(m => m.anilistId === to.id && hasNoSite(m)).count()
    if (isHere > 0) return null
    return { ...shown, isChanged: false, ...(isSameName(to.title, name) ? {} : { alsoKnownAs: name }) }
}

// Gives the entry a title is about to be linked to the chapters read here when the reader has none for it yet, and tells
// the status of the one they have. An older version of StoryHoard on another device drops a title whose entry is not on
// the list, so it is there before the link is. `adding` runs before such an entry is made, or tried to be. Throws when
// AniList did not answer or refused.
async function readyEntry(
    manga: LibraryManga,
    anilistId: number,
    config: AniListConfig,
    token: string,
    adding: () => Promise<void>
) {
    const entry = await getViewerListEntry(token, anilistId)
    if (entry) return entry.status ?? null
    const kind = localStatusKind(manga)
    const isOff = config.syncMembership && kind === "dropped"
    if (kind === "unread" || neverRead(manga) || isOff || !inSync(manga, config)) return null
    await adding()
    if (config.statusPush) {
        await saveMediaStatus(token, anilistId, localStatusToAniList(kind), numberHere(manga))
        return null
    }
    await saveViewerProgress(token, anilistId, numberHere(manga))
    return undefined
}

// Tells whether that made an entry for it on the reader's list, or nothing when the link was not changed.
async function changeLink(mangaId: string, from: LinkedSeries, to: LinkedSeries, isTakenBack = false) {
    const config = await getAniListConfig()
    const manga = await db.manga.get(mangaId)
    const { token } = config
    if (!token || !manga) return undefined
    if (!(await syncDataAllowed())) throw new SyncDataPermissionError()
    let status: string | null | undefined
    let isAdding = false
    try {
        status = await readyEntry(manga, to.id, config, token, async () => {
            isAdding = true
            if (!isTakenBack) await updateLinkDoubts(({ titles }) => void (titles[mangaId]!.isAdded = true))
        })
    } catch (error) {
        console.warn("[StoryHoard] AniList link not changed", error)
        const isUnclear = isAdding && problemOf(error) === "offline"
        if (isAdding && !isUnclear && !isTakenBack) {
            await updateLinkDoubts(({ titles }) => void delete titles[mangaId]!.isAdded)
        }
        throw new Error(isUnclear ? noClearAnswer(to.title) : NOT_CHANGED)
    }
    const at = await changeAnilistLink(mangaId, from.id, to.id, isTakenBack)
    if (at === undefined) return undefined
    const was = (await db.manga.get(mangaId))?.anilistWas
    await setAniListConfig(held => ({ relinked: { ...held.relinked, [to.id]: { at, status, was } } }), token)
    // One that has not heard of this drops the title when the reader takes the entry it had off their list. The page does
    // not wait, and what goes wrong here is made up for by the next sync.
    void tellOtherDevices().catch(error =>
        console.warn("[StoryHoard] Other devices not told of an AniList link", error)
    )
    return { isAdding }
}

async function answerQuestion(
    mangaId: string,
    from: number,
    to: number,
    answer: "change" | "keep" | "undo"
): Promise<LinkAnswer> {
    const doubt = (await readLinkDoubts()).titles[mangaId]
    const isSame = doubt?.from.id === from && doubt.to.id === to
    const shown = await linkQuestion(mangaId)
    if (isSame && answer === "keep" && shown?.isChanged === false) {
        await updateLinkDoubts(({ kept }) => void kept.push(pairOf(doubt)))
    } else if (isSame && answer === "change" && shown?.isChanged === false) {
        const coverUrl = (await db.manga.get(mangaId))?.coverUrl
        await updateLinkDoubts(
            ({ titles }) => void Object.assign(titles[mangaId]!, { changedAt: Date.now(), coverUrl })
        )
        await changeLink(mangaId, doubt.from, doubt.to)
    } else if (isSame && answer === "undo") {
        const back = shown?.isChanged ? await changeLink(mangaId, doubt.to, doubt.from, true) : undefined
        if (back) await takeCoverBack(mangaId, doubt.coverUrl, [from, to])
        await updateLinkDoubts(doubts => {
            doubts.kept = doubts.kept.filter(pair => pair !== pairOf(doubt))
            if (back) delete doubts.titles[mangaId]?.changedAt
        })
        if (back) return { question: await linkQuestion(mangaId), undone: { isPutBack: back.isAdding } }
    }
    return { question: await linkQuestion(mangaId) }
}

let answers: Promise<unknown> = Promise.resolve()

export const linkHandlers: HandlerMap = {
    "anilist:link": async request => await linkQuestion(request.mangaId),
    // Answers with what the page shows from then on. A click on a page that shows another question does nothing. The page
    // can be open twice: each answer waits for the one before.
    "anilist:link-answer": async ({ mangaId, from, to, answer }) => {
        const next = answers.then(() => answerQuestion(mangaId, from, to, answer))
        answers = next.catch(() => undefined)
        return await next
    }
}
