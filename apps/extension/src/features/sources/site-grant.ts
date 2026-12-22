import { addSourceFromTab, turnOnSiteFromTab } from "./add-source-handlers"
import { SITE_GRANT_INTENT_KEY, liveSiteGrantIntent } from "./site-grant-intent"
import { captureChapter } from "../on-page"

// Grant events can arrive more than once for one prompt; runs are queued so a later one finds the intent spent.
let queue: Promise<unknown> = Promise.resolve()

export function completeSiteGrant(added?: string[]): Promise<boolean> {
    const finish = () => finishSiteGrant(added)
    const run = queue.then(finish, finish)
    queue = run.catch(() => undefined)
    return run
}

// A grant from somewhere else (the Library's access banner, Follow all) can arrive while an intent from a
// prompt the user turned down is still fresh. Only a grant that covers the intent's site completes it, and
// only a grant made for this prompt alone is given back when the turn-on fails.
async function finishSiteGrant(added?: string[]): Promise<boolean> {
    const stored = await browser.storage.local.get(SITE_GRANT_INTENT_KEY)
    if (stored[SITE_GRANT_INTENT_KEY] === undefined) return false
    const intent = liveSiteGrantIntent(stored[SITE_GRANT_INTENT_KEY], Date.now())
    if (intent && added && !added.some(origin => intent.origins.includes(origin))) return false
    await browser.storage.local.remove(SITE_GRANT_INTENT_KEY)
    if (!intent) return false
    if (!(await browser.permissions.contains({ origins: intent.origins }).catch(() => false))) return false
    const target = { url: intent.url, ...(intent.tabId !== undefined ? { tabId: intent.tabId } : {}) }
    // An intent saved by an older build does not say what the click granted: only what this grant added goes back.
    const grantedOrigins = intent.granted ?? added?.filter(origin => intent.origins.includes(origin)) ?? []
    const ownGrant = !added || added.every(origin => intent.origins.includes(origin))
    const result =
        intent.kind === "add"
            ? await addSourceFromTab({ ...target, grantedOrigins })
            : await turnOnSiteFromTab({
                  ...target,
                  ...(ownGrant && grantedOrigins.length > 0 ? { grantedOrigins } : {})
              })
    if (!result.ok) {
        const grantUnknown = !intent.granted && !added
        if (intent.kind === "turn-on" && result.reason !== "not-off" && grantUnknown) {
            await browser.permissions.remove({ origins: intent.origins }).catch(() => false)
        }
        return false
    }
    if (!result.carriedOver) await captureChapter(intent.url).catch(() => undefined)
    return true
}

export function onSiteGrantAdded(added: { origins?: string[] | undefined }): void {
    if (!added.origins?.length) return
    void completeSiteGrant(added.origins).catch(() => undefined)
}
