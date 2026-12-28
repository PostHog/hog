import { closeSync, openSync, readSync } from 'node:fs'

import { HogError } from '@/core/errors'
import type { Env } from '@/core/runtime'

import type { ReleaseFields } from './release'

// `--info-plist`: posthog-cli's utils/xcode.rs. The release name, version and build come from an
// iOS Info.plist, XML or binary, where the flags leave them unset.

type PlistValue = string | { other: true } | Map<string, PlistValue>

const OTHER = { other: true } as const

// Far above an app's Info.plist, which is a few kilobytes. The limit bounds the memory and the
// time that reading any other file can take.
export const MAX_INFO_PLIST_BYTES = 4 * 1024 * 1024

// Far above the nesting of a real Info.plist. Both readers call themselves once for each level, so
// the limit also keeps them within the stack.
export const MAX_PLIST_DEPTH = 512

class PlistError extends Error {}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function unescapeXml(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
        if (name.startsWith('#x') || name.startsWith('#X')) {
            return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
        }
        if (name.startsWith('#')) {
            return String.fromCodePoint(Number.parseInt(name.slice(1), 10))
        }
        // The name comes from the file, so only the five XML entities count, never `constructor`.
        const value = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined
        if (value === undefined) {
            throw new PlistError(`unknown entity ${entity}`)
        }
        return value
    })
}

class XmlReader {
    private index = 0

    constructor(private readonly text: string) {}

    // Skips whitespace, comments, the XML declaration and the doctype between elements.
    private skip(): void {
        for (;;) {
            while (/\s/.test(this.text[this.index] ?? '')) {
                this.index++
            }
            const delimiter = this.text.startsWith('<!--', this.index)
                ? '-->'
                : this.text.startsWith('<?', this.index)
                  ? '?>'
                  : this.text.startsWith('<!DOCTYPE', this.index)
                    ? '>'
                    : undefined
            if (delimiter === undefined) {
                return
            }
            const end = this.text.indexOf(delimiter, this.index)
            if (end < 0) {
                throw new PlistError('unterminated markup')
            }
            this.index = end + delimiter.length
        }
    }

