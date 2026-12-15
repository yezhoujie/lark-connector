# The daemon, groups and bindings, environment

`lark-connector` below means `node <skill dir>/dist/cli.mjs`.

## Contents

1. What the daemon is
2. Starting it (and how not to)
3. Status, stop, lifecycle
4. Groups and bindings
5. Messages from the phone when no question is pending
6. Attachments, the media directory and the daily sweep
7. Environment variables and files
8. The per-project state file
9. Language of the fixed wording

## 1. What the daemon is

One resident process holds the **only** Feishu connection (a WebSocket the SDK keeps open — no public
URL, no webhook, no inbound port) and the only copy of the state. It listens to every group bound to a
project, routes each incoming message either to the `ask` that is waiting for that project or (no
question pending) into the project's terminal pane, rewrites the card when a question is answered,
times out, or is cancelled, and pushes the alert cards it sends on its own initiative.

Everything else (`ask`, `notify`, `send-file`, `bind`, `unbind`, `rename`, `away`, `status`, `daemon
--status|--stop`) is a thin client that talks to the daemon over a local IPC endpoint and holds nothing.
The endpoint is a Unix domain socket on POSIX (`<home>/daemon.sock`) and a named pipe on Windows
(`\\.\pipe\lark-connector-<12 hex chars derived from the state directory>`; no file). `ask` keeps its
connection open until the answer arrives; if the daemon dies, the connection drops and `ask` exits 3 at
once. No silent hang. Only `setup` never talks to the daemon.

## 2. Starting it (and how not to)

`ask`, `notify` and `send-file` exit 3 and name the start command when the daemon is not running:

```
lark-connector: daemon is not running. Start it first: lark-connector daemon --detach
```

You may start it for the user. The only rule: **it must outlive you.**

| where you are | do this |
|---|---|
| anywhere (macOS, Linux, Windows, inside or outside herdr) | `lark-connector daemon --detach`: starts the daemon in its own session with stdout and stderr appended to `<home>/daemon.log`, waits up to 10 s for the endpoint to answer, prints `daemon: started in the background, pid N (log <home>/daemon.log)` (rc 0). `away on` runs exactly this for you when nothing is listening |
| a terminal the human keeps open | `lark-connector daemon` (foreground): prints `lark-connector daemon: pid N, listening at <endpoint>, connecting to Feishu in the background` and stays; Ctrl-C stops it cleanly |

**Never** start it as a background job of your own shell, under a Monitor, in a subagent, or with `&`
in a tool call: those die with your session, and every message the human sends afterwards is lost
without any error on their side.

What can go wrong at start (foreground: one stderr line and that exit code; `--detach`: the line lands
in the log and `--detach` reports `daemon started but did not answer within 10 s; see the log: <home>/daemon.log`, rc 3):

| stderr / log line | rc | meaning |
|---|---|---|
| `socket path <home>/daemon.sock is N bytes, over this platform's limit of M; set LARK_CONNECTOR_HOME to a shorter directory` | 4 (foreground and `--detach` alike; `--detach` says it before spawning anything, no 10 s wait) | the state directory is too deep for a Unix socket path (M = 104 on macOS and the BSDs, 108 on Linux; never on Windows, where the endpoint is a named pipe). Checked before the credentials, so it shows with no credentials too (§7) |
| `no Feishu app credentials found. Run lark-connector setup first (or set LARK_CONNECTOR_APP_ID / LARK_CONNECTOR_APP_SECRET)` | 4 | nothing in any credential layer (§7) |
| `daemon is already running` | 3 (foreground) · 0 (`--detach`, nothing started) | something already answers on the endpoint |
| `cannot read the bindings file <home>/bindings.json: <error>` + `Fix or move it; it is left untouched.` | 4 | the file exists but is not readable JSON; the daemon never replaces it with an empty one |
| `lark-connector: warning: LARK_CONNECTOR_MEDIA_TTL_DAYS=<value> is not a whole number of days; using 7` | (warning only) | the retention setting was ignored, §6 |

## 3. Status, stop, lifecycle

```
lark-connector daemon --status   # rc 0 + two lines:
                                 #   daemon: pid N  connected true  connection connected  pending questions 0  bound projects 1  started 2026-09-15T04:03:11.902Z
                                 #   media: ttl 7 days, 0.0 MB in 0 files (as of last sweep 2026-09-15T04:03:12.010Z)
                                 # a third line "  last error: <reason>" while Feishu is not reachable
                                 # rc 1 (on stderr): "lark-connector: daemon: not running", or "lark-connector: daemon: no answer (<reason>)"
lark-connector daemon --stop     # rc 0 "daemon: stopped" (or "daemon: was not running", which also removes a stale pid file)
                                 # rc 4 while a question is pending (see below); --force overrides
                                 # rc 3 "daemon: still answering 10 s after the stop request; see the log: <home>/daemon.log"
```

