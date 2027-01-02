// User-added sources. Profiles persist in the Dexie `archProfiles` store, so they survive
// restarts and flow into backup/export like real data, and are re-registered into the live
// registry on every startup. They are created by the typed source:* handlers (add-source-handlers.ts).

import {
    CHAPTER_WORDS,
    createBoundedRequestClient,
    matchesSourceDomain,
    type FetchFunction,
    type SourceAdapter,
    type SourceContext
} from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import {
    deriveChapterShape,
    firstPagesOf,
    isBehindSeries,
    isLanguageFolder,
    isNameOfSeries,
    isNonReaderSeries,
    isPageOfOneSeries,
    isPieceOfSeries,
    labelledChapter,
    looksLikeReaderPage,
    profileListsChapters,
    parseProfile,
    type CaptureSignals,
    type ListSource,
    foldersOfSite,
    inFoldersOfSite,
    type SiteProfile
} from "@amr/source-engine"
import { db, type ArchProfileOrigin, type StoredArchProfile, type LibraryManga } from "../../core/db/database"
import {
    deleteArchProfile,
    isSoundChapterShape,
    listArchProfileRows,
    MAX_LEARNED_CHAPTERS,
    replaceArchProfileRecipe,
    seedRowShapes,
    storeDerivedSeedList,
    storeLearnedSiteAddress,
    storeReprobedSiteProfile
} from "../../core/repositories/sources"
import { forgetCoverLookups } from "../../core/repositories/covers"
import { canonical, isCommittedSeedProfile, seedIsBundled } from "./seed-profiles"
import { getSettings } from "../../settings"
import {
    forgetSiteOrigins,
    holdsChosenAccess,
    noteSiteAccess,
    readChosenAccess,
    sitesAllowedByReader
} from "./site-approvals"
import { revokeSiteSessions } from "./site-session"
import { onSourceDomain, validateProfileScope, withoutWww } from "./source-scope"
import type { UpdateMode } from "./update-mode"
import {
    chaptersForLanguage,
    clearExtraSourceOrigins,
    findSource,
    getSourceById,
    setExtraSourceOrigins,
    wrapFetch
} from "./sources"
import { forgetNames, scheduleChapterListRefresh } from "../updates"
import { fetchChapterHtmlViaTab } from "./tab-fetch"
import { chaptersFromPage, detectedTitleLinks, titleAt } from "./title-on-site"
import { diag } from "../../core/log"
import { seriesAddressesOf, seriesKeyOfChapterAddress, seriesKeyOfSeriesAddress } from "./chapter-address"
import { forgetOpened, noteFixedEnding, readingEveryForm } from "./every-chapter-form"
import { noteFoldersOfSite, siteAdapterOf } from "./series-folder"
import { forgetProfileHealth, isDegradedHealth, readProfileHealth, type ProfileHealth } from "./profile-health"

// The adapters this module registered from a profile (as opposed to bundled ones), by source id.
// Tracked by adapter identity, not just id, so a profile id that was later overwritten in the
// registry by a bundled adapter is never mistaken for profile-backed. Profile-backed sources have
// no getChapterListUrl, but their listChapters is the only way to fill the chapter dropdown and
// detect new chapters, so they refresh through the standard list path.
const profileAdapters = new Map<string, SourceAdapter>()

// Profile ids registered WITHOUT a chapter list (recognition-only seeds). They keep a library row
// resolving and trackable, but listChapters returns nothing, so new chapters are never detected.
const trackingOnlyIds = new Set<string>()

// How each registered profile source gets its chapter list (see ListSource); absent means "fetch".
const listSources = new Map<string, ListSource>()

// Profile sources whose chapter numbers are read from the link text, not the URL (numberSource text/title).
const textNumberedIds = new Set<string>()

// Selectors a profile gives for the chapter list its site renders in the page (list.renderedSelectors).
type RenderedSelectors = NonNullable<NonNullable<SiteProfile["list"]>["renderedSelectors"]>
const renderedSelectorsById = new Map<string, RenderedSelectors>()

export function isProfileSource(id: string): boolean {
    const adapter = profileAdapters.get(id)
    return adapter !== undefined && getSourceById(id) === adapter
}

// True when `id` resolves to a registered adapter that is NOT profile-backed, i.e. a bundled one.
function resolvesToBundledAdapter(id: string): boolean {
    return getSourceById(id) !== undefined && !isProfileSource(id)
}

// The sideload "Classic reader" build (VITE_ARCH_TRACK=A) renders page images itself; the shipped
// engine never does.
function isArchBuild(): boolean {
    return import.meta.env.VITE_ARCH_TRACK === "A"
}

// A shipped build never scrapes page images, whatever a stored or restored format-1 profile says:
// drop the image extraction recipe, the image hosts and the "pages" capability before the adapter
// is built, so resolveChapter stays inert and no image host joins the request scope.
function withoutImageExtraction(profile: SiteProfile): SiteProfile {
    const stripped: SiteProfile = { ...profile }
    delete stripped.pages
    delete stripped.imageOrigins
    const capabilities = profile.capabilities.filter(c => c !== "pages")
    stripped.capabilities = capabilities.length > 0 ? capabilities : ["chapters"]
    return stripped
}

// "https://site.example/" -> "https://site.example", so every origin comparison and URL built from
// profile.origin sees the bare origin the scope check validated.
function bareOrigin(origin: string): string {
    try {
        return new URL(origin).origin
    } catch {
        return origin
    }
}

// Register a profile into the live registry. Refuses (returns false) when its id already resolves
// to a bundled adapter: a stored or restored profile must never displace a shipped adapter.
// The https site patterns each registered profile source reads from. A seeded site registers without
// them (so its library rows keep resolving), and the shipped build grants none, so until the user turns
// the site back on it is not checked: its titles are listed as needing their site reconnected.
const siteAccessPatterns = new Map<string, string[]>()

export function siteAccessPatternsOf(id: string): readonly string[] | undefined {
    return siteAccessPatterns.get(id)
}

// True for a registered profile source the user has not given access to. Bundled adapters, which hold
// their access from the manifest, are never reported.
export async function lacksSiteAccess(id: string, isChosen = holdsChosenAccess): Promise<boolean> {
    const patterns = siteAccessPatterns.get(id)
    if (!patterns || patterns.length === 0) return false
    return !(await isChosen(patterns))
}

// learnedShapes: chapter patterns the site learned besides the profile's own; its pages of every shape are
// recognised. A site an earlier release drafted reads every form of its chapter address, and what it read before.
export function registerProfile(stored: SiteProfile, learnedShapes: readonly string[] = []): boolean {
    const profile = readingEveryForm(stored)
    const drafted = profile === stored ? undefined : stored.match.chapter
    const otherChapterShapes = drafted === undefined ? learnedShapes : [...learnedShapes, drafted]
    if (resolvesToBundledAdapter(profile.id)) {
        console.warn(`[StoryHoard] Not registering profile "${profile.id}": it collides with a bundled source`)
        return false
    }
    const base = isArchBuild() ? profile : withoutImageExtraction(profile)
    const effective = { ...base, origin: bareOrigin(base.origin) }
    const adapter = siteAdapterOf(effective, otherChapterShapes)
    sourceRegistry.upsert(adapter)
    setExtraSourceOrigins(effective.id, [...effective.origins, ...(effective.imageOrigins ?? [])])
    profileAdapters.set(effective.id, adapter)
    siteAccessPatterns.set(
        effective.id,
        effective.origins.filter(pattern => pattern.startsWith("https://"))
    )
    listSources.set(effective.id, effective.listSource ?? "fetch")
    if (effective.numberSource === "text" || effective.numberSource === "title") textNumberedIds.add(effective.id)
    else textNumberedIds.delete(effective.id)
    if (effective.list?.renderedSelectors) renderedSelectorsById.set(effective.id, effective.list.renderedSelectors)
    else renderedSelectorsById.delete(effective.id)
    // An "on-visit" source has a list pattern but is never read in the background, so for update
    // checks it is tracking-only: its chapters are recorded from the page when the user opens the site.
    if (profileListsChapters(effective) && effective.listSource !== "on-visit") trackingOnlyIds.delete(effective.id)
    else trackingOnlyIds.add(effective.id)
    return true
}

