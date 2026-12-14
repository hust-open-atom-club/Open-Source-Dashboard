BEGIN;

DO $$
DECLARE
    club_id integer;
    target_sig_id integer;
    legacy_sig_ids integer[];
BEGIN
    SELECT id INTO club_id
    FROM organizations
    WHERE name = 'hust-open-atom-club'
    FOR UPDATE;

    SELECT array_agg(id) INTO legacy_sig_ids
    FROM special_interest_groups
    WHERE org_id = club_id AND slug IN ('hustmirror', 'infrastructure');

    IF legacy_sig_ids IS NULL THEN
        RETURN;
    END IF;

    -- Reuse a canonical row when present; otherwise preserve an existing SIG ID.
    SELECT id INTO target_sig_id
    FROM special_interest_groups
    WHERE org_id = club_id AND slug IN ('hust_os_infra', 'infrastructure', 'hustmirror')
    ORDER BY CASE slug WHEN 'hust_os_infra' THEN 0 WHEN 'infrastructure' THEN 1 ELSE 2 END
    LIMIT 1;

    IF EXISTS (
        SELECT 1 FROM repositories
        WHERE sig_id = ANY(legacy_sig_ids) AND org_id <> club_id
    ) THEN
        RAISE EXCEPTION 'Cannot merge SIGs with cross-organization repository references';
    END IF;

    UPDATE special_interest_groups
    SET slug = 'hust_os_infra', name = 'HUST OS Infra SIG'
    WHERE id = target_sig_id;

    UPDATE repositories
    SET sig_id = target_sig_id
    WHERE org_id = club_id AND sig_id = ANY(legacy_sig_ids) AND sig_id <> target_sig_id;

    -- Rebuild the derived series from repository facts before removing old SIGs.
    WITH dates AS (
        SELECT snapshot_date FROM activity_snapshots WHERE org_id = club_id
        UNION
        SELECT snapshot_date FROM sig_snapshots
        WHERE sig_id = target_sig_id OR sig_id = ANY(legacy_sig_ids)
        UNION
        SELECT rs.snapshot_date FROM repo_snapshots rs
        JOIN repositories r ON r.id = rs.repo_id
        WHERE r.org_id = club_id AND r.sig_id = target_sig_id
    ), totals AS (
        SELECT rs.snapshot_date, SUM(rs.new_prs) AS new_prs,
               SUM(rs.closed_merged_prs) AS closed_merged_prs, SUM(rs.new_issues) AS new_issues,
               SUM(rs.closed_issues) AS closed_issues, SUM(rs.active_contributors) AS active_contributors,
               SUM(rs.new_commits) AS new_commits, SUM(rs.lines_added) AS lines_added,
               SUM(rs.lines_deleted) AS lines_deleted
        FROM repo_snapshots rs JOIN repositories r ON r.id = rs.repo_id
        WHERE r.org_id = club_id AND r.sig_id = target_sig_id
        GROUP BY rs.snapshot_date
    )
    INSERT INTO sig_snapshots (
        sig_id, snapshot_date, new_prs, closed_merged_prs, new_issues, closed_issues,
        active_contributors, new_commits, lines_added, lines_deleted
    )
    SELECT target_sig_id, dates.snapshot_date, COALESCE(totals.new_prs, 0),
           COALESCE(totals.closed_merged_prs, 0), COALESCE(totals.new_issues, 0),
           COALESCE(totals.closed_issues, 0), COALESCE(totals.active_contributors, 0),
           COALESCE(totals.new_commits, 0), COALESCE(totals.lines_added, 0),
           COALESCE(totals.lines_deleted, 0)
    FROM dates LEFT JOIN totals USING (snapshot_date)
    ON CONFLICT (sig_id, snapshot_date) DO UPDATE
    SET new_prs = EXCLUDED.new_prs, closed_merged_prs = EXCLUDED.closed_merged_prs,
        new_issues = EXCLUDED.new_issues, closed_issues = EXCLUDED.closed_issues,
        active_contributors = EXCLUDED.active_contributors, new_commits = EXCLUDED.new_commits,
        lines_added = EXCLUDED.lines_added, lines_deleted = EXCLUDED.lines_deleted,
        created_at = NOW();

    DELETE FROM special_interest_groups
    WHERE org_id = club_id AND id = ANY(legacy_sig_ids) AND id <> target_sig_id;

    UPDATE organizations
    SET snapshot_generation = snapshot_generation + 1
    WHERE id = club_id;
END
$$;

COMMIT;
