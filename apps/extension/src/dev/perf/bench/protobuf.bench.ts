import { bench, describe } from "vitest"
import { decodeMessage } from "../../../features/imports/protobuf"
import { parseMihonBackup } from "../../../features/imports/mihon"

// Mihon backup import (features/imports/protobuf.ts, features/imports/mihon.ts): a synthetic backup in the real wire format, 1000
// titles with 50 chapters each. readVarint goes through BigInt for every varint, which audit fix #21 targets.

const encoder = new TextEncoder()

function varint(value: number | bigint): number[] {
    let rest = BigInt(value)
    const out: number[] = []
    do {
        let byte = Number(rest & 0x7fn)
        rest >>= 7n
        if (rest > 0n) byte |= 0x80
        out.push(byte)
    } while (rest > 0n)
    return out
}

function join(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}

const tag = (field: number, wire: number) => varint((field << 3) | wire)
const fieldVarint = (field: number, value: number | bigint) => Uint8Array.from([...tag(field, 0), ...varint(value)])
const fieldBytes = (field: number, bytes: Uint8Array) =>
    join([Uint8Array.from([...tag(field, 2), ...varint(bytes.length)]), bytes])
const fieldString = (field: number, text: string) => fieldBytes(field, encoder.encode(text))
const fieldFloat = (field: number, value: number) => {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setFloat32(0, value, true)
    return join([Uint8Array.from(tag(field, 5)), bytes])
}

function mihonBackup(titles: number, chaptersPerTitle: number): Uint8Array {
    const now = 1_765_000_000_000
    const manga: Uint8Array[] = []
    for (let index = 0; index < titles; index += 1) {
        const parts: Uint8Array[] = [
            fieldVarint(1, 2499283573021220255n),
            fieldString(2, `/series/title-${index}`),
            fieldString(3, `Bench Backup Title ${index}`),
            fieldString(7, "Action"),
            fieldString(7, "Fantasy"),
            fieldVarint(8, 1),
            fieldString(9, `https://covers.example.invalid/${index}.jpg`),
            fieldVarint(13, now - index * 1e7)
        ]
        for (let chapter = 0; chapter < chaptersPerTitle; chapter += 1) {
            const url = `/series/title-${index}/chapter-${chapter}`
            parts.push(
                fieldBytes(
                    16,
                    join([
                        fieldString(1, url),
                        fieldString(2, `Chapter ${chapter}`),
                        fieldString(3, "Group"),
                        fieldVarint(4, chapter % 3 === 0 ? 0 : 1),
                        fieldVarint(6, 0),
                        fieldVarint(7, now - chapter * 1e6),
                        fieldVarint(8, now - chapter * 1e7),
                        fieldFloat(9, chapter),
                        fieldVarint(10, chaptersPerTitle - chapter)
                    ])
                )
            )
            if (chapter % 2 === 0) {
                parts.push(
                    fieldBytes(
                        104,
                        join([fieldString(1, url), fieldVarint(2, now - chapter * 1e6), fieldVarint(3, 12345)])
                    )
                )
            }
        }
        parts.push(fieldBytes(17, Uint8Array.from(varint(1))))
        manga.push(fieldBytes(1, join(parts)))
    }
    return join([...manga, fieldBytes(2, join([fieldString(1, "Favourites"), fieldVarint(2, 1), fieldVarint(3, 1)]))])
}

const backup = mihonBackup(1000, 50)

describe(`Mihon backup, 1000 titles x 50 chapters (${(backup.length / 1e6).toFixed(1)} MB)`, () => {
    bench("decodeMessage (top level)", () => {
        decodeMessage(backup)
    })
    bench(
        "parseMihonBackup (whole import parse)",
        () => {
            parseMihonBackup(backup)
        },
        { iterations: 5, time: 0, warmupIterations: 1, warmupTime: 0 }
    )
})