// How a registered profile source learns about new chapters: "auto" (a background fetch or a rendered
// tab on the update schedule), "on-visit" (only from the user's own tab; also every list-less
// recognition-only source), or undefined when `id` is not a profile source.
export function updateModeOf(id: string): UpdateMode | undefined {
    if (!isProfileSource(id)) return undefined
    return trackingOnlyIds.has(id) ? "on-visit" : "auto"
}

// True for a profile source whose URLs hold only an internal chapter id, so a chapter's number has to
// be read from the page's visible text.
export function isTextNumberedSource(id: string): boolean {
    return isProfileSource(id) && textNumberedIds.has(id)
}

// The CSS selectors a profile source declares for the chapter list rendered in the user's page, if any.
export function renderedSelectorsOf(id: string): RenderedSelectors | undefined {
    return isProfileSource(id) ? renderedSelectorsById.get(id) : undefined
}

// True for a profile source whose chapter list is built in the browser and read by rendering its page
// in a background tab.
export function isTabListSource(id: string): boolean {
    return isProfileSource(id) && listSources.get(id) === "tab"
}

// True for a profile-backed source that cannot list chapters, so its titles are tracked but their
// new chapters are not auto-detected.
export function isTrackingOnlySource(id: string): boolean {
    return trackingOnlyIds.has(id) && isProfileSource(id)
}

export function trackingOnlySourceIds(): string[] {
    return [...trackingOnlyIds].filter(isProfileSource)
}

// Who wrote a stored row. Rows written before the field existed fall back to content: a row that
// is exactly the committed seed profile is a seed row, anything else was added by the user.
export function rowOrigin(row: StoredArchProfile): ArchProfileOrigin {
    if (row.origin === "seed" || row.origin === "user") return row.origin
    return isCommittedSeedProfile(row.profile) ? "seed" : "user"
}

// A seed row is checked against the bundled seed, or like a site the user added when the build has none
// (keeping the id it was seeded under, so its library rows still resolve).
function vouchedBySeed(row: StoredArchProfile): boolean {
    return rowOrigin(row) === "seed" && seedIsBundled()
}

function validateStoredRowScope(row: StoredArchProfile, profile: SiteProfile): boolean {
    return validateProfileScope(profile, { hostDerivedId: rowOrigin(row) !== "seed" })
}

// A seed row the build cannot vouch for, cut down to what a site the user added may reach: the origin's host
// and its www twin. Wildcard, CDN and sister-domain patterns go, and so do image hosts outside that pair. The
// id stays, so the library rows seeded under it still resolve. Undefined when even that fails the scope check.
export function narrowedSeedProfile(profile: SiteProfile): SiteProfile | undefined {
    let host: string
    try {
        host = new URL(profile.origin).hostname.toLowerCase()
    } catch {
        return undefined
    }
    const bare = host.replace(/^www\./, "")
    const domains = [bare, `www.${bare}`]
    const origins = domains.map(domain => `https://${domain}/*`)
    const imageOrigins = (profile.imageOrigins ?? []).filter(pattern => origins.includes(pattern))
    const narrowed: SiteProfile = { ...profile, origin: bareOrigin(profile.origin), domains, origins }
    if (imageOrigins.length > 0) narrowed.imageOrigins = imageOrigins
    else delete narrowed.imageOrigins
    return validateProfileScope(narrowed, { hostDerivedId: false, apexTwin: true }) ? narrowed : undefined
}

// The profile a stored row registers as and asks access for, or undefined when registration must refuse it.
// One answer for both, so the Turn on prompt and the registration never disagree:
//   * the stored row id must equal the profile's own id
//   * a seed row the build vouches for is trusted only while it is byte-equal to the committed seed
//   * any other row must pass validateProfileScope, except that a seed row this build cannot vouch for
//     (written by an older build) is narrowed first rather than refused
function storedRowProfile(row: StoredArchProfile): SiteProfile | undefined {
    const parsed = parseProfile(row.profile)
    if (!parsed.ok || parsed.profile.id !== row.id) return undefined
    const profile = parsed.profile
    if (vouchedBySeed(row)) return isCommittedSeedProfile(profile) ? profile : undefined
    if (validateStoredRowScope(row, profile)) return profile
    return rowOrigin(row) === "seed" ? narrowedSeedProfile(profile) : undefined
}

// The https patterns a stored row reads from once registered, or none when registration would refuse it.
// A restored, imported or synced row is untrusted, so it passes the same checks as registerStoredRows
// before any of its patterns reach a permission prompt or the approval record.
export function storedRowAccessPatterns(row: StoredArchProfile): string[] {
    const profile = storedRowProfile(row)
    if (!profile) return []
    return [...new Set([...profile.origins, ...(profile.imageOrigins ?? [])])].filter(pattern =>
        pattern.startsWith("https://")
    )
}

// True only when the browser already holds host access for every origin the profile will read, and that
// access was the user's choice for this site (not just the "Detect on all sites" grant).
async function holdsHostAccess(profile: SiteProfile, isChosen = holdsChosenAccess): Promise<boolean> {
    return isChosen([...profile.origins, ...(profile.imageOrigins ?? [])])
}

// What the add-site probe contributes to a recognition-only seed. Everything else about the source (id,
// domains, address patterns, series page) stays the committed seed's, so existing library rows keep resolving.
export type DerivedSeedList = Pick<SiteProfile, "list" | "listSource" | "numberSource" | "numberingKind">

// The seed with its derived list applied, or undefined when the stored value is not one this routine could
// have written. It can come back through a backup restore or sync pull, so it is re-checked every time:
// only the four expected fields are read, the merged result must pass the profile schema (which screens the
// regexes), and the pattern must carry the {slug} token, because a list pattern not scoped to its own title
// would invent chapters from other series and fire false "new chapter" notifications.
export function withDerivedList(seed: SiteProfile, derived: unknown): SiteProfile | undefined {
    if (typeof derived !== "object" || derived === null) return undefined
    const { list, listSource, numberSource, numberingKind } = derived as DerivedSeedList
    if (!list || (listSource !== undefined && listSource !== "tab")) return undefined
    if (!list.itemPattern?.includes("{slug}") || list.urlTemplate !== undefined || list.pagination !== undefined) {
        return undefined
    }
    if (list.itemTextPattern !== undefined && !list.itemTextPattern.includes("{slug}")) return undefined
    const parsed = parseProfile({
        ...seed,
        capabilities: [...new Set([...seed.capabilities, "chapters"])],
        list,
        ...(listSource ? { listSource } : {}),
        ...(numberSource ? { numberSource } : {}),
        ...(numberingKind ? { numberingKind } : {})
    })
    return parsed.ok ? parsed.profile : undefined
}

// A seed row without what a visit teaches it: its chapter address and the shapes it learned.
function apartFromLearning(row: StoredArchProfile): string {
    const { profile, learnedChapter: _mark, learnedChapters: _shapes, ...rest } = row
    return canonical([{ ...rest, origin: rowOrigin(row) }, profileApartFromChapter(profile as SiteProfile)])
}

function profileApartFromChapter({ match, ...profile }: SiteProfile): unknown {
    const { chapter: _chapter, ...series } = match
    return { ...profile, match: series }
}

// The row a list is about to be worked out for, to hand back to saveDerivedSeedList. Undefined when it is no
// longer the seed the caller found.
export async function seedRowOf(seed: SiteProfile): Promise<StoredArchProfile | undefined> {
    const row = await db.archProfiles.get(seed.id)
    const current = row && rowOrigin(row) === "seed" ? storedRowProfile(row) : undefined
    if (!current || canonical(profileApartFromChapter(current)) !== canonical(profileApartFromChapter(seed))) {
        return undefined
    }
    return row
}

// Store and register a list derived for a seed row. A chapter address the row learned since is kept beside it.
// "changed" when anything else about the row did: a profile the user imported or restored in the meantime always
// wins. So does a list put there, which is "saved" too when it works: another check of the site got there first.
// "refused" when the row is the same but cannot take this list.
export async function saveDerivedSeedList(
    before: StoredArchProfile,
    derived: DerivedSeedList
): Promise<"saved" | "changed" | "refused"> {
    const withList = (row: StoredArchProfile, list: unknown = derived) => {
        const current = storedRowProfile(row)
        return current && withDerivedList(withSoundChapter(current, row), list)
    }
    let changed = true
    const stored = await storeDerivedSeedList(before.id, derived, row => {
        changed = !storedRowProfile(row) || apartFromLearning(row) !== apartFromLearning(before)
        return !changed && withList(row) !== undefined
    })
    if (!stored && !changed) return "refused"
    const row = await db.archProfiles.get(before.id)
    if (!row) return "changed"
    const merged = withList(row, row.derivedList ?? null)
    const onlyListed = apartFromLearning({ ...row, derivedList: before.derivedList }) === apartFromLearning(before)
    if (!merged || !onlyListed) return "changed"
    return registerProfile(merged, otherLearnedShapes(row, merged)) ? "saved" : "refused"
}

