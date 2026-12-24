import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { isZodJsonSchemaModule, withoutJsonSchema } from "./zod-json-schema"

const zodCore = join(dirname(createRequire(import.meta.url).resolve("zod/package.json")), "v4", "core")
const load = (code: string) =>
    import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`) as Promise<Record<string, unknown>>

describe("zod without its JSON Schema converter", () => {
    it.each(["to-json-schema.js", "json-schema-processors.js"])("keeps every export of %s", async file => {
        const path = join(zodCore, file)
        const original = (await import(/* @vite-ignore */ `file://${path.replace(/\\/g, "/")}`)) as object
        const standIn = await load(withoutJsonSchema(readFileSync(path, "utf8")))

        expect(isZodJsonSchemaModule(path)).toBe(true)
        expect(Object.keys(standIn).sort()).toEqual(Object.keys(original).sort())
    })

    it("lets a schema be built and refuses to convert it", async () => {
        const standIn = await load(withoutJsonSchema(readFileSync(join(zodCore, "to-json-schema.js"), "utf8")))
        const create = standIn["createToJSONSchemaMethod"] as () => () => unknown

        const method = create()

        expect(method).toThrow("not in this build")
    })

    it("leaves the rest of zod alone", () => {
        expect(isZodJsonSchemaModule(join(zodCore, "schemas.js"))).toBe(false)
        expect(isZodJsonSchemaModule("/repo/src/to-json-schema.js")).toBe(false)
    })
})
