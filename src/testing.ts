import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve, win32 } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { z } from 'zod'

import type { ApiToolLibrary, ApiToolLibraryOptions, SkillsLibrary, SkillsLibraryOptions } from '@posthog/sdk'

import type { Background } from '@/brand/draw'
import type { WorkloadProvider } from '@/ci/providers/registry'
import { JsonObject, parseJson, parseJsonOrUndefined } from '@/core/json'
import type { Prompts } from '@/core/prompts'
import type { Env, Runtime, Secrets } from '@/core/runtime'
import type { StatusReport } from '@/core/status'
import { uploadStalled } from '@/core/upload-fetch'

import { run } from './cli'
import { parseProviderIdToken } from './posthog/tokens'
import { VERSION } from './version'

export interface FakeRuntimeOptions {
    env?: Env
    platform?: NodeJS.Platform
    arch?: string
    isDevelopment?: boolean
    // Without a date the build never checks for updates, so tests that don't pass one send no update requests.
    build?: { version: string; date?: string }
    execPath?: string
    noHome?: boolean
    musl?: boolean
    commandExitCode?: number
    stdoutIsTTY?: boolean
    // Defaults to `stdoutIsTTY`.
    stdinIsTTY?: boolean
    // Defaults to 24 with `stdoutIsTTY`, and 1 without.
    colorDepth?: number
    // What the terminal says its background is. Defaults to not saying.
    background?: Background
    columns?: number
    rows?: number
    cwd?: string
    files?: Record<string, string>
    stdin?: string
    // Milliseconds since the epoch when the run starts. Defaults to 2026-01-01.
    now?: number
    // Read files from disk instead of `files`, for commands that scan real build output.
    useDisk?: boolean
    // Links from a path to the absolute path they point to, which `realPath` follows.
    links?: Record<string, string>
    // Answers to prompts, in the order hog asks them. A prompt with no answer left fails the test.
    answers?: string[]
    // Answers every API request. Without it, requests fail with HTTP 500. A string body is sent
    // as is, for JSON that JSON.stringify can't produce, and bytes are sent as they are. A reply with
    // `delayMs` arrives that much later on the fake clock, unless the request is aborted first.
    respond?: (
        url: string,
        body: unknown,
        authorization: string | null,
        headers: Headers
    ) => { status: number; body: unknown; headers?: Record<string, string>; delayMs?: number }
    telemetryToken?: string
    sendTelemetryInBackground?: (body: string) => Promise<boolean>
    // The MCP tool catalog `hog api` loads, or a function that builds it from the catalog hog downloaded.
    // Without it, loading the catalog fails the test.
    apiTools?: ApiToolLibrary | ((options: ApiToolLibraryOptions) => ApiToolLibrary | Promise<ApiToolLibrary>)
    // Builds the skills library `hog skills read` loads. Without it, loading the skills fails the test.
    skills?: (options: SkillsLibraryOptions) => SkillsLibrary
    // Answers `importModule`, such as a fake Wizard bundle for the path hog unpacked it to. Without it,
    // importing a module fails the test.
    modules?: (path: string) => unknown
    // Items already in the keychain, by name.
    keychain?: Record<string, string>
    // Replaces the keychain, to fake one that is slow, unavailable or denied.
    secrets?: (runtime: FakeRuntime) => Secrets
}

export interface FakeRuntime extends Runtime {
    stdout: () => string
    stderr: () => string
    requests: { method: string; url: string; body: unknown }[]
    commands: string[][]
    executables: Record<string, Uint8Array>
    files: Record<string, string>
    opened: string[]
    statuses: StatusReport[]
    asked: AskedPrompt[]
    tls: { verify: boolean }
    keychain: Record<string, string>
    endProcess: { requested: boolean }
}

// A question hog asked a person, with the values of the choices it offered.
export interface AskedPrompt {
    question: string
    choices?: string[]
}

function fakePrompts(answers: string[], asked: AskedPrompt[]): Prompts {
    const next = async (message: string, choices?: readonly { value: string }[]): Promise<string> => {
        asked.push(choices ? { question: message, choices: choices.map(({ value }) => value) } : { question: message })
        const value = answers.shift()
        if (value === undefined) {
            throw new Error(`No answer for the prompt "${message}"`)
        }
        return value
    }
    return {
        select: (message, choices) => next(message, choices) as never,
        // The answer lists the values picked, separated by commas.
        multiselect: async (message, choices) => (await next(message, choices)).split(',').filter(Boolean) as never,
        text: (message) => next(message),
        password: (message) => next(message),
        confirm: async (message) => (await next(message)) === 'yes',
        note: () => {},
        spinner: async () => ({ stop: () => {}, error: () => {} }),
    }
}

