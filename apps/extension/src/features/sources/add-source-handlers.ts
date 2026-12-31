// "Add site": let the user turn a reader page the extension does not recognise into a tracked
// source with one click. Detect infers a source from the page; add-from-tab health-checks it and
// registers it. Nothing is stored or registered unless the user grants the site's host access.

import {
    halvesByEnding,
    latestNumberedChapter,
    matchesSourceDomain,
    type SourceAdapter,
    type SourceChapter
} from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import {
    addressNumberText,
    deriveChapterShape,
    draftedForSite,
    draftProfileFromChapterPage,
    firstPagesOf,
    isInAnotherFile,
    isNamedByTheWay,
    isWholeList,
    looksLikeChapterUrl,
    looksLikeReaderPage,
    parseProfile,
    probeSource,
    type CaptureSignals,
    type ChapterDraft,
    type ListSource,
    type ProbeReport,
    type SiteProfile
} from "@amr/source-engine"
import {
    buildProbeContext,
    buildTabProbeContext,
    captureTabSignals,
    existingSourceIdFor,
    deleteImportedProfile,
    findHealableSource,
    findOnVisitUserSite,
    findUpgradeableSeed,
    healCandidate,
    isProfileSource,
    isTabListSource,
    lacksSiteAccess,
    learnSiteChapterAddress,
    listImportedProfiles,
    noteListReadResult,
    profileHostOrigins,
    registerProfile,
    registerReturnedSites,
    registerStoredArchProfiles,
    revokeOriginsNotUsedByOthers,
    saveDerivedSeedList,
    saveHealedRecipe,
    saveReprobedSite,
    seedRowOf,
    storedSiteFor,
    switchedOffSiteFor,
    trackingOnlySourceIds,
    twinAddressFor,
    updateModeOf,
    withDerivedList,
    type AddedSource,
    type DerivedSeedList,
    type HealTarget
} from "./arch-sources"
import { recordNewId } from "../account-sync"
import { clearAddAvailableBadge, injectPanelForTab, joinOpenTabs } from "../on-page"
import { userSourcesReady, userSourcesRegistered } from "../../background/user-sources-ready"
import { canHaveOlderName, chapterShownAt, detectedSourceIdFor, olderNamesOn, siteIdForHost } from "./detected-site"
import { readingEveryForm } from "./every-chapter-form"
import { diag } from "../../core/log"
import { onAndroid } from "../../core/platform"
import { db, type LibraryManga } from "../../core/db/database"
import { promoteDetectedManga, type PromotedIdentity, type PromoteOptions } from "../../core/repositories/library"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { deleteArchProfile, putArchProfile } from "../../core/repositories/sources"
import { forgetCoverLookups } from "../../core/repositories/covers"
import { recordHealAttempt } from "./profile-health"
import { folderTakenForSeries, isNamedByFolder, siteAdapterOf } from "./series-folder"
import { approveSiteOrigins } from "./site-approvals"
import { isAddableSiteUrl, validateProfileScope } from "./source-scope"
import { findSource, identifyUnder } from "./sources"
import type { UpdateMode } from "./update-mode"
import { fromContentScript, fromExtensionPage, type HandlerMap } from "../../background/handler-types"
import type { SourceLabelInfo } from "../../core/source-labels"
import { labelForSource, listSourceLabels, moveSource, setSourceName } from "./source-prefs"

export type SourceDetectResult =
    | { status: "none" }
    // A site already in the library that is not being read (its host access is missing). The popup turns it
    // back on with one grant of permissionOrigins instead of adding the page as a second copy of the site.
    | { status: "off"; name: string; permissionOrigins: string[] }
    // updateMode: set for a site the user added (undefined for a bundled source): how its new chapters
    // are found. The tier an unadded site will land in is decided by the live check at add time.
    | { status: "known"; name: string; updateMode?: UpdateMode }
    | {
          status: "found"
          name: string
          domain: string
          origin: string
          // False when the page was inspected and its own links do not support the inferred shape.
          matchOk: boolean
          // True when the site is already present as a recognition-only (tracking-only) stand-in
          // that this add would replace with a working source.
          upgrade: boolean
          // The host patterns the add needs; the popup requests these from the user's click.
          permissionOrigins: string[]
      }

export type SourceAddFailure =
    | "permission"
    | "unreadable"
    | "not-reader"
    | "unsupported"
    | "unverified"
    | "blocked"
    | "tab"
    | "changed"

// tier: where the chapter list is read from ("fetch" a background request, "tab" a rendered background
// tab, "on-visit" only the user's own tab). updateMode is the same fact in the words the popup uses.
export type SourceAddResult =
    | {
          ok: true
          id: string
          name: string
          domain: string
          tier: ListSource
          updateMode: UpdateMode
          upgraded?: true
          // Titles already tracked on this site as a detected site moved under the new source, so the page in
          // front of the user is already recorded and needs no capture of its own.
          carriedOver?: true
      }
    | { ok: false; reason: SourceAddFailure; message: string }

export type SourceTurnOnResult =
    | { ok: true; id: string; name: string; updateMode: UpdateMode; carriedOver?: true }
    | { ok: false; reason: "permission" | "not-off" | "failed"; message: string }

// The supported source this URL belongs to, by page match or, failing that, by host (a supported
// site's non-chapter pages still belong to it), or a page on its www twin that it reads on its own host.
export function knownSourceFor(url: URL): { manifest: { id: string; name: string } } | undefined {
    return (
        findSource(url) ??
        sourceRegistry.list().find(a => matchesSourceDomain(url.hostname, a.manifest.domains)) ??
        twinAddressFor(url)?.source
    )
}

// Adds of one site, by its id, one at a time: two tabs on its www and bare addresses must not both save it. Kept
// apart from the promotion lock, which the move of detected titles after an add takes.
const addingSites = new Map<string, Promise<void>>()

function holdSiteAdd<T>(siteId: string, work: () => Promise<T>): Promise<T> {
    const previous = addingSites.get(siteId) ?? Promise.resolve()
    const run = previous.then(work)
    const tail = run.then(
        () => undefined,
        () => undefined
    )
    addingSites.set(siteId, tail)
    void tail.then(() => {
        if (addingSites.get(siteId) === tail) addingSites.delete(siteId)
    })
    return run
}

// The access each add or turn-on still running obtained, by site id. A failing one takes back none of it while
// another of the same site runs: its grants pass to that one, which gives them back if it fails too.
const grantsInFlight = new Map<string, Set<string[]>>()

