// Only hog: a map that a bundle names can be a link, or sit in a folder that is one, and on Windows
// a link can point at a network share or a device. hog follows a link only when its target is on
// the bundle's own share or device, or on a drive, so looking up a map never opens a file on
// another share or device. A build on a mapped drive, on a share or in WSL resolves to a share, and
// the links in it point to that share too.

use std::{
    fs,
    path::{Component, Path, PathBuf},
};

// The limit Linux puts on links followed while it resolves one path.
const MAX_LINKS: usize = 40;

pub enum LinkError {
    // The path a link points at, which is on another share or device, so it is never opened.
    Elsewhere(PathBuf),
    // The path, or a link on the way to it, can't be read.
    Unreadable,
}

// What `dunce::canonicalize` gives, except that each link target is checked before anything opens
// it. `bundle` names `path`, and its folder was already read to reach the bundle, so the walk
// starts there when `path` is inside it.
pub fn real_path(path: &Path, bundle: &Path) -> Result<PathBuf, LinkError> {
    let folder = bundle.parent().unwrap_or(Path::new(""));
    resolve_links(path, folder, |target| same_location(target, bundle))
}

// An lstat of each component, so a link is read as a link and its target is checked before the
// walk goes through it.
fn resolve_links(
    path: &Path,
    base: &Path,
    allowed: impl Fn(&Path) -> bool,
) -> Result<PathBuf, LinkError> {
    let (mut resolved, rest) = match path.strip_prefix(base) {
        Ok(rest) if !base.as_os_str().is_empty() => (base.to_path_buf(), rest),
        _ => (PathBuf::new(), path),
    };
    let mut pending = components_in_reverse(rest);
    let mut links = 0;
    while let Some(next) = pending.pop() {
        match next.components().next() {
            Some(Component::Normal(_)) => {}
            Some(Component::ParentDir) => {
                resolved.pop();
                continue;
            }
            Some(Component::Prefix(_) | Component::RootDir) => {
                resolved.push(&next);
                continue;
            }
            Some(Component::CurDir) | None => continue,
        }

        let entry = resolved.join(&next);
        if !fs::symlink_metadata(&entry)
            .map_err(|_| LinkError::Unreadable)?
            .is_symlink()
        {
            resolved = entry;
            continue;
        }
        links += 1;
        if links > MAX_LINKS {
            return Err(LinkError::Unreadable);
        }
        let target = fs::read_link(&entry).map_err(|_| LinkError::Unreadable)?;
        let reached = resolved.join(&target);
        if !allowed(&reached) {
            return Err(LinkError::Elsewhere(reached));
        }
        pending.extend(components_in_reverse(&target));
    }
    Ok(dunce::simplified(&resolved).to_path_buf())
}

fn components_in_reverse(path: &Path) -> Vec<PathBuf> {
    path.components()
        .rev()
        .map(|component| PathBuf::from(component.as_os_str()))
        .collect()
}

// Paths elsewhere have no shares or devices in them, and `\\server\share` is an ordinary file name.
pub fn same_location(path: &Path, home: &Path) -> bool {
    !cfg!(windows)
        || same_windows_location(
            path.as_os_str().as_encoded_bytes(),
            home.as_os_str().as_encoded_bytes(),
        )
}

#[derive(Debug, PartialEq, Eq)]
enum Location<'a> {
    // A drive, or a path with no prefix, which Windows resolves on the current drive.
    Local,
    Share { server: &'a [u8], share: &'a [u8] },
    Device(&'a [u8]),
}

// Takes the bytes of a Windows path, so the rules run on every platform. `\\server\share` and
// `\\?\UNC\server\share` are the same share, and Windows compares server and share names without
// case.
fn same_windows_location(path: &[u8], home: &[u8]) -> bool {
    match (windows_location(path), windows_location(home)) {
        (Location::Local, _) => true,
        (
            Location::Share { server, share },
            Location::Share {
                server: home_server,
                share: home_share,
            },
        ) => server.eq_ignore_ascii_case(home_server) && share.eq_ignore_ascii_case(home_share),
        (Location::Device(name), Location::Device(home_name)) => {
            name.eq_ignore_ascii_case(home_name)
        }
        _ => false,
    }
}

