import { describe, expect, test } from 'bun:test'

import { EXIT_USAGE } from '@/core/errors'
import { runHog } from '@/testing'

const SEE_USAGE = 'Run the command with --help to see its usage.'
const SEE_COMMANDS = 'Run `hog --help` to see the available commands.'

describe('usage errors', () => {
    test.each([
        ['an unknown option', ['endpoints', 'list', '--nope'], "Unknown option '--nope'", SEE_USAGE],
        [
            'an option without its value',
            ['endpoints', 'list', '--limit'],
            "Option '--limit <count>' argument missing",
            'Pass a value after the option, as in `--limit <count>`.',
        ],
        [
            'a short option without its value',
            ['endpoints', 'list', '-o'],
            "Option '-o, --output <format>' argument missing",
            'Pass a value after the option, as in `--output <format>`.',
        ],
        [
            'a command that sits in a group',
            ['login'],
            "Unknown command 'login'. Did you mean `hog auth login`?",
            SEE_COMMANDS,
        ],
    ])('%s names the next step', async (_name, argv, message, hint) => {
        const result = await runHog(argv)

        expect(result.exitCode).toBe(EXIT_USAGE)
        expect(result.error()).toMatchObject({ message, hint })
    })
})