// Counts these grants as in use until the returned function is called.
function trackGrants(siteId: string, granted: string[]): () => void {
    const inFlight = grantsInFlight.get(siteId) ?? new Set<string[]>()
    grantsInFlight.set(siteId, inFlight)
    inFlight.add(granted)
    return () => {
        inFlight.delete(granted)
        if (inFlight.size === 0 && grantsInFlight.get(siteId) === inFlight) grantsInFlight.delete(siteId)
    }
}

const OTHER_ADDRESS_MESSAGE =
    "This site is already added under its other address (with or without www). Open it from there."

function parseUrl(raw: string): URL | undefined {
    try {
        return new URL(raw)
    } catch {
        return undefined
    }
}

async function resolveTab(url: string, tabId: number | undefined): Promise<{ id: number } | undefined> {
    try {
        const tab =
            tabId !== undefined
                ? await browser.tabs.get(tabId)
                : (await browser.tabs.query({ active: true, currentWindow: true }))[0]
        // The page must still be the one the user was looking at when they clicked.
        if (tab?.id === undefined || tab.url !== url) return undefined
        return { id: tab.id }
    } catch {
        return undefined
    }
}

async function hasAccess(origins: string[]): Promise<boolean> {
    try {
        return await browser.permissions.contains({ origins })
    } catch {
        return false
    }
}

// "already" when the access is held, "granted" when the user just granted it, else "denied".
async function ensureAccess(origins: string[]): Promise<"already" | "granted" | "denied"> {
    if (await hasAccess(origins)) return "already"
    try {
        return (await browser.permissions.request({ origins })) ? "granted" : "denied"
    } catch {
        return "denied"
    }
}

// The other address of the same site (with or without "www."), on the page's own scheme and port: the popup
// requests both. A page on another scheme or port never names the https twin, so its add cannot give that back.
function siblingPattern(url: URL): string {
    const host = url.hostname.toLowerCase()
    const twin = host.startsWith("www.") ? host.slice(4) : `www.${host}`
    return `${url.protocol}//${twin}${url.port ? `:${url.port}` : ""}/*`
}

const changedMeanwhile = () => fail("changed", "This site changed meanwhile.")

function fail(reason: SourceAddFailure, message: string): SourceAddResult {
    return { ok: false, reason, message }
}

// True when the captured page is still on the origin the user clicked from and is still addable and
// unknown (or known only as the tracking-only stand-in being upgraded). The tab can navigate between
// the click and the capture, and everything validated up to then was validated against the URL the
// click carried, not against what was actually read.
function stillOnValidatedOrigin(signalsUrl: string, validated: URL, upgradeId?: string): boolean {
    const captured = parseUrl(signalsUrl)
    if (!captured || captured.origin !== validated.origin) return false
    const known = knownSourceFor(captured)
    if (upgradeId !== undefined) return known?.manifest.id === upgradeId
    return !known && isAddableSiteUrl(captured)
}

// Draft from a chapter page, as from the first page of its chapter: other chapters have another number of pages.
// "unclear" when nothing says whether the page is a chapter or a page of one.
async function draftOf(signals: CaptureSignals): Promise<ChapterDraft | "unclear" | undefined> {
    const shown = await chapterShownAt(signals.url, async () => signals)
    if (!shown) return "unclear"
    const url = new URL(signals.url)
    url.pathname = shown.firstPage ?? deriveChapterShape(url.pathname)?.firstPage ?? url.pathname
    return draftProfileFromChapterPage({ ...signals, url: url.toString() }, shown.firstPage !== undefined)
}

// The same, taking over the id and name of the tracking-only stand-in when one is
// being upgraded so the library rows that point at it keep resolving.
async function draftFor(signals: CaptureSignals, upgrade: { id: string; name: string } | undefined) {
    const read = await draftOf(signals)
    const draft = read === "unclear" ? draftProfileFromChapterPage(signals) : read
    if (!draft || !upgrade) return draft
    return { ...draft, profile: { ...draft.profile, id: upgrade.id, name: upgrade.name } }
}

const MISSING_DETAIL = /status (?:404|410)\b/
const BLOCKED_DETAIL = /status (?:401|403|429|5\d\d)|request failed|timed out|redirected|\btab\b|disallowed/i

// A specific reason for a failed live check, so the user knows whether to retry, try another page,
// or give up on the site.
function describeProbeFailure(report: ProbeReport | undefined): SourceAddResult {
    const failed = report?.stages.filter(stage => !stage.ok) ?? []
    if (failed.some(stage => stage.stage === "series" && MISSING_DETAIL.test(stage.detail))) {
        return fail(
            "unverified",
            "The site has no page for this title where its address says it is, so the site can't be added yet. Open a chapter of another title and try again."
        )
    }
    if (!report || failed.some(stage => BLOCKED_DETAIL.test(stage.detail))) {
        return fail(
            "blocked",
            "This site blocks background reading (it may be behind a bot check), so it can't be added yet. Reload the page, let it finish loading, and try again."
        )
    }
    if (failed.some(stage => stage.stage === "series")) {
        return fail(
            "unverified",
            "Couldn't open this title's page to read its details, so the site can't be added yet."
        )
    }
    return fail(
        "unverified",
        failed.length === 0
            ? "Couldn't verify this site's chapter list, so it can't be added yet."
            : "Found this title's page but no chapter list in it, so new chapters couldn't be detected and the site can't be added yet."
    )
}

type TierDecision = { ok: true; tier: ListSource; report: ProbeReport } | { ok: false; report: ProbeReport | undefined }

