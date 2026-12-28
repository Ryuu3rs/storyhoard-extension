import { sanitizePageText } from "../../core/page-text"
import { getSettings } from "../../settings"

export const MAX_NOTIFIED_TITLE_LENGTH = 60

// Shared id so the background click handler can recognise our own notification and open
// the app (rather than reacting to any notification in the browser).
export const NEW_CHAPTERS_NOTIFICATION_ID = "amr-new-chapters"

const KEPT_NOTICE_KEY = "noticeOverUpdate"
const KEPT_FOR_MS = 10 * 60_000

type Notice = { title: string; message: string }

export async function showNotice(id: string, { title, message }: Notice): Promise<void> {
    await browser.notifications?.create?.(id, {
        type: "basic",
        iconUrl: browser.runtime.getURL("/icons/icon_128.png"),
        title,
        message
    })
}

async function show(notice: Notice): Promise<void> {
    if ((await getSettings()).notifyNewChapters) await showNotice(NEW_CHAPTERS_NOTIFICATION_ID, notice)
}

// Fires a single aggregate desktop notification for the titles that gained a new chapter
// on the last update check. Opt-out via the notifyNewChapters setting. Best-effort: it
// swallows every failure so it can never break the update loop, and no-ops when the
// notifications API is unavailable.
export async function notifyNewChapters(titles: readonly string[]): Promise<void> {
    if (titles.length === 0) return
    try {
        // A title can come from a page the user visited, so each is one capped line of plain text: the
        // notification carries the extension's name and icon, and must not carry a message a page wrote.
        const shown = titles.slice(0, 5).map(text => sanitizePageText(text, MAX_NOTIFIED_TITLE_LENGTH) || "Untitled")
        const title = titles.length === 1 ? "New chapter available" : `${titles.length} titles updated`
        const message =
            titles.length === 1
                ? shown[0]!
                : shown.join(", ") + (titles.length > shown.length ? `, and ${titles.length - shown.length} more` : "")

        await show({ title, message })
    } catch (error) {
        console.warn("[StoryHoard] Failed to show new-chapter notification", error)
    }
}

// Firefox closes the notice when it replaces the version that sent it, and no later check announces those chapters
// again. So what it says is kept just before, and the new version shows it once more. No notice may hold an update back.
export async function keepNotice(): Promise<void> {
    try {
        const notices: Record<string, unknown> = await browser.notifications.getAll()
        // Chromium answers only that there is a notice, not what it says.
        const { title, message } = (notices[NEW_CHAPTERS_NOTIFICATION_ID] ?? {}) as { title?: string; message?: string }
        await browser.storage.local.set({ [KEPT_NOTICE_KEY]: title ? { title, message, at: Date.now() } : null })
    } catch (error) {
        console.warn("[StoryHoard] Failed to keep the new-chapter notification over an update", error)
    }
}

export async function showKeptNotice(): Promise<void> {
    const kept = (await browser.storage.local.get(KEPT_NOTICE_KEY))[KEPT_NOTICE_KEY] as
        | { title: string; message: string; at: number }
        | null
        | undefined
    if (!kept) return
    await browser.storage.local.remove(KEPT_NOTICE_KEY)
    if (Date.now() - kept.at < KEPT_FOR_MS) await show(kept)
}
