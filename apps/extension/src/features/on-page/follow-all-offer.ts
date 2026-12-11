// The toolbar popup's one-click setup on a reader page: all-sites access plus following recognised sites.
// The popup stores the intent before it asks for access, because Firefox may close the popup while its
// prompt is open; the background then finishes the setup when the grant arrives.
export const FOLLOW_ALL_INTENT_KEY = "followAllIntent"
export const FOLLOW_ALL_DISMISSED_KEY = "followAllOfferDismissed"
const INTENT_TTL_MS = 5 * 60_000

// The toolbar badge offerAddIfReader puts on a reader page the extension can add.
export const ADD_AVAILABLE_BADGE = "+"

export type FollowAllIntent = { tabId: number; at: number }

// An intent from this click, not one left behind by a prompt the user turned down earlier.
export function liveFollowAllIntent(value: unknown, now: number): FollowAllIntent | undefined {
    if (!value || typeof value !== "object") return undefined
    const { tabId, at } = value as Record<string, unknown>
    if (typeof tabId !== "number" || typeof at !== "number") return undefined
    if (at > now || now - at > INTENT_TTL_MS) return undefined
    return { tabId, at }
}

type Detected = { status: "none" | "known" | "off" } | { status: "found"; matchOk: boolean; upgrade: boolean }

export function shouldOfferFollowAll(state: {
    allSitesHeld: boolean
    dismissed: boolean
    detected: Detected
    badge: string
}): boolean {
    if (state.allSitesHeld || state.dismissed) return false
    if (state.detected.status === "found") return state.detected.matchOk && !state.detected.upgrade
    return state.detected.status === "none" && state.badge === ADD_AVAILABLE_BADGE
}