// Decide where this site's chapter list can be read from, by what the live check manages to read:
//   * the plain background fetch lists chapters: "fetch". Links written unlike the site's own chapters, all in a page
//     file, can be left over beside a list a script builds, and so can a few addresses that no link of the page has, or
//     the first and the newest chapter on a button, so then the rendered page is taken if it lists more chapters and has
//     some written like the site's own
//   * the fetch comes back empty or refused but the page rendered in a background tab lists them
//     (a JS/AJAX-built list, or a bot check that a real tab passes): "tab". So is a site whose fetched list ends before
//     `known`, a chapter the title has, when the rendered page goes further
//   * the title page opens but neither route finds a list: "on-visit". The site is still added, and its
//     chapters are recorded from the user's own tab when they open it.
// A site whose title page cannot be opened at all, by either route, is not added.
// onVisit: nobody asked for this check, so on Android it opens no tab.
export async function probeListTier(
    profile: SiteProfile,
    seriesUrl: string,
    onVisit = false,
    known?: number
): Promise<TierDecision> {
    const behind = folderTakenForSeries(profile)
    const probeOptions = { seriesUrl, known, ...(behind === undefined ? {} : { behind }) }
    const attempt = async (context: ReturnType<typeof buildProbeContext>) => {
        try {
            return { report: await probeSource(profile, context, probeOptions) }
        } catch (error) {
            return { report: undefined, error }
        }
    }
    const viaFetch = await attempt(buildProbeContext(profile))
    const inFiles = ({ report }: { report: ProbeReport | undefined }) => {
        const chapters = report?.chapters ?? []
        const itemPattern = profile.list?.itemPattern ?? ""
        return chapters.length > 0 && chapters.every(({ url }) => isInAnotherFile(itemPattern, url))
    }
    const topOf = (report: ProbeReport | undefined) => latestNumberedChapter(report?.chapters ?? [])?.sortKey ?? -1
    const fetched = viaFetch.report?.ok ? viaFetch.report : undefined
    const endsEarly = known !== undefined && !!fetched?.chapters?.length && topOf(fetched) < known
    const isUnlinked = fetched?.isUnlinked === true
    const isPart = isNamedByTheWay(fetched?.chapters ?? [])
    if (fetched && !inFiles(viaFetch) && !endsEarly && !isUnlinked && !isPart)
        return { ok: true, tier: "fetch", report: fetched }
    const viaTab =
        onVisit && (await onAndroid())
            ? { report: undefined, error: "not opened on Android" }
            : await attempt(buildTabProbeContext(profile, seriesUrl))
    const inTab = viaTab.report?.ok && !inFiles(viaTab) ? viaTab.report : undefined
    const isMore =
        endsEarly && !isUnlinked
            ? topOf(inTab) > topOf(fetched)
            : (inTab?.chapters?.length ?? 0) > (fetched?.chapters?.length ?? 0)
    if (fetched && !isMore && (inTab || !isUnlinked || isWholeList(fetched.chapters!)))
        return { ok: true, tier: "fetch", report: fetched }
    const summary = (tier: string) =>
        diag.info("add-site", `chapter list route: ${tier}`, {
            origin: profile.origin,
            fetch: attemptSummary(viaFetch),
            tab: attemptSummary(viaTab)
        })
    if (viaTab.report?.ok) {
        summary("tab")
        return { ok: true, tier: "tab", report: viaTab.report }
    }
    const openedTitle =
        fetched ??
        [viaFetch.report, viaTab.report].find(report => {
            const failed = report?.stages.filter(stage => !stage.ok) ?? []
            return report && failed.length > 0 && failed.every(stage => stage.stage === "chapters")
        })
    if (openedTitle) {
        summary("on-visit")
        return { ok: true, tier: "on-visit", report: openedTitle }
    }
    summary("none")
    return { ok: false, report: viaFetch.report ?? viaTab.report }
}

// The chapter the reader has open, which a complete list of its title reaches.
const chapterNumberAt = (profile: SiteProfile, url: URL): number | undefined =>
    siteAdapterOf(profile).chapterNumberOf?.(url)

// A list only a rendered tab shows is read on the update schedule, but not on Android.
async function updateModeHere(mode: UpdateMode, inTab: boolean): Promise<UpdateMode> {
    return inTab && (await onAndroid()) ? "on-visit" : mode
}

function attemptSummary(attempt: { report: ProbeReport | undefined; error?: unknown }): string {
    if (!attempt.report) return attempt.error instanceof Error ? attempt.error.message : String(attempt.error)
    return attempt.report.stages
        .map(({ stage, ok, detail }) => `${stage} ${ok ? "ok" : "failed"}: ${detail}`)
        .join("; ")
}

const SEED_LIST_MIN_CHAPTERS = 2

// Is this list really this title's, read correctly? The live check only asks for "not empty", which a
// pattern pinned to one chapter's address passes while never seeing a new chapter. Here the user's own page
// is the reference: the list has to name more than the one chapter, every entry has to belong to this title
// by the seed's own reading of its address, and the chapter on screen has to be listed under the number the
// seed reads from that address.
function seedListHoldsUp(
    seed: SiteProfile,
    source: SourceAdapter,
    url: URL,
    identity: { sourceMangaId: string },
    chapters: readonly SourceChapter[] | undefined
): boolean {
    if (!chapters || chapters.length < SEED_LIST_MIN_CHAPTERS || isNamedByTheWay(chapters)) return false
    const pathOf = (raw: string): string | undefined => parseUrl(raw)?.pathname.replace(/\/+$/, "")
    for (const chapter of chapters) {
        const parsed = parseUrl(chapter.url)
        const owner = parsed ? source.parseMangaUrl?.(parsed)?.sourceMangaId : undefined
        if (owner !== undefined && owner !== identity.sourceMangaId) return false
    }
    // The list can name the chapter without the page of it that is open, or in a page file the open address leaves out.
    const here =
        chapters.find(chapter => `${pathOf(url.href)}/`.startsWith(`${pathOf(chapter.url)}/`)) ??
        chapters.find(chapter => pathOf(url.href) === pathOf(chapter.url)?.replace(/\.[a-z]{3,5}$/i, ""))
    if (!here) return false
    const seedNumber = Number(seed.match.chapter && addressNumberText(seed.match.chapter, url.pathname))
    if (!Number.isFinite(seedNumber) || here.sortKey === seedNumber) return true
    return here.sortKey === Number(halvesByEnding(chapters.map(chapter => chapter.url))(url.href, seedNumber))
}

// Only the list comes from a draft: everything else about the source stays its own.
function draftedList(site: SiteProfile, signals: CaptureSignals, name: string): DerivedSeedList | undefined {
    const drafted = draftedForSite(site, signals)
    if (!drafted?.names.includes(name)) return undefined
    const { list, numberSource, numberingKind } = drafted.profile as DerivedSeedList
    return {
        list,
        ...(numberSource ? { numberSource } : {}),
        ...(numberingKind ? { numberingKind } : {})
    }
}

