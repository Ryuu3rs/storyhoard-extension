import { allSitesPermission } from "./permissions"

// Turning "Detect on all sites" off removes the access to every site, so each site the user follows is first
// given access of its own. Runs in a page, straight from the click.

export type AllSitesOff = {
    // False when the access was left as it was, because the followed sites could not be read or secured first.
    done: boolean
    followed: string[] | undefined
    // The followed sites' patterns that hold no access after all.
    lost: string[]
}

// `known` is the list the page already holds: its request is the first await of the click, which Firefox needs.
// Both browsers grant a pattern the all-sites access covers without a prompt. The list is read again before
// anything is removed, because the page's own can be missing or older than the last site followed.
export async function turnOffAllSites(
    known: string[] | undefined,
    readFollowed: () => Promise<string[]>
): Promise<AllSitesOff> {
    const asked = known ?? []
    if (asked.length > 0) await browser.permissions.request({ origins: asked }).catch(() => false)
    const followed = await readFollowed().catch(() => undefined)
    if (!followed) return { done: false, followed: known, lost: [] }
    const unasked = followed.filter(origin => !asked.includes(origin))
    if (unasked.length > 0 && !(await browser.permissions.request({ origins: unasked }).catch(() => false))) {
        return { done: false, followed, lost: [] }
    }
    await browser.permissions.remove(allSitesPermission()).catch(() => false)
    return { done: true, followed, lost: await originsWithoutAccess(followed) }
}

export async function originsWithoutAccess(origins: readonly string[]): Promise<string[]> {
    const held = await Promise.all(
        origins.map(origin => browser.permissions.contains({ origins: [origin] }).catch(() => false))
    )
    return origins.filter((_, i) => !held[i])
}

// A site's www and bare addresses count as one site.
export function followedSitesLostMessage(lost: readonly string[]): string {
    const sites = new Set(lost.map(origin => origin.replace(/^https:\/\/(?:www\.)?/, "")))
    return sites.size === 1 ? "1 site you follow lost access." : `${sites.size} sites you follow lost access.`
}
