# 源码市场安装（仅开发者）

若插件根存在 `release.json`，直接返回 setup 技能的运行核对步骤，不执行本页命令。

仅在用户选择源码接入、插件根包含 `src/`、`scripts/build.js` 与锁文件时，在该目录使用 Node.js 20+、npm 和可达的依赖源：

```sh
npm ci
npm run build
node build/index.js --version
```

核对输出版本与清单。若失败，报告出错步骤，不更换源或修改源码。构建成功后新开会话。
