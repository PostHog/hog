import { randomUUID } from 'node:crypto'
import { z } from 'zod'

import { INGESTION_HOSTS } from '@/posthog/host'
import { VERSION } from '@/version'

import { JsonObject, parseJsonOrUndefined } from './json'

const TELEMETRY_EVENTS_URL = new URL('/i/v1/analytics/events', INGESTION_HOSTS.us)
// posthog-cli's timeout. A CLI must not hang on its own analytics.
export const SEND_TIMEOUT_MS = 5000

export interface BatchEvent {
    event: string
    uuid: string
    timestamp: string
    distinct_id: string
    properties: Record<string, unknown>
    options: Record<string, unknown>
}

export const TelemetryBatch = z.object({ api_key: z.string(), batch: z.array(JsonObject).min(1) })

// One capture v1 request. A resend keeps the request ID and `created_at` and raises the attempt.
export interface CaptureRequest {
    requestId: string
    createdAt: string
    attempt: number
}

export function newCaptureRequest(): CaptureRequest {
    return { requestId: randomUUID(), createdAt: new Date().toISOString(), attempt: 1 }
}

export function postBatch(
    fetch: (url: URL, init: RequestInit) => Promise<Response>,
    token: string,
    batch: readonly object[],
    request: CaptureRequest = newCaptureRequest()
): Promise<Response> {
    return fetch(TELEMETRY_EVENTS_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'PostHog-Sdk-Info': `hog/${VERSION}`,
            'PostHog-Attempt': String(request.attempt),
            'PostHog-Request-Id': request.requestId,
            'PostHog-Request-Timestamp': new Date().toISOString(),
        },
        body: JSON.stringify({ created_at: request.createdAt, batch }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
}

// Capture answers a 200 with one result per event uuid, and a 200 can still leave events unstored,
// such as over quota.
const CaptureAnswer = z.object({ results: z.record(z.string(), z.object({ result: z.string() })) })

// What became of one event. `retry` means capture did not store it and asks for the same event again.
export type Delivery = 'stored' | 'dropped' | 'retry' | 'failed'

// Capture's `Retry-After` for a `retry` result.
export const RETRY_AFTER_MS = 1000

export async function deliveries(response: Response, batch: BatchEvent[]): Promise<Delivery[]> {
    // Capture answers 402, with no results, when quota leaves no event in the request to store.
    if (response.status === 402) {
        return batch.map(() => 'dropped')
    }
    const answer = response.ok ? parseJsonOrUndefined(await response.text().catch(() => ''), CaptureAnswer) : undefined
    return batch.map((event) => delivery(answer?.results[event.uuid]?.result))
}

function delivery(result: string | undefined): Delivery {
    switch (result) {
        case 'ok':
        case 'warning':
            return 'stored'
        case 'drop':
            return 'dropped'
        case 'retry':
            return 'retry'
        default:
            return 'failed'
    }
}
