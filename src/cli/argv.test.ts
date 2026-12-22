import { describe, expect, test } from 'bun:test'

import { endOptionsAtOperands, expandShortcut, preParse, resolveRoute } from './argv'

describe('argv', () => {
    test.each([
        ['a shortcut', ['whoami', '--debug'], ['auth', 'status', '--debug']],
        ['a shortcut after global options', ['--debug', 'whoami'], ['--debug', 'auth', 'status']],
        ['an option value that matches a shortcut', ['--host', 'whoami', 'query'], ['--host', 'whoami', 'query']],
        ['an argument that matches a shortcut', ['skills', 'read', 'init'], ['skills', 'read', 'init']],
        ['a name only Object.prototype has', ['constructor'], ['constructor']],
    ])('expandShortcut: %s', (_name, given, expected) => {
        expect(expandShortcut(given)).toEqual(expected)
    })

    test.each([
        ['a command', ['endpoints', 'list'], ['endpoints', 'list']],
        ['an alias, by its full name', ['et', 'upload'], ['error-tracking', 'upload']],
        ['an option value that matches a command', ['--host', 'query', 'endpoints', 'list'], ['endpoints', 'list']],
        ['arguments, which never reach the feedback hint', ['endpoints', 'get', 'secret'], ['endpoints', 'get']],
        ['an unknown command in a group', ['endpoints', 'secret', 'list'], ['endpoints']],
    ])('resolveRoute: %s', (_name, given, expected) => {
        expect(resolveRoute(preParse(given).tokens).names).toEqual(expected)
    })

    test.each([
        ['options after an operand go to the Wizard', ['setup', 'audit', '--help'], ['setup', '--', 'audit', '--help']],
        ['options before it stay with hog', ['--debug', 'setup', 'audit'], ['--debug', 'setup', '--', 'audit']],
        [
            "the value of the command's own option is no operand",
            ['setup', '--products', 'error-tracking', '--debug'],
            ['setup', '--products', 'error-tracking', '--debug'],
        ],
        ['a caller that wrote -- keeps it once', ['setup', '--', '--help'], ['setup', '--', '--help']],
        ['other commands stay as typed', ['query', 'run', 'x', '--debug'], ['query', 'run', 'x', '--debug']],
    ])('endOptionsAtOperands: %s', (_name, given, expected) => {
        expect(endOptionsAtOperands(given)).toEqual(expected)
    })
})
