#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! ${1:-} =~ ^atw-[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[0-9]+)?$ ]] ||
   [[ $# -gt 2 || ( $# -eq 2 && $2 != --apply ) ]]; then
  echo '用法：bash scripts/update-atw.sh atw-YYYY.MM.DD[.N] [--apply]' >&2
  exit 2
fi
tag=$1
[[ $(git branch --show-current) == main ]] || { echo '仅在运行目录的 main 上更新。' >&2; exit 1; }
changes=$(git status --porcelain --untracked-files=normal)
[[ -z $changes ]] || { echo '运行目录有本地修改，请先核对 git status。' >&2; exit 1; }

git fetch --no-tags origin refs/heads/main:refs/remotes/origin/main "refs/tags/$tag:refs/tags/$tag"
target=$(git rev-parse --verify "refs/tags/$tag^{commit}")
git merge-base --is-ancestor "$target" origin/main || { echo '版本不在 origin/main 上。' >&2; exit 1; }
git merge-base --is-ancestor HEAD "$target" || { echo '无法快进到指定版本。' >&2; exit 1; }
roots=$(git ls-tree --name-only "$target")
while IFS= read -r path; do
  case "$path" in
    .env.example) ;;
    .env|.env.*|.atw-ui.json|.atw-review|portfolio.json|ticker.json|data|reports|journal|committee-logs|logs)
      echo "版本包含本地配置或运行数据 ${path}，已停止。" >&2
      exit 1 ;;
  esac
done <<< "$roots"
echo "$tag  $target"
git diff --shortstat HEAD "$target"
if [[ ${2:-} == --apply ]]; then
  [[ -d node_modules/typebox ]] || { echo '请先在运行目录执行 bun install --frozen-lockfile。' >&2; exit 1; }
  git merge --ff-only --no-overwrite-ignore "$target"
  [[ $(git rev-parse HEAD) == "$target" ]]
  just --no-dotenv atw --help >/dev/null
  echo "ATW 已更新到 $tag"
else
  echo '仅预览。确认后加 --apply 更新运行目录。'
fi
