#!/bin/bash
# Builds the PDB fixtures from src/. Run it with clang and lld-link on PATH.
# The PDBs name C:\src\app as their build folder, and no path of the machine that built them:
# -fdebug-compilation-dir sets it for the sources, and /pdbsourcepath for the linker's own record,
# which also holds the path lld-link was started by, so it must come from PATH.
# -gno-codeview-command-line leaves out clang's own command line, which holds include folders of
# this machine.
set -euo pipefail
cd "$(dirname "$0")"
OUT=$PWD/bin
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
rm -rf "$OUT"
mkdir -p "$OUT"
cp src/* "$BUILD/"
cd "$BUILD"
CC=(clang --target=x86_64-pc-windows-msvc -g -gcodeview -gno-codeview-command-line -O1 -ffreestanding -fdebug-compilation-dir='C:\src\app')
LINK=(lld-link /debug /nodefaultlib /Brepro '/pdbsourcepath:C:\src\app')
"${CC[@]}" -c cart.c main.cpp
"${LINK[@]}" /entry:mainCRTStartup /subsystem:console /out:app.exe cart.o main.o
# A DLL that holds only data, so its PDB names no function.
"${CC[@]}" -c resources.c
"${LINK[@]}" /dll /noentry /out:resources.dll resources.o
# A DLL that exports only a table of static functions, so its PDB names them but lists no public one.
"${CC[@]}" -c callbacks.c
"${LINK[@]}" /dll /noentry /out:callbacks.dll callbacks.o
mv app.pdb callbacks.pdb resources.pdb "$OUT/"
