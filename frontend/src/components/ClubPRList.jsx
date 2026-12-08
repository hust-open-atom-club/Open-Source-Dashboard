import { useEffect, useRef, useState } from 'react';
import { getClubPullRequests } from '../services/api';
import { expirePRData, revalidationDelay } from '../utils/clubPRFreshness';

const STATES = { all: '全部', ready: '已就绪', waiting: '待审查', checking: '检查中', blocked: '有阻塞', draft: '草稿', unknown: '待确认' };
const COLORS = { ready: 'bg-emerald-950 text-emerald-200 border-emerald-700', blocked: 'bg-red-950 text-red-200 border-red-800',
    waiting: 'bg-amber-950 text-amber-200 border-amber-800', checking: 'bg-blue-950 text-blue-200 border-blue-800' };
const CI = { passed: '必需检查通过', failed: '必需检查失败', pending: '检查运行中', not_required: '无必需检查', unknown: '检查待确认' };
const REVIEW = { APPROVED: '审批通过', CHANGES_REQUESTED: '请求修改', REVIEW_REQUIRED: '等待审批', NOT_REQUIRED: '无必需审批' };
const CHECK = { passed: '通过', failed: '失败', pending: '运行中', unknown: '未知' };
const initialFilters = { q: '', sig: '', repository: '', status: 'all', drafts: 'hide', sort: 'updated', page: 1, page_size: 20 };

function pageCount(data) {
    return Math.max(1, Math.ceil(data.total_count / data.page_size));
}

function pageNumbers(current, total) {
    if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
    if (current <= 4) return [1, 2, 3, 4, 5, 'after', total];
    if (current >= total - 3) return [1, 'before', total - 4, total - 3, total - 2, total - 1, total];
    return [1, 'before', current - 1, current, current + 1, 'after', total];
}

function safeURL(url) {
    try { return new URL(url).protocol === 'https:' ? url : undefined; } catch { return undefined; }
}

function ExternalLink({ href, children, ...props }) {
    return <a href={safeURL(href)} target="_blank" rel="noreferrer" {...props}>{children}</a>;
}

