import type { Command as Commander } from 'commander'

import { COMMANDS } from '@/commands'
import type { Mode } from '@/core/agent'
import { inCIWithoutAPerson } from '@/core/approval'
import { longFlag, parseOption, type Command, type OptionSpec, type OptionValues } from '@/core/command'
import { loadConfig } from '@/core/config'
import { configCredentialOptions, Context } from '@/core/context'
import { EXIT_SUCCESS, EXIT_USAGE, HogError } from '@/core/errors'
import { DRY_RUN_ENV, envFlag, GLOBAL_OPTIONS, networkRuntime, resolveGlobals } from '@/core/globals'
import { Output } from '@/core/output'
import type { Runtime } from '@/core/runtime'
import { TerminalStatus } from '@/core/status'
import type { Telemetry } from '@/core/telemetry'
import { kebabCase } from '@/core/text'
import { resolveCredentials } from '@/posthog/credentials'

import { withScopeHint } from './scope-hint'

export interface RunState {
    exitCode: number
    status?: TerminalStatus
    noFail?: boolean
    debug?: boolean
    options?: string[]
    command?: string
}

// commander reads `--no-fail` as turning off an option named `fail`, so `noFail` is set from it.
function negatedFlags(flags: Record<string, unknown>): Record<string, unknown> {
    const resolved = { ...flags }
    for (const name of Object.keys(GLOBAL_OPTIONS)) {
        const positive = /^no([A-Z].*)$/.exec(name)?.[1]
        if (positive) {
            const key = positive.charAt(0).toLowerCase() + positive.slice(1)
            resolved[name] = flags[key] === false ? true : undefined
        }
    }
    return resolved
}

// The flags the caller typed, by name. Values never leave, and neither does anything commander
// didn't parse as an option, such as a query that starts with dashes.
function usedOptions(command: Commander): string[] {
    const negated: Record<string, string> = { fail: 'no-fail', telemetry: 'no-telemetry' }
    return Object.keys(command.optsWithGlobals())
        .filter((key) => command.getOptionValueSourceWithGlobals(key) === 'cli')
        .map((key) => negated[key] ?? kebabCase(key))
        .sort()
}

async function readArgument(runtime: Runtime, name: string, value: string | string[]): Promise<string | string[]> {
    if (Array.isArray(value)) {
        return readListArgument(runtime, name, value)
    }
    const text = value === '-' ? await runtime.readStdin() : value
    if (!text.trim()) {
        throw new HogError(
            `empty_${name}`,
            `The ${name} is empty.`,
            `Pass the ${name} as an argument, or pipe it in with -.`
        )
    }
    return text
}

// A list takes one item per line, as posthog-cli's --stdin did, so a build plugin can pass more paths than
// a Windows command line holds.
async function readListArgument(runtime: Runtime, name: string, values: string[]): Promise<string[]> {
    if (!values.includes('-')) {
        return values
    }
    const lines = (await runtime.readStdin())
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
    if (lines.length === 0) {
        throw new HogError(
            `empty_${name}`,
            `stdin has no ${name}.`,
            `Pipe one per line, or pass the ${name} as arguments.`
        )
    }
    return [...values.filter((value) => value !== '-'), ...lines]
}

export interface Invocation {
    runtime: Runtime
    mode: Mode
    telemetry: Telemetry
    // Filled in as the command runs, so a run that fails partway still reports what it got to.
    state: RunState
}

function commandOptions(
    node: Command,
    path: string,
    typed: Record<string, any>,
    env: Runtime['env']
): OptionValues<Record<string, OptionSpec>> {
    const options = { ...typed }
    // An empty value, often an unset shell variable, fails here instead of falling back to a
    // default, such as the login's project.
    for (const [name, spec] of Object.entries(node.options ?? {})) {
        options[name] = parseOption(spec, options[name], longFlag(name), 'invalid_input')
    }
    if (envFlag(env, DRY_RUN_ENV)) {
        if (Object.hasOwn(node.options ?? {}, 'dryRun')) {
            options.dryRun = true
        } else if (node.writes) {
            throw new HogError(
                'dry_run_unsupported',
                `\`hog ${path}\` has no dry run, and HOG_DRY_RUN is set.`,
                'Unset HOG_DRY_RUN to run it, or leave the command out of the dry run.',
                EXIT_USAGE
            )
        }
    }
    return options
}

async function commandArguments(
    node: Command,
    typed: readonly unknown[],
    runtime: Runtime
): Promise<Record<string, string>> {
    // Optional arguments stay undefined. The command's own types allow that, the tree's types don't.
    const args = {} as Record<string, string>
    for (const [index, [name, spec]] of Object.entries(node.args ?? {}).entries()) {
        const value = typed[index] as string | string[] | undefined
        args[name] = (spec.stdin && value !== undefined ? await readArgument(runtime, name, value) : value) as string
    }
    return args
}

// Runs one command: reads its settings and input, calls `run`, and prints the result. `path` is its
// full name, such as `query run`.
export async function execute(
    node: Command,
    path: string,
    parsed: Commander,
    { runtime, mode, telemetry, state }: Invocation
): Promise<void> {
    state.command = path
    telemetry.commandName = path.replaceAll(/[ -]/g, '_')
    state.options = usedOptions(parsed)
    const config = node.allowsInvalidConfig ? undefined : loadConfig(runtime)
    const globals = resolveGlobals(negatedFlags(parsed.optsWithGlobals()), runtime.env, (await config)?.config)
    state.noFail = globals.noFail === true
    state.debug = globals.debug === true
    if (globals.noTelemetry) {
        telemetry.disable()
    }
    let ctx: Context | undefined
    // posthog.json decides where a key may go, as it does for the command. A command that runs
    // on an invalid posthog.json, like `hog config check`, then sends telemetry without one.
    telemetry.credentials = async () =>
        ctx?.requestedCredentials ??
        resolveCredentials(
            { ...runtime, writeStderr: () => {} },
            { ...globals, envOnly: true, ...configCredentialOptions(await (config ?? loadConfig(runtime))) }
        )
    state.status = new TerminalStatus(runtime, `hog ${path}`)
    const commandRuntime = networkRuntime(runtime, globals)
    const options = commandOptions(node, path, parsed.opts(), runtime.env)
    const args = await commandArguments(node, parsed.processedArgs, runtime)

    ctx = new Context(commandRuntime, globals, mode, COMMANDS, config, telemetry, state.status)
    if (node.refusesCI && inCIWithoutAPerson(ctx)) {
        throw new HogError(
            'not_in_ci',
            `\`hog ${path}\` ${node.refusesCI.reason}, so it does not run in CI.`,
            node.refusesCI.hint
        )
    }
    let result: unknown
    try {
        result = await node.run({ args, options, ctx })
    } catch (error) {
        throw await withScopeHint(error, node.scopes, ctx)
    } finally {
        await ctx.close()
    }

    const render = mode.format === 'json' ? node.agent : node.human
    if (render && !globals.raw) {
        const out = node.logo?.(result as never)
            ? await Output.forBrand(runtime, mode, 'logo')
            : new Output(runtime, mode)
        render({ result, out, args, options })
    } else if (result !== undefined) {
        new Output(runtime, mode).json(globals.raw && node.raw ? node.raw(result) : result)
    }
    state.exitCode = node.exitCode?.(result) ?? EXIT_SUCCESS
    telemetry.describeRun({
        dry_run: Boolean(options.dryRun),
        ...node.telemetry?.({ result, args, options } as never),
    })
}
