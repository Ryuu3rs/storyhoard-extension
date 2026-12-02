import { addSourceFromTab, turnOnSiteFromTab } from "../handlers/add-source"
import { SITE_GRANT_INTENT_KEY, liveSiteGrantIntent } from "../site-grant-intent"
import { captureChapter } from "./capture"

// Grant events can arrive more than once for one prompt; runs are queued so a later one finds the intent spent.
let queue: Promise<unknown> = Promise.resolve()

export function completeSiteGrant(): Promise<boolean> {
    const run = queue.then(finishSiteGrant, finishSiteGrant)
    queue = run.catch(() => undefined)
    return run
}

async function finishSiteGrant(): Promise<boolean> {
    const stored = await browser.storage.local.get(SITE_GRANT_INTENT_KEY)
    if (stored[SITE_GRANT_INTENT_KEY] === undefined) return false
    await browser.storage.local.remove(SITE_GRANT_INTENT_KEY)
    const intent = liveSiteGrantIntent(stored[SITE_GRANT_INTENT_KEY], Date.now())
    if (!intent) return false
    if (!(await browser.permissions.contains({ origins: intent.origins }).catch(() => false))) return false
    const target = { url: intent.url, ...(intent.tabId !== undefined ? { tabId: intent.tabId } : {}) }
    const result =
        intent.kind === "add"
            ? await addSourceFromTab({ ...target, grantedByCaller: true })
            : await turnOnSiteFromTab(target)
    if (!result.ok) {
        if (intent.kind === "turn-on") await browser.permissions.remove({ origins: intent.origins }).catch(() => false)
        return false
    }
    if (!result.carriedOver) await captureChapter(intent.url).catch(() => undefined)
    return true
}

export function onSiteGrantAdded(added: { origins?: string[] | undefined }): void {
    if (!added.origins?.length) return
    void completeSiteGrant().catch(() => undefined)
}
