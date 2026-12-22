import { expect, test } from 'bun:test'

import { sameWindowsLocation } from './location'

const FOLDER_ON_DRIVE = String.raw`C:\app`
const FOLDER_ON_SHARE = String.raw`\\build\app`

test.each([
    ['a drive', String.raw`C:\app\src\main.c`, FOLDER_ON_DRIVE, true],
    ['another drive', String.raw`D:\src\main.c`, FOLDER_ON_DRIVE, true],
    ['a drive with slashes', 'D:/src/main.c', FOLDER_ON_DRIVE, true],
    ['a path relative to a drive', 'D:main.c', FOLDER_ON_DRIVE, true],
    ["a path from the drive's root", String.raw`\src\main.c`, FOLDER_ON_DRIVE, true],
    ['a POSIX path', '/home/dev/app/main.c', FOLDER_ON_DRIVE, true],
    ['a relative path', String.raw`src\main.c`, FOLDER_ON_DRIVE, true],
    ['a verbatim drive', String.raw`\\?\C:\app\main.c`, FOLDER_ON_DRIVE, true],
    ['a drive through the device namespace', String.raw`\\.\C:\app\main.c`, FOLDER_ON_DRIVE, true],
    ['a drive through the kernel namespace', String.raw`\??\C:\app\main.c`, FOLDER_ON_DRIVE, true],
    ['a drive from a share', String.raw`Z:\src\main.c`, FOLDER_ON_SHARE, true],
    ['a share', String.raw`\\sources.example.com\app\main.c`, FOLDER_ON_DRIVE, false],
    ['a share with slashes', '//sources.example.com/app/main.c', FOLDER_ON_DRIVE, false],
    ['a share with mixed separators', String.raw`\/sources.example.com/app\main.c`, FOLDER_ON_DRIVE, false],
    ['a verbatim share', String.raw`\\?\UNC\sources.example.com\app\main.c`, FOLDER_ON_DRIVE, false],
    ['a verbatim share in lowercase', String.raw`\\?\unc\sources.example.com\app\main.c`, FOLDER_ON_DRIVE, false],
    ['a verbatim share with slashes', '//?/UNC/sources.example.com/app/main.c', FOLDER_ON_DRIVE, false],
    [
        'a share through the device namespace',
        String.raw`\\.\UNC\sources.example.com\app\main.c`,
        FOLDER_ON_DRIVE,
        false,
    ],
    [
        'a share through the kernel namespace',
        String.raw`\??\UNC\sources.example.com\app\main.c`,
        FOLDER_ON_DRIVE,
        false,
    ],
    ['a server alone', String.raw`\\sources.example.com`, FOLDER_ON_DRIVE, false],
    ['a device', String.raw`\\.\pipe\main.c`, FOLDER_ON_DRIVE, false],
    ['a device with slashes', '//./pipe/main.c', FOLDER_ON_DRIVE, false],
    ['a verbatim device', String.raw`\\?\GLOBALROOT\Device\Mup\sources.example.com\main.c`, FOLDER_ON_DRIVE, false],
    ['a volume', String.raw`\\?\Volume{00000000-0000-0000-0000-000000000000}\main.c`, FOLDER_ON_DRIVE, false],
    ['a device name', String.raw`C:\app\src\NUL`, FOLDER_ON_DRIVE, false],
    ['a device name with an extension', String.raw`C:\app\src\com1.c`, FOLDER_ON_DRIVE, false],
    ['a device name with a space', 'C:/app/src/LPT2 .h', FOLDER_ON_DRIVE, false],
    ['a device name with a superscript', 'C:\\app\\src\\COM\u00b9.c', FOLDER_ON_DRIVE, false],
    ['a device name relative to a drive', 'C:prn', FOLDER_ON_DRIVE, false],
    ['a device name on the folder share', String.raw`\\build\app\src\aux.c`, FOLDER_ON_SHARE, true],
    ['a name that starts like a device', String.raw`C:\app\src\console.c`, FOLDER_ON_DRIVE, true],
    ['a port number past 9', String.raw`C:\app\src\COM10.c`, FOLDER_ON_DRIVE, true],
    ["the folder's share", String.raw`\\build\app\src\main.c`, FOLDER_ON_SHARE, true],
    ["the folder's share in other case", String.raw`\\BUILD\App\src\main.c`, FOLDER_ON_SHARE, true],
    ["the folder's share with slashes", '//build/app/src/main.c', FOLDER_ON_SHARE, true],
    ["the folder's share, spelled verbatim", String.raw`\\?\UNC\build\app\src\main.c`, FOLDER_ON_SHARE, true],
    ["the folder's verbatim share", String.raw`\\build\app\src\main.c`, String.raw`\\?\UNC\build\app`, true],
    [
        'a WSL folder from inside it',
        String.raw`\\wsl.localhost\Ubuntu\home\dev\main.c`,
        String.raw`\\wsl.localhost\Ubuntu\home\dev`,
        true,
    ],
    ["another share on the folder's server", String.raw`\\build\other\main.c`, FOLDER_ON_SHARE, false],
    [
        "another server with the folder's share name",
        String.raw`\\sources.example.com\app\main.c`,
        FOLDER_ON_SHARE,
        false,
    ],
    ["the folder's device", String.raw`\\.\PIPE\main.c`, String.raw`\\.\pipe\build`, true],
])('the Windows location rule for %s', (_name, path, home, expected) => {
    expect(sameWindowsLocation(path, home)).toBe(expected)
})
