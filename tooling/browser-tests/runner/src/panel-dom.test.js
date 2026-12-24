import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { panelElements, panelText } from "./panel-dom.js"

// The panel rebuilds its chapter dropdown (and swaps its whole host on a mode change) while a test reads it.
// A read that resolved each element by a node id taken from an earlier snapshot failed with "No node with given
// id" whenever a rebuild landed between the two steps. Each read must see one whole build or retry, never throw.
// The change is made at an exact step of the read, not by a timer, so the outcome does not depend on how fast
// the PC is.

const PANEL = `
    let build = 0
    let host
    let select
    function rebuild() {
        build += 1
        select.innerHTML = ""
        for (let i = 0; i < 12; i++) {
            const option = document.createElement("option")
            option.textContent = "b" + build + ":" + i
            select.append(option)
        }
        return build
    }
    function swapHost() {
        host?.remove()
        host = document.createElement("div")
        host.id = "__amr-chapter-prompt__"
        host.dataset.amrMode = "followed"
        const shadow = host.attachShadow({ mode: "closed" })
        const wrap = document.createElement("div")
        wrap.className = "wrap"
        select = document.createElement("select")
        wrap.append(select)
        shadow.append(wrap)
        document.body.append(host)
        return rebuild()
    }
    swapHost()
`

const READ_STEPS = ["DOM.getDocument", "DOM.resolveNode"]

// The page as the helpers see it, with onStep run right after each DevTools command of a read.
function pageWithSteps(page, onStep) {
    return {
        context: () => ({
            newCDPSession: async () => {
                const session = await page.context().newCDPSession(page)
                return {
                    send: async (command, params) => {
                        const answer = await session.send(command, params)
                        await onStep(command)
                        return answer
                    },
                    detach: () => session.detach()
                }
            }
        })
    }
}

function optionsOf(build) {
    return Array.from({ length: 12 }, (_, i) => `b${build}:${i}`)
}

let browser
let page

test.beforeAll(async () => {
    browser = await chromium.launch({ channel: "chromium", headless: true })
})

test.afterAll(async () => {
    await browser?.close()
})

test.beforeEach(async () => {
    page = await browser.newPage()
    await page.setContent("<!doctype html><body></body>")
    await page.addScriptTag({ content: PANEL })
})

test.afterEach(async () => {
    await page.close()
})

for (const change of ["rebuild", "swapHost"]) {
    for (const step of READ_STEPS) {
        test(`a read sees one whole build when ${change} lands right after ${step}`, async () => {
            let build
            const changedOnce = () => {
                let changed = false
                return pageWithSteps(page, async command => {
                    if (changed || command !== step) return
                    changed = true
                    build = await page.evaluate(name => window[name](), change)
                })
            }
            const options = await panelElements(changedOnce(), "option", { mode: "followed" })
            expect(options.map(option => option.text)).toEqual(optionsOf(build))
            expect(await panelText(changedOnce(), { mode: "followed" })).toContain(`b${build}:0`)
        })
    }
}

test("a read sees one whole build when the dropdown is rebuilt after every step", async () => {
    const builds = []
    const busy = pageWithSteps(page, async () => void builds.push(await page.evaluate(() => window.rebuild())))
    const options = (await panelElements(busy, "option", { mode: "followed" })).map(option => option.text)
    expect(builds.map(optionsOf)).toContainEqual(options)
})

test("a read of a panel that is swapped every time gives up with a clear message", async () => {
    const swapped = pageWithSteps(page, async command => {
        if (command === "DOM.getDocument") await page.evaluate(() => window.swapHost())
    })
    await expect(panelElements(swapped, "option", { mode: "followed" })).rejects.toThrow(/The panel was replaced/)
})
