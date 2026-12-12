import assert from "node:assert/strict"
import test from "node:test"
import {
    budgetFor,
    budgetsFrom,
    compare,
    htmlScripts,
    loadedFiles,
    measureEntry,
    staticImports
} from "./bundle-budget.js"

function memoryFs(files) {
    return {
        read: file => {
            if (!(file in files)) throw new Error(`no ${file}`)
            return files[file]
        },
        exists: file => file in files,
        size: file => new TextEncoder().encode(files[file]).byteLength
    }
}

test("htmlScripts reads module scripts and modulepreloads, not stylesheets", () => {
    const html = `<!DOCTYPE html><html><head>
      <script type="module" crossorigin src="/chunks/popup-abc.js"></script>
      <link rel="stylesheet" crossorigin href="/assets/popup.css">
      <link rel=modulepreload href='/chunks/shared-1.js'>
      <link rel="icon" href="/icons/icon_32.png">
    </head><body><script>inline()</script></body></html>`
    assert.deepEqual(htmlScripts(html), ["/chunks/popup-abc.js", "/chunks/shared-1.js"])
})

test("staticImports finds minified static imports and re-exports only", () => {
    const code =
        'import{a as b,c}from"./UsageNotice-x.js";import"./side.js";export*from"../lib/re.js";' +
        'export{q}from"./named.js";const l=import("./lazy.js");const u=import.meta.url;' +
        'export{z};const s="./not-an-import.js";'
    assert.deepEqual(staticImports(code), ["./UsageNotice-x.js", "./side.js", "../lib/re.js", "./named.js"])
})

test("staticImports handles spaced, unminified imports", () => {
    const code = 'import { a } from "./a.js"\nimport * as ns from \'./b.js\'\nimport d, { e } from "./c.js"\n'
    assert.deepEqual(staticImports(code), ["./a.js", "./b.js", "./c.js"])
})

test("loadedFiles follows static imports transitively, once each, and skips dynamic ones", () => {
    const fs = memoryFs({
        "popup.html": '<script type="module" src="/chunks/popup.js"></script>',
        "chunks/popup.js": 'import{a}from"./shared.js";import"./extra.js";import("./lazy.js")',
        "chunks/shared.js": 'import"./extra.js";export const a=1',
        "chunks/extra.js": 'import"./shared.js"',
        "chunks/lazy.js": "export const lazy=1"
    })
    assert.deepEqual(loadedFiles("popup.html", fs).sort(), ["chunks/extra.js", "chunks/popup.js", "chunks/shared.js"])
})

test("loadedFiles ignores specifiers that do not resolve to a built file", () => {
    const fs = memoryFs({
        "app.html": '<script type="module" src="/chunks/app.js"></script><script src="/missing.js"></script>',
        "chunks/app.js": 'import"wxt/browser";import"./gone.js";import"./style.css"'
    })
    assert.deepEqual(loadedFiles("app.html", fs), ["chunks/app.js"])
})

test("measureEntry sums the bytes of a plain script entry", () => {
    const fs = memoryFs({ "background.js": "var background=(function(){})()" })
    const result = measureEntry("background.js", fs)
    assert.equal(result.bytes, 31)
    assert.deepEqual(result.files, [{ file: "background.js", bytes: 31 }])
})

test("budgetFor adds headroom and rounds up to a whole KiB", () => {
    assert.equal(budgetFor(1000), 2048)
    assert.equal(budgetFor(630764), 662528)
    assert.equal(budgetFor(0), 0)
})

test("compare flags entries over budget, without a budget, or that loaded nothing", () => {
    const file = [{ file: "x.js", bytes: 1 }]
    const rows = compare(
        [
            { build: "chromium", entry: "background.js", bytes: 100, files: file },
            { build: "chromium", entry: "popup.html", bytes: 101, files: file },
            { build: "firefox", entry: "app.html", bytes: 5, files: file },
            { build: "firefox", entry: "popup.html", bytes: 0, files: [] }
        ],
        { chromium: { "background.js": 100, "popup.html": 100 }, firefox: { "popup.html": 100 } }
    )
    assert.deepEqual(
        rows.map(row => row.status),
        ["ok", "over", "no budget", "missing"]
    )
})

test("budgetsFrom keys budgets by build and entry", () => {
    const budgets = budgetsFrom([
        { build: "chromium", entry: "background.js", bytes: 1024 },
        { build: "firefox", entry: "app.html", bytes: 2048 }
    ])
    assert.deepEqual(budgets, { chromium: { "background.js": 2048 }, firefox: { "app.html": 3072 } })
})
