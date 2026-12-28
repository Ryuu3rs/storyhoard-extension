// A chapter the reader opened that storage would not take: they are told once, until a visit is stored again.

import { showNotice } from "../updates"

const NOTIFICATION_ID = "storyhoard-visit-not-stored"
const TOLD_KEY = "visitNotStoredTold"

// The names the database gives a full or failing disk, and the words of storage.local.
const DATABASE = /^(QuotaExceeded|Unknown|DatabaseClosed|OpenFailed|MissingAPI|InvalidState)Error$/
const STORAGE = /quota|no.?space|\bIO error/i

export function isStorageFailure(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false
    const { name = "", message = "", inner } = error as { name?: string; message?: string; inner?: unknown }
    // The browser takes a write back when the disk is full, often without saying why. Only the database's own errors
    // have `inner`: a request to a site that was given up is an AbortError too.
    if (name === "AbortError") return "inner" in error
    return DATABASE.test(name) || STORAGE.test(message) || isStorageFailure(inner)
}

// Undefined until this worker asks what the one before it told. That is kept in storage.session, which stays in memory,
// so a full disk does not matter to it. Should it fail as well, a second notice takes the place of the first.
let isTold: boolean | undefined

export async function visitStored(): Promise<void> {
    if (isTold === false) return
    isTold = false
    await browser.storage?.session?.remove(TOLD_KEY).catch(() => undefined)
}

export async function visitNotStored(error: unknown): Promise<void> {
    if (isTold || !isStorageFailure(error)) return
    const isFirst = isTold === undefined
    isTold = true
    try {
        const session = browser.storage?.session
        if (isFirst && (await session?.get(TOLD_KEY))?.[TOLD_KEY]) return
        await session?.set({ [TOLD_KEY]: true })
    } catch {
        // Told once by this worker all the same.
    }
    await showNotice(NOTIFICATION_ID, {
        title: "Chapter not saved",
        message:
            "StoryHoard could not save the chapter you opened: your storage is full, or the browser cannot write to it. " +
            "Free some space, then open the chapter again."
    }).catch(failure => console.warn("[StoryHoard] Failed to show that a visit was not stored", failure))
}
