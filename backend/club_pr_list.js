const { createHash } = require('crypto');
const { createGitHubClient, fetchRepositoryPRs } = require('./club_pr_github');

const TRACKED_REPOS_SQL = `SELECT r.id,r.github_id,r.name,s.id AS sig_id,s.name AS sig_name
    FROM repositories r JOIN special_interest_groups s ON s.id=r.sig_id
    WHERE r.org_id=$1 AND r.is_in_organization=TRUE AND r.sig_id IS NOT NULL ORDER BY r.id`;
const PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAIL = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);
const statusNames = ['ready', 'waiting', 'checking', 'blocked', 'draft', 'unknown'];

function checkState(check) {
    if (check.__typename === 'CheckRun' && check.status !== 'COMPLETED') return 'pending';
    const value = check.conclusion || check.state;
    return PASS.has(value) ? 'passed' : FAIL.has(value) ? 'failed' : value === 'PENDING' ? 'pending' : 'unknown';
}

function readiness(pr, stale = false) {
    const reasons = [];
    const required = pr.checks.filter(c => c.isRequired === true);
    const ci = pr.checks.some(c => typeof c.isRequired !== 'boolean') ? 'unknown'
        : required.some(c => checkState(c) === 'failed') ? 'failed'
        : required.some(c => checkState(c) === 'pending') ? 'pending'
            : required.some(c => checkState(c) === 'unknown') ? 'unknown'
                : required.length ? 'passed' : ['CLEAN', 'UNSTABLE'].includes(pr.mergeStateStatus) ? 'not_required' : 'unknown';
    if (pr.isDraft) reasons.push('草稿 PR');
    if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') reasons.push('存在合并冲突');
    if (pr.reviewDecision === 'CHANGES_REQUESTED') reasons.push('审查者请求修改');
    if (pr.reviewDecision === 'REVIEW_REQUIRED') reasons.push('等待必需审批');
    if (ci === 'failed') reasons.push('必需检查未通过');
    if (ci === 'pending') reasons.push('必需检查仍在运行或排队');
    if (ci === 'unknown') reasons.push('必需检查信息尚不完整');
    if (pr.mergeStateStatus === 'BEHIND') reasons.push('需要同步目标分支');
    if (pr.mergeStateStatus === 'BLOCKED') reasons.push('目标分支的合并规则尚未满足');
    if (stale) reasons.push('数据已过期，需刷新后确认');
    const blocked = pr.mergeable === 'CONFLICTING' || ['DIRTY', 'BEHIND'].includes(pr.mergeStateStatus)
        || (pr.mergeStateStatus === 'BLOCKED' && pr.reviewDecision !== 'REVIEW_REQUIRED' && ci !== 'pending')
        || pr.reviewDecision === 'CHANGES_REQUESTED' || ci === 'failed';
    const known = ['CLEAN', 'UNSTABLE'].includes(pr.mergeStateStatus) && pr.mergeable === 'MERGEABLE'
        && [null, 'APPROVED', 'REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(pr.reviewDecision)
        && pr.checks.every(c => typeof c.isRequired === 'boolean');
    const status = stale ? 'unknown' : pr.isDraft ? 'draft' : blocked ? 'blocked'
        : pr.reviewDecision === 'REVIEW_REQUIRED' ? 'waiting' : ci === 'pending' ? 'checking'
            : known && ['passed', 'not_required'].includes(ci) ? 'ready' : 'unknown';
    if (status === 'unknown' && !stale) reasons.push('GitHub 正在计算状态，或存在尚未确认的规则');
    return { status, reasons, ci, review: pr.reviewDecision || 'NOT_REQUIRED', mergeable: pr.mergeable,
        merge_state: pr.mergeStateStatus };
}

function normalizePR(pr, repo, checkedAt, stale, expiresAt = null) {
    return { id: pr.id, number: pr.number, title: pr.title, url: pr.url, draft: pr.isDraft,
        head_sha: pr.headRefOid, base_branch: pr.baseRefName, created_at: pr.createdAt, updated_at: pr.updatedAt,
        checked_at: checkedAt, expires_at: expiresAt, stale, repository: { id: repo.id, name: repo.name, url: `https://github.com/${repo.owner}/${repo.name}` },
        sig: { id: repo.sig_id, name: repo.sig_name }, author: pr.author,
        labels: pr.labels.map(l => l.name), reviewers: pr.reviewers,
        approvers: pr.reviews.filter(r => r.state === 'APPROVED' && r.author).map(r => ({ ...r.author,
            current_head: r.commit?.oid === pr.headRefOid })),
        ...readiness(pr, stale), checks: pr.checks.map(c => ({ id: c.id, name: c.name || c.context,
            required: c.isRequired, state: checkState(c), conclusion: c.conclusion || c.state || c.status,
            url: c.detailsUrl || c.targetUrl })) };
}

function parseQuery(input) {
    const scalar = key => {
        const value = input[key];
        if (value !== undefined && typeof value !== 'string') throw new Error(`Invalid ${key}`);
        return value;
    };
    const integer = (key, fallback, max) => {
        const value = scalar(key);
        if (value === undefined) return fallback;
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new Error(`Invalid ${key}`);
        return Number(value);
    };
    const choice = (key, values, fallback) => {
        const value = scalar(key) ?? fallback;
        if (!values.includes(value)) throw new Error(`Invalid ${key}`);
        return value;
    };
    const q = scalar('q') || '', branch = scalar('branch') || '';
    if (q.length > 200 || branch.length > 255) throw new Error('Filter is too long');
    return { q: q.trim().toLowerCase(), branch, sig: integer('sig', null, 2147483647),
        repository: integer('repository', null, 2147483647), page: integer('page', 1, 100000),
        page_size: integer('page_size', 20, 100), status: choice('status', ['all', ...statusNames], 'all'),
        drafts: choice('drafts', ['hide', 'include', 'only'], 'hide'),
        sort: choice('sort', ['updated', 'oldest'], 'updated'), refresh: choice('refresh', ['0', '1'], '0') === '1' };
}

function filterList(items, query) {
    const matches = items.filter(pr => (!query.sig || pr.sig.id === query.sig)
        && (!query.repository || pr.repository.id === query.repository) && (!query.branch || pr.base_branch === query.branch)
        && (query.drafts !== 'hide' || !pr.draft) && (query.drafts !== 'only' || pr.draft)
        && (query.status === 'all' || pr.status === query.status)
        && (!query.q || `${pr.repository.name} #${pr.number} ${pr.title} ${pr.author?.login || ''}`.toLowerCase().includes(query.q)));
    matches.sort((a, b) => (query.sort === 'oldest' ? a.created_at.localeCompare(b.created_at)
        : b.updated_at.localeCompare(a.updated_at)) || a.id.localeCompare(b.id));
    return { items: matches.slice((query.page - 1) * query.page_size, query.page * query.page_size),
        total_count: matches.length, page: query.page, page_size: query.page_size };
}

function createClubPRService({ loadRepositories, graphql = createGitHubClient(process.env.GITHUB_TOKEN),
    cache, owner = 'hust-open-atom-club', ttlSeconds = 300, now = () => Date.now(), concurrency = 3, cacheTimeoutMs = 500 }) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 3600) throw new Error('PR_LIST_CACHE_SECONDS must be between 30 and 3600');
    const cacheKey = `club-pr-list:v1:${owner}`;
    let snapshots = new Map(), loadingCache, lastAttempt = null, nextAutomaticRefresh = 0, lastFinished = 0;
    let signature = null, job = null, completed = 0, errors = [];
    async function cacheOperation(operation) {
        let timer;
        try {
            return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Cache timeout')), cacheTimeoutMs);
            })]);
        } finally { clearTimeout(timer); }
    }
    async function hydrate() {
        if (!loadingCache) loadingCache = (async () => {
            try {
                const value = JSON.parse(await cacheOperation(() => cache?.get(cacheKey)) || 'null');
                if (value?.version === 1 && Array.isArray(value.repositories)) {
                    snapshots = new Map(value.repositories);
                    errors = Array.isArray(value.errors) ? value.errors : [];
                }
            } catch { /* Redis is optional; an in-process snapshot remains usable. */ }
        })();
        await loadingCache;
    }
    async function refresh(repos) {
        completed = 0;
        const work = [...repos];
        let stopped = null, consecutiveFailures = 0;
        async function worker() {
            while (work.length) {
                const repo = work.shift();
                try {
                    if (stopped) { const error = new Error(); error.code = stopped; throw error; }
                    // A repository may require many sequential PR/page reads.
                    // Completing that work must not renew earlier observations.
                    const checkedAt = now();
                    const prs = await fetchRepositoryPRs(graphql, owner, repo);
                    snapshots.set(repo.id, { identity: String(repo.github_id), checkedAt, items: prs });
                    errors = errors.filter(error => error.repository_id !== repo.id);
                    consecutiveFailures = 0;
                } catch (error) {
                    errors = errors.filter(previous => previous.repository_id !== repo.id);
                    if (error.code === 'private_repository') {
                        snapshots.delete(repo.id);
                        consecutiveFailures = 0;
                        continue;
                    }
                    if (['rate_limit', 'credentials'].includes(error.code)) stopped = error.code;
                    if (error.code === 'upstream' && ++consecutiveFailures >= 3) stopped = 'upstream';
                    if (['access', 'credentials'].includes(error.code)) snapshots.delete(repo.id);
                    errors.push({ repository: repo.name, code: error.code || 'upstream', repository_id: repo.id });
                } finally { completed++; }
            }
        }
        await Promise.all(Array.from({ length: concurrency }, worker));
        try { await cacheOperation(() => cache?.set(cacheKey, JSON.stringify({ version: 1, repositories: [...snapshots], errors }), { EX: 86400 })); }
        catch { /* Serve the process-local snapshot when Redis is unavailable. */ }
    }
    async function get(query) {
        const repos = (await loadRepositories()).map(r => ({ ...r, owner }));
        const key = createHash('sha256').update(JSON.stringify(repos)).digest('hex');
        await hydrate();
        const due = lastAttempt === null || now() >= nextAutomaticRefresh || signature !== key;
        if (!job && (due || (query.refresh && now() - Math.max(lastAttempt, lastFinished) >= 30000))) {
            signature = key; lastAttempt = now();
            nextAutomaticRefresh = now() + ttlSeconds * 1000;
            job = refresh(repos).catch(() => {
                errors = repos.map(r => ({ repository: r.name, repository_id: r.id, code: 'upstream' }));
            }).finally(() => {
                lastFinished = now(); nextAutomaticRefresh = lastFinished + ttlSeconds * 1000; job = null;
            });
        }
        const repositoryNames = new Map(repos.map(repo => [repo.id, repo.name]));
        const currentErrors = errors.filter(error => repositoryNames.has(error.repository_id))
            .map(error => ({ ...error, repository: repositoryNames.get(error.repository_id) }));
        const failureIds = new Set(currentErrors.map(e => e.repository_id));
        const items = [], timestamps = [], publicRepos = [];
        for (const repo of repos) {
            const saved = snapshots.get(repo.id);
            if (!saved || saved.identity !== String(repo.github_id) || !Array.isArray(saved.items)) continue;
            publicRepos.push(repo);
            const stale = now() - saved.checkedAt >= ttlSeconds * 1000 || failureIds.has(repo.id);
            timestamps.push(saved.checkedAt);
            for (const pr of saved.items) items.push(normalizePR(pr, repo, new Date(saved.checkedAt).toISOString(), stale,
                new Date(saved.checkedAt + ttlSeconds * 1000).toISOString()));
        }
        return { ...filterList(items, query), refreshing: Boolean(job),
            progress: { completed, total: repos.length }, partial: currentErrors.length > 0,
            stale: items.some(pr => pr.stale), errors: currentErrors,
            last_updated_at: timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : null,
            last_attempt_at: lastAttempt === null ? null : new Date(lastAttempt).toISOString(),
            next_refresh_at: lastAttempt === null ? null : new Date(nextAutomaticRefresh).toISOString(),
            repositories: publicRepos.map(r => ({ id: r.id, name: r.name, sig_id: r.sig_id })),
            sigs: [...new Map(publicRepos.map(r => [r.sig_id, { id: r.sig_id, name: r.sig_name }])).values()],
            branches: [...new Set(items.map(pr => pr.base_branch))].sort() };
    }
    return { get, waitForRefresh: () => job };
}

function registerClubPRRoute(app, service) {
    app.get('/api/v1/organization/pull-requests', async (req, res) => {
        let query;
        try { query = parseQuery(req.query); }
        catch (error) { return res.status(400).json({ error: error.message }); }
        try { res.set('Cache-Control', 'no-store'); return res.json(await service.get(query)); }
        catch { return res.status(503).json({ error: '俱乐部 PR 列表暂时不可用，请稍后重试。' }); }
    });
}

module.exports = { TRACKED_REPOS_SQL, checkState, readiness, normalizePR, parseQuery, filterList, createClubPRService, registerClubPRRoute };