// Requests carry JSON, except OAuth requests, which are form encoded.
function parseBody(body: string): unknown {
    return parseJsonOrUndefined(body, z.unknown()) ?? Object.fromEntries(new URLSearchParams(body))
}

function memorySecrets(items: Record<string, string>): Secrets {
    return {
        get: async (name) => items[name] ?? null,
        set: async (name, value) => {
            items[name] = value
        },
        delete: async (name) => {
            const existed = name in items
            delete items[name]
            return existed
        },
    }
}

// A clock that only moves when hog sleeps, so polling runs instantly. Timers fire in the order they
// are due, and only once no other work is left, so a race between a timeout and a slow call ends as
// it would in real time.
function fakeClock(start: number): { now: () => number; sleep: Runtime['sleep'] } {
    let clock = start
    let sequence = 0
    let scheduled = false
    const timers: { at: number; sequence: number; fire: () => void }[] = []
    const fireNext = (): void => {
        scheduled = false
        timers.sort((a, b) => a.at - b.at || a.sequence - b.sequence)
        const next = timers.shift()
        if (next) {
            clock = Math.max(clock, next.at)
            next.fire()
            schedule()
        }
    }
    const schedule = (): void => {
        if (!scheduled && timers.length > 0) {
            scheduled = true
            setImmediate(fireNext)
        }
    }
    return {
        now: () => clock,
        sleep: (ms, signal) =>
            new Promise((resolve) => {
                if (signal?.aborted) {
                    resolve()
                    return
                }
                const timer = { at: clock + ms, sequence: sequence++, fire: resolve }
                timers.push(timer)
                signal?.addEventListener(
                    'abort',
                    () => {
                        // A timer that already fired is gone, and splice(-1) would drop another one.
                        const index = timers.indexOf(timer)
                        if (index >= 0) {
                            timers.splice(index, 1)
                        }
                        resolve()
                    },
                    { once: true }
                )
                schedule()
            }),
    }
}

const ON_WINDOWS = process.platform === 'win32'
const HOST_DRIVE = win32.parse(process.cwd()).root.slice(0, 2).toUpperCase()

// Tests write the fake machine's paths in POSIX form, such as /work/app. On Windows, hog joins and
// resolves them with win32 rules, so /work/app becomes D:\work\app on the drive the tests run from.
// This is the path hog reports there, for a test to compare with.
export function hostPath(path: string): string {
    return ON_WINDOWS ? win32.resolve(path) : path
}

// hog's own folder on the fake Linux machine, as hog reports it: joined with POSIX rules under the home
// folder, which is native on Windows.
export const HOG_FOLDER = `${hostPath('/home/test')}/.config/hog`

// The POSIX form a test writes for a path hog reports, which is also its key in the fake file system.
// On Windows, a path on the drive the tests run from loses its drive, and every separator becomes a
// slash. hog's own folder on a fake Linux machine is joined with POSIX rules under a native home, as
// D:\home\test/.config/hog, and this gives /home/test/.config/hog for it too.
export function fakePath(path: string): string {
    if (!ON_WINDOWS) {
        return path
    }
    const native = win32.resolve(path)
    const onHostDrive = native.slice(0, 2).toUpperCase() === HOST_DRIVE
    return (onHostDrive ? native.slice(2) : native).replaceAll('\\', '/')
}

function folderPrefix(folder: string): string {
    return `${fakePath(folder).replace(/\/$/, '')}/`
}

