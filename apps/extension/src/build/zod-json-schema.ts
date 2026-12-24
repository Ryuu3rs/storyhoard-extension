// Every zod schema carries the converter to JSON Schema, about 10 KiB per page and for the background,
// which no code here calls and no tree shaking can remove. wxt.config.ts puts stand-ins in its place that
// throw when called.
const JSON_SCHEMA_MODULE = /[\\/]zod[\\/]v4[\\/]core[\\/](?:to-json-schema|json-schema-processors)\.js$/

export function isZodJsonSchemaModule(id: string): boolean {
    return JSON_SCHEMA_MODULE.test(id.split("?")[0]!)
}

// The `create...` exports run while a schema is built and return the method that converts it.
export function withoutJsonSchema(code: string): string {
    const names = [...code.matchAll(/^export (?:const|function) (\w+)/gm)].map(match => match[1]!)
    return [
        'const leftOut = () => { throw new Error("zod JSON Schema is not in this build") }',
        "const leftOutMethod = () => leftOut",
        ...names.map(name => `export const ${name} = ${name.startsWith("create") ? "leftOutMethod" : "leftOut"}`)
    ].join("\n")
}