- **The daemon is up before it reaches Feishu.** It opens the IPC endpoint first and runs the Feishu
  handshake in the background: a failed attempt is recorded (`last error:`), retried after 5 s, then
  10, 20, 40, 60 s and every 60 s from there; the process never exits over it. Until `connected true`,
  the commands that need Feishu (`ask`, `notify`, `send-file`, `rename`, `unbind --dissolve`, and a `bind`
  that has to create or look up a group) answer rc 3 `not connected to Feishu (<last error>); the daemon keeps retrying, try again shortly`;
  `ping`, `status`, `unbind`, `away off`, `bind --chat` and `--stop` work regardless. Once the first
  handshake succeeded the SDK's own reconnect takes over: a dropped connection shows as `connected false`
  with `last error: the connection to Feishu dropped, reconnecting` until it is back.
- `--status` is a probe over the endpoint (5 s). `connection` is the SDK's own state word
  (`connecting` until the first handshake, then `connected`, …); `connected` is the daemon's yes/no.
- **`--stop` refuses while a question is pending** (rc 4):
  ```
  lark-connector: 1 question(s) still pending on the phone. Stopping the daemon now turns those cards into "⚠️ Cancelled" — a dead card for the human.
  Wait for the answer, or do it anyway: lark-connector daemon --stop --force
  ```
  With `--force` (or on SIGINT / SIGTERM / SIGHUP, which stop it the same way) every waiting `ask` gets
  rc 3 `the daemon is stopping; the question was sent but no answer will arrive this time`, each card is
  rewritten to `⚠️ … · Cancelled` (3 s allowed per card, then it is left as it was), Feishu is
  disconnected, open IPC connections get 2 s to drain, and `daemon.sock` / `daemon.pid` are removed.
- Files under `LARK_CONNECTOR_HOME` (default `~/.lark-connector/`, directory mode 0700):

  | file | content |
  |---|---|
  | `daemon.sock` | the listening socket (POSIX); removed on exit. On Windows the pipe name vanishes with the process, no file |
  | `daemon.pid` | the daemon's pid; removed on exit |
  | `daemon.log` | one line per event, `<ISO time> <event> <JSON detail>` (ids, states, error codes; never message bodies, never credentials); stderr of a detached daemon lands here too |
  | `bindings.json` | every group ever bound, live and released (§4), minus those whose group no longer exists in Feishu — swept once a day (§6); mode 0600 |
  | `media/` | attachments the human sent, one subdirectory per group (§6) |

- A stale `daemon.sock` from a crash is removed at the next start (POSIX); a pid file with no daemon
  behind it is removed by `daemon --stop`.

## 4. Groups and bindings

The unit is the **project**: the git toplevel of the directory a command runs in, else that directory
(a worktree or a submodule is its own project). One project has **one live group** at a time; a group is
never shared by two projects. The group is created by the bot with the app owner invited, named
`<task> [<dir>]` (`[<dir>]` alone when no `--name` was given; `<dir>` is the project directory's name),
and its description is set to `lark-connector · <project root>` — that marker is how the group is found again
when the local records are gone. Task names are at most 60 characters (code points; longer exits 1
`task name: over 60 characters (code points), got N`).

`<home>/bindings.json` is written by the daemon only:

```json
{
  "bindings": [
    {
      "root": "/Users/me/work/my-project",
      "label": "my-project",
      "chatId": "oc_xxxxxxxx",
      "name": "payments refactor [my-project]",
      "paneId": "w1:p2",
      "claudeConfigDir": "/Users/me/.claude",
      "away": true,
      "lang": "en",
      "boundAt": "2026-09-15T04:03:11.902Z",
      "releasedAt": null
    }
  ]
}
```

| field | meaning |
|---|---|
| `root` / `label` | the project and its directory name (the `[label]` in card titles) |
| `chatId` | the Feishu group; the key — one entry per group |
| `name` | the group name as last set here; `null` when never set by us |
| `paneId` | the herdr pane phone messages are injected into; refreshed by every command run with `HERDR_PANE_ID` set (`ask`, `notify`, `send-file`, `bind`, `rename`, `away on|off`) |
| `claudeConfigDir` | the `CLAUDE_CONFIG_DIR` of the session in that pane, made absolute: where a claude there keeps its transcripts (§5). Refreshed together with `paneId` by those same commands when the caller has `CLAUDE_CONFIG_DIR` set; kept as it is otherwise; `null` until a command has reported one |
| `away` | remote mode switch as the daemon knows it (the stuck alert only polls `away` bindings) |
| `lang` | the project's language, set by `away on --lang` (or its fallback chain); every card the daemon renders for this project follows it (§9) |
| `boundAt` / `releasedAt` | ISO times; `releasedAt: null` marks the live group, a time means `unbind` let it go (kept so it can be offered back, until the group is gone from Feishu — §6) |

**How `bind` (and `away on`, which is `bind` + switch) picks the group** (the stdout lines quoted below
are `away on`'s; `bind` itself prints `✅ Already bound to Feishu group "…" (<root>)` / `✅ Took back … for <root>` /
`✅ Created … and bound it to <root>` / `✅ Bound to existing group oc_… (<root>)`, see [failures.md](failures.md) §8):

1. `--chat <id>` names a group outright — the escape hatch for a group the human created themselves, or
   for pointing a project back at its group after a reinstall. The group's name and description are
   updated to this project (`note: not connected to Feishu; the group's name and description were left as they are`
   when offline; `note: bound, but renaming the group failed: …` when Feishu refuses). Another project's
   live group is refused (rc 1 `group oc_… is the live group of another project (<root>); unbind it there first`);
   switching away from this project's own live group while a question is pending is refused like `unbind` (rc 4).
   The bot must be a member of the group: one it is not in is not in Feishu's list for it, and the
   next sweep (§6) forgets the record again. Switching away from a live group while remote mode is on
   for it sends that group a farewell card naming the new one (or a nameless version when Feishu could
   not say), before it is let go of, and the new group gets the same open card `away on` would have sent
   it directly — nothing while remote mode was off. Not connected, or either send failing, does not fail
   the `bind` itself; stdout then carries a trailing `(a group was not notified: the daemon could not
   send a card)` — a wording of its own, since a switch touches two groups and `bind` does not say which
   one went unnotified.
2. The project has a live group ⇒ it is kept (`Connected to Feishu group "…"`); `--name` renames it in the
   same call; `--reuse` / `--new` are ignored with a `note:`.
3. No live group ⇒ **candidates** are collected: groups this project released earlier (on record) plus
   groups in Feishu whose description is exactly this project's marker but that are on no record (a lost
   `bindings.json`). Looking through Feishu can fail (`note: could not look through the Feishu groups for earlier ones of this project (<error>); only local records were considered`).
   - candidates exist and neither `--reuse` nor `--new` was given ⇒ **rc 4**, the list on stderr
     (`<name>  released <time>  <chatId>`, `-` for a group that was never released locally) and
     `ask the user which to reuse (rename) or create new; rerun with --reuse <chatId> or --new`. The choice
     is the human's; relay the list.
   - `--reuse <chatId>` ⇒ that group becomes live again, renamed to `<task> [<dir>]` with the description
     re-pointed at this project (`Took back Feishu group "…"`). A `chatId` that is not a candidate exits 1.
   - `--new`, or no candidates ⇒ a new group is created (`Created Feishu group "…"`). The app owner must
     be recorded (rc 4 `nobody to invite into a new group (the app owner is not recorded). Use --chat <chat_id> to bind a group you created yourself.`
     otherwise: `setup --update` records it). Creation refused for a permission reason is rc 4, any other
     failure rc 3, both `creating the group failed: <error>` with the `setup --update` / `--chat` hint.