// The profile a seed row registers as: the seed itself, plus its derived list when that is valid and the
// browser holds access to the site. Without access it stays recognition-only rather than dropping out of
// the registry, so its library rows keep resolving.
async function seedRowProfile(seed: SiteProfile, row: StoredArchProfile): Promise<SiteProfile> {
    if (row.derivedList === undefined) return seed
    const merged = withDerivedList(seed, row.derivedList)
    if (!merged) {
        console.warn(`[StoryHoard] Ignoring the derived chapter list stored for "${row.id}": it failed validation`)
        return seed
    }
    return (await holdsChosenAccess([`${bareOrigin(seed.origin)}/*`])) ? merged : seed
}

// Every chapter shape a seed row learned, oldest first, ending with the profile's own, at most
// MAX_LEARNED_CHAPTERS. Each one is re-checked as a sound chapter pattern of that profile, the profile's own too,
// because a restore or pull can write anything there.
function learnedShapesOf(row: StoredArchProfile, profile: SiteProfile): string[] {
    const own = profile.match.chapter
    if (own === undefined) return []
    const others = seedRowShapes(row).filter(
        chapter => chapter !== own && parseProfile({ ...profile, match: { ...profile.match, chapter } }).ok
    )
    return [...others, ...(isSoundChapterShape(own, row) ? [own] : [])].slice(-MAX_LEARNED_CHAPTERS)
}

function otherLearnedShapes(row: StoredArchProfile, profile: SiteProfile): string[] {
    return learnedShapesOf(row, profile).filter(shape => shape !== profile.match.chapter)
}

// The profile with a sound chapter address: its own, else the newest sound shape the row learned, else none (the
// row is then recognised by its series pages). A row pulled or restored from elsewhere can carry an unsound one.
function withSoundChapter(profile: SiteProfile, row: StoredArchProfile): SiteProfile {
    const chapter = profile.match.chapter
    if (chapter === undefined || isSoundChapterShape(chapter, row)) return profile
    const { chapter: _unsound, ...seriesOnly } = profile.match
    for (const learned of seedRowShapes(row).reverse()) {
        const promoted = parseProfile({ ...profile, match: { ...seriesOnly, chapter: learned } })
        if (promoted.ok) return promoted.profile
    }
    return { ...profile, match: seriesOnly }
}

// Register a seed row's profile with every sound chapter shape it learned.
async function registerSeedRow(profile: SiteProfile, row: StoredArchProfile): Promise<boolean> {
    const sound = withSoundChapter(profile, row)
    return registerProfile(await seedRowProfile(sound, row), otherLearnedShapes(row, sound))
}

// Register every persisted profile into the live registry. Exported so a backup restore or sync
// pull can re-apply profiles without a full restart. Each row is re-checked on every registration,
// because restore/pull only validate shape:
//   * the stored row id must equal the profile's own id
//   * a seed row is trusted only while it is byte-equal to the committed seed profile (a derived list is
//     kept beside the profile, so it does not change that, and is checked on its own: see withDerivedList)
//   * any other row must pass validateProfileScope (public https origin, domains within it; a seed row
//     this build cannot vouch for is narrowed first, see narrowedSeedProfile) AND the
//     browser must already hold host access for its origins. A row that arrived through backup
//     restore, data import or sync pull is attacker-controllable, and registering it would let it
//     match pages and fetch from its origin without the user ever having granted that site. The
//     user-visible consequence: after restoring a backup on a fresh profile, each added site stays
//     inactive until its access is granted again (re-adding the site from one of its pages does that).
// A row that fails is skipped (and left in place), never registered.
// onlyUnresolved: skip a profile whose id already resolves to a bundled adapter, so the migration
// seed and a restore can never displace a shipped adapter - they only fill in ids with none.
// isChosen: how a row's access is checked, for a caller that has to know when it could not be read.
async function registerStoredRows(options: {
    onlyUnresolved?: boolean
    isChosen?: typeof holdsChosenAccess
}): Promise<Set<string>> {
    const registered = new Set<string>()
    // First, so a site whose access was taken back since the last start does not count as chosen.
    await noteSiteAccess().catch(() => undefined)
    for (const row of await listArchProfileRows()) {
        const parsed = parseProfile(row.profile)
        if (!parsed.ok) continue
        if (row.id !== parsed.profile.id) {
            console.warn(`[StoryHoard] Skipping stored profile "${row.id}": row id does not match profile id`)
            continue
        }
        if (options.onlyUnresolved && resolvesToBundledAdapter(row.id)) continue
        const profile = storedRowProfile(row)
        if (!profile) {
            console.warn(
                vouchedBySeed(row)
                    ? `[StoryHoard] Skipping stored profile "${row.id}": it no longer matches the migration seed`
                    : `[StoryHoard] Skipping stored profile "${row.id}": its origins are outside the allowed scope`
            )
            continue
        }
        if (vouchedBySeed(row)) {
            if (registerProfile(await seedRowProfile(profile, row))) registered.add(profile.id)
            continue
        }
        if (!(await holdsHostAccess(profile, options.isChosen))) {
            console.warn(
                `[StoryHoard] Skipping stored profile "${row.id}": host access for its origins was never granted`
            )
            continue
        }
        await noteFixedEnding(profile)
        await noteFoldersOfSite(profile)
        // A visit may have taught the row a chapter address while access was checked: register what is stored now,
        // not the profile read before. A row whose origins changed meanwhile is left as it is live (a newer pass may
        // already have registered the change, and this one must not put the old origins back); the next pass
        // checks the new origins.
        const current = await db.archProfiles.get(row.id)
        if (!current) continue
        const fresh = storedRowProfile(current)
        if (!fresh || canonical(fresh.origins) !== canonical(profile.origins)) {
            if (profileAdapters.has(row.id)) registered.add(row.id)
            continue
        }
        const live = rowOrigin(current) === "seed" ? registerSeedRow(fresh, current) : registerProfile(fresh)
        if (await live) registered.add(fresh.id)
    }
    return registered
}

export async function registerStoredArchProfiles(options: { onlyUnresolved?: boolean } = {}): Promise<void> {
    await registerStoredRows(options)
}

// Re-sync the live registry with the stored rows after a restore, import or sync pull replaced them.
// Registration alone only adds, so a source whose row the restore dropped (or that no longer passes
// the checks above) would stay registered in memory, invisible to the source list and unremovable,
// until the worker restarted. Anything this module registered that is not re-registered is dropped.
export async function resyncStoredArchProfiles(): Promise<void> {
    const before = new Map(profileAdapters)
    const registered = await registerStoredRows({ onlyUnresolved: true })
    for (const id of new Set([...before.keys(), ...registered])) {
        if (before.has(id) !== registered.has(id)) await forgetCoverLookups(id)
    }
    for (const [id, adapter] of [...profileAdapters]) {
        if (registered.has(id)) continue
        // A site added while the stored rows were read registered itself after its own checks; its row is kept.
        if (before.get(id) !== adapter && (await db.archProfiles.get(id))) continue
        if (getSourceById(id) === adapter) sourceRegistry.unregister(id)
        profileAdapters.delete(id)
        siteAccessPatterns.delete(id)
        trackingOnlyIds.delete(id)
        listSources.delete(id)
        textNumberedIds.delete(id)
        renderedSelectorsById.delete(id)
        clearExtraSourceOrigins(id)
    }
}

// The site already in the user's library that claims this page's host but is not being read: a stored row that
// did not register because its host access is missing (the update that stopped bundling the user's sites, or a
// backup restored on a fresh profile), or a registered one whose access was taken back. Nothing recognises the
// page while it is off, so without this the page would be offered as a brand-new site and a second copy of
// the site would be added beside the titles already filed under it. One grant of these patterns turns it back
// on under its own id.
export async function switchedOffSiteFor(url: URL): Promise<{ id: string; patterns: string[] } | undefined> {
    return storedSiteFor(url, "off")
}

