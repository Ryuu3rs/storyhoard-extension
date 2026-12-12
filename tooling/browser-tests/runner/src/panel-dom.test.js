import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { panelElements, panelText } from "./panel-dom.js"

// The panel rebuilds its chapter dropdown (and swaps its whole host on a mode change) while a test reads it.
// A read that resolved each element by a node id taken from an earlier snapshot failed with "No node with given
// id" whenever a rebuild landed between the two steps. Each read must see one whole build or retry, never throw.

const CHURN = `
    let build = 0
    let host
    function mount() {
        host?.remove()
        host = document.createElement("div")
        host.id = "__amr-chapter-prompt__"
        host.dataset.amrMode = "followed"
        const shadow = host.attachShadow({ mode: "closed" })
        const wrap = document.createElement("div")
        wrap.className = "wrap"
        const select = document.createElement("select")
        wrap.append(select)
        shadow.append(wrap)
        document.body.append(host)
        return select
    }
    let select = mount()
    setInterval(() => {
        build += 1
        if (build % 25 === 0) select = mount()
        select.innerHTML = ""
        for (let i = 0; i < 12; i++) {
            const option = document.createElement("option")
            option.textContent = "b" + build + ":" + i
            select.append(option)
        }
    }, 1)
`

test("reading a panel that is rebuilding never fails on a stale node and sees one build at a time", async () => {
    const browser = await chromium.launch({ channel: "chromium", headless: true })
    try {
        const page = await browser.newPage()
        await page.setContent("<!doctype html><body></body>")
        await page.addScriptTag({ content: CHURN })
        let reads = 0
        for (let i = 0; i < 150; i++) {
            const options = await panelElements(page, "option", { mode: "followed" })
            if (options.length === 0) continue
            reads += 1
            const builds = new Set(options.map(option => option.text.split(":")[0]))
            expect(builds.size).toBe(1)
            expect(options).toHaveLength(12)
            expect(typeof (await panelText(page, { mode: "followed" }))).toBe("string")
        }
        expect(reads).toBeGreaterThan(100)
    } finally {
        await browser.close()
    }
})
