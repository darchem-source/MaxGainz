#!/bin/sh
# Netlify "ignore" command (wired in netlify.toml). Netlify runs it before every
# build: exit 0 = SKIP the build, any other exit = build.
#
# Every build costs credits on the free plan, so:
#   1. Deploy Previews are built only for release/* branches: one preview per
#      release, not one per PR or per fix.
#   2. Any build is skipped when nothing the site needs to run changed since
#      the last build — only docs/, tests/, tools/, supabase/, *.md or
#      .gitignore. (Those are repo files: SQL is run by hand in Supabase, tools
#      and tests run locally.)
# Anything unexpected — no previous build, an unknown commit, git failing —
# means BUILD, so a real change can never be skipped by accident.
#
# Netlify sets: CONTEXT (production | deploy-preview | branch-deploy),
# HEAD (branch name), COMMIT_REF (this commit), CACHED_COMMIT_REF (commit of the
# last build in this context). Gate 39 runs this script against a scratch repo.

if [ "${CONTEXT:-}" = "deploy-preview" ]; then
  case "${HEAD:-}" in
    release/*) ;;
    *) echo "netlify-ignore: skip — previews only for release/* branches (this is '${HEAD:-?}')"; exit 0 ;;
  esac
fi

base="${CACHED_COMMIT_REF:-}"
head="${COMMIT_REF:-}"
if [ -z "$base" ] || [ -z "$head" ] || [ "$base" = "$head" ]; then
  echo "netlify-ignore: build — nothing to compare against"; exit 1
fi
if ! git cat-file -e "$base^{commit}" 2>/dev/null || ! git cat-file -e "$head^{commit}" 2>/dev/null; then
  echo "netlify-ignore: build — previous build's commit not available"; exit 1
fi

git diff --quiet "$base" "$head" -- . \
  ':(exclude)docs' ':(exclude)tests' ':(exclude)tools' ':(exclude)supabase' \
  ':(exclude)*.md' ':(exclude).gitignore'
rc=$?
if [ "$rc" -eq 0 ]; then
  echo "netlify-ignore: skip — only docs/tests/tools/supabase/markdown changed"; exit 0
fi
echo "netlify-ignore: build — site files changed"; exit 1
