// Which sites the user approved in this browser, kept apart from what the browser grants.
//
// With "Detect on all sites" on, the browser grants every https site, so "does the browser grant this
// site?" no longer means "did the user choose this site?". A site row that arrived through a backup
// restore, an import or a sync pull would then count as chosen, register, read its site in the
// background, and keep a per-site grant once the setting is turned off. A row counts as chosen only when
// the browser grants its exact pattern (a per-site grant the user gave) or the user approved it here.
//
// The record lives in the protected store, which no restore, import, sync path or page can write.

import { getProtected, setProtected } from "../../core/protected-store"
import { SITE_ACCESS_NOTICE_KEY, type SiteAccessNotice } from "./library-site-access"
import { ALL_SITES_ORIGIN, patternCoversUrl } from "./permissions"

// Rejects when the record cannot be read: an unread record is not an empty one, and must not be written over.
async function approvedOrigins(): Promise<Set<string>> {
    const stored = await getProtected<unknown>("approvedSiteOrigins")
    return new Set(Array.isArray(stored) ? stored.filter((o): o is string => typeof o === "string") : [])
}

// One change of the records at a time, so none writes over another's.
let turn: Promise<unknown> = Promise.resolve()
function inTurn<T>(change: () => Promise<T>): Promise<T> {
    const result = turn.then(change)
    turn = result.catch(() => undefined)
    return result
}

const approvalListeners = new Set<() => void>()

// Calls `listener` each time the approved sites change, so what was worked out from them is worked out again.
export function onSiteApprovalsChanged(listener: () => void): () => void {
    approvalListeners.add(listener)
    return () => approvalListeners.delete(listener)
}

async function storeApproved(approved: Set<string>): Promise<void> {
    await setProtected("approvedSiteOrigins", [...approved])
    for (const listener of approvalListeners) listener()
}

// Called only from flows the user started: adding or following a site.
export function approveSiteOrigins(origins: readonly string[]): Promise<void> {
    return inTurn(async () => {
        if (origins.length === 0) return
        const approved = await approvedOrigins()
        const before = approved.size
        for (const origin of origins) approved.add(origin)
        if (approved.size !== before) await storeApproved(approved)
        // Followed again: a site an earlier switch-off lost is not lost any more.
        await unlist(origins).catch(() => undefined)
        await lookAtAccess(origins).catch(() => undefined)
    })
}

const readNotice = async () =>
    (await browser.storage.local.get(SITE_ACCESS_NOTICE_KEY))[SITE_ACCESS_NOTICE_KEY] as SiteAccessNotice | undefined

const storeNotice = (notice: SiteAccessNotice) => browser.storage.local.set({ [SITE_ACCESS_NOTICE_KEY]: notice })

// Forgets the choice of these sites, and that they lost their access.
async function forget(origins: readonly string[]): Promise<void> {
    const approved = await approvedOrigins()
    let changed = false
    for (const origin of origins) changed = approved.delete(origin) || changed
    if (changed) await storeApproved(approved)
    await unlist(origins)
}

async function unlist(origins: readonly string[]): Promise<void> {
    const notice = await readNotice()
    const listed = notice?.followed ?? []
    const followed = listed.filter(origin => !origins.includes(origin))
    if (notice && followed.length < listed.length) await storeNotice({ ...notice, followed })
}

// For a site the reader removed: nothing of it is left, so when a backup brings it back it is as good as new.
export const forgetSiteOrigins = (origins: readonly string[]): Promise<void> =>
    inTurn(async () => {
        await forget(origins)
        const seen = await getProtected<SeenAccess>("seenSiteAccess")
        const sites = Object.entries(seen?.sites ?? {}).filter(([origin]) => !origins.includes(origin))
        if (seen) await setProtected("seenSiteAccess", { ...seen, sites: Object.fromEntries(sites) })
    })

const coversAllSites = (pattern: string) => [ALL_SITES_ORIGIN, "*://*/*", "<all_urls>"].includes(pattern)

// How each site had its access when it was last looked at.
//  own: allowed by itself.
//  all: chosen while all sites were allowed, and read through that.
//  lost: gone when "Detect on all sites" was turned off, and not allowed again yet.
// A chosen site with no entry had no access of its own the first time it was looked at. Either an older version lost
// it or the reader took it back, so only a click may bring it back.
type SeenAccess = { allSites: boolean; sites: Record<string, "own" | "all" | "lost"> }

// A page needs a moment to turn all sites off. One that did not take them in this time was closed before it could.
const TURNING_OFF_LIMIT_MS = 60_000

