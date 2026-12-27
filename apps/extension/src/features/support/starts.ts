import { diag } from "../../core/log"
import { STARTED_KEY, UPDATED_KEY } from "./start-keys"

export type StartReason = "install" | "update" | "browser start" | "alarm" | "page" | "visit"
const EVENTS: Partial<Record<StartReason, string>> = {
    install: "installed",
    update: "updated",
    "browser start": "started with the browser"
}

let told: StartReason | undefined

// Why this background runs: the first thing that asked for it, or an event of the browser that comes with the start.
// Only those events get a line in the log, as an idle background starts again many times an hour.
export async function noteStart(why: StartReason, from?: string): Promise<void> {
    const event = EVENTS[why]
    if (told && (!event || EVENTS[told])) return
    told = why
    const at = Date.now()
    const to = browser.runtime.getManifest().version
    if (event) diag.info("background", why === "update" ? `updated${from ? ` from ${from}` : ""} to ${to}` : event)
    await browser.storage.local.set({
        [STARTED_KEY]: { at, why },
        ...(why === "update" ? { [UPDATED_KEY]: { ...(from ? { from } : {}), to, at } } : {})
    })
}
