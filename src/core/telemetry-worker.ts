import { z } from 'zod'

import { postBatch, SEND_TIMEOUT_MS } from '@/posthog/capture'

import { EXIT_SUCCESS } from './errors'
import { JsonObject, parseJsonOrUndefined } from './json'

// `index.ts` checks for this before parsing the command line, so no command may take this name.
export const TELEMETRY_WORKER_ARG = 'telemetry-worker'

// What a run hands its worker on stdin.
export const WorkerInput = z.object({ api_key: z.string(), batch: z.array(JsonObject).min(1) })

export function workerInput(token: string | undefined, batch: readonly object[]): string {
    return JSON.stringify({ api_key: token, batch })
}

export async function runTelemetryWorker(): Promise<void> {
    setTimeout(() => process.exit(EXIT_SUCCESS), SEND_TIMEOUT_MS + 1000).unref()
    try {
        const body = await new Response(Bun.stdin.stream()).text()
        const payload = parseJsonOrUndefined(body, WorkerInput)
        if (payload !== undefined) {
            await postBatch(fetch, payload.api_key, payload.batch)
        }
    } catch {
        // No retry, so a worker never outlives its timeout.
    }
    process.exit(EXIT_SUCCESS)
}
