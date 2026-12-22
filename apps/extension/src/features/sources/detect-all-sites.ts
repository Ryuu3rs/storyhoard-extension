import { sendRuntimeMessage } from "../../runtime"
import type { HostOriginsOf } from "./arch-sources"
import { ALL_SITES_ORIGIN, allSitesPermission, patternCoversUrl } from "./permissions"

// Turning "Detect on all sites" off gives back the access to every site. Runs in a page, straight from the click.
//
// Chromium takes every narrower access with it: the sites allowed one by one, and the hosts the manifest requires,
// which only a browser restart or a new prompt brings back. A site allowed while all sites are is stored without a
// prompt, and can be asked for again without one after the removal.
// Firefox takes only the all-sites access, but it stores nothing for a site asked for while all sites are allowed,
// and refuses any request made after the click's first wait. So sites followed that way need a click of their own.
const onFirefox = () => import.meta.env.BROWSER === "firefox"

export const SITE_ACCESS_NOTICE_KEY = "siteAccessNotice"
type StoredNotice = { followed: string[]; requiredHidden: boolean }

export type LostAccess = { followed: string[]; required: string[] }

// "unread" and "unkept" left the access as it was; "refused" means the browser did not take it back.
export type AllSitesOff = "off" | "unread" | "unkept" | "refused"

const hostOrigins = (of: HostOriginsOf) => sendRuntimeMessage<string[]>({ type: "source:host-origins", of })

export const allSitesHeld = () => browser.permissions.contains(allSitesPermission()).catch(() => false)

export const requestAccess = (origins: string[]) =>
    origins.length === 0 ? Promise.resolve(true) : browser.permissions.request({ origins }).catch(() => false)

async function withoutAccess(origins: readonly string[]): Promise<string[]> {
    const held = await Promise.all(
        origins.map(origin => browser.permissions.contains({ origins: [origin] }).catch(() => false))
    )
    return origins.filter((_, i) => !held[i])
}

async function storedNotice(): Promise<StoredNotice> {
    const stored = (await browser.storage.local.get(SITE_ACCESS_NOTICE_KEY))[SITE_ACCESS_NOTICE_KEY]
    return { followed: [], requiredHidden: false, ...(stored as Partial<StoredNotice> | undefined) }
}

const storeNotice = (notice: StoredNotice) => browser.storage.local.set({ [SITE_ACCESS_NOTICE_KEY]: notice })

export async function turnOffAllSites(): Promise<AllSitesOff> {
    // Stored before anything is removed, so a page closed halfway still says what was lost.
    const followed = await hostOrigins("followed")
        .then(async origins => {
            await storeNotice({ followed: origins, requiredHidden: false })
            return origins
        })
        .catch(() => undefined)
    if (!followed) return "unread"
    // Also the proof that the click still counts, so the request after the removal goes through.
    if (!onFirefox() && !(await requestAccess(followed))) return "unkept"
    await browser.permissions.remove(allSitesPermission()).catch(() => false)
    if (await allSitesHeld()) return "refused"
    if (!onFirefox()) {
        await requestAccess(followed)
        void requiredWithoutAccess().then(requestAccess)
    }
    return "off"
}

// Firefox keeps the required hosts, so one missing there was turned off by the user.
const requiredWithoutAccess = async (): Promise<string[]> =>
    onFirefox() ? [] : withoutAccess(browser.runtime.getManifest().host_permissions ?? [])

// The access to ask for again: followed sites that lost theirs when all sites were turned off and are still kept,
// and required hosts.
export async function lostAccess(): Promise<LostAccess> {
    const notice = await storedNotice()
    const required = notice.requiredHidden ? [] : await requiredWithoutAccess()
    if (notice.followed.length === 0 || (await allSitesHeld())) return { followed: [], required }
    const kept = await hostOrigins("stored").catch(() => notice.followed)
    const followed = await withoutAccess(notice.followed.filter(origin => kept.includes(origin)))
    // A site allowed again, or removed, does not come back to the notice later.
    if (followed.length < notice.followed.length) await storeNotice({ ...notice, followed })
    return { followed, required }
}

export async function dismissLostAccess(which: keyof LostAccess): Promise<void> {
    const notice = await storedNotice()
    await storeNotice(which === "followed" ? { ...notice, followed: [] } : { ...notice, requiredHidden: true })
}

// The followed sites that will lose access when all sites are turned off. None on Chromium, where they keep it.
export async function followedThroughAllSites(): Promise<string[]> {
    if (!onFirefox() || !(await allSitesHeld())) return []
    const granted = (await browser.permissions.getAll()).origins ?? []
    const own = granted.filter(pattern => pattern !== ALL_SITES_ORIGIN)
    return (await hostOrigins("followed")).filter(
        origin => !own.some(pattern => patternCoversUrl(pattern, new URL(origin.replace("*.", "").slice(0, -1))))
    )
}

// A site's www and bare addresses count as one site.
export const siteNames = (origins: readonly string[]): string[] => [
    ...new Set(origins.map(origin => origin.replace(/^https:\/\/(?:www\.|\*\.)?/, "").replace(/\/.*$/, "")))
]
