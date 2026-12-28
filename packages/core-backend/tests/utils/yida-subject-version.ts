// Only the protocol's exact initialization statement is exempt from no-write assertions.
export const YIDA_SUBJECT_ENSURE = 'INSERT INTO subject_authorization_versions (subject_id) VALUES ($1) ON CONFLICT (subject_id) DO NOTHING'
export const YIDA_SUBJECT_SHARE = 'SELECT subject_id, version::text AS version FROM subject_authorization_versions WHERE subject_id = $1 FOR SHARE'
