# 发布和更新 ATW

开发目录维护源码。运行目录保留本地配置、账本、行情和报告。两边都使用同一个 GitHub 仓库。每次发布以 GitHub Release 的标签和提交编号为准。

## 在开发目录发布

1. 在开发目录提交代码。用 `git fetch origin` 和 `git log --left-right --oneline HEAD...origin/main` 检查是否遗漏远程更改。先完成集成和审查，再发布。
2. 在干净副本执行 `bun install --frozen-lockfile`、`just --no-dotenv test` 和 `just --no-dotenv atw eval`。核对 `git diff --check origin/main...HEAD` 和 `gitleaks git --log-opts="origin/main..HEAD" --redact`。另查新增文件、PDF 和本地路径。
3. 确认 GitHub 的 `main` 已包含通过验证的提交。用 `git tag -a 标签 提交编号 -m "版本说明"` 标记它，执行 `git push origin refs/tags/标签`。用 `gh release create 标签 --verify-tag --notes-file 发布说明文件` 发布。标签格式为 `atw-YYYY.MM.DD`，同日修订追加 `.1`、`.2`。保留旧标签。

## 在运行目录更新

1. 等待研究会话和定时任务空闲。备份本地的 `.env`、`portfolio.json`、`ticker.json`、`.atw-review/`、`journal/`、`data/` 和 `reports/`。记录 `git rev-parse HEAD`，按发布说明检查依赖与账本迁移要求。
2. 从 [GitHub Releases](https://github.com/aicoder2048/pi-stock-investment/releases) 选定标签。把下例中的标签换成目标版本。预览只获取 Git 引用。核对显示的提交编号后再执行第二条命令。

   ```sh
   bash scripts/update-atw.sh atw-2026.12.13
   bash scripts/update-atw.sh atw-2026.12.13 --apply
   ```

3. 执行 `git status -sb`、`just atw --help`、`just atw after-close` 和 `just schedule status`。确认版本、盘后预览和定时任务路径。日常研究直接运行 `just atw pi`。

脚本只允许干净的 `main` 快进到远程主线上的指定版本。若有改动，先用 `git status --short` 核对文件。在开发目录处理需要保留的源码。勿在运行目录强制覆盖、清理忽略文件或反向推送。

回退时优先在开发目录撤销有问题的提交，验证后发布新标签。涉及账本格式变更时，先暂停定时任务，备份当前账本和新增记录，再按对应版本的迁移方案处理。切换代码不会自动恢复旧账本。
