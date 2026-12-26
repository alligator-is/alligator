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

**New since 0.1.0**

- **Network key:** a network can change its key while it runs, `alligator network renew` or in the app under
  Access. Whoever is excluded stays outside, the others get the new key by themselves.
- **QUIC** beside TCP for nodes in Rust and Go: with an address like `/ip4/0.0.0.0/udp/4100/quic-v1` in `listen`.
  It is off without one. Nodes in Node.js go on using TCP.
- **App:** shows whether a connection is direct or over a relay, keeps connections open, and edits the addresses,
  the proxy and the web pages of a node. The system asks before the web part of the app may use a file or a program.
- **Many mistakes are fixed** in rights, invitations, the discovery of nodes and in what a stranger can make a node do.
  Please change all your nodes to this version.

**Together with the first alpha** (`0.1.0`, `2.0.0-alpha.1`)

Old and new nodes connect and call each other, but:

- They no longer find each other over pkarr or in the DHT of their own network. mDNS and fixed addresses go on working.
- An old node cannot read an invitation or a record that names an address with QUIC. Switch QUIC on when all are new.
- Tokens with `matches`, `+`, `intersection` or `union` in a check are refused now; no version of Alligator writes such tokens.
- A token issued before is renewed only by the device that issued it.
- `alligator run` ends cleanly on SIGTERM in new projects. In one from the first alpha, take over the change of
  `main` from a new project (`alligator new`), and add the lines `renewals.todo` and `*.tmp` to `.gitignore`.

**Windows warns:** the installer has no paid signature, so SmartScreen shows a blue window. Compare the
checksum first; then "More info" and "Run anyway" starts it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Updates:** the app does not look for new versions yet. The next one will be on this page.

**Licenses:** Alligator is under MIT or Apache-2.0. The licenses of the software of others in the app are in
the installer and in the app under Help, those of the command in `alligator-….licenses.txt`.
