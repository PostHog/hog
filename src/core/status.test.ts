import { describe, expect, test } from 'bun:test'

import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_NEEDS_PERSON, EXIT_PENDING, EXIT_SUCCESS } from '@/core/errors'
import { fakeRuntime } from '@/testing'

import { formatStatus, type StatusReport, TerminalStatus } from './status'

const base64 = (text: string): string => Buffer.from(text).toString('base64')
const decode = (sequence: string, key: string): string =>
    Buffer.from(new RegExp(`${key}=([^:\\x1b]*)`).exec(sequence)?.[1] ?? '', 'base64').toString()

describe('formatStatus', () => {
    test('writes OSC 7501 with the text in base64', () => {
        expect(
            formatStatus({ state: 'blocked', kind: 'question', app: 'hog', title: 'hog setup', msg: 'Which region?' })
        ).toBe(
            `\x1b]7501;state=blocked:kind=question:app=hog:title=${base64('hog setup')}:msg=${base64('Which region?')}\x1b\\`
        )
        expect(formatStatus({ state: 'clear' })).toBe('\x1b]7501;state=clear\x1b\\')
    })

    test('keeps the text on one line, without control characters, within the limit', () => {
        const sequence = formatStatus({ state: 'working', app: 'hog', title: 'é'.repeat(200), msg: 'one\ntwo\x1b[2m' })

        expect(decode(sequence, 'msg')).toBe('one two [2m')
        expect(Buffer.byteLength(decode(sequence, 'title'))).toBe(192)
    })
})

describe('TerminalStatus', () => {
    const start = (): { status: TerminalStatus; reports: StatusReport[] } => {
        const runtime = fakeRuntime()
        return { status: new TerminalStatus(runtime, 'hog test'), reports: runtime.statuses }
    }

    test('a command that reported nothing reports nothing at the end', () => {
        const { status, reports } = start()

        status.finish(EXIT_SUCCESS)

        expect(reports).toEqual([])
    })

    test.each([
        ['succeeds', EXIT_SUCCESS, 'done' as const],
        ['fails', EXIT_FAILURE, 'error' as const],
        ['is cancelled', EXIT_CANCELLED, 'clear' as const],
        ['waits on a person', EXIT_NEEDS_PERSON, 'clear' as const],
        ['is still running', EXIT_PENDING, 'clear' as const],
    ])('a command that %s ends %s', (_name, exitCode, state) => {
        const { status, reports } = start()

        status.working('Running the query')
        status.finish(exitCode)

        expect(reports.at(-1)?.state).toBe(state)
    })

    test('a command whose confirm was declined leaves no record', async () => {
        const runtime = fakeRuntime({ answers: ['no'] })
        const status = new TerminalStatus(runtime, 'hog test')

        await status.watch(runtime.prompts).confirm('Push daily?')
        status.finish(EXIT_SUCCESS)

        expect(runtime.statuses.at(-1)).toEqual({ state: 'clear' })
    })

    test('after a hand-off, the program hog runs reports in its place', async () => {
        const { status, reports } = start()

        await status.handOff(async () => 0)
        status.blocked('question', 'Ignored')
        status.finish(EXIT_SUCCESS)

        expect(reports).toEqual([{ state: 'working', app: 'hog', title: 'hog test' }])
    })

    test('a program that fails to start gives the status back to hog', async () => {
        const { status, reports } = start()

        const started = status.handOff(() => Promise.reject(new Error('npx not found')))
        await expect(started).rejects.toThrow('npx not found')
        status.finish(EXIT_FAILURE)

        expect(reports.at(-1)).toEqual({ state: 'error', app: 'hog', title: 'hog test' })
    })
})
