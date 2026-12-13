import { beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const CHECKER = join(import.meta.dir, 'check-approvers.sh')
// The release workflow runs the checker on Linux. It needs Bash 4 for mapfile, and macOS ships Bash 3.2.
const BASH_CANDIDATES = ['bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash']
const BASH = BASH_CANDIDATES.find(
    (candidate) => spawnSync(candidate, ['-c', 'mapfile -t lines </dev/null']).status === 0
)
if (!BASH) {
    console.warn(`Skipping the check-approvers.sh tests: none of ${BASH_CANDIDATES.join(', ')} is Bash 4 or later.`)
}

// Answers the checker's GraphQL queries from the test repository: each commit's author opened its pull
// request, which the subject names as (#<number>). GitHub links the commits listed in the unlinked file
// next to this script to no pull request, and a pull request is merged unless its first commit is one of them.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
unlinked="$(dirname "$0")/unlinked"
query=$(printf '%s\\n' "$@" | sed -n 's/^query=//p')
if [[ "$*" == *--paginate* ]]; then
    exit 0
fi
if [[ "$*" == *pullRequest\\(* ]]; then
    number=$(printf '%s\\n' "$@" | sed -n 's/^number=//p')
    first=$(git log --all --topo-order --reverse --format='%H %s' | awk -v suffix="(#$number)" 'substr($0, length($0) - length(suffix) + 1) == suffix { print $1; exit }')
    if [ -z "$first" ]; then
        echo "Could not resolve to a PullRequest with the number of $number." >&2
        exit 1
    fi
    merged=true
    if grep -qxF "$first" "$unlinked"; then
        merged=false
    fi
    jq -n --arg login "$(git log -1 --format=%an "$first")" --argjson merged "$merged" \\
        '{title: "change", merged: $merged, author: {login: $login, __typename: "User"}}'
    exit 0
fi
fields='{}'
for sha in $(grep -oE 'c[0-9a-f]{40}' <<<"$query" | cut -c2- | sort -u); do
    login=$(git log -1 --format=%an "$sha")
    number=$(git log -1 --format=%s "$sha" | sed -n 's/.*(#\\([0-9]*\\))$/\\1/p')
    pulls='[]'
    if ! grep -qxF "$sha" "$unlinked"; then
        pulls=$(jq -n --arg login "$login" --argjson number "$number" '[{number: $number, title: "change", merged: true,
            author: {login: $login, __typename: "User"}, mergedBy: {login: "trunk-io[bot]", __typename: "Bot"}}]')
    fi
    fields=$(jq --arg key "c$sha" --arg login "$login" --argjson pulls "$pulls" '. + {($key): {
        authors: {totalCount: 1, nodes: [{user: {login: $login}}]},
        associatedPullRequests: {nodes: $pulls}
    }}' <<<"$fields")
