import { mkdtempSync, readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium as playwright } from "playwright"
import { chromiumExtension } from "../../src/paths.js"
import { copyChromiumBuild } from "./copy-build.js"

// Chromium writes the pop-up rules it has read into the folder of the extension at every start. Browsers that start on
// one folder at the same time can read each other's half-written file, and then run without the extension. So each
// browser gets a copy of its own.

const LOADED_WITHIN_MS = 15_000

function whyNotLoaded(log) {
    try {
        const lines = readFileSync(log, "utf8").split(/\r?\n/)
        return lines.filter(line => line.includes("Failed to load extension")).join("\n")
    } catch {
        return ""
    }
}

async function launchPersistentContext(profile, { args = [], env = process.env, ...options } = {}) {
    const own = mkdtempSync(path.join(tmpdir(), "storyhoard-browser-"))
    const log = path.join(own, "browser.log")
    const remove = () => rm(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    try {
        const isShared = args.some(arg => arg.includes(chromiumExtension))
        const extension = path.join(own, "extension")
        if (isShared) copyChromiumBuild(extension)
        const context = await playwright.launchPersistentContext(profile, {
            ...options,
            args: [...args.map(arg => arg.replaceAll(chromiumExtension, extension)), "--enable-logging"],
            env: { ...env, CHROME_LOG_FILE: log }
        })
        const [close, waitForEvent] = [context.close.bind(context), context.waitForEvent.bind(context)]
        context.close = async options => {
            await close(options)
            await remove()
        }
        // Without a limit of its own this wait lasts as long as the whole test, and says nothing.
        context.waitForEvent = async (event, wanted) => {
            if (event !== "serviceworker" || wanted) return waitForEvent(event, wanted)
            try {
                return await waitForEvent(event, { timeout: LOADED_WITHIN_MS })
            } catch (error) {
                throw new Error(`The extension did not start in this browser. ${whyNotLoaded(log)}`, { cause: error })
            }
        }
        return context
    } catch (error) {
        await remove()
        throw error
    }
}

export const chromium = { launchPersistentContext }
