The command `alligator`, version {version}, as a single file. It is built from the same source as the crate
`alligator-is-cli` of this version. Alligator is still in development, errors are possible.

**With [cargo-binstall](https://github.com/cargo-bins/cargo-binstall):** `cargo binstall alligator-is-cli@{version}`

**By hand:**

| System | File |
|---|---|
| Windows 10 or 11 | `alligator-x86_64-pc-windows-msvc.exe` |
| Linux, x86_64 | `alligator-x86_64-unknown-linux-musl` |
| Linux, ARM64 (e.g. Raspberry Pi with a 64-bit system) | `alligator-aarch64-unknown-linux-musl` |

Rename the file to `alligator` (Windows: `alligator.exe`) and put it into a folder of your `PATH`. Under Linux, make
it executable first: `chmod +x alligator`. The files for Linux need no library of the system, so they run on
every distribution, also on Alpine.

There is none for macOS yet; there, `cargo install alligator-is-cli@{version}` builds it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Licenses:** Alligator is under MIT or Apache-2.0. Those of the software of others in the command are in
`alligator-….licenses.txt`.