// The stored site that claims this page's host or its www twin: one being read ("on"), one that is not ("off"), or
// without a state, either.
export async function storedSiteFor(
    url: URL,
    state?: "on" | "off"
): Promise<{ id: string; patterns: string[] } | undefined> {
    for (const row of await listArchProfileRows()) {
        if (resolvesToBundledAdapter(row.id)) continue
        const profile = storedRowProfile(row)
        if (!profile || !onSourceDomain(url.hostname, profile.domains)) continue
        const patterns = storedRowAccessPatterns(row)
        if (patterns.length === 0) continue
        const on = isProfileSource(row.id) && !(await lacksSiteAccess(row.id))
        if (state && on !== (state === "on")) continue
        return { id: row.id, patterns }
    }
    return undefined
}

// The registered sources whose own domains hold this host, its www twin counted as the same site.
function sourcesForSite(host: string): SourceAdapter[] {
    return sourceRegistry.list().filter(adapter => onSourceDomain(host, adapter.manifest.domains))
}

// The registered source for this host's site: the one on the host itself before one on its www twin.
export function registeredSourceForHost(host: string): SourceAdapter | undefined {
    const sources = sourcesForSite(host)
    return sources.find(adapter => matchesSourceDomain(host, adapter.manifest.domains)) ?? sources[0]
}

// The source the library already has for this page's site: one that reads the page, one registered on the
// page's host or its www twin, or a stored site that is switched off. An add must not create a second one.
export async function existingSourceIdFor(url: URL): Promise<string | undefined> {
    const live = findSource(url) ?? registeredSourceForHost(url.hostname)
    return live?.manifest.id ?? (await switchedOffSiteFor(url))?.id
}

// The page moved onto one of the source's own hosts, when the page is on that host's www twin and the source reads
// it there as a chapter. Built from the source's host alone, so a port or user name the page carried is not kept.
// A page the source reads only as a series page is not filed under it: a chapter address the source's series
// pattern happens to cover would otherwise be dropped, tracked by neither the source nor detection.
function twinAddressUnder(source: SourceAdapter, url: URL, kind: "chapter" | "manga"): URL | undefined {
    const site = withoutWww(url.hostname)
    for (const domain of source.manifest.domains) {
        if (domain.startsWith("*.") || withoutWww(domain) !== site) continue
        const own = new URL(`${url.protocol}//${domain}${url.pathname}${url.search}${url.hash}`)
        if (source.match(own) === kind) return own
    }
    return undefined
}

// The address under which a source reads the chapter on this page when it does not read the page itself: a later page of
// the chapter, or one on the www twin of its site. A site is read by its first pages, whichever page it was added from.
export function twinAddressFor(url: URL): { source: SourceAdapter; url: URL } | undefined {
    if (findSource(url)) return undefined
    const pages = firstPagesOf(url.pathname).map(pathname => Object.assign(new URL(url), { pathname }))
    for (const first of pages) {
        const source = findSource(first)
        if (source?.match(first) === "chapter") return { source, url: first }
    }
    for (const page of [url, ...pages]) {
        const twin = onTwinOf(page)
        if (twin) return twin
    }
    return undefined
}

// A chapter page on the www twin of a registered source's site, moved to the address on the source's own host,
// when the source reads it there. Undefined when a source is registered on
// the page's own host (the page is that source's, read or not), and when more than one twin source would read it.
function onTwinOf(url: URL, kind: "chapter" | "manga" = "chapter"): { source: SourceAdapter; url: URL } | undefined {
    const sources = sourcesForSite(url.hostname)
    if (sources.some(adapter => matchesSourceDomain(url.hostname, adapter.manifest.domains))) return undefined
    const reads = sources.flatMap(source => {
        const own = twinAddressUnder(source, url, kind)
        return own ? [{ source, url: own }] : []
    })
    return reads.length === 1 ? reads[0] : undefined
}

// The address of a series page the reader gave themselves, on the source's own host when they gave its www twin. No
// visit asks for it, so no chapter page is taken for a series.
export function seriesAddressFor(url: URL): URL {
    return (!findSource(url) && onTwinOf(url, "manga")?.url) || url
}

// The address a page is recorded under: that of its chapter when only that one is read.
export function sourceAddressFor(url: string): string {
    try {
        return twinAddressFor(new URL(url))?.url.toString() ?? url
    } catch {
        return url
    }
}

// The registered source the reading on this page is filed under, on its own address or that of its chapter. While one answers, the page is not observed as a site of its own.
export function readingSourceFor(url: URL): SourceAdapter | undefined {
    return findSource(url) ?? twinAddressFor(url)?.source
}

// The seeded, list-less profile that already claims this page's host, if any, as it registers. Such a source
// is a recognition-only stand-in: the add-site probe is allowed to give it a chapter list. The stored row is
// the evidence, not the bundled seed, so a store build that bundles none still upgrades the rows an older
// build wrote. A bundled adapter, a user-added profile, a seed that carries a chapter list, or one already
// given a working list is never returned, so running this again after a success does nothing.
export async function findUpgradeableSeed(url: URL): Promise<SiteProfile | undefined> {
    for (const [id, adapter] of profileAdapters) {
        if (!isTrackingOnlySource(id) || !matchesSourceDomain(url.hostname, adapter.manifest.domains)) continue
        const row = await db.archProfiles.get(id)
        if (!row || rowOrigin(row) !== "seed") continue
        const seed = storedRowProfile(row)
        if (!seed || seed.list) continue
        return seed
    }
    return undefined
}

// A recognition-only site turned on from rows that named only series pages (titles pulled by account sync) was
// stored with no chapter address, so none of its chapter pages is recognised: nothing on the site can be
// tracked, and the popup offers to add the site again. The first chapter page of it the user opens or pastes
// gives it the chapter pattern that page's own address shows. Its id, domains, origins and series pattern stay
// as they were, and a page its series pattern already claims teaches nothing. An address alone proves nothing
// (a paged title list, a comments page, a second page of a chapter all carry numbers), so only a page whose
// address ends at the chapter teaches, and only when it names a title of that site already in the library, the
// reader gave the address themselves, or the page is a reader that links to the series page it names. A site whose
// titles use more than one chapter shape keeps each shape it learned (the oldest goes past MAX_LEARNED_CHAPTERS),
// and is written only when a shape is new. Returns whether it learned.
// One learning run per page, and one at a time: the popup asks about the same page twice at once, and the second
// must see the first one's result; tabs of several titles of one site each add their shape beside the others'.
const learningRuns = new Map<string, Promise<Learned>>()
let learningQueue: Promise<unknown> = Promise.resolve()

export type ChapterProof = {
    // The reader pasted this address or pressed the button that adds it.
    asked?: boolean
    // The tab on this address, for what its page shows. A page in a private window is not read.
    tabId?: number | undefined
}

export async function learnSiteChapterAddress(url: URL, { asked = false, tabId }: ChapterProof = {}): Promise<boolean> {
    const learned = await learnInTurn(url, asked)
    if (learned !== "page decides") return learned
    const page = tabId === undefined ? undefined : await pageOfTab(tabId)
    return page && isReaderAt(page, url) ? (await learnInTurn(url, false, page)) === true : false
}

type Learned = boolean | "page decides"

// The page is read before a run and not in it: a tab that never answers would hold up every other page.
function learnInTurn(url: URL, asked: boolean, page?: CaptureSignals): Promise<Learned> {
    const start = () => {
        const run = learningQueue.then(() => learnFrom(url, asked, page))
        learningQueue = run.catch(() => undefined)
        return run
    }
    if (page) return start()
    const key = `${asked} ${url.origin}${url.pathname}`
    let run = learningRuns.get(key)
    if (!run) {
        run = start().finally(() => learningRuns.delete(key))
        learningRuns.set(key, run)
    }
    return run
}

const PAGE_ANSWERS_WITHIN_MS = 3000

async function pageOfOpenTab(tabId: number): Promise<CaptureSignals | undefined> {
    const tab = await browser.tabs.get(tabId).catch(() => undefined)
    return tab?.incognito === false ? captureTabSignals(tabId) : undefined
}

async function pageOfTab(tabId: number): Promise<CaptureSignals | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), PAGE_ANSWERS_WITHIN_MS)
    })
    try {
        return await Promise.race([pageOfOpenTab(tabId), limit])
    } finally {
        clearTimeout(timer)
    }
}

