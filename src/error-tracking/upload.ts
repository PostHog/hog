import { z } from 'zod'

import { EXIT_FAILURE, EXIT_NEEDS_PERSON, HogError, wrapFailure } from '@/core/errors'
import { parseJsonOrUndefined } from '@/core/json'
import type { Runtime } from '@/core/runtime'
import { failWith, parseOrThrow, type Schema } from '@/core/schema'
import { sendRequest } from '@/posthog/api'
import { cloudRegion, hostUrl } from '@/posthog/host'
import type { KeySession } from '@/posthog/key-session'

// The symbol set upload protocol of posthog-cli (`api/symbol_sets.rs`). Bodies, endpoints, retry
// counts and the release-mismatch fallback match it. hog differs in the user agent, in asking for a
// new upload URL when one got old, and in sending files only with a presigned PUT.

export interface SymbolSetFile {
    chunkId: string
    releaseId: string | null
    // Null in a dry run, which writes and sends nothing.
    file: string | null
    size: number
    contentHash: string
}

export type UploadStatus = 'uploaded' | 'already_present' | 'too_large'

export interface UploadOptions {
    batchSize: number
    force: boolean
    skipOnConflict: boolean
    concurrency?: number
    // Filled as chunks finish, so a caller still sees what a failed run uploaded.
    progress?: Map<string, UploadStatus>
}

export interface UploadOutcome {
    status: Map<string, UploadStatus>
    contentHashes: Map<string, string>
}

export const MAX_FILE_SIZE = 100 * 1024 * 1024
const CHECK_BATCH_SIZE = 1000
const REQUEST_TIMEOUT_MS = 30_000
// PostHog signs an upload URL for 5 minutes, and object storage checks that when a request starts.
const URL_REUSE_MS = 4 * 60_000

// An upload may take any time while its data moves. It fails once nothing moved for the time the data
// on its way needs on a link this slow, which parallel uploads share.
const MIN_LINK_BYTES_PER_SECOND = 50_000
// hog sees a chunk leave when the system's send buffer takes it, not when it arrives. A full buffer
// takes more only once part of it is free. After the last chunk, all of the buffer still has to arrive.
const BUFFER_REFILL_BYTES = 2_000_000
const BUFFER_BYTES = 5_000_000

function silenceLimit(size: number, parallel: number): (sentBytes: number) => number {
    return (sentBytes) => {
        const onItsWay = Math.min(sentBytes, sentBytes >= size ? BUFFER_BYTES : BUFFER_REFILL_BYTES)
        return REQUEST_TIMEOUT_MS + Math.ceil(((onItsWay * parallel) / MIN_LINK_BYTES_PER_SECOND) * 1000)
    }
}

const RATE_LIMIT_PER_MINUTE = 480

const ErrorBody = z.object({ code: z.string() })
const ErrorDetail = z.object({ detail: z.string() })

export function errorCode(body: string): string | undefined {
    return parseJsonOrUndefined(body, ErrorBody)?.code
}

// The raw body can be a proxy's error page or other text nobody asked to see, so only PostHog's own
// `detail` reaches the person, as the `serverDetail` that `Output` hides in CI.
class ApiFailure extends HogError {
    constructor(
        readonly status: number,
        readonly body: string,
        readonly url: string
    ) {
        const detail = parseJsonOrUndefined(body, ErrorDetail)?.detail
        super(
            `http_${status}`,
            `PostHog answered ${status} for ${new URL(url).pathname}.`,
            undefined,
            EXIT_FAILURE,
            undefined,
            detail
        )
    }

    // posthog-cli matches error codes in the parsed body, or anywhere in the raw text as a fallback.
    hasCode(code: string): boolean {
        return errorCode(this.body) === code || this.body.includes(code)
    }
}

class ReleaseIdMismatch extends Error {}

class StorageFailure extends Error {
    constructor(
        readonly status: number,
        message: string
    ) {
        super(message)
    }
}

// A sliding window of request times over the last minute, like posthog-cli's throttler.
class Throttle {
    private readonly times: number[] = []

    constructor(
        private readonly runtime: Runtime,
        private readonly perMinute: number
    ) {}

    async wait(): Promise<void> {
        if (this.times.length >= this.perMinute) {
            const oldest = this.times.shift()!
            const delay = oldest + 60_000 - this.runtime.now()
            if (delay > 0) {
                await this.runtime.sleep(delay)
            }
        }
        this.times.push(this.runtime.now())
    }
}

