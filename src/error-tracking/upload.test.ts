import { describe, expect, test } from 'bun:test'
import { z } from 'zod'

import { resolveCredentials } from '@/posthog/credentials'
import { KeySession } from '@/posthog/key-session'
import { fakeRuntime, TEST_CREDENTIALS } from '@/testing'

import { SymbolSetClient, type UploadStatus } from './upload'

const PRIMARY = 'https://fast.example.com/'
const FALLBACK = 'https://storage.example.com/'
const MB = 1_000_000
const SECOND = 1000
const NEVER = Number.MAX_SAFE_INTEGER
const URL_LIFETIME = 300 * SECOND

const StartBody = z.looseObject({ symbol_sets: z.array(z.looseObject({ chunk_id: z.string() })) })

interface Run {
    status: Record<string, UploadStatus>
    // The hosts that got the file of each chunk, in order.
    sentTo: Record<string, string[]>
    // The chunks of each request for upload URLs.
    asked: string[][]
    seconds: number
    error: unknown
}

// Uploads files of these sizes to a storage that refuses an expired URL, like S3. `delayMs` is how long
// it takes to answer an upload.
async function upload(
    sizes: number[],
    concurrency: number,
    delayMs: (upload: { host: string; chunk: string }) => number,
    finishedElsewhere: () => boolean = () => false
): Promise<Run> {
    const chunks = sizes.map((_size, index) => `chunk-${index}`)
    const sentTo: Run['sentTo'] = {}
    const asked: string[][] = []
    const runtime = fakeRuntime({
        env: TEST_CREDENTIALS,
        respond: (url, body) => {
            if (url.endsWith('/bulk_check_upload')) {
                return { status: 200, body: { chunk_ids_to_upload: chunks } }
            }
            if (url.endsWith('/bulk_start_upload')) {
                const ids = StartBody.parse(body).symbol_sets.map((set) => set.chunk_id)
                const again = asked.push(ids) > 1
                const entry = (id: string): unknown => ({
                    symbol_set_id: `set-${id}`,
                    presigned_put_url: `${PRIMARY}${id}?signed=${runtime.now()}`,
                    fallback_presigned_put_url: `${FALLBACK}${id}?signed=${runtime.now()}`,
                })
                const idMap = again && finishedElsewhere() ? {} : Object.fromEntries(ids.map((id) => [id, entry(id)]))
                return { status: 201, body: { id_map: idMap } }
            }
            if (url.endsWith('/bulk_finish_upload')) {
                return { status: 201, body: { success: true } }
            }
            const { host, pathname, searchParams } = new URL(url)
            const chunk = pathname.slice(1)
            ;(sentTo[chunk] ??= []).push(host)
            const expired = runtime.now() - Number(searchParams.get('signed')) >= URL_LIFETIME
            return expired
                ? { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' }
                : { status: 200, body: '', delayMs: delayMs({ host, chunk }) }
        },
    })
    const credentials = await resolveCredentials(runtime, {})
    const client = new SymbolSetClient(runtime, new KeySession(runtime, credentials.key, credentials.storage))
    const startedAt = runtime.now()

    const progress = new Map<string, UploadStatus>()
    let error: unknown
    try {
        await client.upload(
            sizes.map((size, index) => ({
                chunkId: chunks[index]!,
                releaseId: null,
                file: import.meta.path,
                size,
                contentHash: `hash-${index}`,
            })),
            { batchSize: 50, force: false, skipOnConflict: false, concurrency, progress }
        )
    } catch (failure) {
        error = failure
    }
    return {
        status: Object.fromEntries(progress),
        sentTo,
        asked,
        seconds: (runtime.now() - startedAt) / SECOND,
        error,
    }
}

describe('uploads over a slow or stalled connection', () => {
    test('parallel uploads that share a slow link finish on the first attempt', async () => {
        const run = await upload([MB, MB, MB, MB], 4, () => 100 * SECOND)

        expect(Object.values(run.status)).toEqual(['uploaded', 'uploaded', 'uploaded', 'uploaded'])
        expect(Object.values(run.sentTo).map((hosts) => hosts.length)).toEqual([1, 1, 1, 1])
    })

    test('an upload that waits until its URL expires gets a new one', async () => {
        const run = await upload([10 * MB, 10 * MB, 10 * MB, 10 * MB], 1, () => 125 * SECOND)

        expect(Object.values(run.status)).toEqual(['uploaded', 'uploaded', 'uploaded', 'uploaded'])
        expect(run.asked).toEqual([['chunk-0', 'chunk-1', 'chunk-2', 'chunk-3'], ['chunk-2'], ['chunk-3']])
    })

    test('a stalled primary endpoint leads to the fallback, with a URL that is still valid', async () => {
        const sizes = Array.from({ length: 10 }, () => MB)
        const run = await upload(sizes, 10, ({ host }) => (PRIMARY.includes(host) ? NEVER : SECOND))

        expect(new Set(Object.values(run.status))).toEqual(new Set(['uploaded']))
        expect(run.sentTo['chunk-0']).toEqual(['fast.example.com', 'fast.example.com', 'storage.example.com'])
    })

    test('a dead connection fails as soon for large files as for small ones', async () => {
        const small = await upload([5 * MB, 5 * MB], 2, () => NEVER)
        const large = await upload([100 * MB, 100 * MB], 2, () => NEVER)

        expect(large.error).toMatchObject({ code: 'storage_unreachable' })
        expect(large.seconds).toBe(small.seconds)
    })

    test('a symbol set another run finished before the retry counts as already present', async () => {
        const run = await upload(
            [5 * MB],
            10,
            () => NEVER,
            () => true
        )

        expect(run.status).toEqual({ 'chunk-0': 'already_present' })
    })
})
