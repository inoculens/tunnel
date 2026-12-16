# Agent instructions

## Commits and pushes (applies to every commit)

- Author and committer for every commit: `sebaptcd <dev@sebastian.ghiveci.com>`.
  Set it before committing:
  `git config user.name sebaptcd && git config user.email dev@sebastian.ghiveci.com`
- Never commit as Claude or any AI agent: no `Claude <noreply@anthropic.com>`
  identity, and no `Co-Authored-By: Claude`, `Claude-Session:` or other AI
  attribution trailers in commit messages.
- Never sign commits (no GPG/SSH signature). Disable signing in the repo
  before committing: `git config commit.gpgsign false`
  (the cloud environment's global config otherwise signs with an agent key,
  which GitHub shows as "Unverified").
- Push all changes to `main`.
