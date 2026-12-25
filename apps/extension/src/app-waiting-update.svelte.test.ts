import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

type Changed = (changes: Record<string, unknown>) => void
const listeners = new Set<Changed>()
let session: Record<string, unknown>
let answer: () => unknown
const sent: { type: string }[] = []
vi.stubGlobal("browser", {
    runtime: {
        id: "test",
        sendMessage: async (request: { type: string }) => {
            sent.push(request)
            return { ok: true, data: answer() }
        }
    },
    storage: {
        session: { get: async (key: string) => (key in session ? { [key]: session[key] } : {}) },
        onChanged: {
            addListener: (listener: Changed) => listeners.add(listener),
            removeListener: (listener: Changed) => listeners.delete(listener)
        }
    }
})

beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ""
    session = {}
    answer = () => ({ started: true })
    sent.length = 0
})
afterEach(() => vi.useRealTimers())

async function openApp() {
    const { flushSync, mount, unmount } = await import("svelte")
    const { default: WaitingUpdate } = await import("../entrypoints/app/WaitingUpdate.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    const props = $state<{ version?: string | undefined }>({ version: undefined })
    const page = mount(WaitingUpdate, {
        target,
        props: {
            get version() {
                return props.version
            },
            set version(next) {
                props.version = next
            }
        }
    })
    const after = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms)
        flushSync()
    }
    await after(0)
    return {
        after,
        version: () => props.version,
        text: () => (target.textContent ?? "").replace(/\s+/g, " ").trim(),
        async arrives(version: string) {
            session["waitingUpdate"] = version
            for (const listener of listeners) listener({ waitingUpdate: { newValue: version } })
            await after(0)
        },
        async updateNow() {
            press(target.querySelector<HTMLElement>("button")!)
            await after(0)
        },
        close: () => unmount(page)
    }
}

const LINE = "StoryHoard v9.9.9 is ready. It goes in once StoryHoard is closed. Save what you are typing first."

it("says so when an update waits, also one that arrives while the app is open", async () => {
    let app = await openApp()
    expect(app.text()).toBe("")
    expect(app.version()).toBeUndefined()
    await app.arrives("9.9.9")
    expect(app.text()).toBe(`${LINE} Update now`)
    expect(app.version()).toBe("9.9.9")
    await app.close()
    expect(listeners.size).toBe(0)

    app = await openApp()
    expect(app.text()).toContain(LINE)
    await app.close()
})

it("asks for the update once, and says what to do when this page is still there afterwards", async () => {
    session["waitingUpdate"] = "9.9.9"
    const app = await openApp()
    await app.updateNow()
    expect(sent).toEqual([{ type: "extension-update:install" }])
    expect(app.text()).toBe(`${LINE} Updating...`)
    await app.after(10_000)
    expect(app.text()).toBe(
        `${LINE} Update now The update did not go in. Close the browser completely and open it again.`
    )
    await app.close()
})

it.each([
    ["something still runs", () => ({ started: false }), "StoryHoard is still busy. Try again in a minute."],
    [
        "the background does not answer",
        () => {
            throw new Error("no answer")
        },
        "StoryHoard did not answer. Try again."
    ]
])("offers the button again when %s", async (_case, said, note) => {
    session["waitingUpdate"] = "9.9.9"
    answer = said
    const app = await openApp()
    await app.updateNow()
    await app.after(60_000)
    expect(app.text()).toBe(`${LINE} Update now ${note}`)
    await app.close()
})
