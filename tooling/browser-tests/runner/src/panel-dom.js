// The on-page panel is built in a closed shadow root, so a page's scripts cannot reach it, and neither can
// Playwright locators. These helpers reach it through the DevTools protocol, which sees closed roots, and
// click with real mouse input at the control's own position, so the panel's checks (a trusted click on the
// visible control, on top at that point) see exactly what a user's click looks like. Chromium only.

// The panel rebuilds parts of itself (the chapter dropdown when its list arrives) and swaps its whole host on a
// mode change, which drops the node ids of the removed elements. So a read never resolves elements by ids from
// an earlier snapshot: it resolves only the shadow root and reads everything in one call in the page, which sees
// a single build. A root whose host was swapped out between the two steps is read again from a fresh snapshot.

const HOST = "#__amr-chapter-prompt__"
const SNAPSHOT_ATTEMPTS = 5

const DESCRIBE_ALL = `function (selector) {
    if (!this.host || !this.host.isConnected) return null
    return Array.from(this.querySelectorAll(selector), element => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return {
            text: (element.textContent || "").trim(),
            label: element.getAttribute("aria-label"),
            disabled: element.disabled === true,
            options: element.options ? element.options.length : undefined,
            selected:
                element.selectedOptions && element.selectedOptions[0]
                    ? element.selectedOptions[0].textContent.trim()
                    : undefined,
            visible: rect.width > 0 && rect.height > 0 && style.visibility === "visible",
            x: rect.x + rect.width / 2,
            y: rect.y + rect.height / 2
        }
    })
}`

const WRAP_TEXT = `function () {
    if (!this.host || !this.host.isConnected) return null
    const wrap = this.querySelector(".wrap")
    return wrap ? wrap.innerText : ""
}`

function attribute(node, name) {
    const attributes = node.attributes ?? []
    for (let i = 0; i < attributes.length; i += 2) if (attributes[i] === name) return attributes[i + 1]
    return undefined
}

function findHost(node, mode) {
    if (attribute(node, "id") === HOST.slice(1) && (!mode || attribute(node, "data-amr-mode") === mode)) return node
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        const found = findHost(child, mode)
        if (found) return found
    }
    return undefined
}

async function resolveObject(session, nodeId) {
    try {
        const { object } = await session.send("DOM.resolveNode", { nodeId })
        return object.objectId
    } catch (error) {
        if (/No node with given id/.test(String(error?.message))) return undefined
        throw error
    }
}

// Runs functionDeclaration (with args) on the panel's shadow root and returns its value, or `absent` when there
// is no panel (of that mode). The function returns null when the root it was given is no longer on the page.
async function readPanelRoot(page, mode, functionDeclaration, args, absent) {
    const session = await page.context().newCDPSession(page)
    try {
        for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
            const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true })
            const shadow = findHost(root, mode)?.shadowRoots?.[0]
            if (!shadow) return absent
            const objectId = await resolveObject(session, shadow.nodeId)
            if (!objectId) continue
            const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", {
                objectId,
                functionDeclaration,
                arguments: args.map(value => ({ value })),
                returnByValue: true
            })
            if (exceptionDetails) throw new Error(`Reading the panel failed: ${exceptionDetails.text}`)
            if (result.value !== null) return result.value
        }
        throw new Error(`The panel was replaced on each of ${SNAPSHOT_ATTEMPTS} reads in a row`)
    } finally {
        await session.detach().catch(() => {})
    }
}

// Every element in the panel matching the selector, described: text, aria-label, disabled, option count,
// selected option, visibility and its centre on the page. Empty when there is no panel (of that mode).
export async function panelElements(page, selector, { mode } = {}) {
    return readPanelRoot(page, mode, DESCRIBE_ALL, [selector], [])
}

// The panel's text as the user sees it (hidden parts left out). Undefined when there is no panel.
export async function panelText(page, { mode } = {}) {
    return readPanelRoot(page, mode, WRAP_TEXT, [], undefined)
}

// Click a visible, enabled panel control with the mouse, once it has stopped moving (the panel animates in).
export async function clickPanel(page, selector, { text, mode, timeout = 10_000 } = {}) {
    const deadline = Date.now() + timeout
    const find = async () =>
        (await panelElements(page, selector, { mode })).find(
            element => element.visible && !element.disabled && (text === undefined || element.text === text)
        )
    let last
    while (Date.now() < deadline) {
        const found = await find()
        if (found && last && found.x === last.x && found.y === last.y) {
            await page.mouse.click(found.x, found.y)
            return
        }
        last = found
        await page.waitForTimeout(200)
    }
    throw new Error(`No visible, enabled panel control ${selector}${text ? ` "${text}"` : ""} within ${timeout}ms`)
}
