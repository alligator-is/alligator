# my-app

An app for the computers of your users. Every installation is a node of its own with its own key.
It calls `my-service.hello` at the service that invited it, and offers `my-app.show` itself.

## Start

1. The service creates an invitation, one for each installation:

   ```
   alligator invite create --group users --net --node NODE_DIR
   ```

2. The app accepts it at its first start, here in the folder of the app. Without one it asks for it.

   ```
   PREPARE
   RUN ali1…
   ```

3. From then on it starts without the invitation: `RUN`

The invitation counts once and for 24 hours. Whoever has it can redeem it: give it only to the user,
best over a messenger with end-to-end encryption. With `--confirm` the service waits until somebody
there agrees (`alligator invite confirm`).

## While developing

In a project `alligator dev` starts this app together with the services, and again after each change.
The first time it gets the invitation itself. The data of this installation is then in
`networks/dev/.apps/my-app` of the project; without that folder the app starts afresh. Which service
it calls stands in `project.json` under `apps`. It gets no input from the terminal there.

## The data folder

Settings, key and rights of an installation are in the data folder of the user, not here:

| System | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\my-app` |
| macOS | `~/Library/Application Support/my-app` |
| Linux | `~/.local/share/my-app` |

- Do not copy the folder to another computer: two nodes with the same key disturb each other. Every
  installation gets an invitation of its own.
- Without the folder the app starts afresh and needs a new invitation; also when the address of the
  service changes.
- A second installation on the same computer, to try things out: `WITH_DATA <folder> ali1…`

## Code

| File | Content |
|---|---|
| `MAIN_FILE` | the app in the terminal; your user interface takes its place |
| `APP_FILE` | data folder, accepting the invitation, start, calls to the service |
| `METHODS_FILE` | the methods of the app; a service in the same language can offer them as well |

Test: `TEST`

## May the service call the app?

At first nobody may. To allow it to the service that invites the app:

1. In `APP_FILE`, in the text for `access.datalog`, remove the two slashes in front of
   `group_prefix`. For an installation that is already there, the same line is in the file
   `access.datalog` in the data folder.
2. Create the invitation with `--mutual`.

Delicate methods should still ask the user each time.
