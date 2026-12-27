export const PUBLIC_LISTING_STATUSES = ["unclaimed", "free", "verified", "premium"];
export const PUBLIC_LISTING_STATUS_SQL = "('unclaimed', 'free', 'verified', 'premium')";
export const PUBLIC_LISTING_PREDICATE = `p.publication_status = 'published'
  AND f.status IN ${PUBLIC_LISTING_STATUS_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM franchise_submission_reviews sr
    WHERE sr.franchise_id = f.id AND sr.status <> 'approved'
  )
  AND NOT EXISTS (
    SELECT 1 FROM legacy_declaration_holds lh
    WHERE lh.franchise_id = f.id
      AND lh.site_id = p.site_id
      AND NOT EXISTS (
        SELECT 1 FROM listing_declarations ld
        WHERE ld.franchise_id = f.id AND ld.site_id = lh.site_id AND ld.authority = 1 AND ld.truth = 1
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_moderation_holds mh
    WHERE mh.publication_id = p.id AND mh.site_id = p.site_id AND mh.cleared_at IS NULL
  )`;
export const RESERVED_LISTING_SLUGS = ["index", "kategori", "kota", "modal", "404", "alat-franchise", "bandingkan", "laporkan"];
