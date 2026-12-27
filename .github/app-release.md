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

**New since 0.2.0**

- **Please change nodes in Go that listen over QUIC:** the other side could end the program by breaking off a
  connection at the wrong moment. TCP and the other languages are not affected.
- **Services call each other by name:** a method has the running node at hand, a node takes over new tokens while it
  runs and says 14 days before one ends. A service can run on several servers under one name.
- **Projects in Git:** everybody makes a test network of their own with `alligator new network dev`.
- **Fast data:** a method with `"delivery": "fast"` sends its items one by one over QUIC between Rust and Go. A lost one
  is not repeated and holds up nothing, e.g. for positions or measured values. Everywhere else they come over the
  connection as before.
- **New services** in Rust and Go listen over QUIC beside TCP. Open the port for UDP too.
- **App:** a node gets a zone, such as `ch`, under its permissions.
- **Faster:** the ready-made command for Linux handles almost four times as many calls under high load.
- **Back sooner:** after a change of the network, and when a program over QUIC was killed and starts again. A method that
  is described as `"idempotent": true` is called once more when the connection breaks off.
- Requests for finding nodes also use the HTTP proxy that is set.

**Together with the second alpha** (`0.2.0`, `2.0.0-alpha.2`)

Old and new nodes connect and call each other. Two things to know:

- `"metadata": 2` in `node.json` is an error now; that level was planned, but never built. Take out the line, or write `1`.
- Between an old and a new node, fast data comes over the connection like everything else.

**Windows warns:** the installer has no paid signature, so SmartScreen shows a blue window. Compare the
checksum first; then "More info" and "Run anyway" starts it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Updates:** the app does not look for new versions yet. The next one will be on this page.

**Licenses:** Alligator is under MIT or Apache-2.0. The licenses of the software of others in the app are in
the installer and in the app under Help, those of the command in `alligator-….licenses.txt`.
