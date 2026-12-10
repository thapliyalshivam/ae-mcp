# Security changes: bridge authentication

Status: fixed in bridge 1.1.0 and released in AE MCP 2.0.2.

## Release

| | |
|---|---|
| Commit | [`74e6c26`](https://github.com/thapliyalshivam/ae-mcp/commit/74e6c263df492b724337db35a31473163c9a37b5) |
| Release | [v2.0.2](https://github.com/thapliyalshivam/ae-mcp/releases/tag/v2.0.2), tagged on that commit |
| Installer | `AE-MCP-2.0.2.pkg`, built by CI from that commit. A copy is in [`releases/`](releases/AE-MCP-2.0.2.pkg). |
| SHA-256 | `6507f389d11c239a5043c811e8adce24ad5bae894bc9163fcd4f259b63e54317` |

The `.pkg` isn't signed, so macOS warns when it's installed. Check its SHA-256 against the one above with `shasum -a 256 AE-MCP-2.0.2.pkg`. The bridge inside it is identical to `aegp/prebuilt/` at that commit. Later releases include the fix too.

## The issue

A security review found that the AE MCP Bridge (`aegp/AEMCPBridge.cpp`) accepted any connection to `127.0.0.1:7391`. It had no token, no origin check and no client check. It split input into lines, skipped lines it couldn't parse, and ran any line that was valid JSON with `"type":"eval"`.

A web page could therefore send a plain-text `POST` to `http://127.0.0.1:7391`. The bridge skipped the HTTP header lines as unparseable and ran the JSON body as ExtendScript inside After Effects. A browser sends a simple text/plain POST without asking the server first. Any other local process could do the same.

The impact is reading, changing or deleting open projects. If After Effects' **Allow Scripts to Write Files and Access Network** setting is on, the impact also includes writing files and running shell commands as the user (`system.callSystem`).

The bridge itself doesn't need that setting. The message in `mcp/tools.js` that tells users to turn it on belongs to the AppleScript fallback. Some users will have it on, though, so the impact above is real for them.

The review asked for one of two fixes:

- a Unix domain socket with 0600 permissions, or
- a random token in a 0600 file that clients send in `hello`.

It also asked that any connection whose first line isn't JSON be dropped. This change implements the token, plus the first-line rule.

## What changed

### Bridge (`aegp/AEMCPBridge.cpp`, version 1.0.0 → 1.1.0)

**Token**
- Once the bridge has bound the port, it generates 32 random bytes with `arc4random_buf` and hex-encodes them.
- It writes them to `~/Library/Application Support/AE MCP/bridge-<port>.token`.
- The folder is created or reset to mode 0700. The file is written as a new 0600 file with `O_EXCL | O_NOFOLLOW` and renamed into place, so a planted file or symlink is never written through.
- The token changes on every After Effects launch, and the file is deleted when AE quits.
- The token is written only after a successful bind. A second After Effects that can't get the port doesn't overwrite the first one's token.
- If the token file can't be written, the bridge stays closed and reports why.

**Authentication gate**
- Every connection starts unauthenticated. Its first line must be a JSON `hello` with the right `token`, compared in constant time.
- A first line that isn't JSON closes the connection with no reply. This shuts out HTTP requests, whose first line is `POST / HTTP/1.1`.
- JSON that isn't a `hello`, or a `hello` with a missing or wrong token, gets one error reply (`auth: true`), and then the connection is closed.
- The bridge stops reading at the first refused line. A browser sends its headers and body in one packet, and lines after a refused one are never handled.
- The gate covers every request type, not only `eval`. `status` (which reveals pids and activity) and `setEnabled` (which could resume a paused bridge) are refused too.
- Before authentication, a first line over 4 KB closes the connection, and so does a connection that hasn't sent a `hello` within 5 s.
- The token is never included in `status`, replies or logs.

### Client (`shared/bridge-client.js`)

- The client reads the token file on every connect, so it picks up the new token after AE restarts, and sends it in `hello`.
- `AE_MCP_TOKEN_FILE` overrides the path. It must be set for both AE and the client.
- If the bridge refuses the token, the client records the reason and emits `authError`.

### Panel and MCP tools (`panel/app.js`, `mcp/tools.js`)

When the token is refused, the panel and `ae_status` show the reason, not the generic "not reachable".

### Tests (`aegp/test/bridge.test.js`, `aegp/test/run.sh`)

The harness uses its own token file under `aegp/build/test/`, so it never touches the real one. New cases:

- An HTTP `POST` with an eval body, sent in one write, is closed without a reply and nothing runs.
- An `eval` sent as the first line is refused, and a second `eval` in the same write isn't read.
- `status` and `setEnabled` sent before authenticating are refused.
- A `hello` with no token, with a token one character off, or with one character too many is refused. In each case an `eval` in the same write doesn't run.
- A 64 KB first line is dropped, and so is a connection that sends nothing.
- The token file is mode 0600 and holds 64 hex characters.
- A client with the wrong token reports why, instead of "not reachable".
- After all of the above, the bridge's activity log shows no eval from a refused connection.
- `run.sh` fails if the token file is still there after the bridge stops.

The existing protocol tests still run, now authenticated.

### Docs

`ARCHITECTURE.md` (new **Authentication** section, protocol table, safety model), `README.md`, `CLAUDE.md` and `.claude/rules/bridge.md`.

## Verification

| Check | Result |
|---|---|
| Bridge compiles with `-fsanitize=address,undefined` and `-Wall -Wextra -Wshadow` | Passes. No new warnings. |
| Bridge C++ runs under the test suite (`npm run test-bridge`, After Effects SDK 25.6, ASan/UBSan) | Passes |
| The old bridge (`e1d17a0`), built the same way, gets a text/plain HTTP `POST` with an eval body | It runs the eval (`echo:pwned`, logged with label `attack`). This reproduces the finding. |
| The same tests against the old bridge | Fail at the first attack test: the bridge keeps the HTTP connection open and runs the eval. |
| Release build (`npm run update-bridge`) | Built universal (arm64 + x86_64), tests passed, `aegp/prebuilt/` updated |
| JS client and new tests, run against a Node stand-in bridge that applies the same rules | Pass |
| The same tests against a stand-in with no authentication | Fail, as they should. This shows the tests detect the hole. |

The real bridge passes the tests, and the old one fails them, so the tests detect the hole and the new C++ closes it.

## Installing

Install the bridge, panel and Claude Code plugin together. Old clients are refused by the new bridge. In `auto` mode an old MCP server falls back to AppleScript without saying so. After installing, `ae_status` should report the bridge, not osascript.

## What remains

- **Processes running as the same user** can read the token file. This is out of scope, because such a process can already read and change the user's files and projects. The 0600 file keeps out other users' processes.
- **CEP remote-debug port (8800).** Development installs open it through `.debug`. Release builds leave `.debug` out, so they don't.
- **Loopback only.** The bridge still binds to `127.0.0.1` alone, so nothing off the machine can reach it.