// Give a recognition-only seed a chapter list, worked out from the user's own chapter page by the same draft
// and live check a new site gets. Only the list comes from the draft: the seed keeps its id, domains and
// address patterns, so the titles already filed under it keep resolving under the same ids.
export async function deriveSeedList(
    seed: SiteProfile,
    url: URL,
    signals: CaptureSignals,
    onVisit = false
): Promise<SourceAddResult> {
    const row = await seedRowOf(seed)
    if (!row) return changedMeanwhile()
    const source = sourceRegistry.get(seed.id)
    const identity = source?.parseMangaUrl?.(url) ?? undefined
    if (!source || !identity) {
        return fail("unverified", "This page doesn't say which title it belongs to, so try a different chapter.")
    }
    const derived = draftedList(seed, signals, identity.sourceMangaId)
    if (!derived) return fail("not-reader", "Couldn't work out this site's chapter list from this page.")
    const candidate = withDerivedList(seed, derived)
    if (!candidate) return fail("unsupported", "Couldn't work out this site's chapter list from this page.")

    const tiered = await probeListTier(candidate, identity.mangaUrl, onVisit, chapterNumberAt(candidate, url))
    if (!tiered.ok) return describeProbeFailure(tiered.report)
    if (tiered.tier === "on-visit" || !seedListHoldsUp(seed, source, url, identity, tiered.report.chapters)) {
        return fail(
            "unverified",
            "Found this title's page but no chapter list in it, so new chapters are still picked up when you open the site."
        )
    }
    const saved = await saveDerivedSeedList(row, tiered.tier === "tab" ? { ...derived, listSource: "tab" } : derived)
    if (saved === "changed") return changedMeanwhile()
    if (saved === "refused") return fail("unsupported", "Couldn't work out this site's chapter list from this page.")
    return {
        ok: true,
        id: seed.id,
        name: seed.name,
        domain: url.hostname,
        tier: tiered.tier,
        updateMode: await updateModeHere("auto", tiered.tier === "tab"),
        upgraded: true
    }
}

// Read a user-added on-visit site's own list again, held to the same evidence a seed's derived list is: the
// background fetch or a rendered tab has to list this title, including the chapter on screen.
async function reprobeOnVisitSite(site: SiteProfile, url: URL): Promise<SourceAddResult> {
    const source = sourceRegistry.get(site.id)
    const identity = source?.parseMangaUrl?.(url) ?? undefined
    if (!source || !identity) {
        return fail("unverified", "This page doesn't say which title it belongs to, so try a different chapter.")
    }
    const { listSource: _onVisit, ...candidate } = readingEveryForm(site)
    const tiered = await probeListTier(candidate, identity.mangaUrl, true, chapterNumberAt(candidate, url))
    if (!tiered.ok) return describeProbeFailure(tiered.report)
    if (tiered.tier === "on-visit" || !seedListHoldsUp(candidate, source, url, identity, tiered.report.chapters)) {
        return fail(
            "unverified",
            "Found this title's page but no chapter list in it, so new chapters are still picked up when you open the site."
        )
    }
    if (!(await saveReprobedSite(site, tiered.tier))) return changedMeanwhile()
    return {
        ok: true,
        id: site.id,
        name: site.name,
        domain: url.hostname,
        tier: tiered.tier,
        updateMode: "auto"
    }
}

const SEED_DERIVE_RETRY_MS = 24 * 60 * 60 * 1000
const SEED_DERIVE_STAMPS_KEY = "seedListDerivedAt"
const derivingSeeds = new Set<string>()

// The user's visit to a site they already track as recognition-only, or added as on-visit, is what gives it a
// list back. This runs without a click, so it asks for nothing: no host access means nothing happens, and a
// site whose list could not be worked out is left alone for a day rather than checked again on every chapter
// page. Why it could not is kept for the fix-it page. A site that changed while it was checked was not judged at
// all, so nothing is kept and the next visit checks it again.
export async function deriveSeedListOnVisit(tabId: number, rawUrl: string): Promise<void> {
    const url = parseUrl(rawUrl)
    if (!url) return
    const seed = await findUpgradeableSeed(url)
    const site = seed ? undefined : await findOnVisitUserSite(url)
    const target = seed ?? site
    if (!target) return healSourceOnVisit(tabId, url)
    if (derivingSeeds.has(target.id) || !(await hasAccess([`${url.origin}/*`]))) return
    derivingSeeds.add(target.id)
    try {
        const stored = await browser.storage.local.get(SEED_DERIVE_STAMPS_KEY)
        const stamps = (stored[SEED_DERIVE_STAMPS_KEY] ?? {}) as Record<string, number>
        if (Date.now() - (stamps[target.id] ?? 0) < SEED_DERIVE_RETRY_MS) return
        const signals = await readerPageSignals(tabId, url)
        if (!signals) return
        await browser.storage.local.set({ [SEED_DERIVE_STAMPS_KEY]: { ...stamps, [target.id]: Date.now() } })
        const result = seed ? await deriveSeedList(seed, url, signals, true) : await reprobeOnVisitSite(target, url)
        if (!result.ok && result.reason === "changed") return await forgetDeriveStamp(target.id)
        await noteListReadResult(target.id, result.ok ? undefined : result.message).catch(() => undefined)
        if (!result.ok) diag.info("add-site", `no chapter list derived for ${target.id}`, { reason: result.reason })
    } finally {
        derivingSeeds.delete(target.id)
    }
}

async function forgetDeriveStamp(sourceId: string): Promise<void> {
    const stored = await browser.storage.local.get(SEED_DERIVE_STAMPS_KEY)
    const { [sourceId]: _stamp, ...rest } = (stored[SEED_DERIVE_STAMPS_KEY] ?? {}) as Record<string, number>
    await browser.storage.local.set({ [SEED_DERIVE_STAMPS_KEY]: rest })
}

// The tab's page, only while it is still the chapter page being asked about and looks like a reader.
async function readerPageSignals(tabId: number, url: URL): Promise<CaptureSignals | undefined> {
    const signals = await captureTabSignals(tabId)
    const seen = signals ? parseUrl(signals.url) : undefined
    if (!signals || seen?.origin !== url.origin || seen.pathname !== url.pathname) return undefined
    return looksLikeReaderPage(signals) ? signals : undefined
}

const HEAL_RETRY_MS = 24 * 60 * 60 * 1000
const HEAL_STAMPS_KEY = "profileHealAttemptAt"
const healingSources = new Set<string>()

// The highest chapter number the library holds for this title on this source, if any.
async function storedLatestChapter(sourceId: string, sourceMangaId: string): Promise<number | undefined> {
    const rows = await db.manga.where("sourceId").equals(sourceId).toArray()
    const numbers = rows
        .filter(row => row.sourceMangaId === sourceMangaId)
        .map(row => row.latestChapterNumber)
        .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    return numbers.length > 0 ? Math.max(...numbers) : undefined
}

