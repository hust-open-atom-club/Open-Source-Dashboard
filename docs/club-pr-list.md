# 俱乐部 PR 列表

Dashboard 顶部的“俱乐部 PR”链接指向页面下方的“当前开放 PR”区域。
列表聚合当前仍在组织内、通过 `osd_sig` 纳入统计的公开仓库，包含外部贡献者提交的 PR。
默认隐藏草稿，可切换到包含或仅查看草稿。列表不随贡献趋势的历史时间范围改变。

支持关键词、SIG、仓库、目标分支、状态与草稿筛选，按最近更新或开放最久排序，并分页展示。
“开放时长”从 PR 创建时间计算，不代表已经满足合并条件后的等待时长。
展开每项的详情可查看阻塞原因、当前提交、审批者、待审查者、必需及非必需检查。

## 状态口径

状态来自 GitHub 当前 PR head、目标分支、`reviewDecision`、`mergeStateStatus`、`mergeable` 及
`statusCheckRollup`。每项检查通过 `isRequired(pullRequestNumber: ...)` 判断是否必需，不把全部 CI 当作必需检查。

- 已就绪：非草稿、无冲突，GitHub 报告可合并，当前规则无审批或必需检查阻塞。
- 待审查：仍需要必需审批。
- 检查中：必需检查排队或运行中。
- 有阻塞：冲突、请求修改、失败的必需检查、目标分支落后或其他未满足的分支规则。
- 待确认：状态未知、检查信息不完整、需要其他合并钩子确认，或缓存数据过期。

同一 PR 的多个阻塞原因会同时展示；概览状态仅用于筛选。
没有必需检查与未能获取检查信息分开显示。GitHub 未要求审批时，空的 `reviewDecision` 不等于“待审查”。
历史审批可以由仓库规则继续认可，因此不会仅因审批对应较早提交就自行否定；界面标注其提交关系，
并以 GitHub 当前审批结论为准。非必需检查失败时仍可能允许合并，详情中会保留该失败记录。
PR 更新提交或目标分支时，下次采集重新获取全部状态；采集分页过程中提交发生变化会重试一次。

列表是只读辅助信息，不执行合并，也不引入 Zephyr 的审查等待窗口或 hotfix/override 策略。
实际合并资格最终以 GitHub 当时的仓库规则为准。

## 数据接口与更新

`GET /api/v1/organization/pull-requests`

| 参数 | 含义 |
| --- | --- |
| `q` | 仓库、PR 编号（可带 `#`）、标题或作者搜索，最长 200 字符 |
| `sig`, `repository` | 看板内的 SIG / 仓库 ID |
| `branch` | 目标分支 |
| `status` | `all`, `ready`, `waiting`, `checking`, `blocked`, `draft`, `unknown` |
| `drafts` | `hide`（默认）、`include`、`only` |
| `sort` | `updated`（默认）、`oldest` |
| `page`, `page_size` | 页码，默认 1；每页条数默认 20，上限 100 |
| `refresh` | `1` 请求后台更新；组织内最短间隔 30 秒 |

响应包含 `items`、`total_count`、分页信息、筛选选项、`refreshing`、同步进度、`errors`、
`partial`、`stale`、`last_updated_at`、`last_attempt_at` 与 `next_refresh_at`。
`last_updated_at` 取当前范围内各仓库最后成功采集时间的最早值，不使用页面加载时间。

`PR_LIST_CACHE_SECONDS` 控制后台更新间隔，默认 300 秒，允许 30–3600 秒。
请求在缓存到期时触发后台同步，同进程内合并并发更新；首次请求立即返回同步进度，前端每 5 秒轮询，
避免将多仓库 GitHub 采集阻塞在一次浏览器请求中。访问量为零时不主动轮询 GitHub。
不同后端进程会各自调度，部署多个副本时应评估总 API 预算。
遇到限流或凭据失效时停止本轮新增源请求；连续三个上游故障也会暂时停止本轮请求，避免对大量仓库逐一等待超时。
下一轮自动刷新间隔从本轮结束时计算，避免一次缓慢失败触发持续重试。

使用现有后端 `GITHUB_TOKEN`，不把凭据传给浏览器。不完整的 GraphQL 响应不发布为成功结果。
仓库开放 PR、标签、审查及检查均完整分页；仓库身份按 GitHub 数字 ID 核对，避免转移或同名重建混淆。
GitHub 确认仓库不再公开或无法访问时移除缓存结果；仓库移出统计范围时立即从响应排除。
限流或上游临时失败时保留上次成功数据并标为过期，过期 PR 不显示“已就绪”；
无法获得任何结果时返回同步失败提示，而不是正常空列表。

最近成功的仓库快照写入现有 Redis，最长保存一天，Redis 不可用时使用进程内缓存。
不新增数据库表，不写入贡献日快照，也不修改原有 PR 统计口径。

## 验证

后端执行 `cd backend && npm test`。新增测试覆盖状态计算、分页、仓库身份/公开性变化、
PR 关闭、新 head、缓存、限流、并发刷新及 HTTP 参数校验。

前端执行：

```sh
cd frontend
npm ci
npx playwright install chromium
npm run lint
npm run build
npm run test:e2e
```

本机已有 Chrome 时，也可以用 `PLAYWRIGHT_CHROMIUM_CHANNEL=chrome npm run test:e2e`。
浏览器测试通过独立 fixture 和模拟 API 验证真实组件，覆盖桌面/手机布局、分页筛选、请求乱序、
后台轮询及错误提示，不依赖生产数据库或 GitHub Token。CI 同样运行 Chromium 测试。

参考：[Zephyr Merge List](https://merge-list.zephyrproject.io/)、
[GitHub PR 字段](https://docs.github.com/en/graphql/reference/pulls)、
[GitHub 必需检查字段](https://docs.github.com/en/graphql/reference/checks#checkrun)。