export function fakeRuntime(options: FakeRuntimeOptions = {}): FakeRuntime {
    let stdout = ''
    let stderr = ''
    const requests: FakeRuntime['requests'] = []
    const files = Object.fromEntries(Object.entries(options.files ?? {}).map(([path, text]) => [fakePath(path), text]))
    const opened: string[] = []
    const statuses: StatusReport[] = []
    const endProcess = { requested: false }
    const asked: AskedPrompt[] = []
    const tls = { verify: true }
    const keychain = { ...options.keychain }
    const commands: string[][] = []
    const executables: Record<string, Uint8Array> = {}
    const clock = fakeClock(options.now ?? Date.UTC(2026, 0, 1))
    const runtime: FakeRuntime = {
        env: options.env ?? {},
        platform: options.platform ?? 'linux',
        arch: options.arch ?? 'x64',
        isDevelopment: options.isDevelopment ?? false,
        build: { version: options.build?.version ?? VERSION, date: options.build?.date },
        execPath: options.execPath ?? '/usr/local/bin/hog',
        isMusl: async () => options.musl ?? false,
        runCommand: async (argv) => {
            commands.push(argv)
            return options.commandExitCode ?? 0
        },
        replaceExecutables: async (replaced) => {
            for (const { path, contents } of replaced) {
                executables[fakePath(path)] = contents
            }
        },
        stdinIsTTY: options.stdinIsTTY ?? options.stdoutIsTTY ?? false,
        stdoutIsTTY: options.stdoutIsTTY ?? false,
        stdoutHasColors: options.stdoutIsTTY ?? false,
        stdoutColorDepth: options.colorDepth ?? (options.stdoutIsTTY ? 24 : 1),
        stdoutColumns: options.columns,
        stdoutRows: options.rows,
        terminalBackground: async () => options.background,
        writeStdout: (text) => {
            stdout += text
        },
        writeStderr: (text) => {
            stderr += text
        },
        reportStatus: (report) => {
            statuses.push(report)
        },
        fetch: async (input, init) => {
            const url = String(input)
            const body = init?.body === undefined ? undefined : parseBody(String(init.body))
            requests.push({ method: init?.method ?? 'GET', url, body })
            const headers = new Headers(init?.headers)
            const reply = options.respond?.(url, body, headers.get('authorization'), headers) ?? {
                status: 500,
                body: { detail: 'no fake response' },
            }
            // The fake network takes the whole body at once, so a late reply is silence after the last byte.
            const silenceMs = init?.silenceMs?.(Number(headers.get('content-length')))
            if (silenceMs !== undefined && (reply.delayMs ?? 0) > silenceMs) {
                await clock.sleep(silenceMs)
                throw uploadStalled()
            }
            if (reply.delayMs !== undefined) {
                await clock.sleep(reply.delayMs, init?.signal ?? undefined)
                init?.signal?.throwIfAborted()
            }
            const text =
                reply.status === 304
                    ? null
                    : typeof reply.body === 'string'
                      ? reply.body
                      : reply.body instanceof Uint8Array
                        ? (reply.body as Uint8Array<ArrayBuffer>)
                        : JSON.stringify(reply.body)
            return new Response(text, { status: reply.status, headers: reply.headers })
        },
        now: clock.now,
        sleep: clock.sleep,
        homeDir: () => (options.noHome ? undefined : hostPath('/home/test')),
        cwd: () => hostPath(options.cwd ?? '/work'),
        // A path exists when it is a file, or a folder some file sits under.
        exists: async (path) =>
            options.useDisk
                ? existsSync(path)
                : fakePath(path) in files || Object.keys(files).some((file) => file.startsWith(folderPrefix(path))),
        readFile: async (path) => {
            if (options.useDisk) {
                return readFileSync(path, 'utf8')
            }
            const contents = files[fakePath(path)]
            if (contents === undefined) {
                throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' })
            }
            return contents
        },
        isDirectory: async (path) =>
            options.useDisk
                ? existsSync(path) && statSync(path).isDirectory()
                : Object.keys(files).some((file) => file.startsWith(folderPrefix(path))),
        fileSize: async (path) => {
            if (options.useDisk) {
                const stats = statSync(path, { throwIfNoEntry: false })
                return stats?.isFile() ? stats.size : undefined
            }
            const contents = files[fakePath(path)]
            return contents === undefined ? undefined : Buffer.byteLength(contents, 'utf8')
        },
        listFiles: async (folder) => {
            const prefix = folderPrefix(folder)
            return Object.keys(files)
                .filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
                .map((file) => file.slice(prefix.length))
                .sort()
        },
        listEntries: async (folder) => {
            const prefix = folderPrefix(folder)
            const below = Object.keys(files)
                .filter((file) => file.startsWith(prefix))
                .map((file) => file.slice(prefix.length))
            return {
                files: below.filter((name) => !name.includes('/')).sort(),
                folders: [
                    ...new Set(below.filter((name) => name.includes('/')).map((name) => name.split('/')[0] ?? '')),
                ].sort(),
            }
        },
        glob: async (pattern, cwd) => {
            const prefix = folderPrefix(cwd)
            const glob = new Bun.Glob(pattern)
            return Object.keys(files)
                .filter((file) => file.startsWith(prefix) && glob.match(file.slice(prefix.length)))
                .map((file) => file.slice(prefix.length))
                .sort()
        },
        writeFile: async (path, contents) => {
            files[fakePath(path)] = typeof contents === 'string' ? contents : new TextDecoder().decode(contents)
        },
        realPath: async (path) => {
            const resolved = fakePath(resolve(path))
            const link = Object.keys(options.links ?? {}).find(
                (from) => resolved === fakePath(from) || resolved.startsWith(folderPrefix(from))
            )
            const real =
                link === undefined ? resolved : `${options.links?.[link]}${resolved.slice(fakePath(link).length)}`
            // A path in POSIX form stays in that form, as the fake Linux machine's own hog binary does, so
            // code that splits it with POSIX rules still finds its folder.
            return path.startsWith('/') ? real : hostPath(real)
        },
        replaceFile: async (path, contents) => {
            files[fakePath(path)] = contents
        },
        writePrivateFile: async (path, contents) => {
            files[fakePath(path)] = contents
        },
        createFile: async (path, contents) => {
            const key = fakePath(path)
            if (key in files) {
                return false
            }
            files[key] = contents
            return true
        },
        removeFile: async (path) => {
            delete files[fakePath(path)]
        },
        removeFolder: async (folder) => {
            for (const path of Object.keys(files).filter((file) => file.startsWith(folderPrefix(folder)))) {
                delete files[path]
            }
        },
        importModule: async (path) => {
            if (!options.modules) {
                throw new Error(`This test imports ${path} without passing modules`)
            }
            return options.modules(path)
        },
        endProcessWhenDone: () => {
            endProcess.requested = true
        },
        readStdin: async () => options.stdin ?? '',
        openUrl: async (url) => {
            opened.push(url)
            return true
        },
        prompts: fakePrompts([...(options.answers ?? [])], asked),
        secrets: memorySecrets(keychain),
        telemetryToken: options.telemetryToken,
        sendTelemetryInBackground: options.sendTelemetryInBackground,
        skipTlsVerification: () => {
            tls.verify = false
        },
        loadApiTools: async (libraryOptions = {}) => {
            if (!options.apiTools) {
                throw new Error('This test loads the API tools without passing apiTools')
            }
            return typeof options.apiTools === 'function' ? options.apiTools(libraryOptions) : options.apiTools
        },
        loadSkills: async (skillsOptions) => {
            if (!options.skills) {
                throw new Error('This test loads the skills without passing skills')
            }
            return options.skills(skillsOptions)
        },
        stdout: () => stdout,
        stderr: () => stderr,
        requests,
        commands,
        executables,
        files,
        opened,
        statuses,
        asked,
        tls,
        keychain,
        endProcess,
    }
    if (options.secrets) {
        runtime.secrets = options.secrets(runtime)
    }
    return runtime
}

