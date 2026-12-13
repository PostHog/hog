// The command's state for terminals that show it, with the Program Status Protocol (OSC 7501):
// https://www.superlogical.com/rex/docs/build/program-status

import { EXIT_CANCELLED, EXIT_NEEDS_PERSON, EXIT_PENDING, EXIT_SUCCESS } from './errors'
import type { Choice, Prompts, Spinner, Validate } from './prompts'
import type { Runtime } from './runtime'

export type StatusReport =
    | { state: 'clear' }
    | {
          state: 'working' | 'blocked' | 'done' | 'error'
          kind?: 'question' | 'permission' | 'auth'
          app: string
          title: string
          msg?: string
      }

const TITLE_MAX_BYTES = 192
const MSG_MAX_BYTES = 2048

export function formatStatus(report: StatusReport): string {
    const pairs = [`state=${report.state}`]
    if (report.state !== 'clear') {
        if (report.kind && report.state === 'blocked') {
            pairs.push(`kind=${report.kind}`)
        }
        pairs.push(`app=${report.app}`, `title=${encode(report.title, TITLE_MAX_BYTES)}`)
        if (report.msg) {
            pairs.push(`msg=${encode(report.msg, MSG_MAX_BYTES)}`)
        }
    }
    return `\x1b]7501;${pairs.join(':')}\x1b\\`
}

// One line of base64 UTF-8 without control characters, which make a terminal drop the report.
function encode(text: string, maxBytes: number): string {
    // oxlint-disable-next-line no-control-regex -- matching control characters is the point
    const line = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim()
    let kept = ''
    let bytes = 0
    for (const char of line) {
        bytes += Buffer.byteLength(char)
        if (bytes > maxBytes) {
            break
        }
        kept += char
    }
    return Buffer.from(kept).toString('base64')
}

type Live = Exclude<StatusReport, { state: 'clear' }>

export class TerminalStatus {
    private reported = false
    private declined = false
    private handedOff = false

    constructor(
        private readonly runtime: Pick<Runtime, 'reportStatus'>,
        private readonly title: string
    ) {}

    working(msg?: string): void {
        this.report({ state: 'working', msg })
    }

    blocked(kind: 'question' | 'permission' | 'auth', msg: string): void {
        this.report({ state: 'blocked', kind, msg })
    }

    // Only work that happened ends done. A declined confirm, a cancel, and work that waits on a person
    // or is still running leave no record, because the next command picks them up.
    finish(exitCode: number): void {
        if (!this.reported || this.handedOff) {
            return
        }
        const unfinished = [EXIT_CANCELLED, EXIT_NEEDS_PERSON, EXIT_PENDING].includes(exitCode)
        this.runtime.reportStatus(
            unfinished || (exitCode === EXIT_SUCCESS && this.declined)
                ? { state: 'clear' }
                : this.live({ state: exitCode === EXIT_SUCCESS ? 'done' : 'error' })
        )
    }

    // Runs a program that reports its own state, such as the Wizard, so its last report is the one the
    // terminal keeps. hog reports again only if the program fails to start.
    async handOff<Result>(start: () => Promise<Result>): Promise<Result> {
        this.report({ state: 'working' })
        this.handedOff = true
        try {
            return await start()
        } catch (error) {
            this.handedOff = false
            throw error
        }
    }

    watch(prompts: Prompts): Prompts {
        const ask = async <Answer>(
            kind: 'question' | 'permission',
            message: string,
            answer: () => Promise<Answer>
        ): Promise<Answer> => {
            this.blocked(kind, message)
            try {
                return await answer()
            } finally {
                this.working()
            }
        }
        return {
            select: <Value extends string>(
                message: string,
                choices: readonly Choice<Value>[],
                options?: { help?: string }
            ) => ask('question', message, () => prompts.select(message, choices, options)),
            multiselect: <Value extends string>(
                message: string,
                choices: readonly Choice<Value>[],
                options?: { help?: string }
            ) => ask('question', message, () => prompts.multiselect(message, choices, options)),
            text: (message: string, options?: { initialValue?: string; validate?: Validate; help?: string }) =>
                ask('question', message, () => prompts.text(message, options)),
            password: (message: string, options?: { validate?: Validate }) =>
                ask('question', message, () => prompts.password(message, options)),
            confirm: async (message: string, options?: { initialValue?: boolean }) => {
                const yes = await ask('permission', message, () => prompts.confirm(message, options))
                this.declined ||= !yes
                return yes
            },
            note: (message, title) => prompts.note(message, title),
            spinner: async (message, style): Promise<Spinner> => {
                this.working(message)
                const spin = await prompts.spinner(message, style)
                return {
                    stop: (text) => {
                        spin.stop(text)
                        this.working()
                    },
                    error: (text) => {
                        spin.error(text)
                        this.working()
                    },
                }
            },
        }
    }

    private report(report: Omit<Live, 'app' | 'title'>): void {
        if (this.handedOff) {
            return
        }
        this.reported = true
        this.runtime.reportStatus(this.live(report))
    }

    private live(report: Omit<Live, 'app' | 'title'>): Live {
        return { app: 'hog', title: this.title, ...report }
    }
}
