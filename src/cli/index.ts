import { CommanderError } from 'commander'
import { win32 } from 'node:path'
import { z } from 'zod'

import { COMMANDS } from '@/commands'
import { SHORTCUTS } from '@/commands/shortcuts'
import { personAtTerminal, resolveMode, type Mode } from '@/core/agent'
import { complete, COMPLETE_ARG, formatCompletions } from '@/core/completion'
import { findConfig } from '@/core/config'
import { EXIT_FAILURE, EXIT_SUCCESS, HogError } from '@/core/errors'
import { envFlag, GLOBAL_OPTIONS, optOutFlag, tlsVerificationOff } from '@/core/globals'
import { parseJsonOrUndefined } from '@/core/json'
import { Output } from '@/core/output'
import { keptPath, type Runtime } from '@/core/runtime'
import { Telemetry } from '@/core/telemetry'
import { checkWorker } from '@/error-tracking/worker'
import { UpdateCheck, updateChecksOff } from '@/updates/check'
import { Notices } from '@/updates/notices'
import { shippedBinaries, targetFor } from '@/updates/targets'
import { VERSION } from '@/version'

import { endOptionsAtOperands, expandShortcut, hasOption, preParse, resolveRoute, type Token } from './argv'
import { feedbackCommand, toHogError, UNFINISHED_CODES } from './errors'
import type { Invocation, RunState } from './execute'
import { overview } from './help'
import { createProgram } from './program'
import { captureFailure, captureRun } from './usage-events'

const CliOptOuts = z.object({
    cli: z.object({ telemetry: z.unknown().optional(), updateCheck: z.unknown().optional() }),
})

// Read without the full schema, so an opt-out still counts in a file another check rejects. A file
// that isn't JSON stops the command later, with telemetry on.
async function configOptOuts(runtime: Runtime): Promise<{ telemetry: boolean; updateCheck: boolean }> {
    const none = { telemetry: false, updateCheck: false }
    const path = await findConfig(runtime)
    if (path === undefined) {
        return none
    }
    try {
        const cli = parseJsonOrUndefined(await runtime.readFile(path), CliOptOuts)?.cli
        return { telemetry: cli?.telemetry === false, updateCheck: cli?.updateCheck === false }
    } catch {
        return none
    }
}

function tlsOff(tokens: Token[], runtime: Runtime): boolean {
    const skipSslVerification =
        tokens.some((token) => token.kind === 'option' && token.name === 'skip-ssl-verification') ||
        safeEnvFlag(runtime.env, GLOBAL_OPTIONS.skipSslVerification.env)
    return tlsVerificationOff(runtime.env, { skipSslVerification }) !== undefined
}

// Windows can't replace a running exe, so `hog upgrade` renamed the ones it replaced. They aren't
// running any more.
async function removeReplacedBinary(runtime: Runtime): Promise<void> {
    const target = runtime.platform === 'win32' && !runtime.isDevelopment && targetFor('win32', runtime.arch, false)
    for (const name of target ? shippedBinaries(target) : []) {
        const replaced = keptPath(win32.join(win32.dirname(runtime.execPath), name), '', 'win32')
        await runtime.removeFile(replaced).catch(() => {})
    }
}

function safeEnvFlag(env: Runtime['env'], names: readonly string[]): boolean {
    try {
        return envFlag(env, names) === true
    } catch {
        return false
    }
}

function printCompletions(runtime: Runtime, given: readonly string[]): void {
    // The word under the cursor stays as typed, so `whoami<Tab>` isn't expanded to `auth status`.
    const words = [...expandShortcut(given.slice(1, -1)), ...given.slice(-1)]
    runtime.writeStdout(formatCompletions(complete(COMMANDS, SHORTCUTS, words)))
}

async function printVersion(runtime: Runtime, mode: Mode): Promise<number> {
    // The installers and the release workflow set this, to check what ships next to hog before they keep it.
    if (runtime.env.HOG_CHECK_INSTALL) {
        const failure = await checkWorker(runtime).catch((error: unknown) => error)
        if (failure) {
            runtime.writeStderr(`${failure instanceof HogError ? `${failure.message} ${failure.hint}` : failure}\n`)
            return EXIT_FAILURE
        }
    }
    // Scripts read the version alone. The strip is only for a person at a terminal.
    const strip = (await Output.forBrand(runtime, mode, 'strip')).strip()
    runtime.writeStdout(strip ? `${strip} hog ${VERSION}\n` : `${VERSION}\n`)
    return EXIT_SUCCESS
}

interface Outcome {
    // What the process exits with, after --no-fail.
    exitCode: number
    failure?: HogError
}

