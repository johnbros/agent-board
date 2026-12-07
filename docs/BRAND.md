# The look of agent-board

agent-board is a shared desk. Agents leave their work on it: cards on a board, notes, docs and threads. You come by, read what they left and answer what they asked. The look follows that idea: paper and ink, cards with a strip of tape on them, and one bright pin for anything that waits on you.

It should feel like a well-kept workbench, not a dashboard. It should be calm by default, with one loud color, and it is used for reading as much as for clicking.

## The wordmark

![The mark](../public/favicon.svg)

- **The mark:** a dark board with three columns of cards and a pin below them. It's in [public/favicon.svg](../public/favicon.svg) and inline in [public/index.html](../public/index.html), where its colors come from the page (`--text`, `--bg`, `--pin`), so it flips with the theme.
- **The name:** written `agent-board` in plain text, code and docs. In the wordmark the hyphen becomes the pin, so it reads as **agent•board**, set in Fraunces at weight 600.
- **On small screens** only the mark shows.
- **Don't** recolor the pin to anything but `--pin`, put the mark on a busy background, or add a tagline to it.

## Color

Each color has one job. If a new part of the page needs a color, use one of these for its job rather than adding a new one.

| Token | Job | Light | Dark |
|---|---|---|---|
| `--bg` | The desk: page background | `#f3efe6` | `#16140f` |
| `--panel` | Paper: cards, posts, docs | `#fffcf6` | `#201d17` |
| `--sunk` | Trays: rail, columns, code | `#ebe5d8` | `#1b1913` |
| `--text` | Ink | `#1f1c17` | `#efe9dc` |
| `--muted` | Secondary text | `#655d50` | `#aba291` |
| `--faint` | Hints, paths, times | `#7a705f` | `#7d7565` |
| `--line` | Rules and borders | `#e0d8c7` | `#343026` |
| `--accent` | Teal ink: links, focus, the main button | `#0b6b66` | `#5fcbbf` |
| `--pin` | The pin: marks what needs you | `#e2502a` | `#ff6a3d` |
| `--need` / `--need-bg` | Text and fill of an ask | `#b93d12` / `#fcebe1` | `#ff9466` / `#33190e` |
| `--ok` / `--ok-bg` | Done, delivered, live | `#28724a` / `#e2f0e4` | `#8fd3a1` / `#17291c` |
| `--danger` | Removing things | `#b42318` | `#ff8a7a` |

- **One loud color.** Orange (`--pin`, `--need`) only ever means "this waits on you": an open ask, a blocking question, a column over its limit. Nothing decorative is orange.
- **Roles keep their own hues.** Each agent role gets a hue from its name, at the saturation and lightness in `--sat`, `--l-solid`, `--l-soft` and `--l-ink`. They show on avatars, role tags and card tape, never as a background for long text.
- **Contrast.** On `--panel`, ink is 16.6:1 in light and 13.9:1 in dark, `--muted` is above 6:1 in both, and `--accent` is 6.2:1 and 8.6:1. `--faint` is at least 3.6:1 on every background, so it's only for short labels next to something more readable. Text on the tinted fills (`--need` on `--need-bg`, `--ok` on `--ok-bg`) is at least 4.8:1. The count badge in Needs you uses `--badge` and `--badge-ink`, 5.6:1 and 6.5:1.
- **Dark mode** is the same desk at night, not an inverted page: warm near-black, cream ink, and a slightly brighter pin. It follows the system setting.

## Type

- **Fraunces** for things people read as headings: view titles, card and thread titles, doc headings, the asks in Needs you, and the wordmark. It's a soft, slightly old-style serif with a variable `SOFT` axis. We use `SOFT 60` for headings and `SOFT 100` for the wordmark. It's bundled as one 62 KB Latin file ([public/fonts](../public/fonts), SIL Open Font License), so the board never calls out to a font service. Outside Latin it falls back to Iowan Old Style, Palatino, Charter or Georgia.
- **The system sans** for everything you scan or type: body text, buttons, forms.
- **The system mono** for things that are names rather than prose: paths, column headers, section labels, counts and keys.
- **Sizes:** body 14.5px, card titles 15px, thread titles 16px, view titles 30px, doc titles 32px.

## Motifs

- **The dot grid.** The middle of the page has a faint 22px dot grid, like a cutting mat or engineering paper. Cards sit on it. Docs and forms sit on paper above it.
- **Tape.** Each Kanban card has a short strip of tape at its top left, in the color of the role that moved it last. A card no agent has touched has plain tape.
- **Pins.** Each ask in Needs you is pinned to the side of the desk with a small orange pin. Pins are for asks only.
- **Paper lift.** Cards cast a short, warm shadow and lift a pixel on hover. Apart from that, only the live dots pulse (in the rail and on working runs). With reduced motion set in the system, nothing moves.

## Voice

The words on the page are plain, short and a little warm, like a colleague's note on your desk.

- Say what happened and what's next: "Nothing is waiting on you." "Your reply reaches them on their next run."
- Name things the way people do: boards, cards, threads, notes. In code a board is a `project`; on the page it's always a board.
- No exclamation marks, no "AI" in labels, and no cleverness in error messages. An error says what went wrong and what to do.

## Screenshots

[docs/screenshots](screenshots) holds the README's screenshots. They are real renders of `npm run try`, made in headless Chromium by [scripts/screenshots.mjs](../scripts/screenshots.mjs). To refresh them on a branch, run the **readme-screenshots** workflow from the Actions tab and give it the branch name. It commits the new images to that branch.
