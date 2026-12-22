// What the toolbar popup was doing when it asked for a site's access. Desktop Firefox shows the access prompt
// under the popup, so the popup closes itself after asking and the background finishes the add or turn-on once
// the grant arrives.

export const SITE_GRANT_INTENT_KEY = "siteGrantIntent"
const INTENT_TTL_MS = 5 * 60_000

export type SiteGrantIntent = {
    kind: "add" | "turn-on"
    url: string
    tabId?: number
    origins: string[]
    // The origins among them whose access was not held before the click: an add or turn-on that fails gives back
    // only these.
    granted?: string[]
    at: number
}

// An intent from this click, not one left behind by a prompt the user turned down earlier.
export function liveSiteGrantIntent(value: unknown, now: number): SiteGrantIntent | undefined {
    if (!value || typeof value !== "object") return undefined
    const { kind, url, tabId, origins, granted, at } = value as Record<string, unknown>
    if (kind !== "add" && kind !== "turn-on") return undefined
    if (typeof url !== "string" || typeof at !== "number") return undefined
    if (!Array.isArray(origins) || origins.length === 0 || !origins.every(o => typeof o === "string")) return undefined
    if (tabId !== undefined && typeof tabId !== "number") return undefined
    // A list that is present but malformed names nothing to give back; an intent from an older build has none.
    const grantedNow =
        granted === undefined
            ? undefined
            : Array.isArray(granted)
              ? granted.filter(o => typeof o === "string" && origins.includes(o))
              : []
    if (at > now || now - at > INTENT_TTL_MS) return undefined
    return {
        kind,
        url,
        origins,
        at,
        ...(typeof tabId === "number" ? { tabId } : {}),
        ...(grantedNow ? { granted: grantedNow } : {})
    }
}