// An article about a chapter has an address like one and no pages to read.
function isReaderAt(page: CaptureSignals, url: URL): boolean {
    if (!URL.canParse(page.url) || new URL(page.url).pathname !== url.pathname || !looksLikeReaderPage(page))
        return false
    return page.imageStrip === true || page.readerContainer === true || (page.largeImages ?? 0) >= 3
}

// A row an import or restore changed under a run is read again once.
async function learnFrom(url: URL, asked: boolean, page?: CaptureSignals): Promise<Learned> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const learned = await learnOnce(url, asked, page)
        if (learned !== "row changed") return learned
    }
    return false
}

// A page on the site's www twin teaches it too, unless another source is registered on the page's own host: only
// the path is learned, and the twin's chapters are then recorded under the site's own address. A page the site
// already reads as a chapter, on its own host or its twin, teaches nothing.
async function learnOnce(url: URL, asked: boolean, page?: CaptureSignals): Promise<Learned | "row changed"> {
    if (findSource(url)?.match(url) === "chapter" || twinAddressFor(url)) return false
    const onPageHost = sourceRegistry
        .list()
        .find(adapter => matchesSourceDomain(url.hostname, adapter.manifest.domains))
    for (const [id, adapter] of profileAdapters) {
        if (!isTrackingOnlySource(id) || !onSourceDomain(url.hostname, adapter.manifest.domains)) continue
        if (onPageHost && onPageHost.manifest.id !== id) continue
        const row = await db.archProfiles.get(id)
        if (!row || rowOrigin(row) !== "seed" || vouchedBySeed(row)) continue
        const live = storedRowProfile(row)
        const parsed = parseProfile(row.profile)
        if (!live || !parsed.ok) continue
        if (new RegExp(live.match.manga).test(url.pathname)) continue
        if (await lacksSiteAccess(id)) continue
        const shape = deriveChapterShape(url.pathname)
        if (!shape || shape.opaqueId) continue
        const proven = await isChapterOfSite(id, live, url, shape.chapterMatch, asked, page)
        if (proven === "page decides") return proven
        if (!proven) continue
        // In the folders the site has its series in: the ones of this page can be those of one series.
        const { match } = inFoldersOfSite(live, {
            ...live,
            match: { manga: shape.mangaMatch, chapter: shape.chapterMatch },
            series: { urlTemplate: shape.seriesTemplate }
        } as SiteProfile)
        const chapter = match.chapter!
        const taught = parseProfile({ ...parsed.profile, match: { ...parsed.profile.match, chapter } })
        if (!taught.ok) continue
        const shapes = [...learnedShapesOf(row, live).filter(known => known !== chapter), chapter].slice(
            -MAX_LEARNED_CHAPTERS
        )
        const before = canonical([row.profile, row.learnedChapters])
        const stored = await storeLearnedSiteAddress(
            id,
            taught.profile,
            shapes,
            current => canonical([current.profile, current.learnedChapters]) === before
        )
        if (!stored) return "row changed"
        const next = storedRowProfile(stored)
        if (!next) return false
        diag.info("add-site", `chapter address learned for ${id}`)
        return registerSeedRow(next, stored)
    }
    return false
}

const BARE_NUMBER = /\/(\d+(?:[._-]\d+)?)\/?$/

// The parts of a site that are about series, readers or lists, and hold no chapters.
const SIDE_AREA =
    /^(?:reviews?|discussions?|discuss|spoilers?|recaps?|summar(?:y|ies)|comments?|downloads?|reports?|users?|profiles?|members?|authors?|artists?|groups?|tags?|genres?|categor(?:y|ies)|search)$/i

const CHAPTER_FOLDER = new RegExp(`^(?:${CHAPTER_WORDS}|chapters|episodes)$`, "i")

const ARC = /^(arc|book)s?[-_.]?\d+$/i
const DATE = /\/(19|20)\d\d\/(0?[1-9]|1[0-2])\//

// Whether the name read from a chapter address is a folder of its site: "/chapter/it/chapter-5", where the series "It"
// reads as a language, or the one a series keeps its chapters or reviews in ("/manga/lantern/reviews/chapter-3"). Right
// in a folder of the site ("/manga/chapter/chapter-5", "/library/reviews/chapter-3") it is a title.
function isFolderOfSite(slug: string, folders: readonly string[]): boolean {
    const isChapterFolder = CHAPTER_FOLDER.test(slug)
    if (!isChapterFolder && !SIDE_AREA.test(slug)) return false
    const at = folders.lastIndexOf(slug)
    const front = folders[at - 1]
    if (front === undefined || folders.slice(0, at).every(isLanguageFolder)) return isChapterFolder
    if (isChapterFolder && isBehindSeries(folders[at + 1] ?? "")) return true
    if (folders.slice(0, at - 1).every(isLanguageFolder)) return false
    return isNameOfSeries(front) || /^\d+$/.test(front)
}

// Whether it is a season, an arc or a month, or any folder behind a series of the library: "season-2" would be one title
// for every series. Another name there can be that of a series behind its publisher or number.
function isPartOfSeries(slug: string, folders: readonly string[], site: SiteProfile, titles: LibraryManga[]): boolean {
    const own = foldersOfSite(site) ?? []
    const isInOwn = own.every((folder, i) => folder === folders[i])
    const front = folders
        .slice(isInOwn ? own.length : 0, folders.lastIndexOf(slug))
        .filter(folder => isNameOfSeries(folder) && !CHAPTER_FOLDER.test(folder))
    if (titles.some(title => front.includes(title.sourceMangaId!))) return true
    if (/^\d+$/.test(slug) && DATE.test(`/${folders.join("/")}`)) return true
    return front.length > 0 && (ARC.test(slug) || isPieceOfSeries(slug))
}

// "/manga/action/2" is the second page of a list as well as a chapter.
export const isPageOfList = (slug: string, pathname: string): boolean =>
    BARE_NUMBER.test(pathname) &&
    !CHAPTER_FOLDER.test(pathname.split("/").filter(Boolean).at(-2)!) &&
    (SIDE_AREA.test(slug) || !isPageOfOneSeries(slug, `https://a/a/${slug}`))

// Whether the page of an address that ends in a bare number names that chapter. Another address says it itself.
export function namesItsChapter(page: CaptureSignals, pathname: string): boolean {
    const bare = BARE_NUMBER.exec(pathname)?.[1]
    const named = [page.activeChapterText, page.docTitle, page.ogTitle].map(text => labelledChapter(text))
    return !bare || named.find(number => number !== undefined) === Number(bare.replace(/[-_]/, "."))
}

// True when this address ends at the chapter and its series is shown to be one of the site: by a title in the library,
// the reader who gave the address, or the links of its page.
async function isChapterOfSite(
    id: string,
    site: SiteProfile,
    { pathname }: URL,
    chapterMatch: string,
    asked: boolean,
    page: CaptureSignals | undefined
): Promise<Learned> {
    const titles = await db.manga.where("sourceId").equals(id).toArray()
    const series = seriesKeyOfChapterAddress(chapterMatch, pathname, "learn", seriesAddressesOf(titles))
    if (series === undefined) return false
    for (const title of titles) {
        for (const address of [title.mangaUrl, title.sourceUrl]) {
            if (seriesKeyOfSeriesAddress(site.match.manga, address) === series) return true
        }
    }
    const slug = new RegExp(chapterMatch).exec(pathname)?.[1] ?? ""
    const folders = pathname.split("/").filter(Boolean)
    if (isNonReaderSeries(slug, pathname) || isFolderOfSite(slug, folders)) return false
    if (isPartOfSeries(slug, folders, site, titles)) return false
    if (folders.some(folder => folder !== slug && SIDE_AREA.test(folder))) return false
    if (isPageOfList(slug, pathname)) return false
    if (asked) return true
    if (!page) return "page decides"
    if (!namesItsChapter(page, pathname)) return false
    return page.links.some(({ href }) => {
        const to = URL.canParse(href, page.url) ? new URL(href, page.url) : undefined
        return (
            to !== undefined &&
            onSourceDomain(to.hostname, site.domains) &&
            seriesKeyOfSeriesAddress(site.match.manga, to.href) === series
        )
    })
}

