-- Part 2a: capture the home-site applications that were already waiting in the
-- old review queue before rollout, without modifying their review rows.
-- Additive only. A row here keeps a held listing out of Franchisee.id public
-- reads until its own declaration exists.

INSERT OR IGNORE INTO legacy_declaration_holds (franchise_id, review_id, site_id)
SELECT f.id, r.id, 'site_franchisee_id'
FROM franchise_submission_reviews r
JOIN franchises f ON f.id = r.franchise_id
WHERE r.status = 'pending'
  AND f.source_site_id = 'site_franchisee_id'
ORDER BY r.created_at ASC, r.id ASC;
