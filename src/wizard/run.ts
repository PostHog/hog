import { join } from 'node:path'

import { CODING_AGENT_EXAMPLES } from '@/core/agent'
import type { Context } from '@/core/context'
import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_SUCCESS, EXIT_USAGE, HogError } from '@/core/errors'
import { tlsVerificationOff } from '@/core/globals'
import { escapeControls } from '@/core/output'
import { productLabel, type ProductId } from '@/setup/products'

import { installWizard } from './install'
import { hasWizardCommand, type WizardManifest } from './manifest'

// The smallest terminal the Wizard's screens fit in.
const MIN_COLUMNS = 80
const MIN_ROWS = 28

// The command a person types to start the Wizard through hog. It reaches the Wizard's hints and
// analytics, so it never names a path on this machine.
const WIZARD_COMMAND = 'hog wizard'

export const AGENT_HINT = `Or ask a coding agent, such as ${CODING_AGENT_EXAMPLES}, to run \`hog setup\` in this folder.`

export interface WizardSetup {
    wizardVersion: string
    // The Wizard command the run started, or undefined for the Wizard's own pick.
    wizardCommand: string | undefined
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
function hogExitCode(wizardCode: number): number {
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

// The Wizard's default run sets up product analytics, so that product has no command of its own.
function commandLine(product: ProductId | undefined, words: readonly string[]): string[] {
    return product === undefined || product === 'product-analytics' ? [...words] : [product, ...words]
}

// The Wizard command in a command line, or undefined when it starts with an option, such as
// `--install-dir app`, and the Wizard picks what to set up.
function commandWord(args: readonly string[]): string | undefined {
    const [first] = args
    return first === undefined || first.startsWith('-') ? undefined : first
}

function checkCommand(manifest: WizardManifest, product: ProductId | undefined, command: string | undefined): void {
    if (command === undefined || hasWizardCommand(manifest, command)) {
        return
    }
    throw product === undefined
        ? new HogError(
              'unknown_wizard_command',
              `The Wizard has no \`${escapeControls(command)}\` command.`,
              `Run \`hog setup\` to pick what to set up. ${AGENT_HINT}`,
              EXIT_USAGE
          )
        : new HogError(
              'wizard_has_no_product',
              `The Wizard can't set up ${productLabel(product)} yet.`,
              `Ask a coding agent, such as ${CODING_AGENT_EXAMPLES}, to run \`hog setup --products ${product}\` in this folder.`,
              EXIT_USAGE
          )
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

// Runs the Wizard in this process for a person at the terminal: `product`'s command, or the Wizard command
// in `words`, with the options after it.
export async function runWizard(
    ctx: Context,
    product: ProductId | undefined,
    words: readonly string[]
): Promise<WizardSetup> {
    checkTerminalSize(ctx)
    const { folder, manifest } = await installWizard(ctx.runtime, ctx.prompts, {
        tlsOff: tlsVerificationOff(ctx.runtime.env, ctx.globals),
    })
    const args = commandLine(product, words)
    const command = commandWord(args)
    checkCommand(manifest, product, command)
    const bundle = await loadBundle(ctx, folder, manifest)

    // The Wizard's Ink screens and analytics can keep the process alive after it returns.
    ctx.runtime.endProcessWhenDone()
    const code = await ctx.status.handOff(() =>
        bundle.run(args, {
            launcher: { name: 'hog', command: WIZARD_COMMAND, runId: ctx.telemetry.invocationId },
            noTelemetry: !ctx.telemetry.isEnabled,
        })
    )
    return { wizardVersion: manifest.version, wizardCommand: command, exitCode: hogExitCode(code) }
}
