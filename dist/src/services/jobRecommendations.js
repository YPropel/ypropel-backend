"use strict";
// src/services/jobRecommendations.ts
Object.defineProperty(exports, "__esModule", { value: true });
exports.getJobRecommendationsForUser = getJobRecommendationsForUser;
const db_1 = require("../../db");
/**
 * Returns jobs matching the user's past interests.
 * - Matches category + job_type
 * - Excludes jobs the user already interacted with
 */
async function getJobRecommendationsForUser(userId, limit = 10) {
    // 1) What categories + job types did the user show interest in?
    const interestsRes = await (0, db_1.query)(`
    SELECT DISTINCT category, job_type
    FROM job_interest_events
    WHERE user_id = $1
      AND category IS NOT NULL
      AND job_type IS NOT NULL
    LIMIT 50;
  `, [userId]);
    if (interestsRes.rows.length === 0) {
        return [];
    }
    const categories = interestsRes.rows
        .map((r) => r.category)
        .filter(Boolean);
    const jobTypes = interestsRes.rows
        .map((r) => r.job_type)
        .filter(Boolean);
    if (categories.length === 0 || jobTypes.length === 0) {
        return [];
    }
    // 2) Recommend jobs in those same categories & job types,
    //    excluding jobs they already interacted with
    const recRes = await (0, db_1.query)(`
    SELECT j.*
    FROM jobs j
    WHERE j.is_active = TRUE
      AND j.category = ANY($2::text[])
      AND j.job_type = ANY($3::text[])
      AND j.id NOT IN (
        SELECT job_id FROM job_interest_events WHERE user_id = $1
      )
    ORDER BY j.posted_at DESC
    LIMIT $4;
  `, [userId, categories, jobTypes, limit]);
    return recRes.rows;
}
//# sourceMappingURL=jobRecommendations.js.map