import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { copyChromiumBuild } from "./copy-build.js"
import { clickPanel, panelElements, panelText } from "./panel-dom.js"
import { addSiteFromPopup } from "./toolbar-popup.js"

// The panel behaviours that the bundled-adapter tests (panel-render, popup-guard, dm5-continuous) prove on
// named sites, proved here on a made-up site that has no adapter: it is detected, then followed from the
// real toolbar popup, as a user adds a site. These run in every build, so a build with no bundled sites
// keeps the same coverage. The host grant is written into a temp copy of the manifest, as in
// detected-panel.test.js, and the site is served through route interception.

const HOST = "read-demo.net"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const DETECTED = '#__amr-chapter-prompt__[data-amr-mode="detected"]'
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")
const AD_LINK = '<a id="ad" href="https://evil.example/18plus" target="_blank">ad overlay</a>'
const PAGED_READER = `<div class="reader-main"><img class="reader-main-img" src="/img/b001.png"></div>
<script>
  window.imagecount = 3;
  window.imagepage = 1;
  window.requestimagedata = function () {
    document.querySelector('.reader-main-img').setAttribute('src', '/img/b00' + window.imagepage + '.png');
  };
</script>`

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-followed-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

async function withSite(html, body, screen = {}) {
    const extension = buildWithGrant()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
        ...screen
    })
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        await worker.evaluate(() => true)
        await context.route(`https://${HOST}/**`, route =>
            new URL(route.request().url()).pathname.startsWith("/img/")
                ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
                : route.fulfill({ status: 200, contentType: "text/html", body: html })
        )
        const extensionId = new URL(worker.url()).host
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED)).toBeAttached({ timeout: 15_000 })
        await body({ page, follow: () => follow(context, extensionId, page) })
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
}

async function follow(context, extensionId, page) {
    await addSiteFromPopup(context, extensionId, page)
    await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
}

test("on a detected site the panel says Detected and offers no reader controls", async () => {
    await withSite(CHAPTER_HTML, async ({ page }) => {
        await clickPanel(page, ".handle", { mode: "detected" })
        await expect.poll(() => panelText(page), { timeout: 5000 }).toContain("Detected")
        const text = await panelText(page)
        expect(text).not.toContain("Fit width")
        expect(text).not.toContain("Go there")
        expect(text).toContain("use the StoryHoard button in the browser toolbar")
        expect((await panelElements(page, "button", { mode: "detected" })).map(b => b.text)).not.toContain(
            "Track this site"
        )
    })
})

test("on a followed site the panel says Enhanced and shows the reader controls", async () => {
    await withSite(CHAPTER_HTML, async ({ page, follow }) => {
        await follow()
        const [handle] = await panelElements(page, ".handle", { mode: "followed" })
        if (handle?.visible) await clickPanel(page, ".handle", { mode: "followed" })
        await expect.poll(() => panelText(page, { mode: "followed" }), { timeout: 5000 }).toContain("Enhanced")
        await expect.poll(() => panelText(page, { mode: "followed" }), { timeout: 5000 }).toContain("Fit width")
        expect(await panelText(page, { mode: "followed" })).not.toContain("Go there")
    })
})

test("on a followed site the MAIN-world guard neuters window.open while on, restores it when off", async () => {
    await withSite(CHAPTER_HTML.replace("<body>", `<body>${AD_LINK}`), async ({ page, follow }) => {
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-amr-block-popups"))).not.toBe("1")
        await follow()
        await expect
            .poll(() => page.evaluate(() => document.documentElement.getAttribute("data-amr-block-popups")), {
                timeout: 5000
            })
            .toBe("1")
        expect(await page.evaluate(() => window.open("https://evil.example/18plus", "_blank") === null)).toBe(true)

        const allowed = await page.evaluate(() => {
            document.documentElement.setAttribute("data-amr-block-popups", "")
            const opened = window.open("about:blank", "_blank")
            const ok = opened !== null
            try {
                opened?.close()
            } catch {
                void 0
            }
            return ok
        })
        expect(allowed).toBe(true)
    })
})

test("on a followed site, continuous scroll flattens a paginated reader into a stacked strip", async () => {
    await withSite(CHAPTER_HTML.replace("</body>", `${PAGED_READER}</body>`), async ({ page, follow }) => {
        await follow()
        await page.evaluate(() => document.documentElement.setAttribute("data-amr-continuous", "1"))
        const strip = page.locator("#__amr-cs-strip__ img")
        await expect(strip).toHaveCount(3, { timeout: 10_000 })
        await expect(page.locator(".reader-main-img")).toHaveCSS("display", "none")
        await expect
            .poll(
                async () =>
                    (await strip.evaluateAll(imgs => imgs.map(i => i.getAttribute("src")).filter(Boolean))).length,
                { timeout: 10_000 }
            )
            .toBe(3)
        const srcs = await strip.evaluateAll(imgs => imgs.map(i => i.getAttribute("src")))
        expect(new Set(srcs).size).toBe(3)
    })
})

// A phone shows a part of a page that is wider than its screen, while "fixed" counts from the edges of the page. The
// panel stood at the page's right edge, where a reader never saw it.
const PHONE = { viewport: { width: 412, height: 780 }, isMobile: true, hasTouch: true }

const shownPart = page =>
    page.evaluate(() => {
        const { offsetLeft, offsetTop, width, height, scale } = window.visualViewport
        return { left: offsetLeft, top: offsetTop, right: offsetLeft + width, bottom: offsetTop + height, scale }
    })