// `retry_policy(500, 2, n)`: n attempts, sleeping 500 ms, then 1 s, then 2 s between them.
async function withRetries<T>(
    runtime: Runtime,
    attempts: number,
    action: (attempt: number) => Promise<T>,
    shouldRetry: (error: unknown) => boolean = () => true
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await action(attempt)
        } catch (error) {
            if (attempt + 1 >= attempts || !shouldRetry(error)) {
                throw error
            }
            await runtime.sleep(500 * 2 ** attempt)
        }
    }
}

// UUIDv7 as uuid's `now_v7`: 48-bit millisecond timestamp, version 7, variant 10, random rest.
export function uuidv7(now: number): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const time = BigInt(now)
    for (let index = 0; index < 6; index++) {
        bytes[index] = Number((time >> BigInt(8 * (5 - index))) & 0xffn)
    }
    bytes[6] = (bytes[6]! & 0x0f) | 0x70
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Buffer.from(bytes).toString('hex')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const StartEntry = z.object({
    presigned_put_url: z.string().nullish(),
    fallback_presigned_put_url: z.string().nullish(),
    symbol_set_id: z.string(),
})

interface UploadTarget {
    symbolSetId: string
    url: string
    fallbackUrl: string | undefined
}

const CheckResponse = z.object({ chunk_ids_to_upload: z.array(z.string()) })
const StartResponse = z.object({ id_map: z.record(z.string(), StartEntry).nullish() })

// Gives each upload a URL that object storage still accepts. One request asks for every URL of a batch,
// because a request per file would run into PostHog's rate limit on a large build. An upload that starts or
// retries after its URL got old asks for a new one first.
class UploadTargets {
    private readonly issued = new Map<string, { at: number; targets: Promise<Map<string, UploadTarget>> }>()

    constructor(
        private readonly runtime: Runtime,
        uploads: SymbolSetFile[],
        private readonly start: (uploads: SymbolSetFile[]) => Promise<Map<string, UploadTarget>>
    ) {
        this.request(uploads)
    }

    // Undefined when PostHog already has the symbol set.
    async get(upload: SymbolSetFile): Promise<UploadTarget | undefined> {
        if (this.runtime.now() - this.issued.get(upload.chunkId)!.at >= URL_REUSE_MS) {
            this.request([upload])
        }
        return (await this.issued.get(upload.chunkId)!.targets).get(upload.chunkId)
    }

    private request(uploads: SymbolSetFile[]): void {
        const issued = { at: this.runtime.now(), targets: this.start(uploads) }
        for (const upload of uploads) {
            this.issued.set(upload.chunkId, issued)
        }
    }
}

// Keeps a failure to get a URL apart from a failure to send the file, which is worth another attempt.
class UploadTargetFailure extends Error {
    constructor(readonly failure: unknown) {
        super()
    }
}

export class SymbolSetClient {
    private readonly throttle: Throttle
    // Set once a fallback endpoint worked after the primary failed, so later uploads skip the primary.
    private preferFallback = false

    constructor(
        private readonly runtime: Runtime,
        private readonly session: KeySession,
        private readonly onFallback: () => void = () => {}
    ) {
        this.throttle = new Throttle(runtime, RATE_LIMIT_PER_MINUTE)
    }

    // Project-scoped API URL. hostUrl keeps the path a self-hosted PostHog sits under, which
    // posthog-cli's `Url::join` drops, and gives the same URL for a host without one.
    projectUrl(path: string): URL {
        const { projectId, host } = this.session.current
        return new URL(path, hostUrl(host, `api/projects/${projectId}/`))
    }

    async api<T>(method: 'GET' | 'POST', path: string, schema: Schema<T>, body?: unknown): Promise<T> {
        await this.throttle.wait()
        const url = this.projectUrl(path)
        const response = await this.session.send(
            (token) =>
                sendRequest(this.runtime.fetch, url, {
                    method,
                    body,
                    token,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    posthog: true,
                }),
            (answer) => answer.status === 401
        )
        if (!response.ok) {
            throw new ApiFailure(response.status, response.text, url.toString())
        }
        const failure = {
            code: 'unexpected_response',
            context: `PostHog's answer to ${method} ${url.pathname} isn't what hog expects.`,
        }
        if (response.text && response.json === undefined) {
            throw failWith(failure, "The answer isn't JSON.")
        }
        return parseOrThrow(schema, response.json, failure)
    }

