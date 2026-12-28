import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'

// Fixture files written into a fresh folder per run, outside any git repository unless a scenario
// builds one, so neither CLI picks up the machine's own git or CI state.

export const SMALL_MAPPING = [
    '# compiler: R8',
    '# compiler_version: 8.2.47',
    'com.example.app.MainActivity -> com.example.app.MainActivity:',
    '    1:1:void <init>():12:12 -> <init>',
    '    1:4:void onCreate(android.os.Bundle):16:19 -> onCreate',
    'com.example.app.Model -> a.a:',
    '    java.lang.String name -> a',
    '    1:1:java.lang.String getName():8:8 -> a',
    '',
].join('\n')

// The hash posthog-cli uploads SMALL_MAPPING with, as in golden/e2e/proguard-fresh.json. Tests compare with
// this value because Bun's zstd can write other bytes than hog-worker's, so a hash computed here can differ.
export const SMALL_MAPPING_HASH =
    '72e221661b7a13caab866c5782dc0c99890c67d568fea7d4f9775d7917e1be3dbccca94b7e08ef7ed4ff6485f52db9c93f4fa209e9a82330bed1981bf99b495c'

export function mappingOfSize(size: number): string {
    const lines = ['com.example.app.Big -> a.b:']
    let index = 0
    let text = `${lines[0]}\n`
    while (text.length < size - 200) {
        text += `    ${index}:${index}:void method${index}(int):${index}:${index} -> m${index % 97}\n`
        index++
    }
    const padding = size - text.length - 3
    return `${text}# ${'x'.repeat(padding)}\n`
}

export function write(folder: string, files: Record<string, string | Uint8Array>): void {
    for (const [path, contents] of Object.entries(files)) {
        const full = join(folder, path)
        mkdirSync(dirname(full), { recursive: true })
        writeFileSync(full, contents)
    }
}

// A minimal repository on disk: what posthog-cli and hog read without running git.
export const GIT_REPO: Record<string, string> = {
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/refs/heads/main': 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00\n',
    '.git/config':
        '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://x-access-token:secret@github.com/PostHog/example-app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
}

// Every file under a checked-in fixture folder except its README, keyed by relative path with forward
// slashes, as the goldens name files on every platform.
export function readTree(root: string, prefix = ''): Record<string, Uint8Array> {
    const files: Record<string, Uint8Array> = {}
    const visit = (folder: string): void => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
            const path = join(folder, entry.name)
            if (entry.isDirectory()) {
                visit(path)
            } else if (entry.name !== 'README.md') {
                files[posix.join(prefix, relative(root, path).replaceAll(sep, '/'))] = readFileSync(path)
            }
        }
    }
    visit(root)
    return files
}
