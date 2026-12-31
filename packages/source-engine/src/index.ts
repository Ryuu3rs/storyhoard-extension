// ARCHITECTURE TRACK A (experimental) - user-supplied declarative source engine.
//
// This package is the P0 of the neutral-engine re-architecture. It is NOT wired into the
// shipped extension and changes no runtime behaviour on main; it exists so the direction can
// be evaluated in isolation on the arch/source-engine branch. See the neutral-engine plan and
// council review in the StoryHoard ecosystem docs (ECO_NEUTRAL_SOURCE_ENGINE_PLAN.md).

// Marks every artifact of this track so a build/log is never confused with the release line.
export const ARCH_TRACK = "A" as const

export { createAdapterFromProfile, profileListsChapters } from "./create-adapter-from-profile"
export {
    parseProfile,
    profileSchema,
    PROFILE_FORMAT,
    PROFILE_FORMAT_2,
    PROFILE_FORMATS,
    NUMBER_SOURCES,
    LIST_SOURCES,
    MAX_RENDERED_SELECTOR_LENGTH,
    MAX_REGEX_LENGTH,
    type ListSource,
    regexComplexityIssue,
    type NumberSource,
    type SiteProfile,
    type ProfileParseResult
} from "./profile-schema"
export { addressNumberText } from "./address-number"
export { isNamedByTheWay, isWholeList } from "./further-list"
export { interpolate, InterpolationError, type InterpolationScope } from "./interpolate"
export { seriesNameFromSlug, seriesSlugKey, stripSlugHash } from "./slug"
export { samplePathOf } from "./sample-path"
export { withEveryChapterForm } from "./every-chapter-form"
export {
    createSiteAdapter,
    draftedForSite,
    folderBehind,
    foldersOfSite,
    inFoldersOfSite,
    type SiteAdapter
} from "./series-folders"
export { withOwnVolumes } from "./own-volumes"
export {
    hasTitlePadding,
    hintedSeriesTitle,
    isTitlePadding,
    tidySeriesTitle,
    titleForms,
    type SeriesTitleHints
} from "./series-title"
export { probeSource, type ProbeReport, type ProbeStage } from "./probe"
export {
    draftProfileFromSignals,
    draftProfileFromChapterPage,
    deriveChapterShape,
    endsInVolume,
    chapterOfPage,
    firstPagesOf,
    labelledChapter,
    showsLaterPage,
    readChapterAddress,
    isChapterPost,
    holdsSeries,
    isFirstPageMarker,
    isFirstPageSegment,
    isBehindSeries,
    isInAnotherFile,
    isLanguageFolder,
    isNonReaderHost,
    isNamedLikeAFolder,
    isNameOfSeries,
    isNonReaderSeries,
    isPageOfOneSeries,
    isPieceOfSeries,
    isSeasonOfSeries,
    nameOfPiece,
    pieceNameOf,
    seriesOfPiece,
    looksLikeChapterUrl,
    looksLikeReaderPage,
    scoreReaderPage,
    volumeTitleOf,
    withoutIssue,
    BADGE_THRESHOLD,
    type CaptureSignals,
    type ChapterDraft,
    type ChapterShape
} from "./draft"