// Work out a degraded site's list again from the chapter page in front of the user, held to the evidence a
// seed's first list is, plus one more check: the new list has to reach the latest chapter the library already
// has for this title, because a list that stops short of it would hide every new chapter after it.
async function healSource(target: HealTarget, url: URL, signals: CaptureSignals): Promise<SourceAddResult> {
    const source = sourceRegistry.get(target.profile.id)
    const identity = source?.parseMangaUrl?.(url) ?? undefined
    if (!source || !identity) {
        return fail("unverified", "This page doesn't say which title it belongs to, so try a different chapter.")
    }
    const derived = draftedList(target.profile, signals, identity.sourceMangaId)
    if (!derived) return fail("not-reader", "Couldn't work out this site's chapter list from this page.")
    const candidate = healCandidate(target, derived)
    if (!candidate) return fail("unsupported", "Couldn't work out this site's chapter list from this page.")

    const stored = await storedLatestChapter(target.profile.id, identity.sourceMangaId)
    const known = Math.max(stored ?? -1, chapterNumberAt(candidate, url) ?? -1)
    const tiered = await probeListTier(candidate, identity.mangaUrl, true, known)
    if (!tiered.ok) return describeProbeFailure(tiered.report)
    const chapters = tiered.report.chapters
    if (tiered.tier === "on-visit" || !seedListHoldsUp(candidate, source, url, identity, chapters)) {
        return fail("unverified", "Found this title's page but no chapter list in it, so the earlier list is kept.")
    }
    if (stored !== undefined) {
        const listed = (chapters ?? []).map(chapter => chapter.sortKey).filter(n => Number.isFinite(n))
        if (listed.length === 0 || Math.max(...listed) < stored) {
            return fail(
                "unverified",
                "The list this page leads to ends below the latest chapter you already have, so the earlier list is kept."
            )
        }
    }
    if (!(await saveHealedRecipe(target, derived, tiered.tier))) {
        return fail("unsupported", "This site changed meanwhile.")
    }
    return {
        ok: true,
        id: target.profile.id,
        name: target.profile.name,
        domain: url.hostname,
        tier: tiered.tier,
        updateMode: "auto"
    }
}

// The user's visit to a site whose list the update checks found degraded or broken is what repairs it. Like the
// seed upgrade it asks for nothing: no host access means nothing happens, a site is tried at most once a day,
// and the outcome is kept with the site's health for the fix-it page. A healthy site is never re-drafted.
export async function healSourceOnVisit(tabId: number, url: URL): Promise<void> {
    const target = await findHealableSource(url)
    const id = target?.profile.id
    if (!target || !id || healingSources.has(id) || !(await hasAccess([`${url.origin}/*`]))) return
    healingSources.add(id)
    try {
        const stored = await browser.storage.local.get(HEAL_STAMPS_KEY)
        const stamps = (stored[HEAL_STAMPS_KEY] ?? {}) as Record<string, unknown>
        const last = stamps[id]
        const since = Date.now() - (typeof last === "number" && Number.isFinite(last) ? last : 0)
        if (since >= 0 && since < HEAL_RETRY_MS) return
        const signals = await readerPageSignals(tabId, url)
        if (!signals) return
        await browser.storage.local.set({ [HEAL_STAMPS_KEY]: { ...stamps, [id]: Date.now() } })
        const result = await healSource(target, url, signals)
        await recordHealAttempt(id, Date.now(), result.ok ? undefined : result.message).catch(() => undefined)
        if (result.ok) diag.info("add-site", `chapter list repaired for ${id}`, { tier: result.tier })
        else diag.info("add-site", `chapter list not repaired for ${id}`, { reason: result.reason })
    } finally {
        healingSources.delete(id)
    }
}

// The switched-off library site this page belongs to, unless a source that is being read already claims it.
async function offSiteFor(
    url: URL,
    known: ReturnType<typeof knownSourceFor>
): Promise<{ id: string; patterns: string[] } | undefined> {
    if (known && !(await lacksSiteAccess(known.manifest.id))) return undefined
    return switchedOffSiteFor(url)
}

export async function detectSource(request: { url: string; tabId?: number | undefined }): Promise<SourceDetectResult> {
    // A worker woken by this very message has not necessarily re-registered the added sites yet.
    await userSourcesReady()
    const url = parseUrl(request.url)
    if (!url) return { status: "none" }
    const tabId = request.tabId
    await learnSiteChapterAddress(url, { tabId })
    const known = knownSourceFor(url)
    const upgrade = known ? await findUpgradeableSeed(url) : undefined
    const off = upgrade ? undefined : await offSiteFor(url, known)
    const notOn = upgrade ?? off
    if (notOn) turnedOnSites.delete(notOn.id)
    if (off) {
        return { status: "off", name: await labelForSource(off.id), permissionOrigins: off.patterns }
    }
    const mode = known ? updateModeOf(known.manifest.id) : undefined
    const knownResult: SourceDetectResult = known
        ? {
              status: "known",
              name: await labelForSource(known.manifest.id),
              ...(mode ? { updateMode: await updateModeHere(mode, isTabListSource(known.manifest.id)) } : {})
          }
        : { status: "none" }
    if (known && !upgrade) return knownResult
    if (!upgrade && !isAddableSiteUrl(url)) return { status: "none" }
    if (!looksLikeChapterUrl(request.url)) return knownResult

    // Inspect the page only when host access is already held; otherwise infer from the URL alone
    // and let the user's click request access.
    const pattern = `${url.origin}/*`
    let signals: CaptureSignals = { url: request.url, links: [], images: [] }
    const tab = await resolveTab(request.url, request.tabId)
    if (tab && (await hasAccess([pattern]))) {
        const captured = await captureTabSignals(tab.id)
        if (captured && stillOnValidatedOrigin(captured.url, url, upgrade?.id)) signals = captured
    }
    const draft = await draftFor(signals, upgrade)
    // A site already in the library is never offered as one that can't be added: its titles are still tracked
    // from its pages, only the upgrade to update checks is not possible from this one.
    if (!draft || (upgrade && !draft.matchOk)) return knownResult
    const profile = draft.profile as { name: string; domains: string[]; origin: string; origins: string[] }
    return {
        status: "found",
        name: profile.name,
        domain: profile.domains[0] ?? url.hostname,
        origin: profile.origin,
        matchOk: draft.matchOk,
        upgrade: upgrade !== undefined,
        permissionOrigins: profile.origins
    }
}

