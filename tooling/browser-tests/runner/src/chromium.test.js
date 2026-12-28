import { readdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "@playwright/test"
import { chromiumExtension } from "../../src/paths.js"
import { chromium } from "./chromium.js"
import { copyChromiumBuild } from "./copy-build.js"

const start = extension =>
    chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })

test("a browser that runs without the extension says why, long before the test runs out of time", async () => {
    const broken = mkdtempSync(path.join(tmpdir(), "storyhoard-broken-"))
    copyChromiumBuild(broken)
    writeFileSync(path.join(broken, "rules", "popup-block.json"), "[{")
    const context = await start(broken)
    try {
        await expect(context.waitForEvent("serviceworker")).rejects.toThrow(
            /Failed to load extension.*popup-block\.json/s
        )
    } finally {
        await context.close()
        rmSync(broken, { recursive: true, force: true })
    }
})

test("no browser starts on the folder of the build itself", async () => {
    const context = await start(chromiumExtension)
    try {
        const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
        const page = await context.newPage()
        await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`)
        await page.goto("chrome://extensions/")
        const folders = await page.evaluate(
            () =>
                new Promise(done =>
                    chrome.developerPrivate.getExtensionsInfo({}, list => done(list.map(({ path }) => path)))
                )
        )
        expect(folders).toHaveLength(1)
        expect(path.resolve(folders[0])).not.toBe(path.resolve(chromiumExtension))
    } finally {
        await context.close()
    }
})

test("every test starts its browser this way", () => {
    const folder = path.dirname(fileURLToPath(import.meta.url))
    const direct = readdirSync(folder)
        .filter(name => name.endsWith(".js") && name !== "chromium.js")
        .filter(name =>
            /import \{[^}]*\bchromium\b[^}]*\} from "(@playwright\/test|playwright)"/.test(
                readFileSync(path.join(folder, name), "utf8")
            )
        )
    // It draws the panel in a plain browser, without an extension.
    expect(direct).toEqual(["panel-dom.test.js"])
})
