# Plan format

`board_post_plan` takes `items`: the next 10 to 15 things to do, top first.

Each item:

| Field | Required | Meaning |
| --- | --- | --- |
| `key` | yes | Your stable id for it, like `cards#1416`. The same key is the same item across plans. |
| `title` | yes | One line a person can read at a glance. |
| `role` | no | Which role should pick it up: `dev`, `language`, ... Dev and language runs look for their role. |
| `link` | no | Where the work lives, such as the issue URL. |
| `detail` | no | A sentence or two of why, if the title doesn't say it. |

Example:

```json
[
  { "key": "cards#1245", "title": "Finish the studio's front-door gate", "role": "dev", "link": "https://github.com/org/repo/issues/1245" },
  { "key": "cards#1319", "title": "Fix the memory-hungry tables", "role": "dev" },
  { "key": "owner-1a2b3c4d", "title": "Look at the theme again" }
]
```

Keys that start with `owner-` are items the owner added on the board. Keep them in your plan; when one turns into code work, file an issue for it and keep the same key.

The reply lists notes about your plan (for example, a pinned item you ranked elsewhere) and the plan as it now stands. Read the notes.
