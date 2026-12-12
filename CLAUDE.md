# CLAUDE.md

## Git

- Claude is not allowed to commit. Never run `git commit` (or anything that creates commits, such as `git merge`, `git rebase`, `git cherry-pick` or `git push`) in this repository, even when asked to "finish up" a task. Leave changes in the working tree for the author to review and commit.

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), recorded as a `Status:` line in each issue file. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
