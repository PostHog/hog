// Mirrors cli/src/debug_symbols/mod.rs and dsym/mod.rs; keep byte output identical.

use anyhow::Result;
use posthog_symbol_data::{write_symbol_data, AppleDsym, ElfDebugInfo};
use serde::Serialize;
use std::{
    fs,
    io::{Cursor, Read, Seek, SeekFrom, Write},
    ops::Range,
    path::Path,
    sync::Arc,
};
use symbolic::debuginfo::{
    pdb::{pdb as msf, PdbObject},
    Archive, FileFormat, Object, ObjectKind,
};

use crate::{
    bun, node,
    sources::{self, SourceFiles},
    upload::Container,
};

const ELF_MAGIC: [u8; 4] = *b"\x7fELF";
// Thin little-endian Mach-O with 64-bit and 32-bit headers, and the 32-bit fat header. A
// big-endian Mach-O and a 64-bit fat file are not native files to posthog-cli.
const FAT_MAGIC: [u8; 4] = [0xca, 0xfe, 0xba, 0xbe];
const MACHO_MAGICS: [[u8; 4]; 3] = [
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xce, 0xfa, 0xed, 0xfe],
    FAT_MAGIC,
];
// Only this container holds a native PDB. A .NET portable PDB starts with `BSJB`, and is another format.
const PDB_MAGIC: &[u8] = b"Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0";
const PE_MAGIC: &[u8] = b"MZ";
const PE_SIGNATURE: [u8; 4] = *b"PE\0\0";
const PE_SIGNATURE_OFFSET_FIELD: u64 = 0x3c;
// Go's linker on macOS compresses DWARF into sections with this prefix. A section name sits in
// the section headers as written, so a scan of the bytes finds it.
const COMPRESSED_DWARF_MARKER: &[u8] = b"__zdebug_";
const DWARF_ENTRY: &str = "dwarf";

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Elf,
    Macho,
    Pdb,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Native(Format),
    // An .exe or a .dll, whose symbols are in a PDB. hog never uploads it.
    WindowsProgram,
}

pub fn file_kind(path: &Path) -> Option<FileKind> {
    let mut file = fs::File::open(path).ok()?;
    let mut start = Vec::with_capacity(PDB_MAGIC.len());
    (&mut file)
        .take(PDB_MAGIC.len() as u64)
        .read_to_end(&mut start)
        .ok()?;

    if start.starts_with(&ELF_MAGIC) {
        Some(FileKind::Native(Format::Elf))
    } else if MACHO_MAGICS.iter().any(|magic| start.starts_with(magic)) {
        Some(FileKind::Native(Format::Macho))
    } else if start == PDB_MAGIC {
        Some(FileKind::Native(Format::Pdb))
    } else {
        // The symbols of a compiled Bun program are in its sourcemap, so it needs no PDB.
        (start.starts_with(PE_MAGIC)
            && has_pe_signature(&mut file).unwrap_or(false)
            && !bun::is_compiled_bun_program(&mut file))
        .then_some(FileKind::WindowsProgram)
    }
}

fn has_pe_signature(file: &mut fs::File) -> std::io::Result<bool> {
    let mut field = [0u8; 4];
    file.seek(SeekFrom::Start(PE_SIGNATURE_OFFSET_FIELD))?;
    file.read_exact(&mut field)?;

    let mut signature = [0u8; 4];
    file.seek(SeekFrom::Start(u32::from_le_bytes(field).into()))?;
    file.read_exact(&mut signature)?;
    Ok(signature == PE_SIGNATURE)
}

// The file is shared, so the slices of a fat file hold it once.
pub struct Binary {
    file: Arc<Vec<u8>>,
    range: Range<usize>,
    format: Format,
    // A slice of a dSYM bundle reads its sources from the whole file, so every architecture of a
    // fat file carries the sources of all of them, as `posthog-cli dsym upload` packs them.
    from_dsym: bool,
}

impl Binary {
    pub fn new(file: Arc<Vec<u8>>, range: Range<usize>, format: Format, from_dsym: bool) -> Self {
        Binary {
            file,
            range,
            format,
            from_dsym,
        }
    }

    pub fn format(&self) -> Format {
        self.format
    }

