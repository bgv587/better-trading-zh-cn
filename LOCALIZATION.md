# 简体中文本地化分支

本仓库是 [Pacoaldev/better-trading](https://github.com/Pacoaldev/better-trading) 的社区 fork，在原版基础上增加了简体中文界面。

## 语言行为

- 浏览器语言为中文（`zh-CN`、`zh-TW`、`zh-HK` 等）时，扩展自动使用简体中文
- 浏览器语言为英文或其他语言时，保持英文界面

## 同步原版更新

仓库内置 [`.github/workflows/sync-upstream.yml`](.github/workflows/sync-upstream.yml)：

- 每天 UTC 03:15 自动拉取 `Pacoaldev/better-trading` 的 `master` 并合并到本仓库
- 也可以在 GitHub Actions 页面手动触发 `Sync upstream`
- 合并产生冲突时会自动创建标题为 `Upstream sync conflict ...` 的 issue，按 issue 里的命令本地处理后推送即可

也可以在 GitHub 网页上使用 fork 的「Sync fork」按钮手动同步。

## 书签 WebDAV 同步

在「关于」页（右上角信息图标）新增了 WebDAV 同步和备份工具（参考 magpie 的同步方式）：

- WebDAV 地址、用户名、密码、远程路径（默认 `better-trading/bookmarks.better-trading-backup`）、加密口令
- 远端备份使用 PBKDF2-SHA256 + AES-GCM 加密封装，服务器只保存密文
- 支持测试连接、立即同步、首次同步以远端为准并保留本地备份、时间冲突时保留被覆盖方的本地备份
- 自动同步间隔支持关闭 / 3 / 15 / 30 / 60 分钟，打开交易页时生效
- 书签变更后开启自动同步会在几秒后自动上传

## 本地构建

```bash
npm ci
node --openssl-legacy-provider ./scripts/ember-node-compat.js build --environment production --output-path ./dist/ember-build
mkdir -p ./dist/staged/assets
cp -R ./dist/ember-build/assets/{better-trading.js,better-trading.css,vendor.js,vendor.css,images} ./dist/staged/assets
node ./scripts/scaffold-extension.js production
```

产物在 `dist/staged/`，在浏览器扩展页通过「加载已解压的扩展程序」加载即可。
