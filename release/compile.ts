// Bun cross-compiles, so one machine builds every target. Without --version the build is a dev build,
// which never checks for updates.

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { binaryName } from '../src/updates/targets'
import { BUILD_OPTIONS, buildTargets, HOG_ROOT, RELEASE_FOLDER, run, targetFolder } from './shared'

const { values } = parseArgs({
    options: { ...BUILD_OPTIONS, out: { type: 'string', default: RELEASE_FOLDER }, 'build-date': { type: 'string' } },
})
const { version } = values
const targets = buildTargets(values.target, version)

const buildDate = values['build-date'] ?? new Date().toISOString()
if (Number.isNaN(Date.parse(buildDate))) {
    console.error(`--build-date ${buildDate} isn't a date.`)
    process.exit(1)
}

const defines =
    version === undefined
        ? []
        : [
              `--define=HOG_RELEASE_VERSION=${JSON.stringify(version)}`,
              `--define=HOG_BUILD_DATE=${JSON.stringify(buildDate)}`,
          ]

for (const target of targets) {
    const folder = targetFolder(values.out, target)
    await mkdir(folder, { recursive: true })
    const outfile = join(folder, binaryName(target))

    console.info(`Compiling ${target.id} -> ${outfile}`)
    // The flags of `bun run compile`: a compiled hog never loads a .env or bunfig.toml from its folder.
    await run(
        [
            'bun',
            'build',
            '--compile',
            '--no-compile-autoload-dotenv',
            '--no-compile-autoload-bunfig',
            // Code behind `await import()`, such as the 13 MB of API tools, loads only when a command uses it.
            '--splitting',
            // Parsed at build time instead of on every run. Bun compiles split code to bytecode only as ESM.
            '--bytecode',
            '--format=esm',
            `--target=${target.bunTarget}`,
            ...defines,
            'src/index.ts',
            '--outfile',
            outfile,
        ],
        HOG_ROOT
    )
}
