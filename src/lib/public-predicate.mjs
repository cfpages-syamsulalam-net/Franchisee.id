export const PUBLIC_LISTING_STATUSES = ["unclaimed", "free", "verified", "premium"];
export const PUBLIC_LISTING_STATUS_SQL = "('unclaimed', 'free', 'verified', 'premium')";
export const PUBLIC_LISTING_PREDICATE = `p.publication_status = 'published'
  AND f.status IN ${PUBLIC_LISTING_STATUS_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM franchise_submission_reviews sr
    WHERE sr.franchise_id = f.id AND sr.status <> 'approved'
  )`;
export const RESERVED_LISTING_SLUGS = ["index", "kategori", "kota", "modal", "404", "alat-franchise", "bandingkan"];