// Runs the command `args` names and prints a failure. Undefined when commander only printed help.
async function runCommand(args: readonly string[], invocation: Invocation): Promise<Outcome | undefined> {
    const { runtime, mode, telemetry, state } = invocation
    const { noFail, tokens } = preParse(args)
    try {
        await createProgram(invocation).parseAsync(args, { from: 'user' })
        // --no-fail also covers a result that reports a problem, like a failed push or a stale SDK.
        return { exitCode: state.noFail && UNFINISHED_CODES.has(state.exitCode) ? EXIT_SUCCESS : state.exitCode }
    } catch (caught) {
        if (caught instanceof CommanderError && caught.exitCode === EXIT_SUCCESS) {
            return undefined
        }
        const failure = toHogError(caught)
        new Output(runtime, mode).error(failure, feedbackCommand(resolveRoute(tokens), failure))
        if (UNFINISHED_CODES.has(failure.exitCode)) {
            captureFailure(telemetry, state.command, failure, caught)
        }
        const ignore = state.noFail ?? (noFail || safeEnvFlag(runtime.env, GLOBAL_OPTIONS.noFail.env))
        return { exitCode: ignore && UNFINISHED_CODES.has(failure.exitCode) ? EXIT_SUCCESS : failure.exitCode, failure }
    }
}

export async function run(given: readonly string[], baseRuntime: Runtime): Promise<number> {
    if (given[0] === COMPLETE_ARG) {
        printCompletions(baseRuntime, given)
        return EXIT_SUCCESS
    }
    const notices = new Notices(baseRuntime)
    const runtime: Runtime = { ...baseRuntime, fetch: notices.watch(baseRuntime.fetch) }
    const terminal = { isTTY: runtime.stdoutIsTTY, hasColors: runtime.stdoutHasColors, columns: runtime.stdoutColumns }
    const envFormat = GLOBAL_OPTIONS.output.choices.find((choice) => choice === runtime.env.HOG_OUTPUT)
    // A telemetry opt-out counts wherever it is, also among a person's Wizard options.
    const { format, noTelemetry } = preParse(given)
    const mode = resolveMode(runtime.env, terminal, format ?? envFormat)
    // Ends hog's options before a person's Wizard options, so flags such as --debug after the Wizard
    // command reach only the Wizard.
    const argv = personAtTerminal(mode, runtime) ? endOptionsAtOperands(expandShortcut(given)) : given
    const { debug, tokens } = preParse(argv)
    const state: RunState = { exitCode: EXIT_SUCCESS }
    const optOuts = await configOptOuts(runtime)
    const telemetry = new Telemetry(
        runtime,
        mode,
        !(
            noTelemetry ||
            optOutFlag(runtime.env, GLOBAL_OPTIONS.noTelemetry.env) ||
            (runtime.telemetryToken !== undefined && optOuts.telemetry)
        )
    )
    const invocation: Invocation = { runtime, mode, telemetry, state }
    if (argv.length === 0) {
        if (mode.format === 'json') {
            createProgram(invocation).outputHelp()
        } else {
            runtime.writeStdout(overview(await Output.forBrand(runtime, mode, 'logo')))
        }
        return EXIT_SUCCESS
    }
    const started = runtime.now()
    const commandIndex = tokens.find((token) => token.kind === 'positional')?.index
    // Not commander's --version, which would also catch `hog upgrade --version <version>`.
    if (commandIndex === undefined && hasOption(tokens, ['version', 'V'])) {
        return printVersion(runtime, mode)
    }
    const isHelp = commandIndex !== undefined && argv[commandIndex] === 'help'
    const args = expandShortcut(
        isHelp ? [...argv.slice(0, commandIndex), ...argv.slice(commandIndex + 1), '--help'] : argv
    )
    // Help and --version answer at once, so they don't wait for a request to finish.
    const answersAtOnce = isHelp || hasOption(tokens, ['help', 'h', 'version', 'V'])
    const updates = answersAtOnce
        ? undefined
        : new UpdateCheck(
              runtime,
              optOuts.updateCheck || updateChecksOff(runtime, undefined) || tlsOff(tokens, runtime)
          )
    await removeReplacedBinary(runtime)

    const outcome = await runCommand(args, invocation)
    if (!outcome) {
        return EXIT_SUCCESS
    }
    const { exitCode, failure } = outcome

    state.status?.finish(failure?.exitCode ?? state.exitCode)

    // A `hog_outdated` failure already says to update, and a JSON failure is one object on stderr.
    if (failure?.code !== 'hog_outdated' && !(failure && mode.format === 'json')) {
        await updates?.finish({ mode, command: state.command, notices })
        await notices.show({ mode, telemetry })
    }

    captureRun(telemetry, state, { exitCode, failure, durationMs: runtime.now() - started })
    // A run that failed before its command started has no state.debug, but --debug still applies.
    await telemetry.flush(state.debug ?? (debug || safeEnvFlag(runtime.env, GLOBAL_OPTIONS.debug.env)))
    return exitCode
}