    pub fn size(&self) -> usize {
        self.range.len()
    }

    fn data(&self) -> &[u8] {
        &self.file[self.range.clone()]
    }

    pub fn source_paths(&self) -> Result<Vec<String>> {
        if self.from_dsym {
            sources::extract(&self.file, sources::Filter::Dsym)
        } else {
            let filter = match self.format {
                Format::Pdb => sources::Filter::Pdb,
                Format::Elf | Format::Macho => sources::Filter::Native,
            };
            sources::extract(self.data(), filter)
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Problem {
    BunExecutable,
    NoDebugInfo,
    NoBuildId,
    MissingUuid,
    CompressedDwarf,
    UnparseableSlice,
    NoPdbFunctions,
    NoPdbGuid,
}

pub enum Candidate {
    Problem(Problem),
    Valid { debug_id: String, binary: Binary },
}

// symbolic hands out an object's bytes as a slice of the bytes it parsed.
pub fn range_within(whole: &[u8], part: &[u8]) -> Range<usize> {
    let start = (part.as_ptr() as usize).saturating_sub(whole.as_ptr() as usize);

    start..start + part.len()
}

pub fn candidates(path: &Path) -> Result<Vec<Candidate>, String> {
    let file = Arc::new(node::read(path)?);
    if is_pdb_without_program(&file) {
        return Ok(vec![Candidate::Problem(Problem::NoPdbFunctions)]);
    }
    let archive = Archive::parse(&file).map_err(|error| error.to_string())?;

    let mut candidates = Vec::new();
    for object in archive.objects() {
        let object = match object {
            Ok(object) => object,
            // The other architectures of a fat file stay usable. A thin file is its only object.
            Err(_) if file.starts_with(&FAT_MAGIC) => {
                candidates.push(Candidate::Problem(Problem::UnparseableSlice));
                continue;
            }
            Err(error) => return Err(error.to_string()),
        };
        let format = match object.file_format() {
            FileFormat::Elf => Format::Elf,
            FileFormat::MachO => Format::Macho,
            FileFormat::Pdb => Format::Pdb,
            _ => continue,
        };
        if !matches!(
            object.kind(),
            ObjectKind::Executable | ObjectKind::Library | ObjectKind::Debug
        ) {
            continue;
        }

        if bun::is_compiled_bun_program(&mut object.data()) {
            candidates.push(Candidate::Problem(Problem::BunExecutable));
            continue;
        }
        candidates.push(match problem(&object, format) {
            Some(problem) => Candidate::Problem(problem),
            None => {
                // Chunk ids are case-sensitive in PostHog: ELF and PDB ids are lowercase and Mach-O
                // ids uppercase, as the SDKs report them.
                let debug_id = match format {
                    Format::Macho => object.debug_id().to_string().to_uppercase(),
                    Format::Elf | Format::Pdb => object.debug_id().to_string(),
                };
                let range = range_within(&file, object.data());
                Candidate::Valid {
                    debug_id,
                    binary: Binary::new(file.clone(), range, format, false),
                }
            }
        });
    }
    Ok(candidates)
}

// The compiler writes a PDB of types, such as vc143.pdb, beside the object files. Its stream for the
// description of the program is absent or empty, which symbolic reports as a corrupt file.
fn is_pdb_without_program(file: &[u8]) -> bool {
    const PROGRAM_STREAM: msf::StreamIndex = msf::StreamIndex(3);

    file.starts_with(PDB_MAGIC)
        && msf::PDB::open(Cursor::new(file)).is_ok_and(|mut pdb| {
            pdb.pdb_information().is_ok()
                && match pdb.raw_stream(PROGRAM_STREAM) {
                    Ok(stream) => stream.is_none_or(|stream| stream.is_empty()),
                    Err(error) => matches!(error, msf::Error::StreamNotFound(_)),
                }
        })
}

// symbolic says that every PDB has symbols and debug info. A stripped PDB keeps only the public
// functions, and a DLL that exports a table of static functions has only private ones. The private
// ones take longer to read, so they come second.
fn names_a_function(pdb: &PdbObject<'_>) -> bool {
    pdb.symbols().next().is_some()
        || pdb
            .debug_session()
            .is_ok_and(|session| session.functions().any(|function| function.is_ok()))
}

fn problem(object: &Object<'_>, format: Format) -> Option<Problem> {
    if let Object::Pdb(pdb) = object {
        if !names_a_function(pdb) {
            return Some(Problem::NoPdbFunctions);
        }
    } else if !object.has_debug_info() {
        let compressed = format == Format::Macho
            && object
                .data()
                .windows(COMPRESSED_DWARF_MARKER.len())
                .any(|window| window == COMPRESSED_DWARF_MARKER);
        return Some(if compressed {
            Problem::CompressedDwarf
        } else {
            Problem::NoDebugInfo
        });
    }

    // symbolic derives a debug id from the contents of an ELF without a build id, which no SDK
    // can reproduce when the program runs, so the code id decides for ELF.
    let unidentified =
        (format == Format::Elf && object.code_id().is_none()) || object.debug_id().uuid().is_nil();
    unidentified.then_some(match format {
        Format::Macho => Problem::MissingUuid,
        Format::Elf => Problem::NoBuildId,
        Format::Pdb => Problem::NoPdbGuid,
    })
}

// A zip with the binary as `dwarf` and the sources after it, in the container of its format. PostHog
// reads a PDB from the container of ELF files.
pub fn pack(
    binary: &Binary,
    sources: Option<&SourceFiles>,
    folder: Option<&Path>,
) -> Result<Container> {
    let mut buffer = Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buffer);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);

        zip.start_file(DWARF_ENTRY, options)?;
        zip.write_all(binary.data())?;
        if let Some(sources) = sources {
            sources::add_to_zip(&mut zip, sources)?;
        }
        zip.finish()?;
    }