// A site the user added that was saved as on-visit because its first live check found no list it could read
// in the background. A visit may read it again: the first check can have failed on something passing, a
// challenge or a slow page.
export async function findOnVisitUserSite(url: URL): Promise<SiteProfile | undefined> {
    for (const [id, adapter] of profileAdapters) {
        if (!isTrackingOnlySource(id) || !matchesSourceDomain(url.hostname, adapter.manifest.domains)) continue
        const row = await db.archProfiles.get(id)
        if (!row || rowOrigin(row) !== "user") continue
        const site = storedRowProfile(row)
        if (!site?.list || site.listSource !== "on-visit") continue
        return site
    }
    return undefined
}

// Store and register a re-read on-visit site under the route its list was read by. False when the row changed
// since the check began: a profile the user imported or edited meanwhile always wins.
export async function saveReprobedSite(site: SiteProfile, tier: "fetch" | "tab"): Promise<boolean> {
    const { listSource: _onVisit, ...rest } = readingEveryForm(site)
    const parsed = parseProfile(tier === "tab" ? { ...rest, listSource: "tab" } : rest)
    if (!parsed.ok) return false
    const stored = await storeReprobedSiteProfile(site.id, parsed.profile, row => {
        const current = rowOrigin(row) === "user" ? storedRowProfile(row) : undefined
        return current !== undefined && canonical(current) === canonical(site)
    })
    return stored && registerProfile(parsed.profile)
}

// A site whose chapter list is read in the background but has stopped working, as the update checks measured it.
// A seed carries its list in the committed seed, or beside it once it was worked out; a site the user added carries it in
// its own profile.
export type HealTarget = { kind: "seed" | "user"; profile: SiteProfile; row: StoredArchProfile }

export async function findHealableSource(url: URL): Promise<HealTarget | undefined> {
    let health: Record<string, ProfileHealth> | undefined
    for (const [id, adapter] of profileAdapters) {
        if (!isProfileSource(id) || isTrackingOnlySource(id)) continue
        if (!matchesSourceDomain(url.hostname, adapter.manifest.domains)) continue
        health ??= await readProfileHealth()
        if (!isDegradedHealth(health[id])) continue
        const row = await db.archProfiles.get(id)
        const profile = row ? storedRowProfile(row) : undefined
        if (!row || !profile) continue
        if (rowOrigin(row) === "seed") {
            if (row.derivedList === undefined && !profile.list) continue
            return { kind: "seed", profile, row }
        }
        if (!profile.list || profile.listSource === "on-visit") continue
        return { kind: "user", profile, row }
    }
    return undefined
}

// The target with a list worked out from a chapter page in place of its own. A user-added site loses every
// list field it had first, so nothing of the old recipe mixes into the new one; the identity stays.
export function healCandidate(target: HealTarget, derived: DerivedSeedList): SiteProfile | undefined {
    if (target.kind === "seed") return withDerivedList(target.profile, derived)
    const {
        list: _list,
        listSource: _listSource,
        numberSource: _numberSource,
        numberingKind: _numberingKind,
        ...identity
    } = readingEveryForm(target.profile)
    return withDerivedList(identity as SiteProfile, derived)
}

const isSameRecipe = (a: StoredArchProfile, b: StoredArchProfile): boolean =>
    canonical([a.profile, a.derivedList]) === canonical([b.profile, b.derivedList])

// Store and register a repaired list, keeping the one it replaces so a repair that goes bad can be undone.
// False when the row changed since the repair began: a profile imported or restored meanwhile always wins.
export async function saveHealedRecipe(
    target: HealTarget,
    derived: DerivedSeedList,
    tier: "fetch" | "tab"
): Promise<boolean> {
    const routed: DerivedSeedList = tier === "tab" ? { ...derived, listSource: "tab" } : derived
    const next = healCandidate(target, routed)
    if (!next) return false
    const unchanged = (row: StoredArchProfile): boolean => {
        const current = rowOrigin(row) === target.kind ? storedRowProfile(row) : undefined
        return (
            current !== undefined &&
            canonical(current) === canonical(target.profile) &&
            canonical(row.derivedList) === canonical(target.row.derivedList)
        )
    }
    const stored = await replaceArchProfileRecipe(
        target.profile.id,
        row => {
            if (!unchanged(row)) return undefined
            if (target.kind === "seed") {
                const isOwnList = row.previousDerivedList === null
                const previousDerivedList = isOwnList ? null : (row.derivedList ?? null)
                return { ...row, origin: "seed", derivedList: routed, previousDerivedList }
            }
            return { ...row, profile: next, previousProfile: row.profile }
        },
        isSameRecipe
    )
    if (stored) await forgetNames(target.profile.id).catch(() => {})
    return stored && registerProfile(next, target.kind === "seed" ? otherLearnedShapes(target.row, next) : [])
}

// Put back the list a heal on visit replaced. The kept list is re-checked first, as a stored one is on every
// registration, because a restore can write anything into it: one that no longer passes leaves the row as it is.
export async function rollBackHealedRecipe(id: string): Promise<boolean> {
    let seed: SiteProfile | undefined
    let site: SiteProfile | undefined
    let rewritten: StoredArchProfile | undefined
    const stored = await replaceArchProfileRecipe(
        id,
        row => {
            seed = undefined
            site = undefined
            if (rowOrigin(row) === "seed") {
                const { previousDerivedList, derivedList: _healed, ...rest } = row
                const base = previousDerivedList === undefined ? undefined : storedRowProfile(row)
                const isOwnList = previousDerivedList === null
                if (!base || (isOwnList ? !base.list : !withDerivedList(base, previousDerivedList))) return undefined
                seed = base
                rewritten = { ...rest, origin: "seed", ...(isOwnList ? {} : { derivedList: previousDerivedList }) }
                return rewritten
            }
            const { previousProfile, ...rest } = row
            if (previousProfile === undefined) return undefined
            const candidate: StoredArchProfile = { ...rest, profile: previousProfile }
            site = storedRowProfile(candidate)
            return site ? candidate : undefined
        },
        isSameRecipe
    )
    if (!stored) return false
    if (seed && rewritten) return registerSeedRow(seed, rewritten)
    if (!site || !(await holdsHostAccess(site))) return false
    // Removed, or changed to other origins, while its access was checked.
    const current = await db.archProfiles.get(id)
    const live = current && storedRowProfile(current)
    return live !== undefined && canonical(live.origins) === canonical(site.origins) && registerProfile(live)
}

const LIST_READ_FAILURES_KEY = "listReadFailures"

export type ListReadFailure = { message: string; at: number }

// Why the last try to read a tracking-only site's chapter list from the user's visit did not work, by source.
export async function listReadFailures(): Promise<Record<string, ListReadFailure>> {
    const stored = await browser.storage.local.get(LIST_READ_FAILURES_KEY).catch(() => ({}))
    const value = (stored as Record<string, unknown>)[LIST_READ_FAILURES_KEY]
    return value && typeof value === "object" ? (value as Record<string, ListReadFailure>) : {}
}

export async function noteListReadResult(sourceId: string, failure: string | undefined): Promise<void> {
    const { [sourceId]: _previous, ...rest } = await listReadFailures()
    const next = failure === undefined ? rest : { ...rest, [sourceId]: { message: failure, at: Date.now() } }
    await browser.storage.local.set({ [LIST_READ_FAILURES_KEY]: next })
}

// Run once at background startup: re-register the profiles stored in a previous session. A stored
// profile only ever fills in an id with no bundled adapter.
export async function initUserSources(): Promise<void> {
    await registerStoredArchProfiles({ onlyUnresolved: true })
}

