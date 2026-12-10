import type { ChangeBus } from "./bus"
import type { ChangeBatch, ChangeTable } from "./types"
import { CHANGE_TABLES } from "./types"

// Pages run in their own contexts, so the background forwards each batch to them as a runtime message.
export const CHANGES_MESSAGE = "core:changes"

export type ChangesMessage = { type: typeof CHANGES_MESSAGE; batch: ChangeBatch }

const KNOWN_TABLES: ReadonlySet<string> = new Set(CHANGE_TABLES)

function isStringList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === "string")
}

function readBatch(message: unknown): ChangeBatch | null {
    if (message === null || typeof message !== "object") return null
    const { type, batch } = message as { type?: unknown; batch?: unknown }
    if (type !== CHANGES_MESSAGE || !Array.isArray(batch)) return null
    const valid = batch.every(
        event =>
            event !== null &&
            typeof event === "object" &&
            KNOWN_TABLES.has((event as { table?: unknown }).table as string) &&
            ["ids", "titleIds", "fields"].every(key => {
                const part = (event as Record<string, unknown>)[key]
                return part === undefined || isStringList(part)
            })
    )
    return valid ? (batch as ChangeBatch) : null
}

// Background side. A send with no page open rejects; that is expected and dropped.
export function forwardChangesToPages(
    bus: ChangeBus,
    send: (message: ChangesMessage) => Promise<unknown> = message => browser.runtime.sendMessage(message)
): () => void {
    return bus.subscribe(batch => {
        void send({ type: CHANGES_MESSAGE, batch }).catch(() => {})
    })
}

// Only the background forwards batches: an extension address outside any tab. A content script's message
// carries its page's address and tab.
function fromBackground(sender: { url?: string; tab?: unknown } | undefined): boolean {
    return (
        sender?.tab === undefined &&
        typeof sender?.url === "string" &&
        sender.url.startsWith(browser.runtime.getURL(""))
    )
}

// Page side. Calls `listener` with the part of each forwarded batch that touches `tables`.
export function subscribeChanges(tables: readonly ChangeTable[], listener: (batch: ChangeBatch) => void): () => void {
    const wanted = new Set<string>(tables)
    const onMessage = (message: unknown, sender?: { url?: string; tab?: unknown }) => {
        if (!fromBackground(sender)) return
        const batch = readBatch(message)
        if (!batch) return
        const matching = batch.filter(event => wanted.has(event.table))
        if (matching.length > 0) listener(matching)
    }
    browser.runtime.onMessage.addListener(onMessage)
    return () => browser.runtime.onMessage.removeListener(onMessage)
}