    private tag(): { name: string; closing: boolean; empty: boolean } {
        this.skip()
        if (this.text[this.index] !== '<') {
            throw new PlistError(`expected an element at offset ${this.index}`)
        }
        const end = this.text.indexOf('>', this.index)
        if (end < 0) {
            throw new PlistError('unterminated element')
        }
        const inner = this.text.slice(this.index + 1, end)
        this.index = end + 1
        const closing = inner.startsWith('/')
        const empty = inner.endsWith('/')
        const name = inner.replace(/^\//, '').replace(/\/$/, '').trim().split(/\s/)[0] ?? ''
        return { name, closing, empty }
    }

    private content(name: string): string {
        let out = ''
        for (;;) {
            if (this.text.startsWith('<![CDATA[', this.index)) {
                const end = this.text.indexOf(']]>', this.index)
                if (end < 0) {
                    throw new PlistError('unterminated CDATA')
                }
                out += this.text.slice(this.index + 9, end)
                this.index = end + 3
                continue
            }
            if (this.text.startsWith('<!--', this.index)) {
                const end = this.text.indexOf('-->', this.index)
                if (end < 0) {
                    throw new PlistError('unterminated comment')
                }
                this.index = end + 3
                continue
            }
            const next = this.text.indexOf('<', this.index)
            if (next < 0) {
                throw new PlistError(`unterminated <${name}>`)
            }
            out += unescapeXml(this.text.slice(this.index, next))
            this.index = next
            if (!this.text.startsWith('<![CDATA[', next) && !this.text.startsWith('<!--', next)) {
                const close = this.tag()
                if (!close.closing || close.name !== name) {
                    throw new PlistError(`expected </${name}>`)
                }
                return out
            }
        }
    }

    value(open = this.tag(), depth = 0): PlistValue {
        if (open.closing) {
            throw new PlistError(`unexpected </${open.name}>`)
        }
        if (depth > MAX_PLIST_DEPTH) {
            throw new PlistError(`nested more than ${MAX_PLIST_DEPTH} levels deep`)
        }
        switch (open.name) {
            case 'string':
                return open.empty ? '' : this.content('string')
            case 'dict': {
                const dict = new Map<string, PlistValue>()
                if (open.empty) {
                    return dict
                }
                for (;;) {
                    const key = this.tag()
                    if (key.closing && key.name === 'dict') {
                        return dict
                    }
                    if (key.name !== 'key') {
                        throw new PlistError(`expected <key>, got <${key.name}>`)
                    }
                    const name = key.empty ? '' : this.content('key')
                    dict.set(name, this.value(this.tag(), depth + 1))
                }
            }
            case 'array': {
                if (open.empty) {
                    return OTHER
                }
                for (;;) {
                    const item = this.tag()
                    if (item.closing && item.name === 'array') {
                        return OTHER
                    }
                    this.value(item, depth + 1)
                }
            }
            case 'true':
            case 'false':
                if (!open.empty) {
                    this.content(open.name)
                }
                return OTHER
            case 'integer':
            case 'real':
            case 'date':
            case 'data':
                if (!open.empty) {
                    this.content(open.name)
                }
                return OTHER
            default:
                throw new PlistError(`unknown element <${open.name}>`)
        }
    }

    document(): PlistValue {
        const first = this.tag()
        if (first.name !== 'plist') {
            return this.value(first)
        }
        const value = this.value()
        const close = this.tag()
        if (!close.closing || close.name !== 'plist') {
            throw new PlistError('expected </plist>')
        }
        return value
    }
}

// The binary format: a trailer of sizes and offsets, an offset table, and tagged objects.
function readBinary(bytes: Buffer): PlistValue {
    if (bytes.length < 40) {
        throw new PlistError('binary plist too short')
    }
    const trailer = bytes.length - 32
    const offsetSize = bytes[trailer + 6]!
    const refSize = bytes[trailer + 7]!
    const count = Number(bytes.readBigUInt64BE(trailer + 8))
    const top = Number(bytes.readBigUInt64BE(trailer + 16))
    const table = Number(bytes.readBigUInt64BE(trailer + 24))
    if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || table + count * offsetSize > trailer) {
        throw new PlistError('invalid binary plist trailer')
    }
    const uint = (at: number, size: number): number => {
        if (at + size > bytes.length) {
            throw new PlistError('binary plist offset out of bounds')
        }
        let value = 0
        for (let index = 0; index < size; index++) {
            value = value * 256 + bytes[at + index]!
        }
        return value
    }
    // The objects of a well-formed file do not overlap, so together they are no larger than the
    // file. Holding the decoded objects to that size keeps the work of decoding in proportion to the
    // file when objects at different offsets overlap, which decoding each offset once does not catch.
    let claimed = 0
    const claim = (size: number): void => {
        claimed += size
        if (claimed > bytes.length) {
            throw new PlistError('binary plist objects are larger than the file')
        }
    }
    // Equal strings at different offsets become one string. A dictionary that repeats a long key
    // then matches it by identity, and does not compare the text again for every entry.
    const strings = new Map<string, string>()
    const shared = (text: string): string => {
        const known = strings.get(text)
        if (known !== undefined) {
            return known
        }
        strings.set(text, text)
        return text
    }
    // Many refs can lead to one object, so each offset is decoded once, however many refs point at
    // it and however many dictionaries hold them.
    const decoded = new Map<number, PlistValue>()
    const visiting = new Set<number>()
    // How many levels of dictionaries a decoded dictionary holds, itself included. A dictionary that
    // is already decoded is not read again, so its levels are added to the ones open above it. One
    // with no dictionary inside is a single level and is not stored.
    const levels = new Map<Map<string, PlistValue>, number>()
    const levelsOf = (value: PlistValue): number => (value instanceof Map ? (levels.get(value) ?? 1) : 0)
    const object = (ref: number): PlistValue => {
        if (ref >= count) {
            throw new PlistError('invalid binary plist reference')
        }
        const start = uint(table + ref * offsetSize, offsetSize)
        let value = decoded.get(start)
        if (value === undefined) {
            value = decode(start)
            decoded.set(start, value)
        }
        if (visiting.size + levelsOf(value) > MAX_PLIST_DEPTH) {
            throw new PlistError(`binary plist nested more than ${MAX_PLIST_DEPTH} levels deep`)
        }
        return value
    }
    const decode = (start: number): PlistValue => {
        if (visiting.has(start)) {
            throw new PlistError('invalid binary plist reference')
        }
        let at = start
        const marker = bytes[at]
        if (marker === undefined) {
            throw new PlistError('binary plist offset out of bounds')
        }
        at++
        const kind = marker >> 4
        let length = marker & 0xf
        if (length === 0xf && [0x4, 0x5, 0x6, 0xa, 0xd].includes(kind)) {
            const intMarker = bytes[at]
            if (intMarker === undefined || intMarker >> 4 !== 0x1 || (intMarker & 0xf) > 3) {
                throw new PlistError('invalid binary plist length')
            }
            const size = 1 << (intMarker & 0xf)
            length = uint(at + 1, size)
            at += 1 + size
        }
        switch (kind) {
            case 0x5:
                if (at + length > bytes.length) {
                    throw new PlistError('binary plist string out of bounds')
                }
                claim(length)
                return shared(bytes.toString('latin1', at, at + length))
            case 0x6: {
                if (at + length * 2 > bytes.length) {
                    throw new PlistError('binary plist string out of bounds')
                }
                claim(length * 2)
                const swapped = Buffer.from(bytes.subarray(at, at + length * 2))
                swapped.swap16()
                return shared(swapped.toString('utf16le'))
            }
            case 0xd: {
                claim(length * 2 * refSize)
                visiting.add(start)
                const dict = new Map<string, PlistValue>()
                let below = 0
                for (let index = 0; index < length; index++) {
                    const key = object(uint(at + index * refSize, refSize))
                    if (typeof key !== 'string') {
                        throw new PlistError('binary plist dictionary key is not a string')
                    }
                    const value = object(uint(at + (length + index) * refSize, refSize))
                    below = Math.max(below, levelsOf(value))
                    dict.set(key, value)
                }
                visiting.delete(start)
                if (below > 0) {
                    levels.set(dict, below + 1)
                }
                return dict
            }
            default:
                return OTHER
        }
    }
    return object(top)
}