// Compares the access held now with what was held at the last look. Access of a site's own that is gone was taken back
// in the browser's settings, unless "Detect on all sites" took it along, which it only does in Chromium: the notice then
// lists the site. The choice of a site taken back is forgotten, so nothing asks for it or gives it back. This goes by
// what is held and not by what the removal events name: choosing "on specific sites" in Chromium 148's settings sends
// two of them, all sites first and each single site after it, which looks the same as the reader taking that one site
// back.
// What a page turning all sites off lists beforehand is only what it may take. Once they are gone the list is worked out
// here, from the sites chosen by then and the access held then.
async function lookAtAccess(chosenNow: readonly string[] = []): Promise<void> {
    // One after another: a read started beside one that throws at once would fail with nobody listening.
    const permissions = await browser.permissions.getAll()
    const notice = await readNotice()
    const stored = await getProtected<Partial<SeenAccess>>("seenSiteAccess")
    const approved = await approvedOrigins()
    // A damaged record counts as none, or no look would ever succeed again.
    const before = { allSites: stored?.allSites === true, sites: stored?.sites ?? {} }
    const required = requiredGrants()
    const granted = (permissions.origins ?? []).filter(pattern => !required.has(pattern))
    const allSites = granted.some(coversAllSites)
    const own = granted.filter(pattern => !coversAllSites(pattern))
    const named = own.filter(pattern => !isWildcardHostGrant(pattern))
    const noted = new Set(notice?.followed)
    const going = notice?.going
    const wentOff = !!going && !allSites
    const listed = new Set(wentOff ? [] : noted)
    const takenAlong = (origin: string) =>
        import.meta.env.BROWSER !== "firefox" && before.allSites && (!!going || noted.has(origin))
    const sites: SeenAccess["sites"] = {}
    const takenBack: string[] = []
    for (const origin of new Set([...Object.keys(before.sites), ...approved, ...own])) {
        const was = before.sites[origin]
        const chosen = chosenNow.includes(origin)
        const address = origin.replace("*.", "").replace(/\*$/, "")
        // A site that had access of its own keeps it when the reader widened it to the site's subdomains.
        const covering = was === "own" ? own : named
        const covered = URL.canParse(address) && covering.some(pattern => patternCoversUrl(pattern, new URL(address)))
        if (covered || own.includes(origin)) {
            sites[origin] = "own"
            // All sites are allowed again: from here on it is listed only if the next switch-off takes it.
            if (allSites && !before.allSites) listed.delete(origin)
        } else if (was === "own" && !chosen && !takenAlong(origin)) {
            takenBack.push(origin)
            listed.delete(origin)
        } else if (allSites && (was === "own" || was === "all" || chosen)) sites[origin] = "all"
        else {
            // A site followed just now had its access a moment ago.
            const lost = chosen
                ? !(await browser.permissions.contains({ origins: [origin] }))
                : wentOff && (noted.has(origin) || (!!was && approved.has(origin)))
            if (lost) listed.add(origin)
            if ((was || chosen) && listed.has(origin)) sites[origin] = "lost"
        }
    }
    const followed = [...new Set([...noted, ...listed])].filter(origin => listed.has(origin))
    if (going && allSites && !(Math.abs(Date.now() - going.since) < TURNING_OFF_LIMIT_MS)) {
        const earlier = going.earlier?.followed ?? []
        await storeNotice({ ...going.earlier, followed: earlier.filter(origin => listed.has(origin)) })
    } else if (wentOff || followed.join() !== [...noted].join()) {
        await storeNotice({
            followed,
            requiredHidden: !!notice?.requiredHidden,
            ...(going && allSites ? { going } : {})
        })
    }
    if (takenBack.length > 0) await forget(takenBack)
    const seen = { allSites, sites }
    if (JSON.stringify(seen) !== JSON.stringify(before)) await setProtected("seenSiteAccess", seen)
}

export const noteSiteAccess = (): Promise<void> => inTurn(() => lookAtAccess())

// The sites whose access may be kept or given back without a new click.
export async function sitesAllowedByReader(): Promise<string[]> {
    return Object.keys((await getProtected<SeenAccess>("seenSiteAccess"))?.sites ?? {})
}

// A grant whose host is a wildcard ("https://*/*", "https://*.com/*") covers sites the user never named.
function isWildcardHostGrant(pattern: string): boolean {
    return pattern === "<all_urls>" || /^[^:]+:\/\/\*/.test(pattern)
}

// The manifest's required wildcards (the official sources' image hosts) are fixed at install and cover
// only hosts no added site may claim, so they do not make other grants suspect.
function requiredGrants(): Set<string> {
    try {
        return new Set(browser.runtime.getManifest().host_permissions ?? [])
    } catch {
        return new Set()
    }
}

// True when the browser grants every origin AND each one was chosen by the user. Without a wildcard-host
// grant every grant the browser holds is one the user gave site by site. With one, an origin counts only
// when its exact pattern is a grant of its own or the user approved it in this browser. Rejects when that cannot be
// read.
export async function readChosenAccess(origins: readonly string[]): Promise<boolean> {
    if (origins.length === 0) return false
    if (!(await browser.permissions.contains({ origins: [...origins] }))) return false
    const granted = new Set((await browser.permissions.getAll()).origins ?? [])
    const required = requiredGrants()
    if (![...granted].some(pattern => isWildcardHostGrant(pattern) && !required.has(pattern))) return true
    if (origins.every(origin => granted.has(origin))) return true
    const approved = await approvedOrigins()
    return origins.every(origin => granted.has(origin) || approved.has(origin))
}

// The same, with access that cannot be read counted as not chosen.
export const holdsChosenAccess = (origins: readonly string[]): Promise<boolean> =>
    readChosenAccess(origins).catch(() => false)
