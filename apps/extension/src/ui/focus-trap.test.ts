import { afterEach, describe, expect, it, vi } from "vitest"
import { holdFocus, keepFocusIn } from "./focus-trap"

// Minimal DOM: only what keepFocusIn touches. The title view's dialog holds two buttons; the command palette
// (opened with Ctrl/Cmd-K over the title view, rendered outside it) is another dialog.
type Fake = { name: string; focus: () => void; getClientRects: () => unknown[]; closest: () => unknown }
let active: Fake | null
const focused = () => active?.name

function fakeEl(name: string, inDialog = false): Fake {
    const el: Fake = {
        name,
        focus: () => {
            active = el
        },
        getClientRects: () => [{}],
        closest: () => (inDialog ? {} : null)
    }
    return el
}

function setup() {
    const items = [fakeEl("title back", true), fakeEl("title read", true)]
    const box = {
        querySelectorAll: () => items,
        contains: (el: unknown) => items.includes(el as Fake)
    } as unknown as HTMLElement
    vi.stubGlobal("document", {
        get activeElement() {
            return active
        }
    })
    const tab = (shiftKey = false) =>
        ({ key: "Tab", shiftKey, preventDefault: vi.fn() }) as unknown as KeyboardEvent & {
            preventDefault: ReturnType<typeof vi.fn>
        }
    return { box, items, tab }
}

afterEach(() => vi.unstubAllGlobals())

describe("keepFocusIn", () => {
    it("leaves Tab alone while focus is inside another open dialog", () => {
        const { box, tab } = setup()
        active = fakeEl("palette input", true)
        const event = tab()
        keepFocusIn(box, event)
        expect(focused()).toBe("palette input")
        expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it("brings focus that fell to the body back to the first or last control", () => {
        const { box, tab } = setup()
        active = fakeEl("body")
        keepFocusIn(box, tab())
        expect(focused()).toBe("title back")
        active = fakeEl("body")
        keepFocusIn(box, tab(true))
        expect(focused()).toBe("title read")
    })

    it("brings focus back when nothing is focused", () => {
        const { box, tab } = setup()
        active = null
        const event = tab()
        keepFocusIn(box, event)
        expect(focused()).toBe("title back")
        expect(event.preventDefault).toHaveBeenCalled()
    })

    it("wraps Tab and Shift+Tab inside the dialog", () => {
        const { box, items, tab } = setup()
        active = items[1]!
        keepFocusIn(box, tab())
        expect(focused()).toBe("title back")
        keepFocusIn(box, tab(true))
        expect(focused()).toBe("title read")
    })
    it("sends Shift+Tab from the dialog itself to its last control, not behind it", () => {
        const { box, tab } = setup()
        const own = { ...box, contains: () => true } as unknown as HTMLElement
        active = own as unknown as Fake
        keepFocusIn(own, tab(true))
        expect(focused()).toBe("title read")
    })
})

describe("holdFocus", () => {
    class FakeElement {
        isConnected = true
        constructor(
            readonly name: string,
            readonly inside: FakeElement[] = []
        ) {}
        contains(el: unknown) {
            return el === this || this.inside.includes(el as FakeElement)
        }
        closest() {
            return this.name.startsWith("palette") ? this : null
        }
        querySelectorAll() {
            return this.inside
        }
        getClientRects() {
            return [{}]
        }
        focus() {
            active = this as unknown as Fake
        }
    }

    function page() {
        const listeners = new Set<(event: KeyboardEvent) => void>()
        vi.stubGlobal("HTMLElement", FakeElement)
        vi.stubGlobal("document", {
            get activeElement() {
                return active
            }
        })
        vi.stubGlobal("window", {
            addEventListener: (_: string, run: (event: KeyboardEvent) => void) => listeners.add(run),
            removeEventListener: (_: string, run: (event: KeyboardEvent) => void) => listeners.delete(run)
        })
        const press = (key: string, extra = {}) => {
            const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra }
            for (const run of [...listeners]) run(event as unknown as KeyboardEvent)
        }
        const box = (name: string, inside: FakeElement[] = []) =>
            new FakeElement(name, inside) as FakeElement & HTMLElement
        return { box, press }
    }

    it("moves focus in and gives it back to what opened the dialog", () => {
        const { box } = page()
        const opener = box("options button")
        opener.focus()
        const release = holdFocus(box("title page"), opener, () => undefined)
        expect(focused()).toBe("title page")
        release()
        expect(focused()).toBe("options button")
    })

    it("closes on Escape, never on Enter, and not while text is being composed", () => {
        const { box, press } = page()
        const onEscape = vi.fn()
        const release = holdFocus(box("title page"), null, onEscape)
        press("Enter")
        press("Escape", { isComposing: true })
        expect(onEscape).not.toHaveBeenCalled()
        active = box("body")
        press("Escape")
        expect(onEscape).toHaveBeenCalledTimes(1)
        release()
        press("Escape")
        expect(onEscape).toHaveBeenCalledTimes(1)
    })

    it("closes the dialog opened last first, and leaves the command palette its own Escape", () => {
        const { box, press } = page()
        const under = vi.fn()
        const over = vi.fn()
        const releaseUnder = holdFocus(box("title page"), null, under)
        const releaseOver = holdFocus(box("change source"), null, over)
        press("Escape")
        expect([under.mock.calls.length, over.mock.calls.length]).toEqual([0, 1])
        releaseOver()
        active = box("palette input")
        press("Escape")
        expect(under).not.toHaveBeenCalled()
        active = box("body")
        press("Escape")
        expect(under).toHaveBeenCalledTimes(1)
        releaseUnder()
    })
})