// Stops one byte past the limit, so that neither a larger file nor a device that never ends is
// read whole.
function readUpToLimit(path: string): Buffer {
    const file = openSync(path, 'r')
    try {
        const bytes = Buffer.allocUnsafe(MAX_INFO_PLIST_BYTES + 1)
        let length = 0
        while (length < bytes.length) {
            const read = readSync(file, bytes, length, bytes.length - length, null)
            if (read === 0) {
                break
            }
            length += read
        }
        return bytes.subarray(0, length)
    } finally {
        closeSync(file)
    }
}

export function readInfoPlist(path: string): Map<string, PlistValue> {
    let bytes: Buffer
    try {
        bytes = readUpToLimit(path)
    } catch {
        throw new HogError('info_plist_not_found', `Info.plist not found at ${path}`, 'Check the --info-plist path.')
    }
    if (bytes.length > MAX_INFO_PLIST_BYTES) {
        throw new HogError(
            'invalid_info_plist',
            `Info.plist at ${path} is larger than ${MAX_INFO_PLIST_BYTES / (1024 * 1024)} MB`,
            'Check the --info-plist path.'
        )
    }
    let value: PlistValue
    try {
        value =
            bytes.subarray(0, 8).toString('latin1') === 'bplist00'
                ? readBinary(bytes)
                : new XmlReader(bytes.toString('utf8')).document()
    } catch (error) {
        throw new HogError('invalid_info_plist', `Failed to parse Info.plist: ${(error as Error).message}`)
    }
    if (!(value instanceof Map)) {
        throw new HogError('invalid_info_plist', 'Info.plist is not a dictionary')
    }
    return value
}

// An empty value, or one that still holds an Xcode `$(...)` or `${...}` reference, is unset.
function literal(value: string | undefined): string | undefined {
    return value && !value.includes('$(') && !value.includes('${') ? value : undefined
}

// A value that is exactly one build setting reference, like `$(MARKETING_VERSION)`, reads that
// setting from the environment, as it is during an Xcode build phase.
function resolveSetting(value: string | undefined, env: Env): string | undefined {
    if (value === undefined) {
        return undefined
    }
    const reference = /^\$\(([A-Za-z0-9_]+)\)$/.exec(value) ?? /^\$\{([A-Za-z0-9_]+)\}$/.exec(value)
    return reference ? literal(env[reference[1]!]) : literal(value)
}

export function plistRelease(path: string, env: Env): ReleaseFields {
    const dict = readInfoPlist(path)
    const string = (key: string): string | undefined => {
        const value = dict.get(key)
        return typeof value === 'string' ? value : undefined
    }
    return {
        name: resolveSetting(string('CFBundleIdentifier'), env) ?? literal(env.PRODUCT_BUNDLE_IDENTIFIER),
        version: resolveSetting(string('CFBundleShortVersionString'), env) ?? literal(env.MARKETING_VERSION),
        build: resolveSetting(string('CFBundleVersion'), env) ?? literal(env.CURRENT_PROJECT_VERSION),
    }
}
