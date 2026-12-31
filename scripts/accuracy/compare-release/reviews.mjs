import fs from "node:fs";

export function loadReviews(file, { old, new: candidate }, dropPrevious = false) {
  const records = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(records)) throw new Error("Reviewed differences must be a JSON array.");
  const active = [];
  const previous = [];
  for (const review of records) {
    if (
      !review ||
      ![
        review.oldVersion,
        review.newVersion,
        review.project,
        review.phase,
        review.surface,
        review.cause,
        review.reason,
      ].every((value) => typeof value === "string" && value.trim()) ||
      typeof review.digest !== "string" ||
      !/^[\da-f]{64}$/.test(review.digest) ||
      (review.place !== undefined && typeof review.place !== "string")
    ) {
      throw new Error(`Invalid reviewed difference: ${JSON.stringify(review)}`);
    }
    if (review.oldVersion === old && review.newVersion === candidate) active.push(review);
    else previous.push(review);
  }
  if (dropPrevious && previous.length) {
    if (!old || !candidate) throw new Error("Cannot drop stale reviews unless both builds report package versions.");
    fs.writeFileSync(file, `${JSON.stringify(active, null, 2)}\n`);
  }
  return { active, previous };
}
