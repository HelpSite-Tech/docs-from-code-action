# HelpSite docs from code

Keep your HelpSite help center current as your app changes. Your coding agent (Claude Code, Cursor, Codex) suggests article updates in the same pull request that changes the app. This Action:

- **On a pull request:** lists that branch's suggested edits in one comment, each linked to its review in HelpSite.
- **On a push to your production branch:** finds the pull requests it shipped and accepts their suggested edits (`on-ship: accept`), or leaves them for a person (`on-ship: leave`). A suggestion whose article was edited in the meantime always waits for a person.

The pull requests a push shipped include feature PRs inside a release PR, and the PRs that cherry-picked commits came from. A commit with no PR of its own is matched by its `(cherry picked from commit …)` line, a squash commit's `(#123)`, or a commit with the same message, author and author date in one of the 100 most recently updated merged PRs. If two different commits match, neither PR is shipped and the run log says so; accept those suggestions in HelpSite.

Set it up from HelpSite: **Settings → Docs from code** creates the keys and gives you one prompt for your coding agent, which adds this workflow for you.

```yaml
name: Help center

on:
  pull_request:
    types: [opened, reopened, synchronize, closed]
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  help-center:
    runs-on: ubuntu-latest
    steps:
      - uses: HelpSite-Tech/docs-from-code-action@v1
        with:
          api-key: ${{ secrets.HELPSITE_GITHUB_KEY }}
          site-id: 123
          production-branch: main
          on-ship: leave
```

| Input | Default | |
|---|---|---|
| `api-key` | | A HelpSite API key for the site: read only for `leave`, read and write for `accept`. |
| `site-id` | | Your HelpSite site id. |
| `production-branch` | `main` | A push here ships the pull requests it contains, including the feature PRs inside a release PR. |
| `on-ship` | `leave` | `accept` or `leave`. |
| `api-base` | `https://api.helpsite.com/v1` | |
| `github-token` | `${{ github.token }}` | Used to comment on pull requests. |

Suggestions are matched by their `source_key`, which your agent sets to `github:<owner>/<repo>@<branch>:<article id>`. Pull requests from forks are skipped, because they can't read your secrets.

Development: `node --test`. No dependencies.
