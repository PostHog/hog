// Windows rules for where a path is: on a drive, on a network share, or on a device. They take the
// path as text, so they run the same on every platform and the tests can cover Windows spellings.

type Location =
    | { kind: 'local' }
    | { kind: 'share'; server: string; share: string }
    | { kind: 'device'; name: string }

const SEPARATOR = /[\\/]/
const DRIVE = /^[a-z]:$/i
// `\\?\`, `\\.\` and `\??\`. Windows reads `/` as `\` in the first two only, and takes `\??\` as it
// is. Taking `/??/` too only makes more paths count as elsewhere.
const NAMESPACE = /^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]/
const DOUBLE_SEPARATOR = /^[\\/]{2}/
// Windows opens a device for a file named like one in any folder and with any extension, as
// `C:\build\NUL.c` or `src\com1.h`. ¹, ² and ³ count as port numbers.
const DOS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3])$/i

function components(path: string): string[] {
    return path.split(SEPARATOR)
}

function share(parts: string[]): Location {
    return { kind: 'share', server: (parts[0] ?? '').toUpperCase(), share: (parts[1] ?? '').toUpperCase() }
}

function windowsLocation(path: string): Location {
    const namespace = NAMESPACE.exec(path)
    if (namespace) {
        const [name = '', ...rest] = components(path.slice(namespace[0].length))
        if (name.toUpperCase() === 'UNC') {
            return share(rest)
        }
        return DRIVE.test(name) ? { kind: 'local' } : { kind: 'device', name: name.toUpperCase() }
    }
    if (DOUBLE_SEPARATOR.test(path)) {
        return share(components(path.slice(2)))
    }

    const name = (components(path).at(-1) ?? '').replace(/^[a-z]:/i, '')
    const stem = name.split(/[.:]/)[0]!.trimEnd()
    return DOS_DEVICE.test(stem) ? { kind: 'device', name: stem.toUpperCase() } : { kind: 'local' }
}

// `\\server\share` and `\\?\UNC\server\share` are the same share, and Windows compares server and
// share names without case.
export function sameWindowsLocation(path: string, home: string): boolean {
    const location = windowsLocation(path)
    const homeLocation = windowsLocation(home)
    switch (location.kind) {
        case 'local':
            return true
        case 'share':
            return (
                homeLocation.kind === 'share' &&
                location.server === homeLocation.server &&
                location.share === homeLocation.share
            )
        case 'device':
            return homeLocation.kind === 'device' && location.name === homeLocation.name
    }
}
