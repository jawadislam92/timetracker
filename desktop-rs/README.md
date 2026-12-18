# SA Track desktop (Rust)

The Windows tracker rebuilt with Tauri 2. All tracking runs in Rust; the screen
is a small React page. The Electron app in `../desktop` is separate and unchanged.

## Work on it
- `npm install`, then `npm run ui:dev`: the screen in a browser with demo data
  (`?theme=light|midnight`, `?login`, `?offline`, `?clock=break_start`).
- `npm run dev`: the real app against `http://127.0.0.1:8095`.
- `npm test`: Rust tests.
- `npm run build`: `src-tauri/target/release/sa-track.exe`. Uses the live site.
- `npm run installer`: the same, plus the installer in `src-tauri/target/release/bundle/nsis`.
  Needs Tauri's NSIS tools (downloaded from GitHub the first time). It installs for one
  Windows user, beside the Electron app, and takes over its shortcut and `timetracker://` links.

For safe testing set `SATRACK_URL` (server) and `SATRACK_DATA_DIR` (settings and queue).

## Where things are (`src-tauri/src`)
- `session.rs`: the clock and its rules. No I/O, fully tested.
- `core.rs`: start, stop, sync, screenshots; `handle()` is what the screen can call.
- `queue.rs`: work saved per person until the server has it.
- `store.rs`: settings; the token and saved password are encrypted by Windows.
- `api.rs`: the server's `/api/desktop/*` endpoints.
- `win/`: input counts, screenshots, active window, inventory, start with Windows.

## Rules worth keeping
- A break never resumes by itself, even if it began during an idle pause.
- Only counts of key presses and clicks are kept, never which keys.
- Reminders count only time at the PC with the clock stopped, so an empty chair gets none.
- Nothing on screen animates forever. The app is open all day.
- Never point this app at the Electron update feed (`latest.yml`): it would
  replace itself with the Electron app.

## Not built yet
Code signing (Windows warns about an unknown publisher), automatic updates, Mac.
