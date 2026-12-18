/** Only an immutable published fixed paper supplies topics and points for a reusable exam. */
export const REUSABLE_EXAM_FROM = `FROM elearning_exams e
  JOIN elearning_papers p ON p.org_id=e.org_id AND p.id=e.paper_id AND p.status='published' AND p.composition_mode='fixed'
  JOIN LATERAL (
    SELECT count(*)::integer AS question_count, sum(pq.points) AS total_score
      FROM elearning_paper_questions pq WHERE pq.org_id=p.org_id AND pq.paper_id=p.id
  ) stats ON stats.question_count > 0 AND stats.total_score > 0`