export async function addSourceFromTab(request: {
    url: string
    tabId?: number | undefined
    grantedOrigins?: readonly string[] | undefined
}): Promise<SourceAddResult> {
    const url = parseUrl(request.url)
    if (!url) return fail("unsupported", "This page can't be added as a site.")
    // The add flow owns giving back whatever access this add obtained. The popup requests the access
    // itself (its user gesture is needed for the prompt) and names the origins it was given with grantedOrigins;
    // revoking here, on every failed add, means a popup that was closed mid-add cannot leave a grant behind.
    // Access that was already held before the add is never revoked, and only the site's own two addresses are.
    // The add counts as running from here, before anything waits, so a failing add of the same site never takes
    // back access this one was given.
    const pattern = `${url.origin}/*`
    const ownAddresses = [pattern, siblingPattern(url)]
    const grantedNow: string[] = ownAddresses.filter(origin => request.grantedOrigins?.includes(origin))
    const siteId = siteIdForHost(url.hostname)
    const settle = trackGrants(siteId, grantedNow)
    const giveBack = async (patterns: string[], exceptId: string): Promise<void> => {
        settle()
        await giveBackSiteAccess(siteId, patterns, exceptId)
    }
    try {
        return await addFromPage({ request, url, pattern, grantedNow, giveBack })
    } catch (error) {
        await giveBack(grantedNow, "").catch(() => undefined)
        throw error
    } finally {
        settle()
    }
}

// Access an add or turn-on of the site obtained and no longer needs goes back, unless another one of the same site
// is still running: it passes to that one, which gives it back when it ends. One that starts while the stored
// sites are read still gets it, because the check is made again right before anything is revoked. So does the site
// itself (exceptId, which does not count as using the access) when it is turned on from somewhere else by then, also
// before that has registered it.
async function giveBackSiteAccess(siteId: string, patterns: string[], exceptId: string): Promise<void> {
    if (patterns.length === 0) return
    const passedToRunningAdd = (): boolean => {
        const running = [...(grantsInFlight.get(siteId) ?? [])][0]
        if (!running) return false
        running.push(...patterns.filter(granted => !running.includes(granted)))
        return true
    }
    await holdSiteAdd(siteId, async () => {
        if (passedToRunningAdd()) return
        await revokeOriginsNotUsedByOthers(
            patterns,
            id => turnedOnSites.has(id) || (id !== exceptId && isProfileSource(id)),
            passedToRunningAdd
        )
    })
}

async function addFromPage({
    request,
    url,
    pattern,
    grantedNow,
    giveBack
}: {
    request: { url: string; tabId?: number | undefined }
    url: URL
    pattern: string
    grantedNow: string[]
    giveBack: (patterns: string[], exceptId: string) => Promise<void>
}): Promise<SourceAddResult> {
    await userSourcesReady()
    const known = knownSourceFor(url)
    // A recognition-only seeded stand-in may be replaced by a working source; nothing else known may.
    const upgrade = known ? await findUpgradeableSeed(url) : undefined
    const abort = async (result: SourceAddResult): Promise<SourceAddResult> => {
        await giveBack(grantedNow, upgrade?.id ?? "")
        return result
    }
    // On success, access asked for that the site does not use (the twin address it does not cover) goes back.
    const giveBackUnused = async (used: string[], siteId: string): Promise<void> => {
        await giveBack(
            grantedNow.filter(granted => !used.includes(granted)),
            siteId
        )
    }
    if (known && !upgrade) {
        return abort(
            fail(
                "unsupported",
                !isProfileSource(known.manifest.id)
                    ? "This site is already supported."
                    : matchesSourceDomain(url.hostname, sourceRegistry.get(known.manifest.id)?.manifest.domains ?? [])
                      ? "This site is already added."
                      : OTHER_ADDRESS_MESSAGE
            )
        )
    }
    if (!upgrade && !isAddableSiteUrl(url)) return abort(fail("unsupported", "This page can't be added as a site."))
    if (!upgrade && (await offSiteFor(url, known))) {
        return abort(
            fail(
                "unsupported",
                "This site is already in your library but turned off. Turn it on from the StoryHoard button instead."
            )
        )
    }
    const tab = await resolveTab(request.url, request.tabId)
    if (!tab) return abort(fail("tab", "Open the page you want to add and try again."))

    // Reading the page and checking the site both need host access, so it is requested first,
    // from the user's click. Without it nothing is captured, probed, stored or registered.
    const access = await ensureAccess([pattern])
    if (access === "denied") return abort(fail("permission", "Permission is needed to read this site."))
    if (access === "granted" && !grantedNow.includes(pattern)) grantedNow.push(pattern)

    const signals = await captureTabSignals(tab.id)
    if (!signals) {
        return abort(fail("unreadable", "Couldn't read this page. Reload it, let it finish loading, and try again."))
    }
    if (!stillOnValidatedOrigin(signals.url, url, upgrade?.id)) {
        return abort(fail("tab", "The page changed while it was being read. Open it again and try again."))
    }
    if (upgrade) {
        const derived = await deriveSeedList(upgrade, url, signals)
        if (!derived.ok) return abort(derived)
        turnedOnSites.add(upgrade.id)
        await approveSiteOrigins([pattern]).catch(() => undefined)
        await clearAddAvailableBadge(tab.id).catch(() => undefined)
        await injectPanelForTab(tab.id, request.url).catch(() => false)
        await giveBackUnused([pattern, ...upgrade.origins, ...(upgrade.imageOrigins ?? [])], upgrade.id)
        return derived
    }
    const draft = await draftOf(signals)
    if (draft === "unclear") {
        return abort(
            fail("not-reader", "This page doesn't say which chapter it shows. Open another chapter and try again.")
        )
    }
    if (!draft) {
        return abort(
            fail("not-reader", "This doesn't look like a chapter page. Open a chapter you are reading and try again.")
        )
    }
    const parsed = parseProfile(draft.profile)
    if (!parsed.ok) return abort(fail("unsupported", "This site can't be added."))
    const draftProfile = parsed.profile
    // The id is the host without "www.", so a second add of the same site from its other address
    // (with or without www) lands on an id that is already taken and must not overwrite that source.
    if (sourceRegistry.get(draftProfile.id)) {
        return abort(
            fail(
                "unsupported",
                isProfileSource(draftProfile.id) ? OTHER_ADDRESS_MESSAGE : "This site is already supported."
            )
        )
    }
    if (draftProfile.origin !== url.origin || !validateProfileScope(draftProfile)) {
        return abort(fail("unsupported", "This site can't be added."))
    }

    const open = chapterNumberAt(draftProfile, url)
    let tiered = await probeListTier(draftProfile, draft.seriesUrl, false, open)
    if (draft.otherSeries && (!tiered.ok || tiered.tier === "on-visit")) {
        const { url: seriesUrl, template } = draft.otherSeries
        const other = await probeListTier(
            { ...draftProfile, series: { ...draftProfile.series, urlTemplate: template } },
            seriesUrl,
            false,
            open
        )
        if (other.ok && (!tiered.ok || other.tier !== "on-visit")) tiered = other
    }
    if (!tiered.ok) return abort(describeProbeFailure(tiered.report))
    const { tier } = tiered

    // The probe may swap in a mirror origin; whatever it settled on is held to the same scope.
    let profile: SiteProfile = tier === "fetch" ? tiered.report.profile : { ...tiered.report.profile, listSource: tier }
    if (!validateProfileScope(profile)) return abort(fail("unsupported", "This site can't be added."))
    const needed = [...profile.origins, ...(profile.imageOrigins ?? [])]
    if (!(await hasAccess(needed))) {
        if ((await ensureAccess(needed)) === "denied") {
            // The background has no user gesture to prompt from, so an origin the popup did not ask for (the
            // site's www twin) cannot be asked for here. The page's own address is what the user granted, so
            // the source covers that address alone: a profile claiming an origin it does not hold would not
            // re-register on restart.
            const ownAddress: SiteProfile = {
                ...profile,
                domains: [url.hostname],
                origins: [`https://${url.hostname}/*`]
            }
            if (!validateProfileScope(ownAddress) || !(await hasAccess(ownAddress.origins))) {
                return abort(fail("permission", "Permission is needed to read this site."))
            }
            profile = ownAddress
        } else {
            grantedNow.push(...needed)
        }
    }

    // Persist first, then register: a row that cannot be saved must never leave a live source, a
    // host grant or orphaned library rows behind. A registration that then fails removes the row it
    // just wrote. An add of the same site from its other address may have finished while this one was
    // probing, so the checks above are made again under the site's lock, which both adds hold.
    const saved = await holdSiteAdd(profile.id, async (): Promise<SourceAddResult | undefined> => {
        let stored = false
        try {
            const existing = sourceRegistry.get(profile.id)
                ? profile.id
                : (await db.archProfiles.get(profile.id))
                  ? profile.id
                  : await existingSourceIdFor(url)
            if (existing !== undefined) {
                const bundled = sourceRegistry.get(existing) !== undefined && !isProfileSource(existing)
                return fail("unsupported", bundled ? "This site is already supported." : OTHER_ADDRESS_MESSAGE)
            }
            // A failing add of the same site may have given back the access this one rests on while it probed.
            if (!(await hasAccess([...profile.origins, ...(profile.imageOrigins ?? [])]))) {
                return fail("permission", "Permission is needed to read this site.")
            }
            await putArchProfile(profile.id, profile, "user")
            stored = true
            let registered = false
            try {
                registered = registerProfile(profile)
            } catch (error) {
                console.error("[StoryHoard] Registering the added site failed", error)
            }
            if (!registered) {
                await deleteArchProfile(profile.id).catch(() => undefined)
                return fail("unsupported", "This site is already supported.")
            }
            return undefined
        } catch (error) {
            console.error("[StoryHoard] Saving the added site failed", error)
            if (stored) await deleteArchProfile(profile.id).catch(() => undefined)
            return fail("unsupported", "Couldn't save this site. Try again.")
        }
    })
    if (saved) return abort(saved)
    await forgetCoverLookups(profile.id)
    // The user added this site, so it stays theirs to read even when its access came from the
    // "Detect on all sites" grant (see site-approvals.ts).
    await approveSiteOrigins([...profile.origins, ...(profile.imageOrigins ?? [])]).catch(() => undefined)
    await clearAddAvailableBadge(tab.id).catch(() => undefined)
    const moved = await carryDetectedTitlesOver(url, profile.id, true)
    // Only a move that brought the chapter on screen along records the visit; any other title moving over
    // leaves the popup to capture the page.
    const carriedOver = moved > 0 && (await movedChapterOnScreen(profile.id, request.url))
    // The page is already open and finished loading, so no navigation event will bring the panel up. If
    // the observe-only panel is showing, this one replaces it with the followed panel.
    await injectPanelForTab(tab.id, request.url).catch(() => false)
    void joinOpenTabs(profile.id, { tabId: tab.id, url: request.url }).catch(() => undefined)
    await giveBackUnused([...profile.origins, ...(profile.imageOrigins ?? [])], profile.id)
    return {
        ok: true,
        id: profile.id,
        name: profile.name,
        domain: profile.domains[0] ?? url.hostname,
        tier,
        updateMode: await updateModeHere(tier === "on-visit" ? "on-visit" : "auto", tier === "tab"),
        ...(carriedOver ? { carriedOver: true as const } : {})
    }
}

