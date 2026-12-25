import { FOLLOW_ALL_INTENT_KEY, liveFollowAllIntent } from "./follow-all-offer"
import { ALL_SITES_ORIGIN, allSitesPermission } from "../sources"
import { getSettings, updateSettings } from "../../settings"
import type { HandlerMap } from "../../background/handler-types"
import { recheckTab } from "./tab-updated"

// The grant event and the popup's own message can both arrive for one click; runs are queued so the second
// finds the intent already spent.
let queue: Promise<unknown> = Promise.resolve()

export function completeFollowAll(): Promise<boolean> {
    const run = queue.then(finishFollowAll, finishFollowAll)
    queue = run.catch(() => undefined)
    return run
}

async function finishFollowAll(): Promise<boolean> {
    const stored = await browser.storage.local.get(FOLLOW_ALL_INTENT_KEY)
    if (stored[FOLLOW_ALL_INTENT_KEY] === undefined) return false
    await browser.storage.local.remove(FOLLOW_ALL_INTENT_KEY)
    const intent = liveFollowAllIntent(stored[FOLLOW_ALL_INTENT_KEY], Date.now())
    if (!intent) return false
    if (!(await browser.permissions.contains(allSitesPermission()).catch(() => false))) return false
    await updateSettings({ autoFollowDetected: true })
    await recheckTab(intent.tabId).catch(() => undefined)
    return true
}

export function onPermissionsAdded(added: { origins?: string[] | undefined }): void {
    if (!added.origins?.includes(ALL_SITES_ORIGIN)) return
    void completeFollowAll().catch(() => undefined)
}

export const followAllHandlers: HandlerMap = {
    // Whether sites are followed now, whichever of the two finished it.
    "source:follow-all": async () => {
        await completeFollowAll()
        return { done: (await getSettings()).autoFollowDetected }
    }
}
