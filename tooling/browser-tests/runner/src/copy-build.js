import { cpSync } from "node:fs"
import { basename } from "node:path"
import { chromiumExtension } from "../../src/paths.js"

// A copy of the Chromium build a test may change. Chromium writes and removes a _metadata folder of its own in a build
// it has loaded, so with tests running side by side that folder can vanish in mid-copy. The filter has a second use:
// Node copies a folder without one in native code. On Windows a test process now and then died inside that call (exit
// 0xC0000409, Node 22.17), which failed whichever test was running. With a filter Node copies in JavaScript.
export function copyChromiumBuild(directory) {
    cpSync(chromiumExtension, directory, { recursive: true, filter: source => basename(source) !== "_metadata" })
}
