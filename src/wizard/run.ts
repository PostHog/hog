import { join } from 'node:path'

import type { Context } from '@/core/context'
import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_SUCCESS, EXIT_USAGE, HogError } from '@/core/errors'

import { installWizard } from './install'
import type { WizardManifest } from './manifest'

// The smallest terminal the Wizard's screens fit in.
export const MIN_COLUMNS = 80
export const MIN_ROWS = 28

// The command a person types to start the Wizard through hog. It reaches the Wizard's hints and
// analytics, so it never names a path on this machine.
export const WIZARD_COMMAND = 'hog wizard'

export const AGENT_HINT = 'Or ask your coding agent to run `hog setup`.'

export interface WizardRun {
    wizardVersion: string
    exitCode: number
}

interface RunOptions {
    launcher: { name: string; command: string; runId: string }
    noTelemetry: boolean
}

interface WizardBundle {
    run: (args: readonly string[], options: RunOptions) => Promise<number>
}

function isWizardBundle(value: unknown): value is WizardBundle {
    return typeof value === 'object' && value !== null && typeof (value as { run?: unknown }).run === 'function'
}

// hog exits with its own codes only, so a script that branches on them never sees one of the Wizard's.
export function hogExitCode(wizardCode: number): number {
    switch (wizardCode) {
        case EXIT_SUCCESS:
        case EXIT_USAGE:
        case EXIT_CANCELLED:
            return wizardCode
        default:
            return EXIT_FAILURE
    }
}

function checkTerminalSize(ctx: Context): void {
    const { stdoutColumns: columns, stdoutRows: rows } = ctx.runtime
    if ((columns !== undefined && columns < MIN_COLUMNS) || (rows !== undefined && rows < MIN_ROWS)) {
        throw new HogError(
            'terminal_too_small',
            `The Wizard needs a terminal at least ${MIN_COLUMNS} columns wide and ${MIN_ROWS} rows tall.`,
            `Make the window bigger and run the command again. ${AGENT_HINT}`
        )
    }
}

async function loadBundle(ctx: Context, folder: string, manifest: WizardManifest): Promise<WizardBundle> {
    let bundle: unknown
    try {
        bundle = await ctx.runtime.importModule(join(folder, manifest.entry))
    } catch (error) {
        if (ctx.globals.debug) {
            ctx.runtime.writeStderr(
                `[debug] wizard: ${error instanceof Error ? (error.stack ?? error.message) : error}\n`
            )
        }
        bundle = undefined
    }
    if (!isWizardBundle(bundle)) {
        throw new HogError(
            'wizard_failed_to_start',
            `The Wizard ${manifest.version} didn't start.`,
            `Run the command again with --debug, and send what it prints with \`hog feedback\`. ${AGENT_HINT}`
        )
    }
    return bundle
}

// Runs the Wizard in this process with a person at the terminal. `check` sees the manifest before the
// Wizard starts, so a caller can refuse a command this Wizard doesn't have.
export async function runWizard(
    ctx: Context,
    args: readonly string[],
    check: (manifest: WizardManifest) => void = () => {}
): Promise<WizardRun> {
    checkTerminalSize(ctx)
    const { folder, manifest } = await installWizard(ctx.runtime, ctx.prompts)
    check(manifest)
    const bundle = await loadBundle(ctx, folder, manifest)

    // The Wizard's Ink screens and analytics can keep the process alive after it returns.
    ctx.runtime.endProcessWhenDone()
    const code = await ctx.status.handOff(() =>
        bundle.run(args, {
            launcher: { name: 'hog', command: WIZARD_COMMAND, runId: ctx.telemetry.invocationId },
            noTelemetry: ctx.globals.noTelemetry === true,
        })
    )
    return { wizardVersion: manifest.version, exitCode: hogExitCode(code) }
}
