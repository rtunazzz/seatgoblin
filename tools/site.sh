#!/usr/bin/env bash
# Build the GitHub Pages site in docs/ without installing Ruby locally.
#   tools/site.sh          build into .site/
#   tools/site.sh --serve  live preview at http://localhost:4000/seatgoblin/
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
port=${PORT:-4000}
mkdir -p "$root/.site" "$HOME/.cache/seatgoblin-jekyll-3.10"

flags=()
# GitHub Pages builds with Jekyll 3.10; the same version here makes a passing
# local build proof that Pages will build it too.
install="gem list -i jekyll >/dev/null || gem install jekyll:3.10.0 kramdown-parser-gfm jekyll-sitemap --no-document -q"
if [ "${1:-}" = "--serve" ]; then
  cmd="jekyll serve -d /out -H 0.0.0.0 -P $port"
  flags=(-it -p "$port:$port")
else
  cmd="jekyll build -d /out"
fi

# Run as the caller so the gem cache and .site/ are not left owned by root.
docker run --rm "${flags[@]}" --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$root/docs:/site" \
  -v "$root/.site:/out" \
  -v "$HOME/.cache/seatgoblin-jekyll-3.10:/gems" \
  -e GEM_HOME=/gems \
  -e PATH=/gems/bin:/usr/local/bin:/usr/bin:/bin \
  -w /site \
  ruby:3.3 bash -c "$install && $cmd"

# Every internal link must resolve to a built file. A root-relative link that
# skips the baseurl, or a relative one, 404s on the published site.
if [ "${1:-}" != "--serve" ]; then
  links=$(grep -rEho '(href|src)="[^"]*"' "$root/.site" --include='*.html' |
    sed 's/^[a-z]*="//;s/"$//;s/[#?].*//' | grep -vE '^(https?:|mailto:|$)' | sort -u || true)
  bad=()
  for link in $links; do
    file="$root/.site/${link#/seatgoblin/}"
    case "$link" in /seatgoblin/*) ;; *) bad+=("$link"); continue ;; esac
    [ -d "$file" ] && file="$file/index.html"
    [ -f "$file" ] || bad+=("$link")
  done
  if [ ${#bad[@]} -gt 0 ]; then
    echo "broken internal links (use relative_url):" >&2
    printf '  %s\n' "${bad[@]}" >&2
    exit 1
  fi
fi
