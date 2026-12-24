import { cpSync } from "node:fs"
import { chromiumExtension } from "../../src/paths.js"

// A copy of the Chromium build a test may change. The filter lets everything through; it is there because Node
// copies a folder without one in native code. On Windows a test process now and then died inside that call (exit
// 0xC0000409, Node 22.17), which failed whichever test was running. With a filter Node copies in JavaScript.
export function copyChromiumBuild(directory) {
    cpSync(chromiumExtension, directory, { recursive: true, filter: () => true })
}