function dateTime(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '尚未成功同步';
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

function PersonLinks({ people, empty }) {
    if (!people?.length) return <span className="text-gray-500">{empty}</span>;
    return people.map((p, index) => <span key={`${p.login || p.slug || p.name}-${index}`}>
        {index > 0 && '、'}<ExternalLink href={p.url} className="text-blue-300 hover:underline"
            title={p.current_head === false ? '审查针对较早提交；是否有效以当前仓库审批结论为准' : undefined}>
            {p.login || p.name || p.slug}{p.current_head === false ? '（较早提交）' : ''}
        </ExternalLink>
    </span>);
}

function PRCard({ pr }) {
    const age = Math.max(0, Math.floor((Date.now() - Date.parse(pr.created_at)) / 86400000));
    return <li className="rounded-xl border border-gray-700 bg-gray-900/70 p-4 md:p-5" data-testid="club-pr-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 break-words">
                <div className="mb-2 flex flex-wrap gap-x-2 gap-y-1 text-xs text-gray-400">
                    <span>{pr.sig.name}</span><span aria-hidden="true">/</span>
                    <ExternalLink href={pr.repository.url} className="text-blue-300 hover:underline">{pr.repository.name}</ExternalLink>
                    <span>→ {pr.base_branch}</span>
                </div>
                <ExternalLink href={pr.url} className="text-base font-semibold text-white hover:text-blue-300 hover:underline">
                    <span className="mr-2 text-gray-400">#{pr.number}</span>{' '}{pr.title}
                </ExternalLink>
            </div>
            <span className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium ${COLORS[pr.status] || 'border-gray-600 bg-gray-800 text-gray-200'}`}>
                {STATES[pr.status] || '待确认'}
            </span>
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-xs text-gray-400">
            <span>作者 <PersonLinks people={pr.author ? [pr.author] : []} empty="账号不可用" /></span>
            <span>开放 {age} 天</span><span>更新于 {dateTime(pr.updated_at)}</span>
            {pr.draft && <span>Draft</span>}
            {pr.labels.map(label => <span key={label} className="rounded bg-gray-800 px-2 py-0.5 text-gray-300">{label}</span>)}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-300">
            <span>审查：{pr.stale ? '已过期，待确认' : REVIEW[pr.review] || '待确认'}</span>
            <span>CI：{pr.stale ? '已过期，待确认' : CI[pr.ci] || '待确认'}</span>
            <span>冲突：{pr.stale ? '待确认' : pr.mergeable === 'MERGEABLE' ? '无冲突' : pr.mergeable === 'CONFLICTING' ? '有冲突' : '计算中'}</span>
        </div>
        <details className="mt-3 text-xs text-gray-400">
            <summary className="cursor-pointer rounded py-1 text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400">审查、检查与阻塞详情</summary>
            <div className="mt-2 space-y-2 break-words">
                {pr.reasons.length > 0 && <ul className="list-inside list-disc text-amber-200">{pr.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
                <p>待审查：<PersonLinks people={pr.reviewers} empty="无待处理的审查请求" /></p>
                <p>已批准：<PersonLinks people={pr.approvers} empty="暂无批准记录" /></p>
                <p>当前提交 <code>{pr.head_sha.slice(0, 12)}</code> · 状态核对于 {dateTime(pr.checked_at)}</p>
                <p>GitHub 合并状态：{pr.merge_state || '未知'}。是否可合并最终以 GitHub 当前规则为准。</p>
                {pr.checks.length > 0 && <ul className="space-y-1">{pr.checks.map(check => <li key={check.id}>
                    <ExternalLink href={check.url} className="text-blue-300 hover:underline">{check.name}</ExternalLink>
                    {' · '}{check.required ? '必需' : '非必需'} · {CHECK[check.state] || '未知'}（{check.conclusion}）
                </li>)}</ul>}
            </div>
        </details>
    </li>;
}

export default function ClubPRList({ refreshToken = 0 }) {
    const [filters, setFilters] = useState(initialFilters);
    const [result, setResult] = useState(null);
    const [options, setOptions] = useState({ sigs: [], repositories: [] });
    const [reload, setReload] = useState(0);
    const [poll, setPoll] = useState(0);
    const lastRefresh = useRef({ reload: 0, refreshToken: 0 });
    const headingRef = useRef(null);
    const queryKey = JSON.stringify(filters);
    const active = result?.key === queryKey ? result : null;
    const data = active?.data;

    useEffect(() => {
        let cancelled = false, timer;
        const controller = new AbortController();
        const params = Object.fromEntries(Object.entries(JSON.parse(queryKey)).filter(([, value]) => value !== ''));
        // Polls only read the current snapshot. User refresh requests are
        // coalesced and throttled on the server.
        if (lastRefresh.current.reload !== reload || lastRefresh.current.refreshToken !== refreshToken) params.refresh = '1';
        getClubPullRequests(params, controller.signal).then(response => {
            if (cancelled) return;
            lastRefresh.current = { reload, refreshToken };
            const lastPage = pageCount(response);
            if (!response.refreshing && response.page > lastPage) {
                setFilters(previous => ({ ...previous, page: lastPage }));
                return;
            }
            const current = expirePRData(response);
            setResult({ key: queryKey, data: current });
            setOptions({ sigs: response.sigs, repositories: response.repositories });
            timer = setTimeout(() => {
                if (cancelled) return;
                setResult(previous => previous?.key === queryKey ? { ...previous, data: expirePRData(previous.data) } : previous);
                setPoll(n => n + 1);
            }, revalidationDelay(current));
        }).catch(error => {
            if (!cancelled && !controller.signal.aborted) {
                setResult(previous => ({ key: queryKey, data: previous?.key === queryKey && previous.data ? {
                    ...previous.data, stale: true,
                    items: previous.data.items.map(pr => ({ ...pr, stale: true, status: 'unknown',
                        reasons: [...pr.reasons, '列表刷新失败，需重新确认状态'] })),
                } : null,
                    error: error.response?.data?.error || 'PR 列表加载失败，请重试。' }));
                timer = setTimeout(() => setPoll(n => n + 1), revalidationDelay(null));
            }
        });
        return () => { cancelled = true; controller.abort(); clearTimeout(timer); };
    }, [queryKey, refreshToken, reload, poll]);

    const change = (field, value) => setFilters(previous => ({ ...previous, [field]: value, page: 1,
        ...(field === 'sig' ? { repository: '' } : {}) }));
    const refresh = () => { setPoll(0); setReload(n => n + 1); };
    const pages = data ? pageCount(data) : 1;
    const goToPage = page => {
        if (page < 1 || page > pages || page === filters.page) return;
        setFilters(previous => ({ ...previous, page }));
        headingRef.current?.focus();
    };
    const selectClass = 'min-w-0 w-full rounded-lg border border-gray-600 bg-gray-900 px-3 py-2 text-sm text-white focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-400/40';
    const buttonBase = 'rounded-lg border px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400';
    const buttonDefault = 'border-gray-600 text-gray-200 hover:bg-gray-700';
    const buttonClass = `${buttonBase} ${buttonDefault} disabled:cursor-not-allowed disabled:opacity-40`;

    return <section id="club-pull-requests" className="mb-8 scroll-mt-6 rounded-2xl border border-blue-500/20 bg-gray-800/70 p-4 shadow-xl md:p-6" aria-labelledby="club-pr-heading">
        <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
                <p className="mb-1 text-xs font-medium tracking-widest text-blue-300">当前开放 PR</p>
                <h2 id="club-pr-heading" ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-white">俱乐部 PR 列表</h2>
                <p className="mt-2 max-w-3xl text-sm leading-6 text-gray-400">纳入看板的公开仓库 · 不受顶部历史时间范围限制 · 开放时长从 PR 创建时间计算</p>
            </div>
            <button type="button" onClick={refresh} className={buttonClass} aria-label="刷新俱乐部 PR 列表">刷新列表</button>
        </div>
        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <label className="text-xs text-gray-400">搜索
                <input type="search" aria-label="搜索俱乐部 PR" placeholder="仓库、编号、标题、作者" maxLength={200}
                    value={filters.q} onChange={e => change('q', e.target.value)} className={`${selectClass} mt-1`} />
            </label>
            <label className="text-xs text-gray-400">SIG<select aria-label="筛选 PR SIG" value={filters.sig} onChange={e => change('sig', e.target.value)} className={`${selectClass} mt-1`}>
                <option value="">全部 SIG</option>{options.sigs.map(sig => <option key={sig.id} value={sig.id}>{sig.name}</option>)}
            </select></label>
            <label className="text-xs text-gray-400">仓库<select aria-label="筛选 PR 仓库" value={filters.repository} onChange={e => change('repository', e.target.value)} className={`${selectClass} mt-1`}>
                <option value="">全部仓库</option>{options.repositories.filter(repo => !filters.sig || repo.sig_id === Number(filters.sig)).map(repo => <option key={repo.id} value={repo.id}>{repo.name}</option>)}
            </select></label>
            <label className="text-xs text-gray-400">排序<select aria-label="PR 排序" value={filters.sort} onChange={e => change('sort', e.target.value)} className={`${selectClass} mt-1`}>
                <option value="updated">最近更新</option><option value="oldest">开放最久</option>
            </select></label>
        </div>
        <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="PR 就绪状态">
            {Object.entries(STATES).map(([key, label]) => <button type="button" key={key} aria-pressed={filters.status === key}
                onClick={() => setFilters(previous => ({ ...previous, status: key, page: 1, ...(key === 'draft' ? { drafts: 'only' } : { drafts: previous.drafts === 'only' ? 'hide' : previous.drafts }) }))}
                className={`rounded-full border px-3 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300 ${filters.status === key ? 'border-blue-500 bg-blue-600 text-white' : 'border-gray-600 text-gray-300 hover:bg-gray-700'}`}>{label}</button>)}
        </div>
        <div className="my-4 text-xs text-gray-400" role="status" aria-live="polite">
            {data && <p>更新于 {dateTime(data.last_updated_at)}（北京时间）{data.refreshing && ` · 同步中 ${data.progress.completed}/${data.progress.total} 个仓库`}</p>}
            {!active && <p>正在加载 PR 列表…</p>}
            {active?.error && <p role="alert" className="mt-2 text-red-300">{active.error}</p>}
            {(data?.partial || data?.stale) && <p className="mt-2 text-amber-200">部分仓库同步失败或数据过期，保留上次成功结果；过期 PR 的合并状态标记为待确认。</p>}
            {data?.partial && <details className="mt-2"><summary className="cursor-pointer text-amber-200">查看同步失败的仓库</summary><ul className="mt-1 list-inside list-disc">{data.errors.map(e => <li key={e.repository}>{e.repository}：{e.code === 'rate_limit' ? 'GitHub 限流，请稍后刷新' : e.code === 'access' || e.code === 'credentials' ? '无访问权限或仓库不再公开' : '同步暂时失败'}</li>)}</ul></details>}
        </div>
        {data?.items.length > 0 && <ul className="space-y-3">{data.items.map(pr => <PRCard key={pr.id} pr={pr} />)}</ul>}
        {data && data.items.length === 0 && <p className="rounded-xl border border-dashed border-gray-600 p-8 text-center text-sm text-gray-400">
            {data.refreshing ? '正在同步当前开放 PR，请稍候…' : data.partial ? '暂未获得符合条件的数据，请查看同步提示后重试。' : '没有符合筛选条件的开放 PR。'}
        </p>}
        {data && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-gray-400">
            <span>共 {data.total_count} 条 · 第 {data.page} / {pages} 页</span>
            <nav aria-label="俱乐部 PR 分页" className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                <button type="button" className={buttonClass} disabled={data.page <= 1} onClick={() => goToPage(data.page - 1)}>上一页</button>
                {pageNumbers(data.page, pages).map(page => typeof page === 'number'
                    ? <button key={page} type="button" aria-label={`第 ${page} 页`} aria-current={page === data.page ? 'page' : undefined}
                        onClick={() => goToPage(page)} className={`${buttonBase} min-w-9 tabular-nums ${page === data.page ? 'border-blue-400 bg-blue-700 text-white' : buttonDefault}`}>{page}</button>
                    : <span key={page} className="px-1" aria-hidden="true">…</span>)}
                <button type="button" className={buttonClass} disabled={data.page >= pages} onClick={() => goToPage(data.page + 1)}>下一页</button>
            </nav>
        </div>}
    </section>;
}
