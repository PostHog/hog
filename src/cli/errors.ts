import { CommanderError } from 'commander'

import { COMMANDS } from '@/commands'
import feedback from '@/commands/feedback'
import type { CommandTree } from '@/core/command'
import { EXIT_CANCELLED, EXIT_USAGE, HogError, NO_FAIL_CODES } from '@/core/errors'
import { ApiError } from '@/posthog/api'

import type { ResolvedRoute } from './argv'

export const UNFINISHED_CODES: ReadonlySet<number> = new Set(NO_FAIL_CODES)

// Full names of commands in groups whose last word is `name`, so `hog login` can point to `hog auth login`.
function nestedMatches(tree: CommandTree, name: string, prefix = ''): string[] {
    return Object.entries(tree).flatMap(([key, node]) => {
        const path = prefix ? `${prefix} ${key}` : key
        if (node.kind === 'group') {
            return nestedMatches(node.commands, name, path)
        }
        return prefix && key === name ? [path] : []
    })
}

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

export function toHogError(caught: unknown): HogError {
    if (caught instanceof HogError) {
        return caught
    }
    if (caught instanceof CommanderError) {
        const message = caught.message.replace(/^error: /, '')
        const sentence = message.charAt(0).toUpperCase() + message.slice(1)
        if (caught.code === 'commander.unknownCommand') {
            const name = /unknown command '([^']+)'/.exec(caught.message)?.[1] ?? ''
            // The name comes from the command line, so only RENAMED's own keys count, never `constructor`.
            const renamed = Object.hasOwn(RENAMED, name) ? RENAMED[name] : undefined
            if (renamed) {
                return new HogError(
                    'unknown_command',
                    `\`${name}\` is \`hog ${renamed.to}\` in hog.`,
                    renamed.hint,
                    EXIT_USAGE
                )
            }
            const [match] = nestedMatches(COMMANDS, name)
            const message = match ? `Unknown command '${name}'. Did you mean \`hog ${match}\`?` : sentence
            return new HogError(
                'unknown_command',
                message,
                'Run `hog --help` to see the available commands.',
                EXIT_USAGE
            )
        }
        const form = /option '(?:-\w, )?([^']+)' argument missing/.exec(caught.message)?.[1]
        if (caught.code === 'commander.optionMissingArgument' && form) {
            return new HogError(
                'usage_error',
                sentence,
                `Pass a value after the option, as in \`${form}\`.`,
                EXIT_USAGE
            )
        }
        return new HogError('usage_error', sentence, 'Run the command with --help to see its usage.', EXIT_USAGE)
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
