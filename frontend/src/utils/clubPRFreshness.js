const EXPIRED_REASON = '数据已过期，需刷新后确认';

export function expirePRData(data, now = Date.now()) {
    if (!data) return data;
    let expired = false;
    const items = data.items.map(pr => {
        const deadline = Date.parse(pr.expires_at || data.next_refresh_at);
        if (pr.stale || !Number.isFinite(deadline) || deadline > now) return pr;
        expired = true;
        return { ...pr, stale: true, status: 'unknown', reasons: [...new Set([...pr.reasons, EXPIRED_REASON])] };
    });
    return expired ? { ...data, stale: true, items } : data;
}

export function revalidationDelay(data, now = Date.now()) {
    const deadlines = [data?.refreshing ? now + 5000 : Date.parse(data?.next_refresh_at),
        ...(data?.items || []).filter(pr => !pr.stale).map(pr => Date.parse(pr.expires_at))]
        .filter(Number.isFinite);
    // No deadline (or a transient HTTP failure) still gets a bounded retry.
    return deadlines.length ? Math.max(1000, Math.min(2147483647, Math.min(...deadlines) - now)) : 30000;
}