`unbind` (rc 1 `this project is not bound`; rc 4 `a question is still pending on the phone; answer it or wait for the timeout`)
sets `releasedAt`, switches `away` off on that binding, and makes the daemon stop listening to the
group; the group itself is untouched in Feishu. `unbind --dissolve` (same rc 1 / rc 4 refusals) asks
Feishu to dissolve the group (`im.v1.chat.delete`) and forgets the record either way. Either form sends
the group a farewell card first, while remote mode is still on for it and before the release / the
dissolve call — the plain form says the group is kept and can be reused, `--dissolve` that it is about
to be dissolved; nothing while remote mode was already off. Not connected (the plain form only —
`--dissolve` refuses outright when not connected, below) or the send failing does not block the unbind
itself — stdout then adds a trailing
`(the group was not notified: the daemon could not send the card)`:

- not connected to Feishu ⇒ rc 3 (`not connected to Feishu (<last error>); the daemon keeps retrying, try again shortly`), nothing changes; a plain `unbind` still works;
- Feishu dissolved it ⇒ rc 0, `Dissolved Feishu group "<name>"; the local record is removed.`;
- Feishu refused (the app can only dissolve a group it owns, or one it created when it has the
  `im:chat:operate_as_owner` scope) or the call failed ⇒ rc 4, stderr. A group the bot created itself
  (`away on`, `bind --new`) has the bot as its owner, so this branch is not taken for it: the dissolve
  succeeds and no extra scope is needed (verified against Feishu); it is the path for a human-made
  group adopted with `bind --chat`.
  `the Feishu group "<name>" was not dissolved: Feishu answered <code> <msg>. Dissolve it by hand in Feishu (…). The local record is removed.`
  (or `… was not dissolved: <error>. Dissolve it by hand in Feishu. The local record is removed.`) — the
  group is still there for the human to dissolve and the record is gone. The daemon then replaces the
  group's marker description (best effort, `dissolve.marker-cleared` / `dissolve.marker-failed` in the
  log) and the line ends with which it was: `The group's marker was cleared, so it will not be offered back.`
  or `The group's marker could not be cleared (<why>), so it will be offered back until it is dissolved.`
  — with the marker gone the group scan (step 3 above) no longer finds it; only a group whose marker
  could not be cleared is offered back again;
- a daemon started before this version answers as a plain `unbind` (no `dissolved` in the reply): rc 3
  `the running daemon predates --dissolve and has only let the group go (…)` naming the restart —
  the group was released, not dissolved, and the state file is written as after a plain `unbind`.

Both forms write `chatId: null, away: false` to the project's state file (§8). `rename "<task>"` renames the live group (rc 4
`this project has no live group; run lark-connector away on first`; rc 3 with Feishu's code when refused —
only the bot's own groups can be renamed freely, a human-made group only when its settings let every
member edit group info; codes 232002 / 232016 / 232011 get that hint appended).