done
jq -n --argjson fields "$fields" '{data: {repository: $fields}}'
`

let repo: string
let base: string
let fakeBin: string
let unlinkedHeads: Record<string, string>

async function commit(path: string, author: string, subject: string): Promise<void> {
    await mkdir(join(repo, dirname(path)), { recursive: true })
    await writeFile(join(repo, path), `${subject}\n`)
    execFileSync('git', ['add', path], { cwd: repo })
    execFileSync(
        'git',
        [
            '-c',
            `user.name=${author}`,
            '-c',
            'user.email=dev@example.com',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-q',
            '-m',
            subject,
        ],
        { cwd: repo }
    )
}

beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), 'hog-approvers-'))
    execFileSync('git', ['init', '-q'], { cwd: repo })
    await commit('README.md', 'founder', 'start (#1)')
    base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    await commit('.sampo/changesets/weekly-login.md', 'alice', 'feat(cli): add a changeset (#2)')
    await commit('src/commands/exec.ts', 'bob', 'fix(cli): change a command (#3)')
    await commit('docs/notes.md', 'carol', 'chore: change docs (#4)')
    await commit('release/check-approvers.sh', 'erin', 'chore(cli): change the approver check (#6)')
    await commit('drafts/exec-helper.ts', 'frank', 'chore: draft a helper (#7)')
    execFileSync('git', ['mv', 'drafts/exec-helper.ts', 'src/commands/exec-helper.ts'], { cwd: repo })
    execFileSync(
        'git',
        [
            '-c',
            'user.name=gina',
            '-c',
            'user.email=dev@example.com',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-q',
            '-m',
            'refactor(cli): move the helper in (#8)',
        ],
        { cwd: repo }
    )
    await commit('src/setup/app.ts', 'ivan', 'feat(cli): land a stack layer (#10)')
    const stackLayer = revParse('HEAD')

    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: repo, encoding: 'utf8' }).trim()
    unlinkedHeads = {}
    for (const [name, author, subject] of [
        ['names none', 'judy', 'fix(cli): change setup with no pull request'],
        ['names a pull request someone else opened', 'mallory', 'fix(cli): reuse a stack layer number (#10)'],
        ['names a merged pull request', 'alice', 'fix(cli): reuse a merged number (#2)'],
    ] as const) {
        execFileSync('git', ['checkout', '-q', '--detach', stackLayer], { cwd: repo })
        await commit(`src/setup/${author}.ts`, author, subject)
        unlinkedHeads[name] = revParse('HEAD')
    }
    execFileSync('git', ['checkout', '-q', branch], { cwd: repo })

    fakeBin = await mkdtemp(join(tmpdir(), 'hog-fake-gh-'))
    await writeFile(join(fakeBin, 'gh'), FAKE_GH)
    await chmod(join(fakeBin, 'gh'), 0o755)
    await writeFile(join(fakeBin, 'unlinked'), [stackLayer, ...Object.values(unlinkedHeads)].join('\n') + '\n')
})

function revParse(ref: string): string {
    return execFileSync('git', ['rev-parse', ref], { cwd: repo, encoding: 'utf8' }).trim()
}

async function check(approver: string, head = 'HEAD'): Promise<{ status: number | null; output: string }> {
    const output = join(repo, '.github-output')
    await writeFile(output, '')

    const run = spawnSync(BASH!, [CHECKER, base, head, approver], {
        cwd: repo,
        env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH}`,
            GH_TOKEN: 'token',
            REPOSITORY: 'PostHog/hog',
            GITHUB_OUTPUT: output,
        },
    })
    return { status: run.status, output: await readFile(output, 'utf8') }
}

// The release workflow runs the checker only on Linux, and this fake gh is a Bash script on a PATH joined
// with colons, which Windows can neither start nor split.
describe.skipIf(!BASH || process.platform === 'win32')('check-approvers.sh', () => {
    test.each([
        ['the author of a changeset', 'alice', 'alice (#2)'],
        ['the author of a change to the code', 'bob', 'bob (#3)'],
        ['the author of a change to the docs', 'carol', 'carol (#4)'],
        ['the author of a change to the approver check itself', 'erin', 'erin (#6)'],
        ['the author of a file that moved later', 'frank', 'frank (#7)'],
        ['the author of a move', 'gina', 'gina (#8)'],
        ['the author of a stack layer that GitHub landed without marking it merged', 'ivan', 'ivan (#10)'],
    ])('blocks %s', async (_name, approver, violation) => {
        const result = await check(approver)

        expect(result.status).toBe(1)
        expect(result.output).toBe(`violations=${violation}\n`)
    })

    test.each([
        ['a change from before the last release', 'founder'],
        ['someone who changed nothing in the release', 'zoe'],
    ])('clears %s', async (_name, approver) => {
        const result = await check(approver)

        expect(result).toEqual({ status: 0, output: '' })
    })

    test.each(['names none', 'names a pull request someone else opened', 'names a merged pull request'])(
        'stops on a released commit with no merged pull request whose subject %s',
        async (name) => {
            const result = await check('zoe', unlinkedHeads[name])

            expect(result).toEqual({ status: 1, output: '' })
        }
    )
})
