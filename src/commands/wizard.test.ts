import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'

import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_SUCCESS, EXIT_USAGE } from '@/core/errors'
import { runHog, type FakeRuntimeOptions, type HogRun } from '@/testing'

const RELEASES = 'https://github.com/PostHog/wizard/releases'
const MANIFEST_URL = `${RELEASES}/latest/download/posthog-wizard.json`
const WIZARDS = '/home/test/.posthog/wizard'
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
    const archive = zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])))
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
        ['hog setup starts the Wizard for a person', ['setup'], {}, [], false],
        [
            'one product starts its Wizard command',
            ['setup', '--products', 'error-tracking'],
            {},
            ['error-tracking'],
            false,
        ],
        [
            'product analytics is the Wizard without a command',
            ['setup', '--products', 'product-analytics'],
            {},
            [],
            false,
        ],
        ['hog wizard starts the Wizard', ['wizard'], {}, [], false],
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
        ['DO_NOT_TRACK turns the Wizard analytics off', ['wizard'], { DO_NOT_TRACK: '1' }, [], true],
    ])('%s', async (_case, argv, env, args, noTelemetry) => {
        const result = await wizard(argv, { env })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.calls).toEqual([
            {
                path: `${WIZARDS}/3.4.1/wizard.js`,
                args,
                options: {
                    launcher: { name: 'hog', command: 'hog wizard', runId: expect.any(String) },
                    noTelemetry,
                },
            },
        ])
        expect(result.requests.map((request) => request.url)).toEqual([
            MANIFEST_URL,
            `${RELEASES}/download/v3.4.1/posthog-wizard.zip`,
        ])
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

    test.each<[string, string[], string]>([
        ['hog setup status', ['setup', 'status'], '`hog setup status` shows the step a coding agent is on.'],
        ['--reason', ['setup', '--reason', 'Track signups'], '`--reason` is for coding agents.'],
        ['two products', ['setup', '--products', 'error-tracking,logs'], 'The Wizard sets up one product at a time.'],
        [
            'a product the Wizard has no command for',
            ['setup', '--products', 'logs'],
            "The Wizard can't set up Logs yet.",
        ],
        ['a command the Wizard does not have', ['wizard', 'nope'], 'The Wizard has no `nope` command.'],
    ])('a person who passes %s gets no Wizard', async (_case, argv, message) => {
        const result = await wizard(argv)

        expect(result.stderr).toStartWith(`Error: ${message}\n`)
        expect(result.exitCode).toBe(EXIT_USAGE)
        expect(result.calls).toEqual([])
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

    test.each([
        ['an unknown option', ['setup', '--install-dir', 'app'], "Unknown option '--install-dir'."],
        ['a Wizard command', ['wizard', 'error-tracking'], 'There is no `hog setup error-tracking`.'],
    ])('an agent that passes %s gets a usage error, not the Wizard', async (_case, argv, message) => {
        const result = await wizard(argv, { env: AGENT })

        expect(result.error().message).toBe(message)
        expect(result.exitCode).toBe(EXIT_USAGE)
        expect(result.calls).toEqual([])
    })

    test('a terminal too small for the Wizard downloads nothing', async () => {
        const result = await wizard(['setup'], { columns: 120, rows: 20 })

        expect(result.stderr).toStartWith(
            'Error: The Wizard needs a terminal at least 80 columns wide and 28 rows tall.\nMake the window bigger and run the command again. Or ask your coding agent to run `hog setup`.\n'
        )
        expect(result.requests).toEqual([])
    })

    test('an agent that runs hog setup gets the steps, not the Wizard', async () => {
        const result = await wizard(['setup', 'status'], { env: AGENT })

        expect(result.calls).toEqual([])
        expect(result.json()).toMatchObject({ step: 'purpose' })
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
            'The archive has a file outside its folder: ../escape.js.',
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

    test('a downloaded Wizard runs again without a download, and runs offline', async () => {
        const first = await wizard(['wizard'])
        const again = await wizard(['wizard'], { files: first.files })
        const offline = await wizard(['wizard'], { files: first.files, latest: null })

        expect(again.requests.map((request) => request.url)).toEqual([MANIFEST_URL])
        expect(offline.exitCode).toBe(EXIT_SUCCESS)
        expect(offline.calls.map((call) => call.path)).toEqual([`${WIZARDS}/3.4.1/wizard.js`])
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
