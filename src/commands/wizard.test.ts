import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_SUCCESS, EXIT_USAGE } from '@/core/errors'
import { hostPath, runHog, zipOf, type FakeRuntimeOptions, type HogRun } from '@/testing'

const RELEASES = 'https://github.com/PostHog/wizard/releases'
const MANIFEST_URL = `${RELEASES}/latest/download/posthog-wizard.json`
const WIZARDS = '/home/test/.posthog/wizard'
// The bundle path hog imports, which is native on Windows.
const BUNDLE = hostPath(`${WIZARDS}/3.4.1/wizard.js`)
const AGENT = { CLAUDECODE: '1' }

const COMMANDS = [
    { name: 'error-tracking', aliases: [], description: 'Set up PostHog error tracking' },
    { name: 'upload-source-maps', aliases: ['upload-sourcemaps'], description: 'Upload source maps' },
]

interface Release {
    manifest: Record<string, unknown>
    archive: Uint8Array
}

function release(version: string, files: Record<string, string> = { 'wizard.js': '// bundle' }): Release {
    const archive = zipOf(
        Object.fromEntries(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]))
    )
    return {
        archive,
        manifest: {
            version,
            layout: 1,
            archive: 'posthog-wizard.zip',
            entry: 'wizard.js',
            size: archive.byteLength,
            sha256: createHash('sha256').update(archive).digest('hex'),
            commands: COMMANDS,
        },
    }
}

// A Wizard that an earlier run left in the PostHog folder.
function installed(version: string): Record<string, string> {
    const { manifest } = release(version)
    return {
        [`${WIZARDS}/${version}/posthog-wizard.json`]: JSON.stringify(manifest),
        [`${WIZARDS}/${version}/wizard.js`]: '// bundle',
    }
}

function releaseRequests(result: HogRun): string[] {
    return result.requests.map((request) => request.url).filter((url) => url.startsWith(RELEASES))
}

interface WizardCall {
    path: string
    args: readonly string[]
    options: unknown
}

async function wizard(
    argv: string[],
    {
        latest = release('3.4.1'),
        exitCode = EXIT_SUCCESS,
        ...options
    }: FakeRuntimeOptions & { latest?: Release | null; exitCode?: number } = {}
): Promise<HogRun & { calls: WizardCall[] }> {
    const calls: WizardCall[] = []
    const result = await runHog(argv, {
        stdoutIsTTY: true,
        telemetryToken: 'phc_telemetry',
        ...options,
        env: { NO_COLOR: '1', ...options.env },
        respond: (url) => {
            if (latest === null) {
                return { status: 503, body: 'unavailable' }
            }
            if (url === MANIFEST_URL) {
                return { status: 200, body: latest.manifest }
            }
            if (url === `${RELEASES}/download/v${String(latest.manifest.version)}/posthog-wizard.zip`) {
                return { status: 200, body: latest.archive }
            }
            return { status: 404, body: 'not found' }
        },
        modules: (path) => ({
            run: async (args: readonly string[], runOptions: unknown) => {
                calls.push({ path, args, options: runOptions })
                return exitCode
            },
        }),
    })
    return { ...result, calls }
}