// Injected into the target tab to capture DOM signals. Self-contained (no closures) so it can
// be serialized by scripting.executeScript. Reads og metadata + candidate links/images.
function captureInspector(): CaptureSignals {
    // Everything captured is page-controlled, so each value is length-capped here (inlined: this
    // function is serialized into the tab and cannot close over module constants).
    const cap = (value: string | null | undefined): string | undefined =>
        value === null || value === undefined ? undefined : value.slice(0, 2048)
    const meta = (p: string): string | undefined =>
        cap(document.querySelector(`meta[property="${p}"]`)?.getAttribute("content"))
    const links = Array.from(document.querySelectorAll("a[href]"))
        .slice(0, 500)
        .map(a => ({ href: cap(a.getAttribute("href")) ?? "", text: (a.textContent ?? "").trim().slice(0, 40) }))
    const images = Array.from(document.querySelectorAll("img"))
        .slice(0, 500)
        .flatMap(img => {
            const out: string[] = []
            const src = cap(img.getAttribute("src"))
            const data = cap(img.getAttribute("data-url") ?? img.getAttribute("data-src"))
            if (src) out.push(src)
            if (data) out.push(data)
            return out
        })
    // Content signals for "does this look like a reader?": page-sized images (an icon, avatar or
    // thumbnail is not one) and a reader container element. Lazy images have no natural size yet, so
    // their rendered box counts when it is page-sized.
    const pageImages = Array.from(document.querySelectorAll("img"))
        .slice(0, 500)
        .filter(img => {
            const w = Math.max(img.naturalWidth, img.clientWidth)
            const h = Math.max(img.naturalHeight, img.clientHeight)
            const lazy =
                img.hasAttribute("data-src") || img.hasAttribute("data-url") || img.hasAttribute("data-lazy-src")
            return w >= 300 && (h >= 300 || lazy)
        })
    const largeImages = pageImages.length
    // A vertical image strip: three or more page-sized images that share one parent element.
    const perParent = new Map<Element, number>()
    for (const img of pageImages) {
        const parent = img.parentElement
        if (parent) perParent.set(parent, (perParent.get(parent) ?? 0) + 1)
    }
    const imageStrip = Array.from(perParent.values()).some(count => count >= 3)
    const readerContainer =
        document.querySelector(
            "#readerarea, .reading-content, #reader, .reader, .chapter-content, .reader-area, .chapter-reader, [id*='reader' i], [class*='reader' i]"
        ) !== null

    // Structured data: the @type strings of every JSON-LD block (walked iteratively and bounded, since
    // the page controls the JSON).
    const jsonLd: string[] = []
    const pending: unknown[] = []
    for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, 10)) {
        const text = script.textContent ?? ""
        if (text.length > 200_000) continue
        try {
            pending.push(JSON.parse(text))
        } catch {
            // malformed JSON-LD is ignored
        }
    }
    for (let visited = 0; pending.length > 0 && visited < 500 && jsonLd.length < 10; visited++) {
        const node = pending.pop()
        if (Array.isArray(node)) pending.push(...node.slice(0, 50))
        else if (node !== null && typeof node === "object") {
            const record = node as Record<string, unknown>
            const type = record["@type"]
            for (const t of Array.isArray(type) ? type : [type]) {
                if (typeof t === "string" && jsonLd.length < 10) jsonLd.push(t.slice(0, 64))
            }
            if (record["@graph"] !== undefined) pending.push(record["@graph"])
        }
    }

    // Previous / next chapter controls: anchors and buttons labelled (text, aria-label, title or rel).
    const PREV = /\bprev(?:ious)?\b|←|上一?[章话話回集]|前の?話|이전\s*화/i
    const NEXT = /\bnext\b|→|下一?[章话話回集]|次の?話|다음\s*화/i
    let navPrev = false
    let navNext = false
    for (const control of Array.from(document.querySelectorAll("a, button")).slice(0, 500)) {
        const label = [
            (control.textContent ?? "").trim().slice(0, 40),
            control.getAttribute("aria-label") ?? "",
            control.getAttribute("title") ?? "",
            control.getAttribute("rel") ?? ""
        ].join(" ")
        if (PREV.test(label)) navPrev = true
        if (NEXT.test(label)) navNext = true
        if (navPrev && navNext) break
    }

    // Reader framework fingerprints (the same class names the reader panel keys its restyle layers on).
    const readerEngine = document.querySelector(".reading-content, .wp-manga-chapter-img, .page-break")
        ? ("madara" as const)
        : document.querySelector("#readerarea, .ts-main")
          ? ("mangastream" as const)
          : document.querySelector("#cp_image, #chapterpager, .reader-main")
            ? ("dm5" as const)
            : undefined

    // The selected / current entry of a chapter dropdown or list.
    const activeChapter = document.querySelector(
        [
            "select[class*='chapter' i] option:checked",
            "select[id*='chapter' i] option:checked",
            "select[name*='chapter' i] option:checked",
            "[class*='chapter' i] [aria-current]",
            "[id*='chapter' i] [aria-current]",
            "[class*='chapter' i] .active",
            "[class*='chapter' i] .current",
            "[id*='chapter' i] .active",
            "[id*='chapter' i] .current"
        ].join(", ")
    )
    const activeChapterText = cap((activeChapter?.textContent ?? "").trim().slice(0, 80)) || undefined

    return {
        url: location.href,
        ogTitle: meta("og:title"),
        ogImage: meta("og:image"),
        ogSiteName: meta("og:site_name"),
        links,
        images,
        largeImages,
        readerContainer,
        lang: cap(document.documentElement.getAttribute("lang")),
        docTitle: cap(document.title),
        ogType: meta("og:type"),
        jsonLd,
        imageStrip,
        chapterNav: { prev: navPrev, next: navNext },
        readerEngine,
        activeChapterText
    }
}

// Inspect one tab. Undefined when the tab cannot be read (no host access yet, or a restricted page).
export async function captureTabSignals(tabId: number): Promise<CaptureSignals | undefined> {
    try {
        const results = await browser.scripting.executeScript({ target: { tabId }, func: captureInspector })
        return results[0]?.result as CaptureSignals | undefined
    } catch {
        return undefined
    }
}

// Full chapter list for the series a chapter URL belongs to, for the on-site panel's chapter
// dropdown. Reads the local cache, deduped by chapter number (preferring an entry that has a real
// title, so a titleless capture never shows up as a stray "Chapter N" beside a proper "Episode N"),
// and language-filtered like the reader's list. When the source paginates its list on a JS-rendered
// page (e.g. Webtoons), a background refresh is scheduled so the dropdown fills out on the next open
// instead of showing only the handful of chapters captured so far. Returns [] when not tracked.
export async function chapterListForUrl(url: string): Promise<Array<{ url: string; title: string; sortKey: number }>> {
    // The title is looked up by the series the address names, as the current chapter may not be stored under this exact
    // URL string (param order differs from the fetched list, or an in-page navigation has not been captured yet). A
    // stored chapter names it for an address no source reads.
    const page = URL.canParse(url) ? findSource(new URL(url)) : undefined
    let manga = page && (await titleAt(page, url))
    if (!manga) {
        const ch = await db.chapters.where("url").equals(url).first()
        manga = ch && (await db.manga.get(ch.mangaId))
    }
    if (!manga) return []
    const { language } = await getSettings()
    const rows = await db.chapters.where("mangaId").equals(manga.id).sortBy("sortKey")
    const cached = chaptersFromPage(manga, page, url, rows)

    // Dedup by chapter number; keep the entry whose title is a real label over a titleless one so
    // the dropdown reads consistently (this is what caused the mixed "Episode 2 / Chapter 2" list).
    const hasTitle = (t: string | undefined): boolean => !!t && t !== "N/A"
    const byKey = new Map<number, (typeof cached)[number]>()
    const unkeyed: typeof cached = []
    for (const c of cached) {
        if (!Number.isFinite(c.sortKey)) {
            unkeyed.push(c)
            continue
        }
        const existing = byKey.get(c.sortKey)
        if (!existing || (!hasTitle(existing.title) && hasTitle(c.title)) || c.url === url) byKey.set(c.sortKey, c)
    }
    const deduped = [...byKey.values(), ...unkeyed].sort((a, b) => a.sortKey - b.sortKey)
    const scoped = chaptersForLanguage(deduped, language)

    // Fill a sparse/paginated list in the background for next time (source-gated; only runs for a
    // source that knows how to fetch its full list: a tab-crawled list URL, or a profile-backed
    // source whose listChapters fetches it directly).
    const link = (await detectedTitleLinks([manga])).get(manga.id)
    const source = getSourceById(link?.sourceId ?? manga.sourceId)
    // An on-visit source is never read in the background, so no refresh is scheduled for it.
    const backgroundListed = source?.getChapterListUrl || (source && updateModeOf(source.manifest.id) === "auto")
    if (source && backgroundListed) {
        const address = link?.url ?? manga.mangaUrl ?? manga.sourceUrl
        scheduleChapterListRefresh(source, manga.sourceMangaId ?? manga.id, address, manga.id)
    }

    return scoped.map(c => ({ url: c.url, title: c.title, sortKey: c.sortKey }))
}

export type AddedSource = { id: string; name: string; domains: string[] }

