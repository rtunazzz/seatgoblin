#!/usr/bin/env bash
# Build the GitHub Pages site in docs/ without installing Ruby locally.
#   tools/site.sh          build into .site/
#   tools/site.sh --serve  live preview at http://localhost:4000/seatgoblin/
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
port=${PORT:-4000}
mkdir -p "$root/.site"

flags=()
if [ "${1:-}" = "--serve" ]; then
  cmd="jekyll serve -d /out -H 0.0.0.0 -P $port"
  flags=(-it -p "$port:$port")
else
  cmd="jekyll build -d /out"
fi

docker run --rm "${flags[@]}" \
  -v "$root/docs:/site" \
  -v "$root/.site:/out" \
  -v "$HOME/.cache/seatgoblin-gems:/gems" \
  -e GEM_HOME=/gems \
  -e PATH=/gems/bin:/usr/local/bin:/usr/bin:/bin \
  -w /site \
  ruby:3.3 bash -c "gem list -i jekyll >/dev/null || gem install jekyll jekyll-sitemap --no-document -q; $cmd"

# A root-relative link ignores the baseurl and 404s on the published site.
if [ "${1:-}" != "--serve" ]; then
  bad=$(grep -rEho '(href|src)="/[^/][^"]*"' "$root/.site" --include='*.html' |
    grep -v '"/seatgoblin' | sed 's/.*="//;s/"$//' | sort -u || true)
  if [ -n "$bad" ]; then
    echo "links escape the baseurl (use {{ site.baseurl }}):" >&2
    printf '  %s\n' $bad >&2
    exit 1
  fi
fi