// Credentials that pass validation, plus NO_COLOR so text output has no escape codes.
export const TEST_CREDENTIALS = {
    HOG_PERSONAL_API_KEY: 'phx_test',
    HOG_PROJECT_ID: '7',
    HOG_HOST: 'https://ph.example.com',
    NO_COLOR: '1',
}

export interface HogRun {
    exitCode: number
    stdout: string
    stderr: string
    requests: FakeRuntime['requests']
    commands: string[][]
    executables: Record<string, Uint8Array>
    files: Record<string, string>
    opened: string[]
    statuses: StatusReport[]
    asked: AskedPrompt[]
    elapsedMs: number
    tls: { verify: boolean }
    keychain: Record<string, string>
    endProcess: { requested: boolean }
    json(): unknown
    json<S extends z.ZodType>(schema: S): z.output<S>
    error(): ErrorOutput
}

const ErrorOutputSchema = z.object({
    error: z.looseObject({ code: z.string(), message: z.string(), hint: z.string().optional() }),
})

type ErrorOutput = z.output<typeof ErrorOutputSchema>['error']

const UNREADABLE_OUTPUT = { code: 'unreadable_test_output' }

// The body of a telemetry request to capture v1.
export const TelemetryRequest = z.object({ created_at: z.string(), batch: z.array(JsonObject).min(1) })

