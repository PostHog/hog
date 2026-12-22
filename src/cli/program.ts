import { Argument, Command as Commander, Option } from 'commander'

import { COMMANDS } from '@/commands'
import { SHORTCUTS } from '@/commands/shortcuts'
import { personAtTerminal } from '@/core/agent'
import { argumentSyntax, isListed, optionFlags, type Command, type Group, type OptionSpec } from '@/core/command'
import { GLOBAL_OPTIONS } from '@/core/globals'

import { execute, type Invocation } from './execute'
import { AGENT_HELP, helpText, PEOPLE_HELP } from './help'

function toOption(name: string, spec: OptionSpec): Option {
    const sources = [
        spec.env?.length ? `env: ${spec.env.join(', ')}` : '',
        spec.config ? `posthog.json: ${spec.config}` : '',
    ]
        .filter(Boolean)
        .join('; ')
    const option = new Option(optionFlags(name, spec), sources ? `${spec.description} (${sources})` : spec.description)
    if (spec.type === 'string' && spec.multiple) {
        option.argParser((value: string, previous: string[] | undefined) => [...(previous ?? []), value])
    }
    return spec.type === 'string' && spec.choices ? option.choices(spec.choices) : option
}

// The command tree as a commander program, which parses the command line and runs the command it names.
export function createProgram(invocation: Invocation): Commander {
    const { runtime, mode } = invocation

    function addRunnable(command: Commander, node: Command, path: string): void {
        for (const [name, spec] of Object.entries(node.args ?? {})) {
            const argument = new Argument(argumentSyntax(name, spec), spec.description)
            command.addArgument(spec.choices ? argument.choices(spec.choices) : argument)
        }
        for (const [name, spec] of Object.entries(node.options ?? {})) {
            command.addOption(toOption(name, spec))
        }
        const help = helpText(node)
        if (help) {
            command.addHelpText('after', help)
        }
        if (node.passesUnknownOptions && personAtTerminal(mode, runtime)) {
            command.allowUnknownOption()
        }

        command.action((...params: unknown[]) => execute(node, path, params.at(-1) as Commander, invocation))
    }

    function addNode(parent: Commander, name: string, node: Command | Group, prefix = ''): void {
        const command = parent.command(name, { hidden: !isListed(node) }).description(node.description)
        const path = prefix ? `${prefix} ${name}` : name
        switch (node.kind) {
            case 'group':
                command.aliases(node.aliases ?? [])
                for (const [childName, child] of Object.entries(node.commands)) {
                    addNode(command, childName, child, path)
                }
                if (node.guide) {
                    addRunnable(command, node.guide, path)
                }
                return
            case 'command':
                addRunnable(command, node, path)
        }
    }

    const program = new Commander('hog')
        .description('The PostHog command line')
        .helpOption('-h, --help', 'Show help')
        // Listed in help only: run() turns `hog help <command...>` into `hog <command...> --help`.
        .helpCommand('help [command...]', 'Show help for a command')
        .configureOutput({
            writeOut: (text) => runtime.writeStdout(text),
            // Only the help of a group without a command comes here. In JSON, stderr holds one error object.
            writeErr: (text) => {
                if (mode.format !== 'json') {
                    runtime.writeStderr(text)
                }
            },
            // run() prints parse errors itself, in the caller's output format.
            outputError: () => {},
        })
        .exitOverride()
        .showSuggestionAfterError(true)
        .addHelpText('after', mode.format === 'json' ? AGENT_HELP : PEOPLE_HELP)
    for (const [name, spec] of Object.entries(GLOBAL_OPTIONS)) {
        program.addOption(toOption(name, spec))
    }
    for (const [name, node] of Object.entries(COMMANDS)) {
        addNode(program, name, node)
    }
    // Listed in help only: run() turns a shortcut into the command it names before commander parses.
    for (const [name, shortcut] of SHORTCUTS) {
        program.command(name).description(`${shortcut.description}, the same as hog ${shortcut.use}`)
    }
    return program
}