// Sites a turn-on worked for, or that were given their chapter list, since they were last seen without it. Another try
// that fails afterwards, from a second popup, leaves the site its access.
export const turnedOnSites = new Set<string>()

const NOT_OFF: SourceTurnOnResult = { ok: false, reason: "not-off", message: "This site is not turned off." }

// Turn a switched-off library site back on from one of its pages. The popup has already asked for the access
// from the user's click; this only checks it is held, records it as the user's choice (as the fix-it page's
// Turn on does), registers the stored row under its own id so the titles filed under it carry on, and puts the
// panel on the page, which finished loading before the site was on.
// grantedOrigins: the origins among them whose access the click was given, not held before it. Those the site does
// not end up reading from go back here, so a popup closed meanwhile leaves none behind; access held before the
// click, or that another site uses, stays.
export async function turnOnSiteFromTab(request: {
    url: string
    tabId?: number | undefined
    grantedOrigins?: readonly string[] | undefined
}): Promise<SourceTurnOnResult> {
    const url = parseUrl(request.url)
    if (!url) return NOT_OFF
    const siteId = siteIdForHost(url.hostname)
    const grantedNow = [...(request.grantedOrigins ?? [])]
    const settle = trackGrants(siteId, grantedNow)
    let turnedOn = false
    try {
        const result = await turnOnFromPage(request, url)
        turnedOn = result.ok
        if (result.ok) turnedOnSites.add(result.id)
        return result
    } finally {
        const site = turnedOn ? undefined : await storedSiteFor(url).catch(() => undefined)
        settle()
        await giveBackSiteAccess(siteId, grantedNow, site?.id ?? "").catch(() => undefined)
    }
}

