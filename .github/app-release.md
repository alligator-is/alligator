The desktop app of Alligator, version {version}, as an alpha: still in development, errors are possible.
The command `alligator` is in every installer and also here as a single file.

**Which file?**

| System | File |
|---|---|
| Windows 10 or 11 | `Alligator_{version}_x64-setup.exe` |
| Debian 12, Ubuntu 22.04 or newer | `Alligator_{version}_amd64.deb`: `sudo apt install ./Alligator_{version}_amd64.deb` |
| Fedora | `Alligator-{version}-1.x86_64.rpm`: `sudo dnf install ./Alligator-{version}-1.x86_64.rpm` |
| only the command | `alligator-…`; under Linux make it executable first: `chmod +x alligator-…` |

There is none for macOS yet; the command can be built there with `cargo install`.

**Windows warns:** the installer has no paid signature, so SmartScreen shows a blue window. Compare the
checksum first; then "More info" and "Run anyway" starts it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Updates:** the app does not look for new versions yet. The next one will be on this page.

**Licenses:** Alligator is under MIT or Apache-2.0. The licenses of the software of others in the app are in
the installer and in the app under Help, those of the command in `alligator-….licenses.txt`.