    async upload(uploads: SymbolSetFile[], options: UploadOptions): Promise<UploadOutcome> {
        const runId = uuidv7(this.runtime.now())
        try {
            return await this.uploadOnce(uploads, options, runId)
        } catch (error) {
            if (!(error instanceof ReleaseIdMismatch)) {
                throw error
            }
            // posthog-cli always retries the whole run without release ids when the server says a
            // chunk already belongs to another release (`--skip-release-on-fail` can't be turned off).
            return await this.uploadOnce(
                uploads.map((upload) => ({ ...upload, releaseId: null })),
                options,
                runId
            )
        }
    }

    private async uploadOnce(uploads: SymbolSetFile[], options: UploadOptions, runId: string): Promise<UploadOutcome> {
        const status = options.progress ?? new Map<string, UploadStatus>()
        const contentHashes = new Map<string, string>()
        const kept: SymbolSetFile[] = []
        for (const upload of uploads) {
            if (upload.size > MAX_FILE_SIZE) {
                status.set(upload.chunkId, 'too_large')
                continue
            }
            contentHashes.set(upload.chunkId, upload.contentHash)
            kept.push(upload)
        }

        const needed = await this.check(kept, options)
        for (const upload of kept) {
            if (!needed.has(upload.chunkId)) {
                status.set(upload.chunkId, 'already_present')
            }
        }
        const toSend = kept.filter((upload) => needed.has(upload.chunkId))
        for (let start = 0; start < toSend.length; start += options.batchSize) {
            const batch = toSend.slice(start, start + options.batchSize)
            for (const [chunkId, result] of await this.uploadBatch(batch, options, runId)) {
                status.set(chunkId, result)
            }
        }
        return { status, contentHashes }
    }

    private entry(upload: SymbolSetFile): {
        chunk_id: string
        release_id: string | null
        content_hash: string
        content_length: number
    } {
        return {
            chunk_id: upload.chunkId,
            release_id: upload.releaseId,
            content_hash: upload.contentHash,
            content_length: upload.size,
        }
    }

    // Asks which chunks the server still needs. A failed check is not fatal: every chunk from the
    // failed slice onward is sent, and the start call decides.
    private async check(uploads: SymbolSetFile[], options: UploadOptions): Promise<Set<string>> {
        const needed = new Set<string>()
        for (let start = 0; start < uploads.length; start += CHECK_BATCH_SIZE) {
            const slice = uploads.slice(start, start + CHECK_BATCH_SIZE)
            try {
                // The answer is checked after the retries, because an answer of the wrong shape is
                // not worth sending the request again for.
                const answer = await withRetries(
                    this.runtime,
                    3,
                    () =>
                        this.api('POST', 'error_tracking/symbol_sets/bulk_check_upload', z.unknown(), {
                            symbol_sets: slice.map((upload) => this.entry(upload)),
                            force: options.force,
                            skip_on_conflict: options.skipOnConflict,
                        }),
                    (error) => !(error instanceof ApiFailure && error.status >= 400 && error.status < 500)
                )
                const response = parseOrThrow(CheckResponse, answer, {
                    code: 'unexpected_response',
                    context: "PostHog's answer to the upload check isn't what hog expects.",
                })
                for (const chunkId of response.chunk_ids_to_upload) {
                    needed.add(chunkId)
                }
            } catch {
                for (const upload of uploads.slice(start)) {
                    needed.add(upload.chunkId)
                }
                return needed
            }
        }
        return needed
    }

    private async uploadBatch(
        batch: SymbolSetFile[],
        options: UploadOptions,
        runId: string
    ): Promise<Map<string, UploadStatus>> {
        const attemptId = uuidv7(this.runtime.now())
        const uploads = [...new Map(batch.map((upload) => [upload.chunkId, upload])).values()]
        const concurrency = options.concurrency ?? 10
        const targets = new UploadTargets(this.runtime, uploads, (needed) =>
            this.start(needed, options, attemptId, runId)
        )
        const parallel = Math.min(concurrency, uploads.length)
        const results = new Map<string, UploadStatus>()
        const finishHashes: Record<string, string> = {}
        await runWithConcurrency(uploads, concurrency, async (upload) => {
            const symbolSetId = await this.store(upload, targets, parallel)
            if (symbolSetId !== undefined) {
                finishHashes[symbolSetId] = upload.contentHash
            }
            results.set(upload.chunkId, symbolSetId === undefined ? 'already_present' : 'uploaded')
        })
        if (Object.keys(finishHashes).length === 0) {
            return results
        }
        try {
            await withRetries(this.runtime, 3, () =>
                this.api('POST', 'error_tracking/symbol_sets/bulk_finish_upload', z.unknown(), {
                    content_hashes: finishHashes,
                    upload_attempt_id: attemptId,
                    upload_run_id: runId,
                })
            )
        } catch (error) {
            throw failureWithStatus(
                'upload_not_finished',
                "PostHog didn't confirm the upload, so the symbol sets aren't attached",
                error,
                'Run the upload again. Chunks that already reached PostHog are skipped.'
            )
        }
        return results
    }

