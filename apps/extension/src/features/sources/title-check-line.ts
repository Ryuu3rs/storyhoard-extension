import { DETECTED_SOURCE_PREFIX, isDetectedSourceId } from "./detected-site"
import { errorDetail, plainDetail, relinkDetail, relinkRows, type UpdateStatusLike } from "./fix-it-groups"
import { UPDATE_MODE_LABEL } from "./update-mode"

export type TitleCheckStatus = UpdateStatusLike & {
    checkedAt?: number
    skippedSources?: Record<string, number>
    skippedTitleIds?: Record<string, string[]>
}

export type TitleCheckFacts = {
    mangaId: string
    sourceId: string
    manual: boolean
    onHold: boolean
    // The site cannot be read in the background at all.
    visitsOnly: boolean
    // When the title was last checked: null for never, undefined while it is being asked.
    lastCheckedAt: number | null | undefined
}

// Why the app cannot say a title is up to date, in words for its own page. Undefined when its last check worked.
export function titleCheckLine(
    status: TitleCheckStatus | null | undefined,
    title: TitleCheckFacts
): string | undefined {
    const { mangaId } = title
    // The site a detected title is checked by has its host as its id.
    const sourceId = title.sourceId.replace(DETECTED_SOURCE_PREFIX, "")
    const names = (ids: Record<string, string[]> | undefined) =>
        Object.values(ids ?? {}).some(list => list.includes(mangaId))
    const relink = relinkRows(status).find(row => row.mangaId === mangaId)
    if (relink) return `${relinkDetail(relink)}. Your progress is kept.`
    if (title.manual) return "Manual tracking"
    if (title.onHold) return "On hold, not checked for new chapters"
    // Only a detected title the added site reads is ever checked.
    const list = status?.listTitles?.find(row => row.mangaId === mangaId)
    if (title.visitsOnly || (isDetectedSourceId(title.sourceId) && title.lastCheckedAt === null))
        return UPDATE_MODE_LABEL["on-visit"]
    // A title read later than the status, by a check that was cut off before it wrote one, waits no longer.
    const waits = (title.lastCheckedAt ?? 0) > (status?.checkedAt ?? Infinity) ? undefined : status
    if (names(waits?.notReachedIds)) return "Not checked yet: the site asked for a pause"
    const error = status?.errors?.find(row => row.mangaId === mangaId)
    if (error) return `Last check failed: ${plainDetail(errorDetail(error))}`
    if (names(status?.failedTitleIds)) return "Last check failed"
    // A count stored before its titles were named may hold any title of the site.
    if (
        waits?.needsVerify?.some(
            row =>
                names(row.titleIds) ||
                (row.sourceId === sourceId && row.count > Object.values(row.titleIds ?? {}).flat().length)
        )
    ) {
        return "Not checked: the site wants a quick browser check"
    }
    if (
        names(waits?.skippedTitleIds) ||
        (waits?.skippedSources?.[sourceId] ?? 0) > (waits?.skippedTitleIds?.[sourceId]?.length ?? 0)
    )
        return "Not checked: the site blocks automated checks"
    if (list?.kind === "visit") return UPDATE_MODE_LABEL["on-visit"]
    if (list) return list.kind === "empty" ? "Last check found no chapter list" : "Chapter list stops short"
    if (title.lastCheckedAt === null) return "Not checked for new chapters yet"
    return undefined
}