`status` lists every binding: `bindings:` with one `  * <root>  <name>  <chatId>  away=<bool>  pane=<pane>` line
per live group (`*` marks the current project), then `released (take one back with away on --reuse <chat_id>; * marks this project):`
with `  <root>  <name>  <chatId>  released <time>` lines.

## 5. Messages from the phone when no question is pending

A message in a bound group with no question pending for that project is injected into the project's
terminal as one prompt: `[lark-connector remote] <text>` — the prefix is protocol and never translated; the
text after it is the human's, unchanged (attachments and voice notes are turned into text first, §6).
The target pane is the binding's `paneId`; when none was ever recorded, the daemon looks for a pane
whose agent runs in the project directory (`herdr agent list`, the focused one first). The prompt is
delivered with `herdr agent prompt <pane> "<text>"`; on success the daemon adds a `Get` reaction to the
human's message.

When it cannot be delivered, the human gets an orange **`⚠️ [<dir>] Not delivered`** card in the group
(`That message never reached the terminal: <why>`), and you see nothing:

| why | wording on the card (`en`) |
|---|---|
| no pane on record and none found | `No herdr pane is recorded for this project, so there is nowhere to deliver the message.` |
| herdr answered `agent_blocked` (your session sits on a prompt only a human can answer), or an `agy` pane shows a dialog herdr reported as idle or done (nothing is typed into it, no `Get`) | `The agent in the terminal is stuck on a prompt only you can answer and cannot take new input. Deal with it when you are back at the computer.` (when no `🔔` record is open, e.g. an agent other than Claude Code / Kimi CLI / Antigravity CLI; with a record open see the receipts under "Answering by number") |
| the screen of an `agy` pane herdr calls idle or done could not be read, so it could not be checked for a dialog (`screen_unreadable` in the log) | `The terminal screen could not be read to check whether the agent is stuck on a prompt, so this message was not sent. Send it again in a moment.` (no `Get`) |
| herdr answered `agent_not_found` / `pane_not_found` | `The recorded herdr pane is gone. Run lark-connector away on (or any lark-connector command) inside the project to record the pane again.` |
| `herdr` is not installed or not running | `This machine has no herdr, or herdr is not running; messages from the phone have nowhere to go.` |
| any other herdr error | `herdr refused the injection: <code> <message>` |

If the human tells you they sent something you never received, the receipt card on their phone and
`<home>/daemon.log` (`inject` events with the herdr code) are where to look.

**After the prompt: by the CLI in the pane.** `herdr agent prompt` only puts the text where the agent
will read it; when it gets read depends on the CLI, which the daemon takes from `herdr agent list`
(`agent` and `agent_status` of the target pane):

| target | what the daemon does after a successful prompt |
|---|---|
| `kimi` | presses `ctrl+s` (`herdr agent send-keys <pane> ctrl+s`): a kimi reads its queue only between turns, and this key pulls the text in without interrupting it; then the `Get` reaction. If the key is refused, the human gets an orange **`⚠️ [<dir>] Maybe not delivered`** card (`The message is in the agent's queue, but waking it failed (<code>); …`) — the text is queued but may not be read while the agent is busy — and `Get` is still added. |
| `agy` | presses `alt+m` (`herdr agent send-keys <pane> alt+m`): Antigravity CLI holds text sent while it is busy until its whole turn ends (its default `Queue` setting), and this key hands it over once the step it is on is done, without cancelling it; with nothing queued, idle or busy, the key changes nothing. Then the `Get` reaction. A refused key is handled as for `kimi` (the **`Maybe not delivered`** card, `Get` still added). |
| `claude`, `agent_status` = `working` | nothing is pressed, and the message gets the **queued reaction** (`StatusInFlight`, ✈️) instead of `Get`. Claude Code passes queued text to the model as soon as the tool call it is running finishes (the same turn), so the wait is at most one tool call. The human decides, per message, whether that is too long: **adding any other reaction to their own message** (`im.message.reaction.created_v1`) makes the daemon press `ctrl+enter` — Claude Code ≥ 2.1.276's *send-now* key, which **interrupts the current turn** (the running tool call is cancelled) and sends everything queued at once — then swap ✈️ for `Get` (a removal Feishu refuses — `queued.unmark-refused` — leaves both reactions on the message). A refused key leaves the reactions alone, keeps watching the entry, and sends the **`Maybe not delivered`** receipt (`The interrupt could not be sent (<code>). …`). The daemon's own ✈️ echoed back as an event, removals, and reactions on messages it is not watching are ignored. |
| `claude`, any other status · any other kind · no agent detected | nothing: `Get` as before. An idle claude reads the text at once; other CLIs are not exercised. |

The queued reaction needs the app to have the `im:message.reactions:read` scope and the
`im.message.reaction.created_v1` event (§4 of the README for how `setup` asks for them; an app set up
before they were added needs `setup --update`, or both added by hand in the developer console). Without them the reaction events never arrive: the message is still marked ✈️, but a reaction
on it does nothing, and ✈️ only becomes `Get` through the signals below.