    // Asks PostHog for the upload URLs of these symbol sets. Asking again for one that isn't finished
    // gives a new URL for the same object. A symbol set PostHog already has gets none.
    private async start(
        uploads: SymbolSetFile[],
        options: UploadOptions,
        attemptId: string,
        runId: string
    ): Promise<Map<string, UploadTarget>> {
        let idMap: Record<string, z.output<typeof StartEntry>>
        try {
            const answer = await withRetries(this.runtime, 3, () =>
                this.api('POST', 'error_tracking/symbol_sets/bulk_start_upload', z.unknown(), {
                    symbol_sets: uploads.map((upload) => this.entry(upload)),
                    upload_attempt_id: attemptId,
                    upload_run_id: runId,
                    force: options.force,
                    skip_on_conflict: options.skipOnConflict,
                })
            )
            idMap =
                parseOrThrow(StartResponse, answer, {
                    code: 'unexpected_response',
                    context: "PostHog's answer to the upload start isn't what hog expects.",
                }).id_map ?? {}
        } catch (error) {
            throw startFailure(error)
        }

        const asked = new Set(uploads.map((upload) => upload.chunkId))
        const targets = new Map<string, UploadTarget>()
        for (const [chunkId, entry] of Object.entries(idMap)) {
            if (!asked.has(chunkId)) {
                throw new HogError(
                    'unexpected_response',
                    `PostHog returned an upload URL for chunk ${chunkId}, which hog didn't send.`
                )
            }
            if (!entry.presigned_put_url) {
                throw this.missingUrl(entry.symbol_set_id)
            }
            targets.set(chunkId, {
                symbolSetId: entry.symbol_set_id,
                url: entry.presigned_put_url,
                fallbackUrl: entry.fallback_presigned_put_url ?? undefined,
            })
        }
        return targets
    }

    private missingUrl(symbolSetId: string): HogError {
        if (cloudRegion(this.session.current.host) !== undefined) {
            return new HogError(
                'unexpected_response',
                `PostHog sent no upload URL for symbol set ${symbolSetId}.`,
                'Run the upload again.'
            )
        }
        return new HogError(
            'posthog_upgrade_required',
            'This self-hosted PostHog is too old for this version of hog to upload symbol sets to.',
            'Upgrade your PostHog instance to a version from October 2026 or later, then run the upload again.'
        )
    }

    // Sends one container to object storage and returns its symbol set ID, or undefined when PostHog
    // already has it. An upload falls back to its alternate endpoint after two transport errors in a row
    // on the primary, like posthog-cli's endpoint router.
    private async store(upload: SymbolSetFile, targets: UploadTargets, parallel: number): Promise<string | undefined> {
        const first = await targets.get(upload)
        if (first === undefined) {
            return undefined
        }
        let primaryTransportErrors = 0
        let fallbackTransportErrors = 0
        const attempt = async (): Promise<string | undefined> => {
            const target = await targets.get(upload).catch((error) => {
                throw new UploadTargetFailure(error)
            })
            // Another run finished the same upload since the first attempt.
            if (target === undefined) {
                return undefined
            }
            const { fallbackUrl } = target
            const useFallback = fallbackUrl !== undefined && (this.preferFallback || primaryTransportErrors >= 2)
            const url = useFallback ? fallbackUrl : target.url
            let response: Response
            try {
                response = await this.send(upload, url, parallel)
            } catch (error) {
                if (useFallback) {
                    fallbackTransportErrors++
                } else {
                    primaryTransportErrors++
                }
                throw error
            }
            if (!useFallback) {
                primaryTransportErrors = 0
            }
            if (!response.ok) {
                throw new StorageFailure(response.status, await storageFailureMessage(response, url))
            }
            if (useFallback && primaryTransportErrors >= 2 && fallbackTransportErrors === 0 && !this.preferFallback) {
                this.preferFallback = true
                this.onFallback()
            }
            return target.symbolSetId
        }
        try {
            return await withRetries(
                this.runtime,
                first.fallbackUrl === undefined ? 3 : 4,
                attempt,
                (error) => !(error instanceof UploadTargetFailure)
            )
        } catch (error) {
            if (error instanceof UploadTargetFailure) {
                throw error.failure
            }
            throw failureWithStatus(
                error instanceof StorageFailure ? 'storage_upload_failed' : 'storage_unreachable',
                "hog couldn't upload a symbol set",
                error,
                'Check your network connection and run the upload again.'
            )
        }
    }

