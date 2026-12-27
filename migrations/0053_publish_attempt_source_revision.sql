-- Part 2a: pin the production source revision on each publish attempt so a
-- later verification run does not substitute its own runner commit.

ALTER TABLE site_publish_attempts ADD COLUMN source_revision TEXT;