    let data = buffer.into_inner();
    let container = match binary.format {
        Format::Macho => write_symbol_data(AppleDsym { data })?,
        Format::Elf | Format::Pdb => write_symbol_data(ElfDebugInfo { data })?,
    };

    Container::write(&container, folder)
}

#[cfg(test)]
pub(crate) mod test_support {

    const ET_EXEC: u16 = 2;
    const EM_X86_64: u16 = 0x3e;
    const SHT_PROGBITS: u32 = 1;
    const SHT_STRTAB: u32 = 3;
    const ELF_HEADER_SIZE: u64 = 64;

    fn section_header(name: u32, kind: u32, offset: u64, size: u64) -> Vec<u8> {
        let mut header = Vec::with_capacity(64);
        header.extend_from_slice(&name.to_le_bytes());
        header.extend_from_slice(&kind.to_le_bytes());
        header.extend_from_slice(&[0; 16]);
        header.extend_from_slice(&offset.to_le_bytes());
        header.extend_from_slice(&size.to_le_bytes());
        header.extend_from_slice(&[0; 24]);
        header
    }

    pub(crate) fn elf_with_bun_section(bun: &[u8]) -> Vec<u8> {
        let names = b"\0.bun\0.shstrtab\0";
        let names_offset = ELF_HEADER_SIZE + bun.len() as u64;
        let headers_offset = names_offset + names.len() as u64;

        let mut file = vec![0x7f, b'E', b'L', b'F', 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        file.extend_from_slice(&ET_EXEC.to_le_bytes());
        file.extend_from_slice(&EM_X86_64.to_le_bytes());
        file.extend_from_slice(&1u32.to_le_bytes());
        file.extend_from_slice(&[0; 16]);
        file.extend_from_slice(&headers_offset.to_le_bytes());
        file.extend_from_slice(&0u32.to_le_bytes());
        file.extend_from_slice(&(ELF_HEADER_SIZE as u16).to_le_bytes());
        file.extend_from_slice(&[0; 4]);
        for value in [64u16, 3, 2] {
            file.extend_from_slice(&value.to_le_bytes());
        }
        file.extend_from_slice(bun);
        file.extend_from_slice(names);
        file.extend(section_header(0, 0, 0, 0));
        file.extend(section_header(
            1,
            SHT_PROGBITS,
            ELF_HEADER_SIZE,
            bun.len() as u64,
        ));
        file.extend(section_header(
            6,
            SHT_STRTAB,
            names_offset,
            names.len() as u64,
        ));
        file
    }

    // A compiled Bun program, and the plain Bun runtime, whose section is empty.
    pub(crate) fn compiled_bun_elf() -> Vec<u8> {
        elf_with_bun_section(&crate::bun::test_support::bun_app())
    }

    pub(crate) fn bun_runtime_elf() -> Vec<u8> {
        elf_with_bun_section(&[0; 64])
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{bun_runtime_elf, compiled_bun_elf};
    use super::{candidates, Candidate, Problem, PDB_MAGIC};

    const APP_PDB: &[u8] = include_bytes!("../../test/pdb/bin/app.pdb");

    // Cuts the stream that describes the program to `size` bytes, at most a block. The compiler's PDB of
    // types keeps it empty. The stream directory lists the size of each stream, then the blocks of each.
    fn pdb_with_program_stream_of(size: usize) -> Vec<u8> {
        const PROGRAM_STREAM: usize = 3;
        let mut file = APP_PDB.to_vec();
        let u32_at =
            |file: &[u8], at: usize| u32::from_le_bytes(file[at..at + 4].try_into().unwrap());
        let field = PDB_MAGIC.len();
        let block_size = u32_at(&file, field) as usize;
        let directory_size = u32_at(&file, field + 12) as usize;
        let block_map = u32_at(&file, field + 20) as usize * block_size;
        let directory = u32_at(&file, block_map) as usize * block_size;

        let count = u32_at(&file, directory) as usize;
        let blocks = |stream: usize| {
            (u32_at(&file, directory + 4 + stream * 4) as usize).div_ceil(block_size)
        };
        let kept = size.div_ceil(block_size);
        let removed = (blocks(PROGRAM_STREAM) - kept) * 4;
        let first =
            directory + 4 + count * 4 + ((0..PROGRAM_STREAM).map(blocks).sum::<usize>() + kept) * 4;
        file.copy_within(first + removed..directory + directory_size, first);
        let size_at = directory + 4 + PROGRAM_STREAM * 4;
        file[size_at..size_at + 4].copy_from_slice(&(size as u32).to_le_bytes());
        let directory_size = (directory_size - removed) as u32;
        file[field + 12..field + 16].copy_from_slice(&directory_size.to_le_bytes());
        file
    }

    fn pdb_candidates(file: Vec<u8>) -> Result<Vec<Candidate>, String> {
        let path = std::env::temp_dir().join(format!("hog-worker-pdb-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, file).unwrap();

        let found = candidates(&path);
        std::fs::remove_file(&path).unwrap();
        found
    }

    #[test]
    fn a_pdb_with_a_cut_off_program_stream_is_unparseable() {
        assert!(pdb_candidates(pdb_with_program_stream_of(16)).is_err());
    }

    #[test]
    fn a_pdb_uploads_only_when_it_names_a_function() {
        for (case, file, usable) in [
            ("linked program", APP_PDB.to_vec(), true),
            (
                "resource DLL",
                include_bytes!("../../test/pdb/bin/resources.pdb").to_vec(),
                false,
            ),
            (
                "DLL with only static functions",
                include_bytes!("../../test/pdb/bin/callbacks.pdb").to_vec(),
                true,
            ),
            ("compiler types", pdb_with_program_stream_of(0), false),
        ] {
            let expected = match pdb_candidates(file).unwrap().as_slice() {
                [Candidate::Valid { .. }] => usable,
                [Candidate::Problem(Problem::NoPdbFunctions)] => !usable,
                _ => false,
            };
            assert!(expected, "{case}");
        }
    }

    #[test]
    fn a_compiled_bun_app_is_reported_and_the_bun_runtime_is_not() {
        for (case, file, reported) in [
            ("compiled app", compiled_bun_elf(), true),
            ("runtime", bun_runtime_elf(), false),
        ] {
            let path =
                std::env::temp_dir().join(format!("hog-worker-bun-{}", uuid::Uuid::new_v4()));
            std::fs::write(&path, file).unwrap();

            let found = candidates(&path).unwrap();
            std::fs::remove_file(&path).unwrap();
            assert_eq!(
                matches!(
                    found.as_slice(),
                    [Candidate::Problem(Problem::BunExecutable)]
                ),
                reported,
                "{case}"
            );
        }
    }
}