    // The container is read from disk as it is sent, so an upload holds none of it in memory.
    private send(upload: SymbolSetFile, url: string, parallel: number): Promise<Response> {
        if (upload.file === null) {
            throw new Error(`The symbol set for chunk ${upload.chunkId} was never written to a file.`)
        }
        return this.runtime.fetch(url, {
            method: 'PUT',
            // A file as the body would add a Content-Type header. Its stream needs the length, or
            // the request goes out chunked, which object storage refuses.
            body: Bun.file(upload.file).stream(),
            headers: { 'Content-Length': String(upload.size) },
            silenceMs: silenceLimit(upload.size, parallel),
            skipRateLimit: true,
        })
    }
}

// A presigned URL carries temporary storage credentials in its query, and S3 can echo them back in
// an error's Message or CanonicalRequest. The failure keeps only the path, the Code and the RequestId.
async function storageFailureMessage(response: Response, url: string): Promise<string> {
    const summary = storageErrorSummary(await response.text())
    return `Object storage answered ${response.status} for ${withoutQuery(url)}${summary ? ` (${summary})` : ''}.`
}

function withoutQuery(url: string): string {
    return url.split(/[?#]/, 1)[0]!
}

function storageErrorSummary(body: string): string | undefined {
    const fields = ['Code', 'RequestId'].flatMap((name) => {
        const value = body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]
        return value === undefined ? [] : [`${name}=${value}`]
    })
    return fields.length > 0 ? fields.join(' ') : undefined
}

// Telemetry drops messages, which can hold paths and URLs, so the status and PostHog's error code in
// `details` tell failures apart.
export function failureWithStatus(code: string, context: string, cause: unknown, hint?: string): HogError {
    return wrapFailure(code, context, cause, hint, failureDetails(cause))
}

// The CLI adds the hint for a 403, because only the command knows which scopes it needs.
export function accessDenied(context: string, cause: ApiFailure): HogError {
    return new HogError(
        'access_denied',
        `${context}: ${cause.message}`,
        cause.status === 401
            ? "PostHog didn't accept the credentials. Run `hog auth status` to see which ones hog uses."
            : undefined,
        EXIT_NEEDS_PERSON,
        failureDetails(cause),
        cause.serverDetail
    )
}

function failureDetails(cause: unknown): Record<string, unknown> | undefined {
    if (cause instanceof StorageFailure) {
        return { http_status: cause.status }
    }
    if (!(cause instanceof ApiFailure)) {
        return undefined
    }
    const apiErrorCode = errorCode(cause.body)
    return { http_status: cause.status, ...(apiErrorCode === undefined ? {} : { api_error_code: apiErrorCode }) }
}

function startFailure(error: unknown): Error {
    if (error instanceof ApiFailure && (error.status === 401 || error.status === 403)) {
        return accessDenied("PostHog didn't start the upload", error)
    }
    if (error instanceof ApiFailure && error.hasCode('release_id_mismatch')) {
        return new ReleaseIdMismatch()
    }
    if (error instanceof ApiFailure && error.hasCode('content_hash_mismatch')) {
        return new HogError(
            'content_hash_mismatch',
            'PostHog already has a symbol set with this chunk ID and different content.',
            'Pass --force to replace it, or --skip-on-conflict to keep the existing one.'
        )
    }
    return failureWithStatus('upload_start_failed', "PostHog didn't start the upload", error)
}

// Like posthog-cli's thread pool: after the first failure no new item starts, and the call returns
// that failure once the items in flight are done.
async function runWithConcurrency<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0
    let failure: { error: unknown } | undefined
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (failure === undefined && next < items.length) {
            try {
                await work(items[next++]!)
            } catch (error) {
                failure ??= { error }
            }
        }
    })
    await Promise.all(workers)
    if (failure !== undefined) {
        throw failure.error
    }
}

export { ApiFailure }
