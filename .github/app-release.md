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

**New since 0.3.0**

- **Please change all your nodes.** Many mistakes are fixed in how rights end, in relays and in QUIC, for example:
  - A running stream now ends when its permission expires or is revoked, and an expired permission admits nobody.
  - Your contacts now hear for sure that one of your devices is lost. Before, the message could get lost, and they went
    on trusting the device.
  - One other node alone can no longer hold back revocations, and one alone can no longer use up a relay for the others.
  - A peer that opens many streams over QUIC and sends nothing costs far less memory.
- **Partners:** with a mandate, a partner can give their own people access themselves, within limits you set and for at
  most a year. You can take it back at any time: `alligator partner`, or in the app under Access.
- **App:** Access is simpler. Devices, invitations and groups come first, everything technical is under "Advanced". The
  app renews a permission before it ends, changes the groups of a single device, and is dark by default.
- **Renaming methods:** a service can offer a method under its old name for a while. The command, the app and the files
  of `alligator types` say what it is called now.
- **Fast data:** `"queue"` in the description of a method lets several items wait, for example the pieces of a picture,
  and `"ordered": false` also takes items that were overtaken.
- **`alligator dev`** starts the apps of a project too. The functions of `alligator types` take the name of a service.
- **Direct again sooner** after a change of the network, and a relay names the current addresses of a node at once.
- **Limits:** a node can say that the permissions of a root must end within so many days (`--max-days`).

**Together with the third alpha** (`0.3.0`, `2.0.0-alpha.3`)

Old and new nodes connect and call each other. Three things to know:

- An old node refuses the permissions that a partner has issued. Change the nodes that partners call first.
- An old node does not start with `maxDays` in its `node.json`.
- In the libraries, a few functions for revocations have other parameters. Programs that only offer and call methods do
  not use them.

**Windows warns:** the installer has no paid signature, so SmartScreen shows a blue window. Compare the
checksum first; then "More info" and "Run anyway" starts it.

**Checksums** are in `SHA256SUMS`. Windows: `Get-FileHash <file>`; Linux: `sha256sum -c SHA256SUMS --ignore-missing`.

**Updates:** the app does not look for new versions yet. The next one will be on this page.

**Licenses:** Alligator is under MIT or Apache-2.0. The licenses of the software of others in the app are in
the installer and in the app under Help, those of the command in `alligator-….licenses.txt`.
