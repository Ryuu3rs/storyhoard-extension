import { describe, expect, it } from "vitest"
import { decodeMessage, fieldBool, fieldInt, readVarint, type Fields } from "./protobuf"

// The decoder before the Number fast path, kept verbatim as the reference.
function oldReadVarint(buf: Uint8Array, p: number): [bigint, number] {
    let shift = 0n
    let result = 0n
    for (;;) {
        if (p >= buf.length) throw new Error("protobuf: varint overran buffer")
        const b = buf[p++]!
        result |= BigInt(b & 0x7f) << shift
        if ((b & 0x80) === 0) break
        shift += 7n
        if (shift > 70n) throw new Error("protobuf: varint too long")
    }
    return [result, p]
}

function oldDecodeMessage(buf: Uint8Array): Map<number, { wire: number; num?: bigint; len?: number }[]> {
    const fields = new Map<number, { wire: number; num?: bigint; len?: number }[]>()
    const push = (f: number, e: { wire: number; num?: bigint; len?: number }) => {
        const a = fields.get(f)
        if (a) a.push(e)
        else fields.set(f, [e])
    }
    let p = 0
    while (p < buf.length) {
        const [tag, afterTag] = oldReadVarint(buf, p)
        p = afterTag
        const field = Number(tag >> 3n)
        const wire = Number(tag & 7n)
        if (field <= 0) throw new Error("protobuf: bad field number")
        if (wire === 0) {
            const [v, n] = oldReadVarint(buf, p)
            p = n
            push(field, { wire, num: v })
        } else if (wire === 2) {
            const [len, n] = oldReadVarint(buf, p)
            const end = n + Number(len)
            if (end > buf.length) throw new Error("protobuf: length-delimited overruns buffer")
            push(field, { wire, len: end - n })
            p = end
        } else if (wire === 5) {
            if (p + 4 > buf.length) throw new Error("protobuf: fixed32 overruns buffer")
            push(field, { wire })
            p += 4
        } else if (wire === 1) {
            if (p + 8 > buf.length) throw new Error("protobuf: fixed64 overruns buffer")
            p += 8
            push(field, { wire })
        } else {
            throw new Error(`protobuf: unsupported wire type ${wire}`)
        }
    }
    return fields
}

function encode(value: bigint): number[] {
    let v = BigInt.asUintN(64, value)
    const out: number[] = []
    do {
        let b = Number(v & 0x7fn)
        v >>= 7n
        if (v) b |= 0x80
        out.push(b)
    } while (v)
    return out
}

