import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromiumExtension, firefoxExtension } from "../src/paths.js"

// The JavaScript each extension surface parses before it can run: the service worker file, and every
// chunk popup.html and app.html load at startup (their module scripts and modulepreloads, plus the
// static imports those chunks pull in). Dynamic import() chunks load later and are not counted.
export const ENTRIES = ["background.js", "popup.html", "app.html"]

export const BUILDS = [
    ["chromium", chromiumExtension],
    ["firefox", firefoxExtension]
]

export const BUDGET_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "bundle-budget.json")

export const HEADROOM = 1.05

const ATTRIBUTE = name => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")

// Script and modulepreload URLs an HTML page loads, in document order.
export function htmlScripts(html) {
    const found = []
    for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
        const isScript = /^<script/i.test(tag)
        const rel = ATTRIBUTE("rel").exec(tag)
        const relValue = rel ? (rel[1] ?? rel[2] ?? rel[3]).toLowerCase() : ""
        if (!isScript && relValue !== "modulepreload") continue
        const src = ATTRIBUTE(isScript ? "src" : "href").exec(tag)
        if (src) found.push(src[1] ?? src[2] ?? src[3])
    }
    return found
}

// Module specifiers a chunk imports statically: `import x from "a"`, `import "a"`, `export * from "a"`.
// import("a") and import.meta are left out.
export function staticImports(code) {
    const found = []
    const pattern = /\b(?:import|export)\s*(?:[^"'`;()]*?\bfrom\s*)?(["'])([^"'\n]+)\1/g
    for (const match of code.matchAll(pattern)) found.push(match[2])
    return found
}

function resolveSpecifier(fromFile, specifier) {
    if (specifier.startsWith("/")) return path.posix.normalize(specifier.slice(1))
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
        return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier))
    }
    return undefined
}

// Every JavaScript file an entry loads, as paths relative to the build root. `fs` reads relative paths:
// { read(file): string, exists(file): boolean, size(file): number }.
export function loadedFiles(entry, fs) {
    const roots = entry.endsWith(".html")
        ? htmlScripts(fs.read(entry))
              .map(src => resolveSpecifier(entry, src))
              .filter(Boolean)
        : [entry]
    const seen = new Set()
    const queue = roots.filter(file => fs.exists(file))
    while (queue.length > 0) {
        const file = queue.shift()
        if (seen.has(file)) continue
        seen.add(file)
        for (const specifier of staticImports(fs.read(file))) {
            const target = resolveSpecifier(file, specifier)
            if (target && target.endsWith(".js") && !seen.has(target) && fs.exists(target)) queue.push(target)
        }
    }
    return [...seen]
}

export function measureEntry(entry, fs) {
    const files = loadedFiles(entry, fs).map(file => ({ file, bytes: fs.size(file) }))
    return { entry, bytes: files.reduce((sum, file) => sum + file.bytes, 0), files }
}

export function diskFs(root) {
    const full = file => path.join(root, ...file.split("/"))
    return {
        read: file => readFileSync(full(file), "utf8"),
        exists: file => existsSync(full(file)),
        size: file => readFileSync(full(file)).byteLength
    }
}

// Budget for a measured size: the size plus headroom, rounded up to a whole KiB.
export function budgetFor(bytes, headroom = HEADROOM) {
    return Math.ceil((bytes * headroom) / 1024) * 1024
}

// One row per build and entry. An entry with no budget, or one that loaded nothing, fails.
export function compare(measurements, budgets) {
    return measurements.map(({ build, entry, bytes, files }) => {
        const budget = budgets?.[build]?.[entry]
        let status = "ok"
        if (files.length === 0) status = "missing"
        else if (typeof budget !== "number") status = "no budget"
        else if (bytes > budget) status = "over"
        return { build, entry, bytes, budget, files, status }
    })
}

const kib = bytes => (typeof bytes === "number" ? `${(bytes / 1024).toFixed(1)} KiB` : "-")

export function renderTable(rows) {
    const header = ["build", "entry", "size", "budget", "used", "status", "files"]
    const lines = rows.map(row => [
        row.build,
        row.entry,
        kib(row.bytes),
        kib(row.budget),
        typeof row.budget === "number" ? `${((row.bytes / row.budget) * 100).toFixed(1)}%` : "-",
        row.status,
        row.files.map(file => `${file.file} (${kib(file.bytes)})`).join(", ")
    ])
    const widths = header.map((title, column) => Math.max(title.length, ...lines.map(line => line[column].length)))
    const format = line =>
        line
            .map((cell, column) => cell.padEnd(widths[column]))
            .join("  ")
            .trimEnd()
    return [format(header), format(widths.map(width => "-".repeat(width))), ...lines.map(format)].join("\n")
}

export function measureBuilds(builds = BUILDS) {
    return builds.flatMap(([build, root]) => {
        const fs = diskFs(root)
        return ENTRIES.map(entry => ({ build, ...measureEntry(entry, fs) }))
    })
}

export function budgetsFrom(measurements, headroom = HEADROOM) {
    const budgets = {}
    for (const { build, entry, bytes } of measurements) {
        budgets[build] ??= {}
        budgets[build][entry] = budgetFor(bytes, headroom)
    }
    return budgets
}

function main(argv) {
    const measurements = measureBuilds()
    if (argv.includes("--update")) {
        writeFileSync(BUDGET_FILE, `${JSON.stringify(budgetsFrom(measurements), null, 4)}\n`)
        console.log(`Wrote ${path.basename(BUDGET_FILE)} at today's sizes + ${Math.round((HEADROOM - 1) * 100)}%`)
    }
    const budgets = JSON.parse(readFileSync(BUDGET_FILE, "utf8"))
    const rows = compare(measurements, budgets)
    console.log(renderTable(rows))
    const failed = rows.filter(row => row.status !== "ok")
    if (failed.length > 0) {
        console.error(
            `\nBundle budget failed: ${failed.map(row => `${row.build} ${row.entry} (${row.status})`).join(", ")}.` +
                "\nShrink the bundle, or if the growth is intended, run" +
                " `node tooling/browser-tests/perf/bundle-budget.js --update` and commit tooling/browser-tests/perf/bundle-budget.json with a note on why."
        )
        process.exitCode = 1
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
