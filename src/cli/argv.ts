import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'

import { COMMANDS } from '@/commands'
import { SHORTCUTS } from '@/commands/shortcuts'
import type { OutputFormat } from '@/core/agent'
import { findChild, type Command, type CommandTree, type Group, type OptionSpec } from '@/core/command'
import { GLOBAL_OPTIONS } from '@/core/globals'
import { kebabCase } from '@/core/text'

function parseArgsOptions(specs: Record<string, OptionSpec>): ParseArgsOptionsConfig {
    return Object.fromEntries(
        Object.entries(specs).map(([name, spec]) => [
            kebabCase(name),
            spec.short === undefined ? { type: spec.type } : { type: spec.type, short: spec.short },
        ])
    )
}

const PRE_PARSE_OPTIONS = parseArgsOptions(GLOBAL_OPTIONS)

export type Token = ReturnType<typeof parseArgs>['tokens'] extends (infer T)[] | undefined ? T : never

interface PreParsed {
    format: OutputFormat | undefined
    debug: boolean
    noFail: boolean
    noTelemetry: boolean
    tokens: Token[]
}

// Reads the global options before commander runs, so hog knows the output format for errors
// raised while parsing, and where the command name starts.
export function preParse(argv: readonly string[]): PreParsed {
    const { values, tokens } = parseArgs({
        args: [...argv],
        options: PRE_PARSE_OPTIONS,
        strict: false,
        allowPositionals: true,
        tokens: true,
    })
    const output = values.output
    const format = GLOBAL_OPTIONS.output.choices.find((choice) => choice === output)
    return {
        format,
        debug: values.debug === true,
        noFail: values['no-fail'] === true,
        noTelemetry: values['no-telemetry'] === true,
        tokens,
    }
}

export interface ResolvedRoute {
    // Names from the tree only, so arguments never reach the feedback hint.
    names: string[]
    node: Command | Group | undefined
}

export function expandShortcut(argv: readonly string[]): string[] {
    const index = preParse(argv).tokens.find((token) => token.kind === 'positional')?.index
    const shortcut = index === undefined ? undefined : SHORTCUTS.get(argv[index]!)
    if (index === undefined || !shortcut) {
        return [...argv]
    }
    return [...argv.slice(0, index), ...shortcut.use.split(' '), ...argv.slice(index + 1)]
}

// A command that passes unknown options hands a person's operands to another program, such as the
// Wizard. `--` before the first operand stops hog from reading that program's options as its own, such
// as `--help`. Options before that operand are still hog's.
export function endOptionsAtOperands(argv: readonly string[]): string[] {
    const route = resolveRoute(preParse(argv).tokens)
    if (route.node?.kind !== 'command' || !route.node.passesUnknownOptions) {
        return [...argv]
    }
    // The command's own options too, so the value of `--products error-tracking` isn't the first operand.
    const { tokens } = parseArgs({
        args: [...argv],
        options: { ...PRE_PARSE_OPTIONS, ...parseArgsOptions(route.node.options ?? {}) },
        strict: false,
        allowPositionals: true,
        tokens: true,
    })
    const operand = tokens.filter((token) => token.kind !== 'option')[route.names.length]
    if (operand?.kind !== 'positional') {
        return [...argv]
    }
    return [...argv.slice(0, operand.index), '--', ...argv.slice(operand.index)]
}

export function resolveRoute(tokens: Token[]): ResolvedRoute {
    let tree: CommandTree = COMMANDS
    const route: ResolvedRoute = { names: [], node: undefined }
    for (const token of tokens) {
        if (token.kind !== 'positional') {
            continue
        }
        const node = findChild(tree, token.value)
        if (!node) {
            break
        }

        const name = Object.keys(tree).find((key) => tree[key] === node)!
        route.names.push(name)
        route.node = node
        if (node.kind !== 'group') {
            break
        }
        tree = node.commands
    }
    return route
}

export function hasOption(tokens: readonly Token[], names: readonly string[]): boolean {
    return tokens.some((token) => token.kind === 'option' && names.includes(token.name))
}