function mulberry32(seed: number): () => number {
    let a = seed
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

type Outcome = { value: bigint; next: number } | { error: string }

function outcome(read: () => [number | bigint, number]): Outcome {
    try {
        const [value, next] = read()
        return { value: BigInt(value), next }
    } catch (e) {
        return { error: (e as Error).message }
    }
}

function decoded(read: () => Fields | ReturnType<typeof oldDecodeMessage>): unknown {
    try {
        const out: [number, { wire: number; num?: bigint; len?: number }[]][] = []
        for (const [field, entries] of read()) {
            out.push([
                field,
                entries.map(e => ({
                    wire: e.wire,
                    ...(e.num !== undefined ? { num: BigInt(e.num) } : {}),
                    ...("bytes" in e && e.bytes ? { len: e.bytes.length } : {}),
                    ...("len" in e && e.len !== undefined ? { len: e.len } : {})
                }))
            ])
        }
        return out
    } catch (e) {
        return { error: (e as Error).message }
    }
}

const at = (bytes: number[]) => readVarint(new Uint8Array(bytes), 0)

describe("readVarint", () => {
    it("keeps the largest 7-byte value as an exact number", () => {
        const bytes = encode(2n ** 49n - 1n)
        expect(bytes).toHaveLength(7)
        expect(at(bytes)).toEqual([2 ** 49 - 1, 7])
    })

    it("falls back to BigInt from 2^49 up", () => {
        const bytes = encode(2n ** 49n)
        expect(bytes).toHaveLength(8)
        expect(at(bytes)).toEqual([2n ** 49n, 8])
        expect(at(encode(2n ** 49n + 1n))).toEqual([2n ** 49n + 1n, 8])
    })

    it("reads 2^53-1 exactly", () => {
        expect(at(encode(2n ** 53n - 1n))).toEqual([2n ** 53n - 1n, 8])
        const fields = decodeMessage(new Uint8Array([0x08, ...encode(2n ** 53n - 1n)]))
        expect(fieldInt(fields.get(1))).toBe(Number.MAX_SAFE_INTEGER)
    })

    it("reads a negative int64 as its 10-byte unsigned value, like before", () => {
        const bytes = encode(-1n)
        expect(bytes).toHaveLength(10)
        expect(at(bytes)).toEqual([2n ** 64n - 1n, 10])
        const fields = decodeMessage(new Uint8Array([0x08, ...encode(-4242n)]))
        expect(fields.get(1)?.[0]?.num?.toString()).toBe((2n ** 64n - 4242n).toString())
        expect(fieldBool(fields.get(1))).toBe(true)
    })

    it("reads small values and zero as numbers", () => {
        expect(at([0])).toEqual([0, 1])
        expect(at([1])).toEqual([1, 1])
        expect(at([0xac, 0x02])).toEqual([300, 2])
        expect(fieldBool(decodeMessage(new Uint8Array([0x08, 0])).get(1))).toBe(false)
        expect(
            fieldBool(decodeMessage(new Uint8Array([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0])).get(1))
        ).toBe(false)
    })

    it("rejects truncated and over-long varints with the old messages", () => {
        expect(() => at([])).toThrow("protobuf: varint overran buffer")
        expect(() => at([0x80])).toThrow("protobuf: varint overran buffer")
        expect(() => at(Array(7).fill(0xff))).toThrow("protobuf: varint overran buffer")
        expect(() => at(Array(8).fill(0xff))).toThrow("protobuf: varint overran buffer")
        expect(() => at(Array(10).fill(0x80))).toThrow("protobuf: varint overran buffer")
        expect(() => at(Array(11).fill(0x80))).toThrow("protobuf: varint too long")
        expect(() => at(Array(12).fill(0xff))).toThrow("protobuf: varint too long")
        expect(at([...Array(10).fill(0x80), 0x01])).toEqual([1n << 70n, 11])
    })

    it("reads at an offset", () => {
        const buf = new Uint8Array([0xff, 0xff, ...encode(2n ** 49n - 1n), ...encode(2n ** 60n)])
        expect(readVarint(buf, 2)).toEqual([2 ** 49 - 1, 9])
        expect(readVarint(buf, 9)).toEqual([2n ** 60n, 18])
    })

    it("matches the old decoder on a randomized corpus", () => {
        const rand = mulberry32(0x5eed)
        const edges = [
            0n,
            1n,
            127n,
            128n,
            2n ** 49n - 1n,
            2n ** 49n,
            2n ** 53n - 1n,
            2n ** 53n,
            2n ** 63n,
            -1n,
            -(2n ** 49n)
        ]
        for (let i = 0; i < 20000; i++) {
            let bytes: number[]
            const kind = i % 4
            if (kind === 0) {
                const bits = BigInt(Math.floor(rand() * 64) + 1)
                const hi = BigInt(Math.floor(rand() * 2 ** 32))
                const lo = BigInt(Math.floor(rand() * 2 ** 32))
                bytes = encode(((hi << 32n) | lo) & ((1n << bits) - 1n))
            } else if (kind === 1) {
                bytes = encode(edges[i % edges.length]!)
            } else if (kind === 2) {
                const len = Math.floor(rand() * 14)
                bytes = Array.from({ length: len }, () => Math.floor(rand() * 256))
            } else {
                const full = encode(BigInt(Math.floor(rand() * Number.MAX_SAFE_INTEGER)) << BigInt(i % 12))
                bytes = full.slice(0, Math.floor(rand() * (full.length + 1)))
            }
            const prefix = Math.floor(rand() * 3)
            const buf = new Uint8Array([...Array(prefix).fill(0xff), ...bytes])
            expect(outcome(() => readVarint(buf, prefix))).toEqual(outcome(() => oldReadVarint(buf, prefix)))
        }
    })

    it("decodes whole messages the same as the old decoder", () => {
        const rand = mulberry32(0xb0b)
        for (let i = 0; i < 3000; i++) {
            const parts: number[] = []
            const n = 1 + Math.floor(rand() * 6)
            for (let k = 0; k < n; k++) {
                const field = BigInt(1 + Math.floor(rand() * (rand() < 0.1 ? 2 ** 40 : 200)))
                const wire = [0, 0, 1, 2, 5][Math.floor(rand() * 5)]!
                parts.push(...encode((field << 3n) | BigInt(wire)))
                if (wire === 0)
                    parts.push(...encode(BigInt(Math.floor(rand() * 2 ** 32)) << BigInt(Math.floor(rand() * 33))))
                else if (wire === 1) parts.push(...Array(8).fill(1))
                else if (wire === 5) parts.push(...Array(4).fill(2))
                else {
                    const len = Math.floor(rand() * 5)
                    parts.push(...encode(BigInt(len)), ...Array(len).fill(3))
                }
            }
            const cut = rand() < 0.3 ? Math.floor(rand() * parts.length) : parts.length
            const buf = new Uint8Array(parts.slice(0, cut))
            expect(decoded(() => decodeMessage(buf))).toEqual(decoded(() => oldDecodeMessage(buf)))
        }
    })
})