describe('the Wizard', () => {
    test.each<[string, string[], Record<string, string>, readonly string[], boolean]>([
        [
            'one product starts its Wizard command',
            ['setup', '--products', 'error-tracking'],
            {},
            ['error-tracking'],
            false,
        ],
        [
            'product analytics is the Wizard without a command, with the options after it',
            ['setup', 'product-analytics', '--install-dir', 'app'],
            {},
            ['--install-dir', 'app'],
            false,
        ],
        [
            'an option hog does not know, without a product, goes to the Wizard',
            ['setup', '--install-dir=app'],
            {},
            ['--install-dir=app'],
            false,
        ],
        [
            "--region is ignored, because the login names the person's region",
            ['setup', '--region', 'eu'],
            {},
            [],
            false,
        ],
        [
            'hog wizard passes the command and its options',
            ['wizard', 'error-tracking', '--install-dir', 'app'],
            {},
            ['error-tracking', '--install-dir', 'app'],
            false,
        ],
        [
            "options after the command are the Wizard's, even ones hog has too",
            ['wizard', 'error-tracking', '--debug', '--help'],
            {},
            ['error-tracking', '--debug', '--help'],
            false,
        ],
        ['hog wizard takes a command alias', ['wizard', 'upload-sourcemaps'], {}, ['upload-sourcemaps'], false],
        ['--no-telemetry turns the Wizard analytics off', ['setup', '--no-telemetry'], {}, [], true],
        [
            '--no-telemetry after the Wizard command turns analytics off too',
            ['wizard', 'error-tracking', '--no-telemetry'],
            {},
            ['error-tracking', '--no-telemetry'],
            true,
        ],
        ['DO_NOT_TRACK turns the Wizard analytics off', ['wizard'], { DO_NOT_TRACK: '1' }, [], true],
    ])('%s', async (_case, argv, env, args, noTelemetry) => {
        const result = await wizard(argv, { env })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.calls).toEqual([
            {
                path: BUNDLE,
                args,
                options: {
                    launcher: { name: 'hog', command: 'hog wizard', runId: expect.any(String) },
                    noTelemetry,
                },
            },
        ])
        expect(releaseRequests(result)).toEqual([MANIFEST_URL, `${RELEASES}/download/v3.4.1/posthog-wizard.zip`])
        expect(result.endProcess.requested).toBe(true)
        expect(result.stdout).not.toContain('PostHog is set up')
    })

    test.each([
        [EXIT_SUCCESS, EXIT_SUCCESS],
        [EXIT_USAGE, EXIT_USAGE],
        [EXIT_CANCELLED, EXIT_CANCELLED],
        [7, EXIT_FAILURE],
    ])("the Wizard's exit code %i leaves hog with %i", async (wizardCode, hogCode) => {
        const result = await wizard(['wizard'], { exitCode: wizardCode })

        expect(result.exitCode).toBe(hogCode)
    })

    test.each(['setup', 'wizard', 'install', 'init'])(
        'hog %s starts the Wizard for a person and the steps for an agent or a script',
        async (name) => {
            const person = await wizard([name])
            const agent = await wizard([name], { env: AGENT })
            const script = await wizard([name], { stdoutIsTTY: false })

            expect(person.calls.map((call) => call.args)).toEqual([[]])
            for (const result of [agent, script]) {
                expect(result.calls).toEqual([])
                expect(result.json()).toMatchObject({ step: 'purpose', status: 'in_progress' })
            }
        }
    )

    test.each<[string, string[], Record<string, string>, string]>([
        [
            'a person: hog setup status',
            ['setup', 'status'],
            {},
            '`hog setup status` shows the step a coding agent is on.',
        ],
        ['a person: --reason', ['setup', '--reason', 'Track signups'], {}, '`--reason` is for coding agents.'],
        [
            'a person: two products',
            ['setup', 'error-tracking', 'logs'],
            {},
            'The Wizard sets up one product at a time.',
        ],
        [
            'a person: a product the Wizard has no command for',
            ['wizard', 'logs'],
            {},
            "The Wizard can't set up Logs yet.",
        ],
        ['a person: a command the Wizard does not have', ['wizard', 'nope'], {}, 'The Wizard has no `nope` command.'],
        ['an agent: an unknown option', ['setup', '--install-dir', 'app'], AGENT, "Unknown option '--install-dir'"],
        ['an agent: a Wizard command', ['wizard', 'audit'], AGENT, 'There is no `hog setup audit`.'],
    ])('%s is a usage error that starts no Wizard', async (_case, argv, env, message) => {
        const result = await wizard(argv, { env })

        expect(result.stderr).toContain(message)
        expect(result.exitCode).toBe(EXIT_USAGE)
        expect(result.calls).toEqual([])
    })

    test.each([
        ['HOG_SKIP_SSL_VERIFICATION', 'TLS verification is off'],
        ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_TLS_REJECT_UNAUTHORIZED turns TLS verification off'],
    ])('with %s, the Wizard hog downloaded before runs, and nothing is downloaded', async (name, reason) => {
        const first = await wizard(['wizard'])
        const tlsOff = { env: { [name]: name === 'HOG_SKIP_SSL_VERIFICATION' ? '1' : '0' } }

        const cached = await wizard(['wizard'], { ...tlsOff, files: first.files })
        const fresh = await wizard(['wizard'], tlsOff)

        expect(cached.calls.map((call) => call.path)).toEqual([BUNDLE])
        expect(releaseRequests(cached)).toEqual([])
        expect(fresh.stderr).toContain(`hog doesn't download the Wizard because ${reason}`)
        expect(releaseRequests(fresh)).toEqual([])
    })

    test('a terminal too small for the Wizard downloads nothing', async () => {
        const result = await wizard(['setup'], { columns: 120, rows: 20 })

        expect(result.stderr).toStartWith(
            'Error: The Wizard needs a bigger terminal.\nMake the window bigger, at least 80×28 for the best experience, and run the command again.\n'
        )
        expect(releaseRequests(result)).toEqual([])
    })

    test.each<[string, Release, string]>([
        [
            'an archive that differs from the manifest',
            { ...release('3.4.1'), manifest: { ...release('3.4.1').manifest, sha256: 'a'.repeat(64) } },
            "The Wizard 3.4.1 that hog downloaded doesn't match its release.",
        ],
        [
            'an archive with a file outside its folder',
            release('3.4.1', { '../escape.js': '// x' }),
            "The Wizard's archive has a file outside its folder: ../escape.js.",
        ],
        [
            'a Wizard that needs a newer hog',
            { ...release('3.4.1'), manifest: { ...release('3.4.1').manifest, layout: 2 } },
            'Wizard 3.4.1 needs a newer hog.',
        ],
    ])('%s is never run', async (_case, latest, message) => {
        const result = await wizard(['wizard'], { latest })

        expect(result.stderr).toStartWith(`Error: ${message}\n`)
        expect(result.calls).toEqual([])
        expect(Object.keys(result.files).filter((path) => !path.startsWith('/home/test/.posthog/hog-'))).toEqual([])
    })

    test('a downloaded Wizard runs again without a download, offline, and when a new archive is out of reach', async () => {
        const first = await wizard(['wizard'])
        const unreachable = { ...release('3.5.0'), manifest: { ...release('3.5.0').manifest, archive: 'gone.zip' } }

        const again = await wizard(['wizard'], { files: first.files })
        const offline = await wizard(['wizard'], { files: first.files, latest: null })
        const newer = await wizard(['wizard'], { files: first.files, latest: unreachable })

        expect(releaseRequests(again)).toEqual([MANIFEST_URL])
        for (const result of [offline, newer]) {
            expect(result.exitCode).toBe(EXIT_SUCCESS)
            expect(result.calls.map((call) => call.path)).toEqual([BUNDLE])
        }
    })

    test('a release mirror without HTTPS is refused before any download', async () => {
        const result = await wizard(['wizard'], {
            env: { HOG_WIZARD_RELEASES_URL: 'http://mirror.example.com/wizard' },
        })

        expect(result.stderr).toContain('hog downloads the Wizard only over HTTPS')
        expect(result.requests.map((request) => new URL(request.url).host)).not.toContain('mirror.example.com')
        expect(result.calls).toEqual([])
    })

    test('offline with no Wizard downloaded before', async () => {
        const result = await wizard(['wizard'], { latest: null })

        expect(result.stderr).toStartWith(`Error: hog couldn't download the Wizard from ${MANIFEST_URL}.\n`)
        expect(result.calls).toEqual([])
    })

    test('a new Wizard keeps the one before it and removes older ones', async () => {
        const result = await wizard(['wizard'], { files: { ...installed('3.3.0'), ...installed('3.4.0') } })

        const versions = new Set(
            Object.keys(result.files).flatMap(
                (path) => /^\/home\/test\/\.posthog\/wizard\/([^/]+)\//.exec(path)?.[1] ?? []
            )
        )
        expect([...versions].sort()).toEqual(['3.4.0', '3.4.1'])
    })
})