fn is_separator(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

fn next_component(path: &[u8]) -> (&[u8], &[u8]) {
    match path.iter().position(|&byte| is_separator(byte)) {
        Some(end) => (&path[..end], &path[end + 1..]),
        None => (path, &[]),
    }
}

// Windows reads `/` as `\` in all of these except `\??\`, which it passes to the kernel as it is.
// Taking `/??/` as that prefix too only makes more paths count as elsewhere.
fn windows_location(path: &[u8]) -> Location<'_> {
    match path {
        [first, second, b'?' | b'.', third, rest @ ..]
            if is_separator(*first) && is_separator(*second) && is_separator(*third) =>
        {
            namespaced(rest)
        }
        [first, b'?', b'?', second, rest @ ..] if is_separator(*first) && is_separator(*second) => {
            namespaced(rest)
        }
        [first, second, rest @ ..] if is_separator(*first) && is_separator(*second) => {
            let (server, rest) = next_component(rest);
            let (share, _) = next_component(rest);
            Location::Share { server, share }
        }
        _ => match dos_device(path) {
            Some(name) => Location::Device(name),
            None => Location::Local,
        },
    }
}

// The part after `\\?\`, `\\.\` or `\??\`, where Windows reads no device name from the file name.
fn namespaced(path: &[u8]) -> Location<'_> {
    let (name, rest) = next_component(path);
    if name.eq_ignore_ascii_case(b"UNC") {
        let (server, rest) = next_component(rest);
        let (share, _) = next_component(rest);
        return Location::Share { server, share };
    }
    if is_drive(name) {
        return Location::Local;
    }
    Location::Device(name)
}

fn is_drive(name: &[u8]) -> bool {
    matches!(name, [letter, b':'] if letter.is_ascii_alphabetic())
}

const DOS_DEVICES: [&[u8]; 6] = [b"CON", b"PRN", b"AUX", b"NUL", b"CONIN$", b"CONOUT$"];
const NUMBERED_DOS_DEVICES: [&[u8]; 2] = [b"COM", b"LPT"];
// ¹, ² and ³ in UTF-8, which Windows accepts as the number of COM and LPT ports.
const SUPERSCRIPT_DIGITS: [&[u8]; 3] = [
    "\u{b9}".as_bytes(),
    "\u{b2}".as_bytes(),
    "\u{b3}".as_bytes(),
];

