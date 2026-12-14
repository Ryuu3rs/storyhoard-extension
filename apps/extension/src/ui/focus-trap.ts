const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const DIALOG = '[role="dialog"], [role="alertdialog"], dialog'

// Tab and Shift+Tab wrap around inside a modal dialog. Focus that has fallen out of it (to the page body,
// when the focused button was replaced) is brought back to its first or last control. Focus held by another
// dialog opened over this one (the command palette) is left where it is.
export function keepFocusIn(box: HTMLElement, event: KeyboardEvent): void {
    const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.getClientRects().length > 0)
    const first = items[0]
    const last = items.at(-1)
    if (!first || !last) return
    const active = document.activeElement
    if (!box.contains(active)) {
        if (active?.closest(DIALOG)) return
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
    } else if (event.shiftKey && (active === first || active === box)) {
        event.preventDefault()
        last.focus()
    } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
    }
}

const openDialogs: HTMLElement[] = []

// Makes an overlay behave as a modal dialog: focus moves into it, Tab stays inside, Escape asks to close it,
// and focus goes back to `opener` when it is taken down. Only the dialog opened last listens, so one opened
// over another is closed first. Escape works wherever focus has fallen, also when the focused button was
// replaced and the page body holds it.
export function holdFocus(box: HTMLElement, opener: Element | null, onEscape: () => void): () => void {
    openDialogs.push(box)
    if (!box.contains(document.activeElement)) box.focus({ preventScroll: true })
    const onKey = (event: KeyboardEvent) => {
        if (event.isComposing || (event.key !== "Escape" && event.key !== "Tab")) return
        if (openDialogs.at(-1) !== box) return
        const active = document.activeElement
        const inOther = active && !openDialogs.some(dialog => dialog.contains(active)) && active.closest(DIALOG)
        if (inOther) return
        if (event.key === "Tab") return keepFocusIn(box, event)
        event.stopPropagation()
        onEscape()
    }
    window.addEventListener("keydown", onKey, true)
    return () => {
        window.removeEventListener("keydown", onKey, true)
        openDialogs.splice(openDialogs.indexOf(box), 1)
        if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
}