**Swapping ✈️ for `Get` without the human doing anything.** Every 5 s (the same poll as the stuck alert)
the daemon looks for the moment claude read the entry:

- *Transcript.* Claude Code appends the queue's life to the session transcript,
  `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded cwd>/<session id>.jsonl` (one JSON object per line),
  as `"type":"queue-operation"` records: `enqueue` (with `content`, the injected line), `remove` with
  `"reason":"absorbed_mid_turn"` (with `content`; the entry was passed to the model after a tool call) and
  `dequeue` (no content; the whole queue went out as a turn — also what a `ctrl+enter` does). The daemon
  takes the session id from `herdr agent list` (`agent_session.value`) and finds the file by that name under
  `projects/` of, in turn: the `CLAUDE_CONFIG_DIR` the project's own calls reported (every `away on|off`, `ask`,
  `notify`, `send-file`, `bind` and `rename` run in a herdr pane carries the caller's, made absolute, and the
  binding keeps the last one along with the pane), the daemon's own `CLAUDE_CONFIG_DIR`, and `~/.claude`. It notes the file's size just before the prompt
  and reads only what is appended after it; a matching `remove` settles that message, a `dequeue` settles every
  watched message of that session. A claude whose turn is over while a background agent still runs ("Waiting
  for N background agent(s) to finish") is reported `working` by herdr yet takes the line at once as a new
  prompt, with no queue records at all: a `"type":"user"` record whose `message.content` is the line itself,
  or, for several lines, `\n\n<pasted_content id="…">\n<line>\n</pasted_content id="…">\n`. That record settles
  the message too (`queued.read … "why":"submitted"`); the tool result (array `content`) and the
  `queued_command` attachment that quote a line absorbed from the queue do not. A prompt or `remove` record
  settles one message: of two queued with the same text, the other waits for its own record. Other records
  change nothing — a `remove` without a reason or a `popAll` (the human took the queue back into the input
  box), a `remove` quoting another line. Since Claude Code 2.1.278, a pasted line's `content` arrives
  wrapped in `<pasted_content id="…">…</pasted_content id="…">` (a fresh id each time); the daemon strips
  that wrapper before comparing. **This is Claude Code's internal format, not a contract**: when
  the file is missing (`transcript.missing` in the log, once per session, with the `dirs` it searched) or its
  records change shape, ✈️ simply stays until the fallback below — injection and the send-now reaction are not
  affected. An
  `absorbed_mid_turn` record that, once unwrapped, quotes no pending message at all (not just a sibling's
  line) is logged once per message as `queued.unmatched` — never the text itself — the signal that the
  format has drifted again. To check it still holds on a machine:
  `grep -h '"queue-operation"' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl | tail -3` (run in the
  agent's session) should show `enqueue` / `remove` / `dequeue` records like the above, and
  `grep -h -F '"type":"user"' <transcript> | grep -F '"content":"[lark-connector remote] ' | tail -1` the last
  single-line prompt record (a multi-line one starts `"content":"\n\n<pasted_content`).
- *Fallback.* herdr reporting the pane as no longer `working` (`idle`, `done`): the queue is empty by
  then, so every watched message of that pane is settled.
- *Expiry.* A message with neither signal for 30 minutes (the pane is gone, or the transcript no longer
  matches) is forgotten (`queued.expired` in the log) and its ✈️ is **left as it is**: the daemon does not
  know the outcome and does not pretend to. It also watches at most 20 messages at once (oldest forgotten)
  and forgets all of them on restart; a reaction on a forgotten message does nothing.

**The stuck alert.** Every 5 s the daemon runs `herdr agent list` for the bindings that have `away: true`
and a pane, and skips any project with a question pending (it is looked at again once the question is
answered). Only a session in `blocked` (a permission prompt, a choice dialog — herdr's own judgement, plus
an agy dialog herdr misses, read from the screen as below) triggers anything; idle and finished sessions never do. Outside herdr `paneId` is never recorded, so nothing is polled.

- A pane whose agent is not `claude`, `kimi` or `agy` gets the plain orange **`🔔 [<dir>] waiting for you`**
  card (terminal title and pane id) and nothing more, when its status changes *to* `blocked` from a status
  seen on an earlier poll. A pane already blocked when first seen (or when remote mode is switched on) gets
  none.
- A `claude`, `kimi` or `agy` pane (source: `src/blocks.ts`, `src/screen.ts`) that is `blocked` with no open card
  for the prompt it shows gets one — including a pane first seen already blocked (Claude Code's start-up
  trust prompt) and a pane already blocked when remote mode is switched on, which gets exactly one card.
  The daemon reads the screen (`herdr agent read <pane> --source visible`; herdr does not let a blocked pane
  be read beyond what is visible) and classifies it, as below. While a card is open the screen is read again
  on every poll (5 s): a different prompt pushes its own card (or is redirected, if it is a question) and
  only then turns the old one into `Expired · the prompt changed, see the new card`; a screen that cannot
  be read or made out changes nothing that round. Claude Code's unattended-session countdown
  (`⚠ Claude Code will automatically block this request in 1:22, …`, `deny` up to Claude Code 2.1.312;
  redrawn every second) does not make a prompt different: the time left is not compared, so the card stays
  open while it counts down. The line is recognised by its frame alone (a warning sign starting it, `Claude
  Code will automatically`, one word, `this request in`, the time), so another verb or other words after the
  time are covered as well, wherever a narrow pane folds it.

  Antigravity CLI draws its dialogs differently (`>` for the cursor, a `↑/↓ Navigate · …` hint row, the
  dialog's title on the line above its rule, a start-up trust check with no rule at all); the parser reads
  each CLI's own form.

  **herdr does not report every agy dialog as `blocked`.** As observed on 2026-12-15 (Antigravity CLI 1.5.30,
  herdr 0.9.5 with its `agy` detection manifest `2026.10.05.1`), a file-write approval (`Allow creation of this
  file?`, hint row `↑/↓ Navigate · f full diff`) is reported `done`. So for an `agy` pane of a project with
  `away: true`, and only for such a pane, the daemon reads the screen whenever herdr reports it `idle` or
  `done`: a dialog's hint row (`↑/↓ Navigate · …`) below the last rule on screen (anywhere, with no rule)
  makes the pane count as `blocked` (the slash-command menu, whose hint row ends `tab Complete`, does not);
  a screen that cannot be read makes it count as `unknown` for that round, which changes nothing. From there
  it is the flow below: the card, the answer by number, the check after the key. The injection checks for
  itself, remote mode on or off: before typing a phone message into an `agy` pane herdr calls `idle` or
  `done`, the daemon reads that one pane, and with a dialog up, or a screen it cannot read, it types nothing
  and sends a receipt instead (the `agent_blocked` and `screen_unreadable` rows of the receipt table above):
  a dialog would take the message's characters as key presses and its Enter as a yes. Claude Code and Kimi
  CLI panes are never read while herdr reports them idle. To see whether herdr itself still misses the
  prompt: in a scratch directory, switch agy to the `default` mode (shift+tab until the status line reads
  `Mode:default`), ask it to create a file with its file-write tool (not the shell), and while `Allow creation
  of this file?` is on screen run the command below. Its `state:` line reads `blocked` once herdr sees the
  prompt; anything else means it is still missed. Its `manifest:` line names the detection rules in use.

  ```bash
  herdr agent explain <pane>
  ```

- *A question* (`AskUserQuestion` / Kimi's question form / Antigravity CLI's, the dialog whose hint row ends
  `esc Skip`): no card. The daemon presses Esc, looks at the pane once a second for up to 20 s until it leaves
  `blocked`, then injects the redirect line through the usual channel (`[lark-connector remote] Remote mode is
  on and the human is away, so your question prompt was cancelled. Ask the same question again with the
  agent-lark skill's ask command so it reaches their phone.`), so the question arrives as an `ask` card.
  Antigravity CLI's form skips one question per Esc (`Question 1/2` → `Question 2/2` → gone): while the daemon
  waits, a question page not pressed yet gets an Esc of its own (at most 10 more for one form); a page already
  pressed (a slow redraw, or a form sending a page back) gets nothing more. If the pane is still blocked after 20 s (or Esc is
  refused), the prompt is pushed as a card after all, which says it is the agent's own question form and
  cannot be answered from the phone (a number sent to it gets a receipt saying the same); later polls that
  still find the same question leave that card as it is (no second Esc).
- *Any other prompt* (permission, trust check, or one that cannot be told apart): the daemon pushes the
  `🔔` card with the prompt text and opens **one record per project** (in memory; a project never has two
  cards open, which replaces the old 60 s cool-down). A prompt whose options are numbered on screen is
  shown as is; otherwise the card adds a numbered list. A screen the daemon cannot parse shows its last
  lines and says to go back to the computer; numbers are then not pressed. A card that could not be sent
  is retried by the next poll.

**Answering by number.** While a record is open, a group message that is just digits is a key press;
this comes after "an `ask` is pending, the message is its answer" and before injection, so with an `ask`
pending nothing changes. Before any key the daemon reads the screen again: if the prompt changed, no key
is sent, the old card turns `Expired` and a card for the new screen is pushed; if the screen cannot be
read, no key is sent and the card stays (receipt below). A numbered prompt gets the digit key; an unnumbered
one gets arrow keys from the current cursor position plus Enter. Then the pane is checked at 1, 2.5 and 5 s
(a look that finds an empty herdr list or a screen it cannot make out proves nothing and waits for the
next one): back to `idle` / `working` / `done` ⇒ the message gets a `DONE` reaction and the card turns
green `Resolved · you picked N on the phone`; a different prompt ⇒ the new card is pushed first, and only
if that succeeds the old one becomes `… next step is on a new card`; unchanged after 5 s ⇒ the
receipt below. A digit sent when the prompt was already dealt with at the terminal presses nothing,
injects nothing, gets a `SILENT` reaction and the card becomes `Resolved · handled in the terminal`. A
prompt dealt with at the computer while no message arrives is noticed by the poll and its card turns the
same way. `away off`, `unbind` and a group switch discard the record and turn the card into
`Closed · remote mode is off` — also a card that was still on its way to Feishu at that moment.

Receipts (the same kind of receipt card as above, sent to the group), wording in `en`:

| when | wording |
|---|---|
| a non-number while a record is open, the prompt readable | `The terminal is sitting on a prompt; reply with a number to choose.` |
| the prompt's options cannot be made out | `The options of this prompt cannot be made out; deal with it at the computer.` |
| a number while the previous choice is still being handled | `The previous choice is still being handled; please wait.` |
| a number the prompt does not have | `There is no option <n>.` |
| the keys were pressed but the prompt did not change within 5 s | `The keys had no effect; deal with it at the computer.` |
| herdr refused the keys | `The keys were refused: <why>` |
| the screen cannot be read right now | `Could not read the terminal screen just now; reply with the number again in a moment.` |

## 6. Attachments, the media directory and the daily sweep

Images, files, video and voice notes the human sends are downloaded before injection into
`<home>/media/<12 hex chars per group>/<epoch ms>-<file name>` (a voice note becomes `…-audio-<epoch>.opus`)
and listed one per line as `[saved: <absolute path>]`, then `(attachments saved locally)` (or
`(I sent attachments; they are saved locally)` when the message had no text). A download that fails is
logged and skipped, so the line count can be lower than the attachment count.

A voice note is also transcribed (Feishu's speech recognition, opus, up to 60 s). A voice message on its
own is injected as the transcript, plain (the `<audio …/>` placeholder is stripped, nothing marks the text
as spoken); when the message also carries text, the transcript follows it as `(voice transcript) <text>`.
When Feishu refuses, the injected line carries the
code and message and names the two likely causes (missing `speech_to_text:speech` scope · a free-plan
tenant, which cannot call speech recognition at all); when the call succeeds but nothing was recognised,
`(N voice message(s) received but nothing was recognised in the audio. …)`. The `[saved:]` line is
there in every case.

Retention: at start and every 24 h the daemon deletes files under `media/` older than 7 days
(`LARK_CONNECTOR_MEDIA_TTL_DAYS=<days>`; `0` keeps every file), then the directories left empty;
symlinks are never followed. `daemon --status` reports the setting and what the directory held at the
last sweep. `send-file` may send anything from this directory back (the media directory is on its
allowlist), which is how a file the human sent can be returned edited.

The same daily sweep — and once right after the first successful handshake — also prunes
`bindings.json`: every record, live or released, whose group is not in the list of groups the bot is
in (`im.v1.chat.list`, read page by page through the raw client) is forgotten. A group the bot was
removed from counts as gone, like a dissolved one. Rules:

- nothing is removed unless the list was read in full: not connected, a page Feishu refused
  (`code` ≠ 0), a page with `has_more` but no `page_token`, more than 100 pages, or a thrown call
  each skip the round with `bindings.sweep-skipped {reason}` in the log;
- a live record whose project has a question pending is kept this round (`bindings.sweep-pending`);
  a released record goes regardless, a question never lives on it;
- a live record that goes takes the group off the allowlist and sets `chatId: null` in the project's
  state file (§8) — the `away` switch is left as it was, so the next `ask` exits 4 as not bound instead
  of the agent silently falling back to the terminal;
- the round is logged as `bindings.swept {removed, kept, roots}`.

`bind` / `away on` looking for a group to offer back read the same list and forget the released
records of that project that are gone before listing candidates, so a dissolved group is not offered
between two daily sweeps (§4). `daemon --status` does not report the bindings sweep.

## 7. Environment variables and files

| variable | default | effect |
|---|---|---|
| `LARK_CONNECTOR_HOME` | `~/.lark-connector` | the daemon's state directory (§3). `--home <dir>` (or `--home=<dir>`, anywhere on the command line) sets it for that command and for a daemon it starts, and the interactive `setup --reuse` handed to a new pane is given it explicitly. With the Unix-socket transport the path has a limit (`<home>/daemon.sock` at most 104 bytes on macOS and the BSDs, 108 on Linux): the daemon refuses to start over it (rc 4, `socket path … is N bytes, over this platform's limit of M; set LARK_CONNECTOR_HOME to a shorter directory`, §2 — on Node 22 the platform would otherwise silently truncate the path to the limit and bind a different file, which is why this check runs before anything else; Node 23+ fails with `EINVAL`), `daemon --detach` and `away on` say the same before spawning anything, and every other command answers rc 3 with the same sentence instead of `connect EINVAL` (`status` shows it as `daemon: cannot run here (…)`); `away off` still switches the local state off. Windows (named pipe) has no such limit |
| `LARK_CONNECTOR_APP_ID` / `LARK_CONNECTOR_APP_SECRET` | – | app credentials from the environment, for one process: a runtime override that wins over the stores (below). The only way to supply credentials besides `setup` |
| `LARK_CONNECTOR_OWNER_OPEN_ID` | – | the app owner's `open_id` when credentials come from the environment; needed to create groups and for `--urgent` (`setup` records it in the store on its own, from the QR registration or from the probe of a reused app) |
| `LARK_CONNECTOR_STORE` | `keychain` where one is usable, else `file` | where `setup` writes: `keychain` (macOS Keychain · Windows DPAPI-encrypted file `<config>/credentials.dpapi` · Linux `secret-tool`), `file` (`<config>/credentials.json`, mode 0600), `none` (this run only) |
| `LARK_CONNECTOR_KEYCHAIN` | `lark-connector` | the keychain service name (`security` on macOS, `secret-tool` on Linux) |
| `LARK_CONNECTOR_MEDIA_TTL_DAYS` | `7` | retention of `<home>/media/`; `0` = keep everything (§6) |
| `LARK_CONNECTOR_OFFLINE` | – | testing / offline only: `1` makes `setup` refuse to contact Feishu (rc 3 `offline: refusing to contact Feishu (LARK_CONNECTOR_OFFLINE=1 is set)`) before the QR registration or the credential probe; the test runner sets it so no test can register an app by accident. Not for normal use |
| `XDG_CONFIG_HOME` | `~/.config` (`%AppData%` on Windows) | `<config>` above is `$XDG_CONFIG_HOME/lark-connector` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | where Claude Code keeps session transcripts (`projects/*/<session id>.jsonl`, §5). Read from the **caller's** environment by every command run with `HERDR_PANE_ID` set, and kept on the binding with the pane; the daemon searches that dir first, then the one in its own environment, then `~/.claude`. Until the project's agent has made a call, a claude started with another `CLAUDE_CONFIG_DIR` than the daemon's is not found, and its ✈️ is swapped for `Get` only on the idle fallback |
| `HERDR_ENV`, `HERDR_PANE_ID` | set by herdr | detected, not configured: `HERDR_PANE_ID` is recorded on the binding as the injection target and is the pane a handed-off `setup --reuse` reports back to; `HERDR_ENV=1` is what `status`, `away on` and `setup --reuse` mean by "inside herdr" |

Credentials are resolved in this order, highest first; `status` shows which layer won and marks every
layer (`✓` present, `·` absent):

1. `LARK_CONNECTOR_APP_ID` / `LARK_CONNECTOR_APP_SECRET` in the environment
2. the OS keychain (what `setup` writes by default)
3. `<config>/credentials.json` (what `LARK_CONNECTOR_STORE=file`, or a platform without a keychain, writes; a warning is printed when its mode is looser than 0600)

Nothing else is read: no env file, no unprefixed `LARK_*` names. The App Secret is typed by the human
into the interactive `setup` (echo off) and never travels through argv (`ps` shows argv to every user on
the machine), a file the CLI writes other than the stores above, or any output — a probe error that
quotes it is printed with the secret masked as `***`.

## 8. The per-project state file: `<project root>/.lark-connector/state.json`

Written by the CLI, read by the agent and by whatever rule the user keeps about remote mode; the
daemon writes it in one case only (a live group found gone during a sweep, §6). Project root as in §4.
The directory carries its own `.gitignore` (`*`), so git never sees it and the project's own
`.gitignore` is not touched.

| field | written by | meaning |
|---|---|---|
| `away` | `away on` (`true`) · `away off` / `unbind` (`false`) | the human is away and wants decisions on the phone |
| `chatId` | `bind` / `away on` (the group) · `unbind` / the daemon's sweep of a group gone from Feishu (`null`) | the group this project is bound to right now |
| `target` | every write | the project root, informational |
| `updated` | every write | UTC time, ISO 8601 |

`bind` and `away on` create the directory; `away off`, `unbind` and the daemon's sweep only update a
file that already exists, so a project that never used the channel gets no directory. `away status` prints the file in
words (`remote mode: on  group: oc_…`; `This project has never used lark-connector (no .lark-connector/state.json)`
when there is none); `away status --json` prints it verbatim, or `{"away":false,"chatId":null,"target":"<root>","updated":""}`
when there is none. The file is not checked against the daemon: `status` is the command that asks the
daemon. Writes are atomic (temp file + rename) but unlocked. No credential and no pane id is ever
written here.

## 9. Language of the fixed wording

- **Cards**: the project's language is set once, by `away on` — a global `--lang zh|en` on that call, else
  `LARK_CONNECTOR_LANG`, else the system locale, else `en` — and recorded on the binding (`lang` above).
  Every card the daemon renders for this project follows it from then on: the on/off cards, the farewell
  an `unbind` or a group switch sends and the open card such a switch sends the new group, an `ask`
  card's wording (section labels, `← recommended`, hints, `Submit`, confirm dialogs, `Answered` /
  `Timed out` / `Cancelled`), the receipt (§5) and the stuck alert (§5). **Before any `away on`, `en`.**
  Neither `ask` nor `notify` takes a `lang` of its own any more: an unknown `lang` key in either JSON is
  ignored, the same as any other field validation does not know about. A `notify` card has no fixed
  wording at all either way (title and body only).
- **Everything the agent reads** — CLI stdout and stderr, validation reports, `note:` lines, the injected
  text, `help` — is English only, and nothing in the environment changes that.
- **`setup`** prints every line in Chinese and English side by side, since a human is at the terminal for it.
- The `[<dir>]` prefix in card titles, the `[lark-connector remote] ` injection prefix and the `[saved: …]` /
  `(voice transcript)` / `(reply to: …)` / `(follow-up) …` lines are protocol, not wording.
