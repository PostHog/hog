import { EXIT_FAILURE, EXIT_NEEDS_PERSON, errnoCode, HogError } from '@/core/errors'
import type { Telemetry } from '@/core/telemetry'
import { ApiError } from '@/posthog/api'

import { httpStatus } from './errors'
import type { RunState } from './execute'

// Bun keeps a compiled program's code under this folder, split into files whose names change with every
// build. One name for all of them groups a crash the same way in each release.
const COMPILED_CODE = /[\\/](?:\$bunfs|~BUN)[\\/]/

// `$exception` frames for a bug, with file names only, so one bug groups together wherever hog is installed.
function stackFrames(error: unknown): Record<string, unknown>[] {
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    return stack
        .split('\n')
        .slice(1)
        .map((line) => /at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line.trim()))
        .filter((match): match is RegExpExecArray => match !== null)
        .map(([, fn, file, line, column]) => ({
            platform: 'node:javascript',
            function: fn ?? '<anonymous>',
            filename: COMPILED_CODE.test(file!) ? 'hog' : file!.split(/[\\/]/).at(-1),
            lineno: Number(line),
            colno: Number(column),
            in_app: !file!.includes('node_modules'),
        }))
        .reverse()
}

// PostHog's code, such as `permission_denied`, when a command wrapped the refused request in its own
// error code. An ApiError already uses PostHog's code as its own.
function apiErrorCode(error: HogError): string | null {
    const code = error.details?.api_error_code
    return typeof code === 'string' ? code : null
}

function errnoOf(error: HogError, cause: unknown): string | null {
    const errno = cause instanceof HogError ? error.details?.errno : errnoCode(cause)
    return typeof errno === 'string' ? errno : null
}

// hog itself stopped for a person, such as to log in, so nothing is broken. A request PostHog refused also
// exits with EXIT_NEEDS_PERSON, but it still counts as a failure, because the fault can be PostHog's.
function waitsForPerson(error: HogError): boolean {
    return error.exitCode === EXIT_NEEDS_PERSON && httpStatus(error) === undefined
}

// The codes hog throws when it refuses to change something until the caller passes --confirm or --yes.
const CONFIRMATION_CODES: readonly string[] = ['needs_confirmation', 'confirmation_required']

// Messages and hints can hold paths, setting values and API response text, so like posthog-cli the
// event carries only the error code, its HTTP details, PostHog's error code, a system error's code
// and, for a bug, the stack.
export function captureFailure(
    telemetry: Telemetry,
    command: string | undefined,
    error: HogError,
    cause: unknown
): void {
    // The usage event of the run still carries the error code.
    if (waitsForPerson(error) || CONFIRMATION_CODES.includes(error.code)) {
        return
    }
    const status = httpStatus(error)
    const bug = !(cause instanceof HogError)
    telemetry.capture('$exception', {
        $exception_list: [
            {
                type: bug && cause instanceof Error ? cause.name : error.code,
                value: error.code,
                mechanism: { type: 'generic', handled: !bug },
                ...(bug ? { stacktrace: { type: 'raw', frames: stackFrames(cause) } } : {}),
            },
        ],
        // A bug groups by its stack, so two different bugs in one command stay apart.
        ...(bug
            ? {}
            : { $exception_fingerprint: ['hog', command ?? 'unknown', error.code, status].filter(Boolean).join(':') }),
        error_code: error.code,
        http_status: status ?? null,
        api_error_type: error instanceof ApiError ? (error.type ?? null) : null,
        api_error_code: apiErrorCode(error),
        errno: errnoOf(error, cause),
    })
}

// posthog-cli's usage event, so one dashboard covers both CLIs. Option names only, never values.
export function captureRun(
    telemetry: Telemetry,
    state: RunState,
    { exitCode, failure, durationMs }: { exitCode: number; failure: HogError | undefined; durationMs: number }
): void {
    telemetry.capture('posthog cli command run', {
        command_path: state.command ?? null,
        exit_code: exitCode,
        // Before --no-fail, so a push that reports failures still counts as one. A result that stops for
        // a person or leaves work running did what was asked, so it counts as a success.
        success: failure === undefined && state.exitCode !== EXIT_FAILURE,
        error_code: failure?.code ?? null,
        duration_ms: durationMs,
        options: state.options ?? [],
        ...telemetry.runProperties,
    })
}
