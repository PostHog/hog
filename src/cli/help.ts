import type { Command } from '@/core/command'
import { EXIT_CODES, EXIT_SUCCESS, NO_FAIL_CODES } from '@/core/errors'
import type { Output } from '@/core/output'
import { joinList } from '@/core/text'
import { VERSION } from '@/version'

const CODE_WIDTH = Math.max(...EXIT_CODES.map(({ code }) => String(code).length))

// What `hog` alone shows a person: the commands most people start with. `hog help` lists them all.
const OVERVIEW: readonly (readonly [heading: string, commands: readonly (readonly [string, string])[]])[] = [
    [
        'Get started',
        [
            ['setup', 'Add PostHog to the app in this folder'],
            ['auth login', 'Log in to PostHog'],
            ['whoami', 'Show who hog is logged in as'],
        ],
    ],
    [
        'Use PostHog',
        [
            ['query run <query>', 'Run a HogQL query'],
            ['api search <words...>', 'Find a PostHog API tool, then run it with hog api call'],
            ['et process [paths...]', 'Upload source maps and debug symbols after a build'],
            ['mcp add', "Connect PostHog's MCP server to your coding agent"],
            ['skills add <skill...>', 'Add PostHog skills for your coding agent'],
        ],
    ],
]

export function overview(out: Output): string {
    const width = Math.max(...OVERVIEW.flatMap(([, commands]) => commands.map(([usage]) => usage.length))) + 6
    const sections = OVERVIEW.map(
        ([heading, commands]) =>
            `${out.style(heading, 'bold')}\n` +
            commands.map(([usage, text]) => `  ${out.style(`hog ${usage}`.padEnd(width), 'bold')}${text}`).join('\n')
    )
    // Beside the logo, the title starts on its second line.
    const beside = ['', `${out.style('hog', 'bold')} ${VERSION}`, 'The PostHog command line']
    const title =
        out
            .logo()
            ?.map((row, index) => (beside[index] ? `${row}   ${beside[index]}` : row))
            .join('\n') ?? `hog ${VERSION}, the PostHog command line`
    return (
        [
            title,
            ...sections,
            `Run ${out.style('hog help', 'bold')} to see every command and option, or ${out.style('hog help <command>', 'bold')} for one command.`,
        ].join('\n\n') + '\n'
    )
}

// A person reads the help at a terminal, so it leaves out what only agents and scripts use.
export const PEOPLE_HELP = `
Run \`hog help <command>\` for a command's options and examples, and \`hog --version\` for the version.`

export const AGENT_HELP = `
hog prints JSON when an agent such as Claude Code or Codex runs it, or when stdout is not a terminal.
Run \`hog auth login\` to log in, and \`hog commands -o json\` to list every command, its arguments and its options.
HOG_DRY_RUN=1 turns on --dry-run for every command that has one, and fails the commands that would change something without it.
\`hog --version\` (or -V) prints the version.

Exit codes:
${EXIT_CODES.map(({ code, meaning }) => `  ${String(code).padEnd(CODE_WIDTH)}  ${meaning}`).join('\n')}
--no-fail turns ${joinList(NO_FAIL_CODES.map(String), 'and')} into ${EXIT_SUCCESS}.`

export function helpText(command: Command): string {
    const sections = [
        command.notes,
        command.examples?.length ? `Examples:\n${command.examples.map((example) => `  ${example}`).join('\n')}` : '',
        command.scopes?.length ? `Needs the scopes: ${command.scopes.join(', ')}` : '',
    ]
    return sections
        .filter(Boolean)
        .map((section) => `\n${section}`)
        .join('\n')
}
