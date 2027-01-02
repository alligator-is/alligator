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

**New since 0.4.0**

- **Invitations:** after you accept an invitation, the first call now works at once. Before, it could rarely happen that
  it waited ten seconds and then failed, when a connection was being made at that very moment.
- **Fast data on a slow line:** streams of fast data, for example the pieces of a picture, keep to what the line can
  take, and a program can ask how much that is and whether the line is too slow. Items no longer get lost only because
  the way is long.
- **A first connection over QUIC** is made sooner.
- **Two more limits** for streams of fast data: wrong confirmations from the other side can no longer make this side
  use much memory, and a repeated announcement costs no more time.
- **The command `alligator`** in the installers is `2.0.0-alpha.6` with these limits.

The app itself looks and works as before.

**Together with older alphas** (app `0.4.0`, `2.0.0-alpha.4` and `2.0.0-alpha.5`)

Old and new nodes connect and call each other. The correction for invitations is in the library, so nodes that run
elsewhere get it with `2.0.0-alpha.6`.

**Windows warns:** the installer has no paid signature, so SmartScreen shows a blue window. Compare the
checksum first; then "More info" and "Run anyway" starts it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Updates:** the app does not look for new versions yet. The next one will be on this page.

**Licenses:** Alligator is under MIT or Apache-2.0. The licenses of the software of others in the app are in
the installer and in the app under Help, those of the command in `alligator-….licenses.txt`.