// Capture's reply to a telemetry request, with the same result for every event.
export function telemetryReply(body: unknown, result = 'ok'): { status: number; body: unknown } {
    const { batch } = TelemetryRequest.parse(body)
    return {
        status: 200,
        body: { results: Object.fromEntries(batch.map((event) => [String(event.uuid), { result }])) },
    }
}

export function readJson(text: string): unknown
export function readJson<S extends z.ZodType>(text: string, schema: S): z.output<S>
export function readJson(text: string, schema: z.ZodType = z.unknown()): unknown {
    return parseJson(text, schema, UNREADABLE_OUTPUT)
}

function jsonReader(text: () => string): HogRun['json'] {
    function read(): unknown
    function read<S extends z.ZodType>(schema: S): z.output<S>
    function read(schema: z.ZodType = z.unknown()): unknown {
        return readJson(text(), schema)
    }
    return read
}

export async function runHog(argv: string[], options: FakeRuntimeOptions = {}): Promise<HogRun> {
    const runtime = fakeRuntime(options)
    const start = runtime.now()
    const exitCode = await run(argv, runtime)
    return {
        exitCode,
        stdout: runtime.stdout(),
        stderr: runtime.stderr(),
        requests: runtime.requests,
        commands: runtime.commands,
        executables: runtime.executables,
        files: runtime.files,
        opened: runtime.opened,
        statuses: runtime.statuses,
        asked: runtime.asked,
        elapsedMs: runtime.now() - start,
        tls: runtime.tls,
        keychain: runtime.keychain,
        endProcess: runtime.endProcess,
        json: jsonReader(() => runtime.stdout()),
        error: () => readJson(runtime.stderr(), ErrorOutputSchema).error,
    }
}

// A CI provider for tests, so they don't depend on which real providers hog supports. A job is a
// Fake CI job when FAKE_CI is "true", and its OIDC token is FAKE_CI_TOKEN.
export const FAKE_WORKLOAD_PROVIDER: WorkloadProvider = {
    key: 'fake_ci',
    name: 'Fake CI',
    detect: (env) => env.FAKE_CI === 'true',
    fetchToken: async (runtime) =>
        runtime.env.FAKE_CI_TOKEN ? parseProviderIdToken(runtime.env.FAKE_CI_TOKEN) : undefined,
    missingTokenHint: 'Turn on OIDC tokens in Fake CI.',
    configPath: '.fake-ci.yml',
    nameFromRemote: (remote) => remote.match(/ci\.example\.com[:/](.+?)(?:\.git)?$/)?.[1],
}

// A zip archive with each file deflated, in the layout hog's zip reader expects.
export function zipOf(files: Record<string, Uint8Array>): Uint8Array {
    const locals: Uint8Array[] = []
    const centrals: Uint8Array[] = []
    let offset = 0
    for (const [name, contents] of Object.entries(files)) {
        const nameBytes = new TextEncoder().encode(name)
        const data = deflateRawSync(contents)
        const crc = Bun.hash.crc32(contents)
        const local = Buffer.alloc(30 + nameBytes.length)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(8, 8)
        local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(data.length, 18)
        local.writeUInt32LE(contents.length, 22)
        local.writeUInt16LE(nameBytes.length, 26)
        local.set(nameBytes, 30)
        const central = Buffer.alloc(46 + nameBytes.length)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE(8, 10)
        central.writeUInt32LE(crc, 16)
        central.writeUInt32LE(data.length, 20)
        central.writeUInt32LE(contents.length, 24)
        central.writeUInt16LE(nameBytes.length, 28)
        central.writeUInt32LE(offset, 42)
        central.set(nameBytes, 46)
        locals.push(local, data)
        centrals.push(central)
        offset += local.length + data.length
    }
    const directory = Buffer.concat(centrals)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(centrals.length, 8)
    end.writeUInt16LE(centrals.length, 10)
    end.writeUInt32LE(directory.length, 12)
    end.writeUInt32LE(offset, 16)
    return new Uint8Array(Buffer.concat([...locals, directory, end]))
}
