![orca-board showing fake items with two bots selected and a card details modal open](docs/screenshot.png)

# orca-board

A kanban board of Orca bot items for your own machine. It shows what every bot is working on, in five columns: Needs you, In progress, Waiting, Planned and Done. It refreshes every 12 seconds, and you can add a card for Chief from the board itself.

- Drag a column by its grip to reorder it, hide columns from their headers, and bring them back from the Columns button; the order is remembered in the browser.
- Use Hide bots in the header to hide a bot's cards; hidden bots stay hidden even when the filter selects them.
- Done shows items finished in the last 24 hours, by their close time, so a later comment does not bring an old item back. Canceled items are hidden. The button in the Done header collapses the column to its title and count, and the board remembers that choice in localStorage. Clear in the Done header hides the Done cards showing at that moment; cards finished after that still show, and the board remembers that moment in localStorage.
- Each card shows the title, the owning bot's initials avatar and name, the item's ID next to the bot's name (the bot's name plus its item number, for example `Eng-Lead #16`), the assignee when it differs from the owner, the last change time, and the linked PR when there is one.
- A `Depends on:` line in a card's description shows as a blocked label on the card, a clickable chain in its details, and Ready-next ordering in Planned.
- Click a card, or focus its title and press Enter or Space, to open its details: status, owner and the item's ID, assignee, done means, description, linked PRs and other links, and the history and comments, newest first. Close it with Esc, the close button or a click outside. The PR link on a card opens the PR instead.
- Filter by one or more bots, or pick All to see every bot. Column counts follow the filter. The choice is kept in the URL (`?bot=atlas,nova`) and in localStorage, so it stays after a reload. When both are set, the URL wins. Old `?bot=<name>` links still work, and names of bots that no longer have items are ignored.
- The **Decisions** count in the header spans every bot and column, hidden ones included. It counts each Needs you item and each open item assigned to you once, even when an item is both. Click it to see those items oldest first; a row opens the normal details, and closing the view puts the board back as it was.
- The **Stale** count in the header shows open work that has not moved for more than the chosen number of days (7 by default), across every bot. Cards with a running worker, an active wait, an open or draft pull request, a Needs you status, or a snooze that has not returned yet never show, and a snooze that returned recently counts from its return time. A card whose only time is its creation time does not show until it has real activity or a snooze return in the past. Click it to see those cards most stale first, with their last activity; a row opens the normal details, and closing the view puts the board back as it was. The days box in the view changes the cut-off for this browser only, and 0 turns the stale view off.
- Click **New card** (top right) to add a card for Chief: a title (required) and optional details in markdown. On save the server creates the item for Chief and tries to wake Chief straight away (see [Adding a card](#adding-a-card)). Editing or closing an existing item still isn't possible from the board.
- When a card is in Needs you and the bot asked a question, you can answer right on the card or in its details: pick one of the option buttons, or type a short answer and click **Submit**. The answer is recorded on the item, the item moves to In progress, and the bot picks it up (see [Answering a card](#answering-a-card)).
- The server runs the Orca CLI. The browser only calls `/api/items` and `/api/items/<id>`; the writes are the `POST /api/items` above and posting an answer to `/api/items/<id>/answers`, and they only accept requests from your own machine.

The screenshot uses the fake data in `fixtures/items.json`.

## Set it up with a prompt

Copy this prompt and paste it to your agent.

```text
Set up this board and bot team for me, step by step.

1. Set up the board app from this repo. Run bun install, then bun run dev. Open the board in your browser and confirm it loads.
2. Connect the board to my own Orca work data. Check the server reads my bots and their items and shows them on the board. Use the fake fixture first if live data is not ready.
3. Make helper bots with plain roles. A lead plans work, checks proof, and routes cards. Builders do one coding task each. A reviewer checks diffs and test results. A QA checker tests the result like a user.
4. Give each bot a short instruction file. Write its job, the proof it must show (tests run, build output, or a screenshot), and what it must never do without my approval (deploy, spend money, publish, or delete hard to restore work).
5. Route all work as board cards: new work in Planned, then In progress, Waiting, Needs you, and Done. Put a short done checklist on each card (what must be true, how to prove it, what to link).
6. Keep secrets, tokens, and private data out of the repo and out of cards. Use test data for practice runs. Stop and ask for approval before any live, paid, public, or hard to undo action.
7. Prove it works. Open the board, make one small test card, run one small task from start to finish, and check the proof on the card before you call it done. Report what passed, what failed, and what you did not run.
Stop and ask me if a step is unclear or a tool is missing. Do not skip steps.
```

## Requirements

- [Bun](https://bun.sh) 1.3 or newer
- The Orca CLI on this machine (not needed for tests or the fixture)

## Run it

```sh
bun install
bun run dev
```

Open http://127.0.0.1:4317. The server listens on 127.0.0.1 only.

For a production build:

```sh
bun run build
bun run start
```

`start` runs from `dist/`, because the built server finds its client files from the working directory. Give `ORCA_BOARD_FIXTURE` as an absolute path there.

To run against the fake fixture instead of the CLI:

```sh
ORCA_BOARD_FIXTURE=fixtures/items.json bun run dev
```

### On this machine: the launchd service

On this machine the board runs as a launchd service, so the commands above are only for development.

- Label: `dev.sethrose.orca-board`
- Plist: `~/Library/LaunchAgents/dev.sethrose.orca-board.plist`
- It starts at login and, with KeepAlive, restarts if it exits.
- Log: `/tmp/orca-board.log`

To deploy a change, pull `main` in this repo, rebuild, restart the service, and check that it answers:

```sh
git pull origin main
bun run build
launchctl kickstart -k gui/$(id -u)/dev.sethrose.orca-board
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4317/
```

The last command should print `200`.

Do not start the board with `nohup` or `bun run start` while the service is loaded. A second copy fights the service for port 4317. For development, run `bun run dev` on another port instead, for example `PORT=4318 bun run dev`.

## Environment variables

| Name                        | Default                                         | What it does                                                                         |
| --------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `ORCA_CLI`                  | `$ORCA_CLI_COMMAND`, then `orca`                | Path or name of the Orca CLI.                                                        |
| `ORCA_CLI_TIMEOUT_MS`       | `20000`                                         | How long one CLI call may take before the board shows an error.                      |
| `ORCA_READ_TIMEOUT_MS`      | `25000`                                         | How long a full read (bot list and every page) may take before it is stopped.        |
| `ORCA_BOARD_FIXTURE`        | unset                                           | Path to a JSON array of `orca bot item list --json` pages. Skips the CLI.            |
| `ORCA_BOARD_WAKE_URL_FILE`  | `~/.config/orca-board/wake-url`                 | File read on each new card to get Chief's wake URL. Tests point this at a temp file. |
| `ORCA_BOARD_DETAIL_FIXTURE` | `item-detail.json` next to `ORCA_BOARD_FIXTURE` | Path to fake item details, keyed by item id. Used only with `ORCA_BOARD_FIXTURE`.    |
| `PORT`                      | `4317`                                          | Port to listen on.                                                                   |

## How it reads items

`orca bot item list --everyone` still needs `--bot`, so the server runs `orca bot list --json` and then, for each bot:

```sh
orca bot item list --bot <name> --everyone --all --json --limit 100 [--cursor <c>]
```

It follows `--cursor` until there are no more pages. Results are cached for 5 seconds so several open tabs share one read. If the CLI fails or times out, the board keeps the last good data and shows the error.

Opening a card's details runs one read-only command for that item:

```sh
orca bot item show --id <id> --json
```

## Adding a card

Click **New card**, give it a title (required) and, if you want, details in markdown, then click **Save card**. The server creates an Orca item owned by Chief, with your title as its title, your details as its description, and the done-means "Chief routes it and links the work":

```sh
orca bot item add --title <text> [--description <markdown>] --done-means "Chief routes it and links the work" --for bot:Chief --json
```

It then reads the wake URL from `~/.config/orca-board/wake-url` (read fresh on each save, so changing the file needs no restart) and, when the file has a URL, sends Chief one POST with this JSON:

```json
{ "bot": "Chief", "number": 123, "title": "Example title" }
```

- If that POST succeeds, the board says: "Saved. Chief has been woken."
- If the wake file is missing or empty, or the POST fails or times out, the card is still saved and the board says: "Saved. Chief will pick it up at the next sweep."

The server listens on 127.0.0.1 only, and the save endpoint also rejects any request that did not come from this machine. The wake URL itself lives only in that file on this machine; it is never shown on the board.

## Answering a card

On a Needs you card with a pending question, the card and its details show the question, a button for each option the bot offered, and a short text box. Picking an option sends that option's text; typing and clicking **Submit** sends the typed text. The server records it as a comment on the item and moves the item to In progress, the same end state as answering in Orca, so the owning bot picks the answer up:

```sh
orca bot item set --id <uid> --comment <answer> --status in-progress --json
```

Like a save, the write runs as the owning bot's home chat (its id passed only to that CLI call), and the endpoint only accepts requests from your own machine. An answer sent from the board is recorded on the item as a comment by the owning bot's session and moves the item to In progress, so the item history credits the bot rather than naming you as the comment author. In fixture mode the answer is kept in memory only: nothing is written and no bot is woken.

## Tests

```sh
bun test
bun run lint
```

The tests use only the fake fixture and a fake CLI runner, so they do not need Orca. Parsing, grouping and filtering live in `src/board.ts`, apart from the server (`src/server.ts`) and the UI (`src/client/`).

## Automation runs

Open an item whose links include an automation and expand its row in the details. Nothing loads until you expand it. The panel shows the automation's schedule and state, its latest run's outcome and time, and the failure summary when the latest run failed:

```sh
orca automations show --id <id> --json
orca automations runs --id <id> --limit 5 --json
```