async function tapAt(page, { x, y }) {
    const { left, top } = await shownPart(page)
    await page.touchscreen.tap(x - left, y - top)
}

async function expectHandleInSight(page) {
    await expect
        .poll(
            async () => {
                const [handle] = await panelElements(page, ".handle", { mode: "detected" })
                const shown = await shownPart(page)
                return (
                    handle.x > shown.left && handle.x < shown.right && handle.y > shown.top && handle.y < shown.bottom
                )
            },
            { timeout: 5000 }
        )
        .toBe(true)
}

test("on a phone the panel is in sight on a page wider than the screen, wherever the reader moves", async () => {
    await withSite(
        CHAPTER_HTML,
        async ({ page }) => {
            expect(await page.evaluate(() => window.innerWidth)).toBeGreaterThan(700)
            const session = await page.context().newCDPSession(page)
            const swipe = (x, y) =>
                session.send("Input.synthesizeScrollGesture", { x: 200, y: 400, xDistance: x, yDistance: y })
            await expectHandleInSight(page)
            for (const [x, y] of [
                [0, -500],
                [-300, 0],
                [0, -6000],
                [300, 6000]
            ]) {
                await swipe(x, y)
                await expectHandleInSight(page)
            }
            const [handle] = await panelElements(page, ".handle", { mode: "detected" })
            const shown = await shownPart(page)
            await tapAt(page, handle)
            await expect.poll(() => panelText(page), { timeout: 5000 }).toContain("Detected")
            const [open] = await panelElements(page, ".panel", { mode: "detected" })
            expect(open.visible).toBe(true)
            expect(open.x - 132).toBeGreaterThanOrEqual(shown.left)
            const [closed] = await panelElements(page, ".handle", { mode: "detected" })
            expect(closed.visible, "the small button makes room for the open panel").toBe(false)
        },
        PHONE
    )
})

test("the tap that opens the panel presses nothing in it", async () => {
    await withSite(
        CHAPTER_HTML,
        async ({ page }) => {
            // Along the small button, whose right end lies over the settings of the open panel.
            for (const along of [-50, 0, 40, 50, 55]) {
                await expectHandleInSight(page)
                const [handle] = await panelElements(page, ".handle", { mode: "detected" })
                await tapAt(page, { x: handle.x + along, y: handle.y })
                await expect.poll(() => panelText(page), { timeout: 5000 }).toContain("Detected")
                await page.waitForTimeout(400)
                expect(await panelText(page), `tapped ${along} px from its middle`).toContain("Mark read")
                const [minimize] = await panelElements(page, ".mini", { mode: "detected" })
                await tapAt(page, minimize)
            }
        },
        PHONE
    )
})

test("on a phone the panel comes into sight on a page that grows wider than the screen after it", async () => {
    await withSite(
        CHAPTER_HTML.replace("width: 800px", "width: 100%"),
        async ({ page }) => {
            expect(await page.evaluate(() => window.innerWidth)).toBeLessThan(420)
            await expectHandleInSight(page)
            await page.evaluate(() => {
                const wide = document.createElement("div")
                wide.style.cssText = "width: 900px; height: 40px"
                document.body.prepend(wide)
            })
            await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(800)
            await expectHandleInSight(page)
        },
        PHONE
    )
})

test("the panel stays in sight when the phone is turned and turned back", async () => {
    await withSite(
        CHAPTER_HTML,
        async ({ page }) => {
            await expectHandleInSight(page)
            await page.setViewportSize({ width: 780, height: 340 })
            await expect.poll(() => page.evaluate(() => window.innerHeight)).toBeLessThan(500)
            await expectHandleInSight(page)
            const [handle] = await panelElements(page, ".handle", { mode: "detected" })
            await tapAt(page, handle)
            await expect.poll(() => panelText(page), { timeout: 5000 }).toContain("Detected")
            const [minimize] = await panelElements(page, ".mini", { mode: "detected" })
            expect(minimize.y).toBeGreaterThan((await shownPart(page)).top)
            await tapAt(page, minimize)
            await page.setViewportSize(PHONE.viewport)
            await expect.poll(() => page.evaluate(() => window.innerHeight)).toBeGreaterThan(700)
            await expectHandleInSight(page)
        },
        PHONE
    )
})

for (const corner of ["br", "bl"]) {
    test(`on a phone the panel is in sight on a wide page read from right to left (${corner})`, async () => {
        const saved = `<script>localStorage.setItem("__amr_panel_corner__", "${corner}")</script></head>`
        await withSite(
            CHAPTER_HTML.replace("<html", '<html dir="rtl"').replace("</head>", saved),
            async ({ page }) => {
                await expectHandleInSight(page)
                await page.evaluate(() => scrollTo(-388, 1500))
                await expectHandleInSight(page)
            },
            PHONE
        )
    })
}

// While a page has a transform, "fixed" counts from its body, so the panel is drawn at the end of the whole chapter.
test("on a desktop page that slides in, the panel is in sight once the page stands still", async () => {
    const sliding =
        "body { animation: slide 2.5s backwards } @keyframes slide { from { transform: translateY(20px) } to { transform: none } }"
    await withSite(CHAPTER_HTML.replace("</style>", `${sliding}</style>`), async ({ page }) => {
        await page.evaluate(() => Promise.all(document.body.getAnimations().map(animation => animation.finished)))
        await expectHandleInSight(page)
        await page.mouse.wheel(0, 1500)
        await expectHandleInSight(page)
    })
})