// Windows opens a device for a file named like one in any folder, with any extension, as
// `C:\build\NUL.map` or `dist\com1.js.map`.
fn dos_device(path: &[u8]) -> Option<&[u8]> {
    let name = path
        .rsplit(|&byte| is_separator(byte))
        .next()
        .unwrap_or(path);
    let name = match name {
        [letter, b':', rest @ ..] if letter.is_ascii_alphabetic() => rest,
        _ => name,
    };
    let stem = name
        .split(|&byte| byte == b'.' || byte == b':')
        .next()
        .unwrap_or(name);
    let stem = stem.trim_ascii_end();

    let named = DOS_DEVICES
        .iter()
        .any(|device| stem.eq_ignore_ascii_case(device));
    let numbered = stem.len() > 3
        && NUMBERED_DOS_DEVICES
            .iter()
            .any(|device| stem[..3].eq_ignore_ascii_case(device))
        && match &stem[3..] {
            [digit] => digit.is_ascii_digit(),
            number => SUPERSCRIPT_DIGITS.contains(&number),
        };
    (named || numbered).then_some(stem)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_counts_only_on_a_drive_or_the_homes_share_or_device() {
        let bundle_on_drive = r"C:\app\dist\a.js";
        let bundle_on_share = r"\\build\app\dist\a.js";
        for (case, path, home, expected) in [
            ("a drive", r"C:\app\dist\a.js.map", bundle_on_drive, true),
            ("another drive", r"D:\maps\a.js.map", bundle_on_drive, true),
            (
                "a drive with slashes",
                "D:/maps/a.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a path relative to a drive",
                r"D:a.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a path from the drive's root",
                r"\maps\a.js.map",
                bundle_on_drive,
                true,
            ),
            ("a relative path", r"dist\a.js.map", bundle_on_drive, true),
            (
                "a verbatim drive",
                r"\\?\C:\app\a.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a drive through the device namespace",
                r"\\.\C:\app\a.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a drive through the kernel namespace",
                r"\??\C:\app\a.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a drive from a share",
                r"Z:\maps\a.js.map",
                bundle_on_share,
                true,
            ),
            (
                "a share",
                r"\\maps.example.com\builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a share with slashes",
                "//maps.example.com/builds/a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a share with mixed separators",
                r"\/maps.example.com/builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a verbatim share",
                r"\\?\UNC\maps.example.com\builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a verbatim share in lowercase",
                r"\\?\unc\maps.example.com\builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a verbatim share with slashes",
                "//?/UNC/maps.example.com/builds/a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a share through the device namespace",
                r"\\.\UNC\maps.example.com\builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a share through the kernel namespace",
                r"\??\UNC\maps.example.com\builds\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a server alone",
                r"\\maps.example.com",
                bundle_on_drive,
                false,
            ),
            ("a device", r"\\.\pipe\maps", bundle_on_drive, false),
            (
                "a device with slashes",
                "//./pipe/maps",
                bundle_on_drive,
                false,
            ),
            (
                "a verbatim device",
                r"\\?\GLOBALROOT\Device\Mup\maps.example.com\a.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a volume",
                r"\\?\Volume{00000000-0000-0000-0000-000000000000}\a.js.map",
                bundle_on_drive,
                false,
            ),
            ("a device name", r"C:\app\dist\NUL", bundle_on_drive, false),
            (
                "a device name with an extension",
                r"C:\app\dist\com1.js.map",
                bundle_on_drive,
                false,
            ),
            (
                "a device name with a space",
                "C:/app/dist/LPT2 .map",
                bundle_on_drive,
                false,
            ),
            (
                "a device name with a superscript",
                "C:\\app\\dist\\COM\u{b9}.map",
                bundle_on_drive,
                false,
            ),
            (
                "a device name relative to a drive",
                r"C:prn",
                bundle_on_drive,
                false,
            ),
            (
                "a device name on the bundle's share",
                r"\\build\app\dist\aux.map",
                bundle_on_share,
                true,
            ),
            (
                "a name that starts like a device",
                r"C:\app\dist\console.js.map",
                bundle_on_drive,
                true,
            ),
            (
                "a port number past 9",
                r"C:\app\dist\COM10.map",
                bundle_on_drive,
                true,
            ),
            (
                "the bundle's share",
                r"\\build\app\maps\a.js.map",
                bundle_on_share,
                true,
            ),
            (
                "the bundle's share in other case",
                r"\\BUILD\App\maps\a.js.map",
                bundle_on_share,
                true,
            ),
            (
                "the bundle's share with slashes",
                "//build/app/maps/a.js.map",
                bundle_on_share,
                true,
            ),
            (
                "the bundle's share, spelled verbatim",
                r"\\?\UNC\build\app\maps\a.js.map",
                bundle_on_share,
                true,
            ),
            (
                "the bundle's verbatim share",
                r"\\build\app\maps\a.js.map",
                r"\\?\UNC\build\app\dist\a.js",
                true,
            ),
            (
                "a WSL folder from inside it",
                r"\\wsl.localhost\Ubuntu\home\dev\a.js.map",
                r"\\wsl.localhost\Ubuntu\home\dev\a.js",
                true,
            ),
            (
                "another share on the bundle's server",
                r"\\build\other\a.js.map",
                bundle_on_share,
                false,
            ),
            (
                "another server with the bundle's share name",
                r"\\maps.example.com\app\a.js.map",
                bundle_on_share,
                false,
            ),
            (
                "the bundle's device",
                r"\\.\PIPE\maps",
                r"\\.\pipe\build\a.js",
                true,
            ),
        ] {
            assert_eq!(
                same_windows_location(path.as_bytes(), home.as_bytes()),
                expected,
                "{case}: {path}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_elsewhere_is_never_opened() {
        use std::os::unix::fs::symlink;

        let folder = std::env::temp_dir().join(format!("hog-worker-link-{}", uuid::Uuid::new_v4()));
        let dist = folder.join("dist");
        fs::create_dir_all(&dist).unwrap();
        let folder = dunce::canonicalize(folder).unwrap();
        let dist = folder.join("dist");
        // Nothing exists there, so an lstat of the target would fail instead of naming it.
        let elsewhere = folder.join("elsewhere");
        fs::write(dist.join("a.js.map"), "{}").unwrap();
        symlink(dist.join("a.js.map"), dist.join("inside.js.map")).unwrap();
        symlink(elsewhere.join("a.js.map"), dist.join("file.js.map")).unwrap();
        symlink(&elsewhere, dist.join("maps")).unwrap();
        symlink(dist.join("file.js.map"), dist.join("chain.js.map")).unwrap();
        let allowed = |path: &Path| !path.starts_with(&elsewhere);

        for (case, path, expected) in [
            (
                "a file link",
                dist.join("file.js.map"),
                elsewhere.join("a.js.map"),
            ),
            (
                "a folder link",
                dist.join("maps/a.js.map"),
                elsewhere.clone(),
            ),
            (
                "a link to a link",
                dist.join("chain.js.map"),
                elsewhere.join("a.js.map"),
            ),
        ] {
            match resolve_links(&path, &dist, allowed) {
                Err(LinkError::Elsewhere(target)) => assert_eq!(target, expected, "{case}"),
                Err(LinkError::Unreadable) => panic!("{case}: the walk opened the target"),
                Ok(resolved) => panic!("{case}: the walk followed the link to {resolved:?}"),
            }
        }

        let inside = resolve_links(&dist.join("inside.js.map"), &dist, allowed);

        assert!(matches!(inside, Ok(path) if path == dist.join("a.js.map")));
        fs::remove_dir_all(folder).unwrap();
    }
}
