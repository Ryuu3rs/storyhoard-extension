import { afterEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { rowsOf, startWorker, type WebPage } from "../../test-support/whole-worker"

// A reader posts the support log in public. The names and keys of the accounts it was made with are taken out of every
// line of it, whatever a message of the program or of a site said.

const ORIGIN = "https://reader.example"
const CHAPTER = `${ORIGIN}/manga/lantern/chapter-3`
const PAGE: WebPage = { title: "The lantern", links: [{ href: CHAPTER, text: "Chapter 3" }], reader: true }
const ANSWERS: Record<string, object> = {
    "account:status": { token: "wl_4417", userId: "reader-4417", name: "Merlin Kestrel", autoSync: true },
    "sync:status": { hasToken: true, autoSync: true, gistId: "abcdef0123" },
    "anilist:status": { hasToken: true, autoSync: true, viewerName: "ospreyreads" }
}
const PRIVATE = ["wl_4417", "reader-4417", "Merlin Kestrel", "abcdef0123", "ospreyreads"]

afterEach(() => void vi.restoreAllMocks())

describe("the names of the reader's accounts", { timeout: 60_000 }, () => {
    it("are in no line of the support log nor of the info on one title", async () => {
        const web = { page: (url: string) => (url.startsWith(`${ORIGIN}/manga/lantern`) ? PAGE : undefined) }
        let mangaId = ""
        const worker = await startWorker(() => import("../../../entrypoints/background"), web, undefined, {
            "runtime.sendMessage": async (message: { type: string }) => {
                const data = (await worker.ask(message)) as Record<string, unknown>
                if (message.type !== "support:rows") return { ok: true, data: ANSWERS[message.type] ?? data }
                const said = PRIVATE.map((word, at) => ({
                    id: 9000 + at,
                    ts: Date.now(),
                    level: "warn",
                    scope: "library",
                    message: `refused for ${word}, line ${at}`,
                    detail: JSON.stringify({ mangaId })
                }))
                return { ok: true, data: { ...data, logs: [...(data["logs"] as object[]), ...said] } }
            }
        })
        await worker.visit(CHAPTER)
        await worker.add(CHAPTER)
        mangaId = rowsOf<LibraryManga>(await worker.save(), "manga")[0]!.id
        const { supportText } = await import(".")
        for (const text of [await supportText(), await supportText(mangaId)]) {
            expect(text.split("refused for [hidden]")).toHaveLength(PRIVATE.length + 1)
            for (const word of PRIVATE) expect(text).not.toContain(word)
        }
    })
})
