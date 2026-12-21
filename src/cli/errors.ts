import { CommanderError } from 'commander'

import { COMMANDS } from '@/commands'
import feedback from '@/commands/feedback'
import { isListed } from '@/core/command'
import { EXIT_CANCELLED, EXIT_USAGE, HogError } from '@/core/errors'
import { describeCommands } from '@/core/manifest'
import { ApiError } from '@/posthog/api'

import type { ResolvedRoute } from './argv'

export function feedbackCommand(route: ResolvedRoute, failure: HogError): string | undefined {
    if (route.node === feedback || failure.exitCode === EXIT_CANCELLED) {
        return undefined
    }
    const area = route.names.length > 0 ? `--area "hog ${route.names.join(' ')}" ` : ''
    return `hog feedback ${area}"<what happened>"`
}

// posthog-cli commands that hog groups under a new name, with the flags that changed. It helps people and
// agents move off posthog-cli, so delete it when posthog-cli stops working on 2027-02-27.
const RENAMED: Readonly<Record<string, { to: string; hint: string }>> = {
    sourcemap: {
        to: 'error-tracking inject|upload|process',
        hint: 'Pass the folders as arguments instead of --directory, as in `hog error-tracking process dist`.',
    },
    hermes: {
        to: 'error-tracking inject|clone|upload',
        hint: 'Pass paths as arguments instead of --directory, and the two maps to `hog error-tracking clone` instead of -m and -c.',
    },
    dsym: {
        to: 'error-tracking upload',
        hint: 'Pass the folder as an argument instead of --directory, as in `hog error-tracking upload build/Release-iphoneos`.',
    },
    'symbol-sets': {
        to: 'error-tracking upload|download|extract',
        hint: 'Pass paths and the symbol set as arguments: `hog error-tracking download <id or ref>` replaces --id and --ref.',
    },
    release: {
        to: 'error-tracking release',
        hint: '`hog error-tracking release -o text` prints just the release ID, like `posthog-cli release resolve`.',
    },
    proguard: {
        to: 'error-tracking upload',
        hint: 'Pass the mapping as an argument instead of --path, as in `hog error-tracking upload mapping.txt --map-id <id>`.',
    },
    exp: {
        to: 'query|endpoints|schema',
        hint: 'The experimental commands are top level in hog, as in `hog endpoints pull` for `posthog-cli exp endpoints pull`.',
    },
    update: { to: 'upgrade', hint: 'Run `hog upgrade`.' },
    skill: {
        to: 'skills list|add',
        hint: '`hog skills list` lists the skills, and `hog skills add <skill...>` replaces `posthog-cli api skill install`.',
    },
}

function unknownCommand(name: string, sentence: string): HogError {
    // The name comes from the command line, so only RENAMED's own keys count, never `constructor`.
    const renamed = Object.hasOwn(RENAMED, name) ? RENAMED[name] : undefined
    if (renamed) {
        return new HogError('unknown_command', `\`${name}\` is \`hog ${renamed.to}\` in hog.`, renamed.hint, EXIT_USAGE)
    }
    // The command in a group with this name, so `hog login` can point to `hog auth login`.
    const nested = describeCommands(COMMANDS).find((command) => command.name.endsWith(` ${name}`))?.name
    return new HogError(
        'unknown_command',
        nested ? `Unknown command '${name}'. Did you mean \`hog ${nested}\`?` : sentence,
        'Run `hog --help` to see the available commands.',
        EXIT_USAGE
    )
}

function missingCommand({ names, node }: ResolvedRoute): HogError {
    const commands = Object.entries(node?.kind === 'group' ? node.commands : COMMANDS)
        .filter(([, child]) => isListed(child))
        .map(([name]) => name)
    return new HogError(
        'usage_error',
        `\`${['hog', ...names].join(' ')}\` needs a command.`,
        `Choose a command: ${commands.join(', ')}.`,
        EXIT_USAGE
    )
}

function usageError({ code, message }: CommanderError, route: ResolvedRoute): HogError {
    if (code === 'commander.help') {
        return missingCommand(route)
    }
    const text = message.replace(/^error: /, '')
    const sentence = text.charAt(0).toUpperCase() + text.slice(1)
    if (code === 'commander.unknownCommand') {
        return unknownCommand(/unknown command '([^']+)'/.exec(message)?.[1] ?? '', sentence)
    }
    const missingValue = /option '(?:-\w, )?([^']+)' argument missing/.exec(message)?.[1]
    const hint =
        code === 'commander.optionMissingArgument' && missingValue
            ? `Pass a value after the option, as in \`${missingValue}\`.`
            : 'Run the command with --help to see its usage.'
    return new HogError('usage_error', sentence, hint, EXIT_USAGE)
}

export function toHogError(caught: unknown, route: ResolvedRoute): HogError {
    if (caught instanceof HogError) {
        return caught
    }
    if (caught instanceof CommanderError) {
        return usageError(caught, route)
    }
    return new HogError('internal_error', caught instanceof Error ? caught.message : String(caught))
}

export function httpStatus(error: HogError): number | undefined {
    if (error instanceof ApiError) {
        return error.status
    }
    const status = error.details?.http_status
    return typeof status === 'number' ? status : undefined
}
