import "fake-indexeddb/auto"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"

// Features reach each other through their index files, so the background's modules sit on import cycles. A
// module on a cycle that uses an import while it loads (rather than inside a function) can find it not set up
// yet, and which modules that breaks depends on the order the background happens to load them in. Loading
// every module on a cycle first, one at a time, tries each order the cycle can be entered in.
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return sourceFiles(path)
        return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".fixture.ts")
            ? [path]
            : []
    })
}

// Relative imports that still exist once types are erased.
function runtimeImports(file: string, known: Set<string>): string[] {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest)
    const found: string[] = []
    for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
        if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue
        const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
        const names = clause
            ? clause.namedBindings
            : ts.isExportDeclaration(statement)
              ? statement.exportClause
              : undefined
        const typeOnly =
            (clause?.isTypeOnly ?? false) ||
            (ts.isExportDeclaration(statement) && statement.isTypeOnly) ||
            (!clause?.name &&
                names !== undefined &&
                (ts.isNamedImports(names) || ts.isNamedExports(names)) &&
                names.elements.length > 0 &&
                names.elements.every(element => element.isTypeOnly))
        const specifier = statement.moduleSpecifier.text
        if (typeOnly || !specifier.startsWith(".")) continue
        const base = resolve(dirname(file), specifier)
        const target = [`${base}.ts`, join(base, "index.ts")].find(candidate => known.has(candidate))
        if (target) found.push(target)
    }
    return found
}

function modulesOnCycles(): string[] {
    const files = [
        ...sourceFiles(join(SRC, "features")),
        ...sourceFiles(join(SRC, "background")),
        join(SRC, "settings.ts")
    ]
    const known = new Set(files)
    const graph = new Map(files.map(file => [file, runtimeImports(file, known)]))
    const reaches = (from: string, to: string): boolean => {
        const seen = new Set<string>()
        const stack = [...(graph.get(from) ?? [])]
        while (stack.length > 0) {
            const next = stack.pop()!
            if (next === to) return true
            if (seen.has(next)) continue
            seen.add(next)
            stack.push(...(graph.get(next) ?? []))
        }
        return false
    }
    return files.filter(file => reaches(file, file)).map(file => `./${relative(SRC, file).split("\\").join("/")}`)
}

const onCycles = modulesOnCycles()

describe("background modules on import cycles", () => {
    it("finds the cycles the feature indexes make", () => {
        expect(onCycles.length).toBeGreaterThan(0)
    })

    it.each(onCycles)("%s loads as the first module", async path => {
        vi.resetModules()
        const loaded = await import(/* @vite-ignore */ `../${path.slice(2)}`).then(
            () => "loaded",
            (error: unknown) => String(error)
        )
        expect(loaded).toBe("loaded")
    })
})
