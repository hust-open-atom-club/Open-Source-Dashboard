# Open-Source-Dashboard 工作约定

本文件适用于整个仓库。GitHub 仓库为 `hust-open-atom-club/Open-Source-Dashboard`，默认分支为 `main`。项目背景和日常操作见 [文档索引](docs/README.md)。

## 修改、验证与 PR

- 开工前检查工作树和分支。当前分支落后或有用户改动时，基于已核对的最新 `main` 使用独立分支或工作树，保留已有改动和本地文件。
- 实现请求默认只修改和验证本地代码。用户明确要求提交或更新 PR 时，只提交本次相关文件，推送到对应的功能分支；更新已有 PR 时沿用其分支。合并和生产部署分别需要用户授权。
- 提交或更新 GitHub PR 后，核对远端 PR 的最新 SHA 与预期提交一致，发布并读回原样的 `@codex review` 评论。审查结果、CI 和预览都按实际提交核对，分别报告状态。
- 后端使用 `cd backend && npm ci && npm test`。数据库集成测试使用独立 PostgreSQL 的 `SNAPSHOT_TEST_DATABASE_URL`，未配置时如实记录跳过。前端使用 `cd frontend && npm ci && npm test && npm run lint && npm run build`。俱乐部 PR 功能沿用 Node.js 内置测试和 HTTP 验证，不引入 Playwright 依赖、用例或 CI 步骤。
- `gh` 或 SSH 报连接错误时，先区分沙箱网络限制、链路超时与服务实际拒绝访问。GitHub 的 404 或权限更新提示不能单独证明凭据失效，先用已授权的仓库操作核对。若排查 Codex Connector，已约定的组织范围为 `hust-open-atom-club`。

## 俱乐部 PR 列表

- 前端入口为 `frontend/src/components/ClubPRList.jsx`，后端采集与列表逻辑在 `backend/club_pr_github.js` 和 `backend/club_pr_list.js`。请求参数和响应见 [俱乐部 PR 列表](docs/club-pr-list.md)与 [API 文档](docs/api.md)。
- `GET /api/v1/organization/pull-requests` 展示已纳入统计的公开仓库的开放 PR。它独立于看板的历史时间范围，通过当前 head、审查、冲突和必需检查提供只读合并状态。
- 以 GitHub 数字 ID 核对仓库身份。确认同一仓库为私有后清除其 PR 快照并跳过。访问失败或无法核对身份仍会报告失败。提示显示看板当前的仓库名，旧缓存中的编号按当前仓库 ID 映射为名称。
- PR 快照从对应仓库开始采集时计算有效期，过期或采集失败后仍保留的结果标记为「待确认」。`partial` 和 `errors` 反映同步失败，`stale` 反映快照过期。即使 `errors` 为空，耗时较长的同步和下一轮刷新之间仍可能有快照过期。
- 分页使用接口返回的 `page`、`page_size` 和 `total_count`。列表右下角支持直接点页码，页数较多时折叠部分页码。过滤条件变更回到第一页；同步完成后总页数减少时，超出范围的当前页回到最后一页。
- SIG 分类来自 GitHub 仓库的 `osd_sig`。RTOS SIG 使用 slug `rtos`，相关历史记录仍关联同一 SIG ID。迁移见 `db/migrations/006_rename_rtthread_to_rtos.sql`。

## Netlify 预览

- Netlify 项目 `open-source-dash` 连接本仓库，生产分支为 `main`，开启面向该分支的 Deploy Previews。构建以 [netlify.toml](netlify.toml) 为准。Netlify 的 `/api/` 指向 `osd.openatom.club`，因此仅在 PR 中存在的后端接口需要另行验证。
- 修改 Netlify 配置时使用用户已登录的网页。仓库选择器看不到本仓库时，先核对组织的 Netlify GitHub App 仓库授权。核对预览时看 PR 提交对应的 Netlify 部署、GitHub 状态和预览 URL。Auto publishing 显示的是 `main` 的发布状态。
- 重建 Netlify 项目后，关闭再重开已有 PR #95 仍未触发预览，具体原因未确认。随后新开的测试 PR #96 自动构建、回写 GitHub 状态，预览中的测试文件可访问。该测试 PR 已关闭，未合并。这个结果只验证了新建 PR 的触发链路。

## 生产部署

生产站点为 `https://osd.openatom.club/`。现有部署位于 `tcloud:/home/ubuntu/osd-compose`。镜像名称、发布方式和常规运维见 [容器镜像](docs/container-images.md)与 [运行与维护](docs/operations.md)。

1. 实时核对目标 PR 的合并状态、GitHub `main`、CI、服务器源码、前后端容器版本和磁盘。生产版本以服务器和容器实测为准。镜像发布工作流 `publish-ghcr.yml` 需手动触发，运行时检出 `main`。在构建和推送完成后核对实际发布 SHA。
2. 先保存旧源码、Compose 配置和旧镜像，执行并验证 PostgreSQL 备份。检查目标提交是否含数据库、Compose 或环境配置变更。有迁移时先从备份演练，再按维护流程执行。
3. 前后端使用同一提交的 `sha-<完整 SHA>` 镜像，核对两套镜像的 OCI revision 与架构。有已发布的 digest 时可同时固定镜像内容。服务端直连 GitHub 或 GHCR 超时，可传入经过校验的 Git bundle 或从 GHCR 下载的原镜像归档，上传后再核对提交与 SHA-256。
4. 只更新已授权的服务。仅更新应用且无需迁移时，保留 PostgreSQL 和 Redis，使用 `docker compose up -d --no-build --no-deps --pull never backend frontend` 切换已拉取或导入的镜像。保留回滚路径并验证新容器实际加载的镜像。
5. 切换后检查前后端版本、重启次数、日志及公网界面和 API 数据。PR 列表改动应等待一轮同步完成，再检查 `errors`、`partial`、`stale`，并用不同页码验证返回的 PR。

## 本次会话的交接记录

以下是已验证的历史结果，继续操作前以实时状态为准。

- PR #95 上线版本为 `9fe8501`，新增俱乐部 PR 列表。随后发现三个被跟踪的私有仓库被错误计为同步失败。
- PR #97 于 2026-12-08 部署为 `4e3aa29`，包含私有仓库过滤、按仓库名显示失败提示、页码跳转。部署后首轮处理 127 个仓库，三个私有仓库已排除且 `errors` 为空。公网第 1、2 页返回不同 PR。检查时仍有部分快照过期。该次回滚备份位于生产机的 `/home/ubuntu/osd-backup-4e3aa29-9mbZ0a`。
