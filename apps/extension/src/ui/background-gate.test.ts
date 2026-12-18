import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseHTML } from "linkedom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const dom = parseHTML("<!doctype html><html><head></head><body></body></html>")
for (const name of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Text", "Comment", "Event"])
    vi.stubGlobal(name, (dom as unknown as Record<string, unknown>)[name])

// Svelte reads firstChild and nextSibling through the getters on Node.prototype. linkedom's base getters there
// answer null and only its subclasses answer properly, so the base ones are pointed at the subclass getters.
for (const key of ["firstChild", "nextSibling"]) {
    Object.defineProperty(dom.Node.prototype, key, {
        configurable: true,
        get(this: object) {
            for (let proto = Object.getPrototypeOf(this); proto && proto !== dom.Node.prototype; ) {
                const getter = Object.getOwnPropertyDescriptor(proto, key)?.get
                if (getter) return getter.call(this)
                proto = Object.getPrototypeOf(proto)
            }
            return null
        }
    })
}

const sendMessage = vi.fn()
vi.stubGlobal("browser", { runtime: { sendMessage } })

const NO_LISTENER = "Could not establish connection. Receiving end does not exist."
const EMPTY_LIBRARY = "Your library is empty."

// Mounts the real gate around a page that shows its empty-library default, as the app and popup do, then runs
// the page's own first load.
async function openPage() {
    vi.resetModules()
    const { mount, flushSync, createRawSnippet } = await import("svelte")
    const { sendRuntimeMessage } = await import("../runtime")
    const { default: BackgroundGate } = await import("../../entrypoints/app/BackgroundGate.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    const children = createRawSnippet(() => ({ render: () => `<p>${EMPTY_LIBRARY}</p>` }))
    mount(BackgroundGate, { target, props: { children } })
    await sendRuntimeMessage({ type: "library:list" }).catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 0))
    flushSync()
    return target
}

beforeEach(() => {
    sendMessage.mockReset()
    document.body.innerHTML = ""
})

describe("pages behind the background gate", () => {
    it("show the notice and not the empty library when the background is unreachable", async () => {
        sendMessage.mockImplementation(async () => {
            throw new Error(NO_LISTENER)
        })

        const page = await openPage()

        expect(page.querySelector("[data-background-down]")).not.toBeNull()
        expect(page.textContent).toContain("Your library is safe - do not remove the extension.")
        expect(page.textContent).not.toContain(EMPTY_LIBRARY)
    })

    it("show the page and no notice when the background answers", async () => {
        sendMessage.mockResolvedValue({ ok: true, data: [] })

        const page = await openPage()

        expect(page.querySelector("[data-background-down]")).toBeNull()
        expect(page.textContent).toContain(EMPTY_LIBRARY)
    })
})

// App.svelte and the popup are not mounted under vitest, so these pin that every view they have sits behind the gate.
describe("pages that use the gate", () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")

    it("puts the whole app shell, every section included, behind it", () => {
        const app = read("../../entrypoints/app/App.svelte")
        expect(app).toMatch(/<BackgroundGate>\s*<div class="shell"/)
        expect(app).toMatch(/<\/main>\s*<\/div>\s*<\/BackgroundGate>/)
    })

    it("renders none of the app's drawers, dialogs or toasts while the gate blocks the page", () => {
        const app = read("../../entrypoints/app/App.svelte")
        const after = app.slice(app.indexOf("</BackgroundGate>") + "</BackgroundGate>".length)
        const markup = after.replace(/<!--[\s\S]*?-->/g, "").trim()
        expect(markup.startsWith("{#if !backgroundStatus.blocking}")).toBe(true)
        expect(markup.endsWith("{/if}")).toBe(true)
        for (const overlay of ["<TitleDrawer", "sug-toast", "palette-overlay", "<ChangeSourceDialog"])
            expect(after).toContain(overlay)
    })

    it("puts everything in the popup below its header behind it, the empty library included", () => {
        const popup = read("../../entrypoints/popup/App.svelte")
        expect(popup).toMatch(
            /<\/header>\s*<BackgroundGate>[\s\S]*Your library is empty\.[\s\S]*<\/BackgroundGate>\s*<\/main>/
        )
    })
})
