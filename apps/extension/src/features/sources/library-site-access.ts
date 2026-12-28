// Which of the library's sites still need host access, for the Library page's one-click ask. A user who
// missed the browser's prompt (hidden behind the toolbar popup, or never shown on a phone), or whose sites
// arrived through account sync, has titles on sites the extension cannot read.

// Where the notice of lost site access is stored. Written after a site on it is registered again.
export const SITE_ACCESS_NOTICE_KEY = "siteAccessNotice"

// followed: the sites that lost their access when "Detect on all sites" was turned off.
// requiredHidden: the reader closed the notice about the hosts the extension always needs.
// going: all sites are being turned off since then. `followed` is what that may take, `earlier` the notice before it.
type Notice = { followed: string[]; requiredHidden: boolean }
export type SiteAccessNotice = Notice & { going?: { since: number; earlier: Notice } }

export type SiteAccessState = { sourceId: string; canTurnOn: boolean; origins: readonly string[] }

export type LibraryAccessGap = { sourceIds: string[]; origins: string[] }

// The sites that can be turned on and the https patterns to ask for. A site whose patterns the install
// already grants (the official partner sites) is never listed.
export function libraryAccessGap(
    sites: readonly SiteAccessState[],
    installGranted: readonly string[]
): LibraryAccessGap {
    const granted = new Set(installGranted)
    const sourceIds: string[] = []
    const origins = new Set<string>()
    for (const site of sites) {
        if (!site.canTurnOn || sourceIds.includes(site.sourceId)) continue
        const missing = site.origins.filter(origin => origin.startsWith("https://") && !granted.has(origin))
        if (missing.length === 0) continue
        sourceIds.push(site.sourceId)
        for (const origin of missing) origins.add(origin)
    }
    return { sourceIds, origins: [...origins] }
}

export function libraryAccessMessage(siteCount: number): string {
    return siteCount === 1
        ? "1 site in your library needs access to show the reading panel and check for new chapters."
        : `${siteCount} sites in your library need access to show the reading panel and check for new chapters.`
}