// The user-added sources (id, display name, domains) for the management UI. Seeded rows are not
// user-added sites and are never listed.
export async function listImportedProfiles(): Promise<AddedSource[]> {
    const out: AddedSource[] = []
    for (const row of await listArchProfileRows()) {
        if (rowOrigin(row) !== "user") continue
        const r = row.profile as { id?: unknown; name?: unknown; domains?: unknown }
        if (typeof r?.id !== "string") continue
        out.push({
            id: r.id,
            name: typeof r.name === "string" ? r.name : r.id,
            domains: Array.isArray(r.domains) ? r.domains.filter((d): d is string => typeof d === "string") : []
        })
    }
    return out
}

async function originsUsedByProfiles(counts: (id: string) => boolean | Promise<boolean>): Promise<Set<string>> {
    const used = new Set<string>()
    for (const row of await listArchProfileRows()) {
        if (!(await counts(row.id))) continue
        const scoped = storedRowAccessPatterns(row)
        if (scoped.length > 0) {
            for (const pattern of scoped) used.add(pattern)
            continue
        }
        const raw = row.profile as { origins?: unknown; imageOrigins?: unknown }
        for (const list of [raw?.origins, raw?.imageOrigins]) {
            if (!Array.isArray(list)) continue
            for (const pattern of list) if (typeof pattern === "string") used.add(pattern)
        }
    }
    return used
}

// Registers the stored sites that are not registered though they may be: their access came back since this worker
// started, or that start failed or is not done. Rejects when the stored sites or their access cannot be read.
export async function registerReturnedSites(): Promise<void> {
    const before = new Set(profileAdapters.keys())
    for (const id of await registerStoredRows({ onlyUnresolved: true, isChosen: readChosenAccess })) {
        if (!before.has(id)) await forgetCoverLookups(id)
    }
}

// "followed": the sites the user chose, which is what turning "Detect on all sites" off has to keep.
// "stored": every site still kept, registered or not.
// "allowed": the sites whose access needs no new click to be kept or given back.
export type HostOriginsOf = "registered" | "followed" | "stored" | "allowed"

// The https site patterns those profiles depend on.
// Only https patterns: anything else is outside the optional pattern and would fail the request.
export async function profileHostOrigins(of: HostOriginsOf = "registered"): Promise<string[]> {
    if (of === "allowed") return sitesAllowedByReader()
    // Rejects when the reader's choices or the access held cannot be read, so no site is left out without a word.
    if (of === "followed") await noteSiteAccess()
    const used = await originsUsedByProfiles(
        async id =>
            of === "stored" ||
            (isProfileSource(id) && (of === "registered" || !(await lacksSiteAccess(id, readChosenAccess))))
    )
    return [...used].filter(pattern => pattern.startsWith("https://"))
}

// Give back the host access a user-added source held, except for any origin another registered
// profile still uses. Best effort: a leftover grant is harmless without a registered source. Both are asked once the
// stored sites are read, right before revoking: `uses` whether a site needs its access, and `keep` whether nothing is
// to be revoked after all.
export async function revokeOriginsNotUsedByOthers(
    origins: string[],
    uses: (id: string) => boolean,
    keep?: () => boolean
): Promise<string[]> {
    // Access a still-registered source depends on is never pulled.
    const shared = await originsUsedByProfiles(uses)
    const revocable = [...new Set(origins)].filter(pattern => !shared.has(pattern))
    if (revocable.length === 0 || keep?.()) return []
    try {
        await browser.permissions.remove({ origins: revocable })
    } catch {
        // best effort
    }
    return revocable
}

// Remove a user-added source and unregister it, and revoke the host access it was granted (unless
// another registered profile shares that origin). Only a row the user added can be removed, and
// never while its id resolves to a bundled adapter: a seed row, or a row that collides with a
// bundled id, is left alone, so this path can never unregister a shipped adapter. Returns whether
// anything was removed.
export async function deleteImportedProfile(id: string): Promise<boolean> {
    const row = await db.archProfiles.get(id)
    if (!row || rowOrigin(row) !== "user") return false
    if (resolvesToBundledAdapter(id)) return false
    // Only a profile that is still in scope has its origins revoked: a tampered row that lists a
    // bundled source's host must not be able to pull that source's access on removal.
    const parsed = parseProfile(row.profile)
    const granted =
        parsed.ok && validateProfileScope(parsed.profile)
            ? [...parsed.profile.origins, ...(parsed.profile.imageOrigins ?? [])]
            : []
    // The row goes first: a resync that reads the stored rows meanwhile would otherwise register the site again
    // after it was unregistered here, leaving a live source with no row.
    await deleteArchProfile(id)
    sourceRegistry.unregister(id)
    profileAdapters.delete(id)
    trackingOnlyIds.delete(id)
    listSources.delete(id)
    textNumberedIds.delete(id)
    renderedSelectorsById.delete(id)
    clearExtraSourceOrigins(id)
    await forgetProfileHealth(id).catch(() => undefined)
    await forgetOpened(id).catch(() => undefined)
    const released = await revokeOriginsNotUsedByOthers(granted, other => other !== id && isProfileSource(other))
    // Tried twice: what is left of a removed site would count for a copy of it that a backup brings back.
    await forgetSiteOrigins(released)
        .catch(() => forgetSiteOrigins(released))
        .catch(() => undefined)
    await revokeSiteSessions(granted.map(pattern => bareOrigin(pattern.replace(/\/\*$/, ""))))
    return true
}

// A bounded request context for the health-check probe, scoped to the profile's own origins +
// image hosts (so a redirect to a sibling mirror is allowed but nothing else is).
export function buildProbeContext(profile: SiteProfile): SourceContext {
    return {
        request: createBoundedRequestClient({
            // The shared wrapper hands the client the final URL, headers and body stream, so the
            // redirect-destination check and the response size cap apply to the probe too.
            fetch: wrapFetch,
            allowedOrigins: [...profile.origins, ...(profile.imageOrigins ?? [])],
            requirePublicHttps: true,
            maxRequests: 30,
            maxResponseBytes: 8 * 1024 * 1024,
            timeoutMs: 15_000
        }),
        now: () => Date.now(),
        logger: { debug: () => undefined, warn: () => undefined }
    }
}

// The same probe context, but the one series page the check needs is read through a real (background)
// tab instead of a service-worker fetch. A site that gates scripted requests behind a bot check
// (e.g. Cloudflare) serves a tab fine, because the tab is the user's own browser session. Held to
// the same bounds as the plain probe: only the profile's own origins, public https only, a small
// request budget and a response-size cap. Only the series page and the profile's own chapter-list
// page (when that is a different page) are ever opened - any other URL fails closed - and the tab
// needs the host access the add flow has already obtained to be read at all.
export function buildTabProbeContext(profile: SiteProfile, seriesUrl: string): SourceContext {
    const series = new URL(seriesUrl)
    const readable = new Set([series.origin + series.pathname])
    try {
        const adapter = siteAdapterOf(profile)
        const slug = adapter.parseMangaUrl?.(series)?.sourceMangaId
        const listPage = slug ? adapter.chapterListRenderUrl?.(slug, seriesUrl) : undefined
        if (listPage) {
            const list = new URL(listPage)
            readable.add(list.origin + list.pathname)
        }
    } catch {
        // a profile that cannot build an adapter names no separate list page: the series page only
    }
    const fetchViaTab: FetchFunction = async (requestUrl, init) => {
        const target = new URL(requestUrl)
        if (init.method !== "GET" || !readable.has(target.origin + target.pathname)) {
            throw new Error("Only the series page and its chapter list can be read through a tab")
        }
        let html: string
        try {
            html = await fetchChapterHtmlViaTab(requestUrl, profile.origins)
        } catch (error) {
            diag.warn("add-site", "reading a page through a tab failed", { path: target.pathname, error })
            throw error
        }
        if (!html) throw new Error("The tab returned no page")
        return { ok: true, status: 200, text: async () => html }
    }
    return {
        request: createBoundedRequestClient({
            fetch: fetchViaTab,
            allowedOrigins: [...profile.origins, ...(profile.imageOrigins ?? [])],
            requirePublicHttps: true,
            maxRequests: 6,
            maxResponseBytes: 8 * 1024 * 1024,
            timeoutMs: 45_000,
            maxRetries: 0,
            cacheTtlMs: 60_000
        }),
        now: () => Date.now(),
        logger: { debug: () => undefined, warn: () => undefined }
    }
}
