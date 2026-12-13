import { EXIT_SUCCESS } from './errors'
import { parseJsonOrUndefined } from './json'
import { postBatch, SEND_TIMEOUT_MS, TelemetryBatch } from './telemetry'

// `index.ts` checks for this before parsing the command line, so no command may take this name.
export const TELEMETRY_WORKER_ARG = 'telemetry-worker'

export async function runTelemetryWorker(): Promise<void> {
    setTimeout(() => process.exit(EXIT_SUCCESS), SEND_TIMEOUT_MS + 1000).unref()
    try {
        const body = await new Response(Bun.stdin.stream()).text()
        const payload = parseJsonOrUndefined(body, TelemetryBatch)
        if (payload !== undefined) {
            await postBatch(fetch, payload.api_key, payload.batch)
        }
    } catch {
        // No retry, so a worker never outlives its timeout.
    }
    process.exit(EXIT_SUCCESS)
}
