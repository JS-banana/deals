# 贡献指南

[返回 README](README.md)

## 投稿优惠与纠错

通过[站内表单](https://deals.laifuyou.com/zh/about#submit)提交公开活动链接和说明，无需提交代码。也可[新建 GitHub Issue](https://github.com/JS-banana/deals/issues/new)，标题用「优惠投稿」加产品与方案名。请把重要条件写在正文里。

- 提供商家或授权店链接、适用档位、实付价与币种、计费周期、续费价、优惠码和领取方法。礼包请写清这个价格对应的内容。
- 注明新老用户、地区、设备与资格限制，开始和截止时间保留商家给出的时区。未知项可留空。
- 纠错请附本站具体报价链接，保留 `?offer=` 参数，说明变化并附商家依据。
- 仅提交已可公开的信息，不要包含账号、密钥或个人资料。投稿按[收录标准](https://deals.laifuyou.com/zh/about)核验，不保证发布。失效也可在报价详情页投票。

## 本地校验

提交代码前建议先在本地运行完整检查：

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Git 提交规范

新克隆仓库安装依赖后，运行一次以下命令启用本地提交检查：

```sh
git config --local core.hooksPath .githooks
```

推送到 `main` 和提交 Pull Request 时，CI 会使用同一份 `.commitlintrc.json` 配置校验本次新增的所有提交。

提交标题遵循 [Conventional Commits 规范](https://www.conventionalcommits.org/zh-hans/v1.0.0/)，格式为 `type(scope): 摘要`（`scope` 可省略，中英文皆可）：

- `feat`：新功能
- `fix`：问题修复
- `docs`：文档更新
- `ci`：持续集成与构建配置
- 其他类型沿用 `@commitlint/config-conventional` 常规预设

每次提交尽量围绕一个可独立回滚的改动，背景原因与权衡可另起一段写在正文。

```text
fix(seo): 修复首页分页的索引状态
feat(worker): submit changed URLs to IndexNow
docs: clarify local setup
```