async function turnOnFromPage(
    request: { url: string; tabId?: number | undefined },
    url: URL
): Promise<SourceTurnOnResult> {
    await userSourcesReady()
    let off = await offSiteFor(url, knownSourceFor(url))
    // A site that stayed registered while its access was missing is on as soon as the click is given that access,
    // even while a second source on its host is still off.
    if (!off || !(await hasAccess(off.patterns))) off = (await storedSiteFor(url, "on")) ?? off
    if (!off) return NOT_OFF
    if (!(await hasAccess(off.patterns))) {
        return { ok: false, reason: "permission", message: "Permission is needed to read this site." }
    }
    await approveSiteOrigins(off.patterns)
    await registerStoredArchProfiles({ onlyUnresolved: true })
    await forgetCoverLookups(off.id)
    if (!isProfileSource(off.id) || (await lacksSiteAccess(off.id))) {
        return { ok: false, reason: "failed", message: "This site couldn't be turned on. Try again." }
    }
    const moved = await carryDetectedTitlesOver(url, off.id)
    const carriedOver = moved > 0 && (await movedChapterOnScreen(off.id, request.url))
    const tab = await resolveTab(request.url, request.tabId)
    if (tab) {
        await clearAddAvailableBadge(tab.id).catch(() => undefined)
        await injectPanelForTab(tab.id, request.url).catch(() => false)
    }
    void joinOpenTabs(off.id, tab && { tabId: tab.id, url: request.url }).catch(() => undefined)
    return {
        ok: true,
        id: off.id,
        name: await labelForSource(off.id),
        updateMode: await updateModeHere(updateModeOf(off.id) ?? "auto", isTabListSource(off.id)),
        ...(carriedOver ? { carriedOver: true as const } : {})
    }
}

// Titles the observe-only panel tracked on this site before it was followed move under the source it now has,
// so following carries the reading history over instead of starting a second copy. Returns how many moved.
// A linked account still holds each title under its detected id, so the old id goes out as a removal or the
// next sync would bring it back as a second source for the same site.
// isNew: the site was added now. A title it had before it was removed can be named after the language or volume it was
// read in, which is not the name the site gives now. A season keeps the name it has: another device can have it so.
export async function carryDetectedTitlesOver(url: URL, sourceId: string, isNew = false): Promise<number> {
    let moved = 0
    try {
        moved += await moveTitlesUnder(detectedSourceIdFor(url.hostname), sourceId)
        if (isNew) moved += await moveTitlesUnder(sourceId, sourceId, { only: isRenamedOnAdd })
        await joinOlderNames(sourceId)
    } catch (error) {
        console.warn("[StoryHoard] Moving detected titles to the followed site failed", error)
    }
    return moved
}

const isRenamedOnAdd = (title: LibraryManga) => isNamedByFolder(title) && !canHaveOlderName(title)

// Moves the titles a site has under one source id to the ids the site gives them now. The account keeps the old ones
// until told so, and a device that has not added the site would pull both.
export function moveTitlesUnder(from: string, to: string, options: PromoteOptions = {}): Promise<number> {
    return moveTitles(from, to, identifyUnder(to), options)
}

// A series that came here under a second name from a device on a release up to 0.35.3 is one title again. `joined`: see
// olderNamesOn.
export async function joinOlderNames(sourceId: string, options: PromoteOptions = {}, joined?: string): Promise<number> {
    const older = await olderNamesOn(sourceId, joined)
    const only = ({ id }: LibraryManga) => older.has(id)
    return older.size > 0 ? moveTitles(sourceId, sourceId, (_, { id }) => older.get(id), { ...options, only }) : 0
}

async function moveTitles(
    from: string,
    to: string,
    identify: PromotedIdentity,
    options: PromoteOptions
): Promise<number> {
    let moved = 0
    // Each old id is noted before the next title moves: the browser can stop the background in between, and without the
    // note the sync takes what the account still has under it for a copy of its own.
    const note = async (old: string, id: string) => {
        moved++
        await recordNewId(old, id).catch(() => undefined)
    }
    await promoteDetectedManga(from, to, identify, note, options)
    return moved
}

async function movedChapterOnScreen(sourceId: string, pageUrl: string): Promise<boolean> {
    const firstPages = firstPagesOf(new URL(pageUrl).pathname).map(path => new URL(path, pageUrl).toString())
    const urls = [...new Set([pageUrl, chapterUrlWithoutPage(pageUrl), ...firstPages])]
    const rows = await db.chapters.where("url").anyOf(urls).toArray()
    return rows.some(row => row.sourceId === sourceId)
}

const SITES_READ_LIMIT_MS = 5000

// A page waiting for the stored sites is told they could not be read when the database never answers.
async function withinTime<T>(read: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The sites you added could not be read")), SITES_READ_LIMIT_MS)
    })
    return Promise.race([read(), late]).finally(() => clearTimeout(timer))
}

// An added site stays registered while its access is missing, so its titles keep their source.
async function labelsForPages(): Promise<SourceLabelInfo[]> {
    return Promise.all(
        (await listSourceLabels()).map(async info => ({
            ...info,
            registered: info.registered && !(await lacksSiteAccess(info.id))
        }))
    )
}

export const addSourceHandlers: HandlerMap = {
    "source:detect": async request => detectSource(request),
    // Only the extension's own pages may follow a site (the sender gate refuses it from a web page, which
    // can draw over anything it shows): the toolbar popup names the tab it was opened over.
    "source:add-from-tab": async (request, ctx) => {
        if (fromContentScript(ctx)) throw new Error("Not allowed")
        return addSourceFromTab(request)
    },
    "source:turn-on": async (request, ctx) => {
        if (fromContentScript(ctx)) throw new Error("Not allowed")
        return turnOnSiteFromTab(request)
    },
    "source:list": async (): Promise<AddedSource[]> => {
        await userSourcesReady()
        return listImportedProfiles()
    },
    // Profile sources that keep a title tracked but cannot list chapters, so the library and Updates
    // pages can say new chapters are not auto-detected for them.
    "source:tracking-only": async (): Promise<string[]> => {
        await userSourcesReady()
        return trackingOnlySourceIds()
    },
    "source:host-origins": async (request): Promise<string[]> => {
        const registered = await userSourcesRegistered()
        return withinTime(async () => {
            if (!registered || (request.of ?? "registered") !== "registered") await registerReturnedSites()
            return profileHostOrigins(request.of)
        })
    },
    "source:remove": async request => ({ removed: await deleteImportedProfile(request.id) }),
    "source:labels": async (): Promise<SourceLabelInfo[]> => {
        await userSourcesReady()
        return labelsForPages()
    },
    "source:rename": async (request, ctx) => {
        if (!fromExtensionPage(ctx)) throw new Error("Not allowed")
        await userSourcesReady()
        await setSourceName(request.id, request.name)
        return labelsForPages()
    },
    "source:move": async (request, ctx) => {
        if (!fromExtensionPage(ctx)) throw new Error("Not allowed")
        await userSourcesReady()
        await moveSource(request.id, request.to)
        return labelsForPages()
    }
}
