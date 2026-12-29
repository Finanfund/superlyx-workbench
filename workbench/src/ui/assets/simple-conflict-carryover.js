const ALLOWED_CHOICES = new Set(["current", "incoming", "manual", "delete"]);

function evidenceText(evidence) {
  if (typeof evidence === "string") return evidence.replace(/\r\n?/g, "\n");
  for (const key of ["text", "content"]) {
    if (typeof evidence?.[key] === "string") return evidence[key].replace(/\r\n?/g, "\n");
  }
  if (evidence?.exists === false || evidence?.unavailable) return "<missing>";
  return JSON.stringify(evidence ?? null);
}

function reviewSide(review, primary, fallbacks) {
  return review?.[primary] || fallbacks.map((key) => review?.[key]).find(Boolean) || null;
}

function reviewFingerprint(entry, review) {
  return JSON.stringify([
    "review",
    entry.path,
    review.semanticType || review.type || "",
    evidenceText(reviewSide(review, "baseline", [])),
    evidenceText(reviewSide(review, "current", ["local", "original"])),
    evidenceText(reviewSide(review, "incoming", ["remote", "candidate", "roundTrip"]))
  ]);
}

function pathFingerprint(entry) {
  return JSON.stringify([
    "path",
    entry.path,
    evidenceText(entry.baseline),
    evidenceText(entry.current),
    evidenceText(entry.incoming)
  ]);
}

function decisionUnits(entries) {
  return entries.flatMap((entry) => entry.reviewItems?.length
    ? entry.reviewItems.map((review) => ({ key: review.reviewId, fingerprint: reviewFingerprint(entry, review) }))
    : [{ key: entry.path, fingerprint: pathFingerprint(entry) }]);
}

function safeDecision(decision) {
  if (!decision || !ALLOWED_CHOICES.has(decision.choice)) return null;
  if (decision.choice === "manual" && typeof decision.resolvedText !== "string") return null;
  return {
    choice: decision.choice,
    ...(typeof decision.resolvedText === "string" ? { resolvedText: decision.resolvedText } : {})
  };
}

export function captureAuthorityDecisionCarryover(entries, decisions) {
  const units = [];
  for (const unit of decisionUnits(entries)) {
    const decision = safeDecision(decisions.get(unit.key));
    if (decision) units.push({ fingerprint: unit.fingerprint, decision });
  }
  return { schemaVersion: 1, units };
}

export function restoreAuthorityDecisionCarryover(entries, carryover) {
  const pools = new Map();
  for (const unit of carryover?.schemaVersion === 1 && Array.isArray(carryover.units) ? carryover.units : []) {
    const decision = safeDecision(unit?.decision);
    if (!decision || typeof unit.fingerprint !== "string") continue;
    const pool = pools.get(unit.fingerprint) || [];
    pool.push(decision);
    pools.set(unit.fingerprint, pool);
  }

  const decisions = new Map();
  for (const unit of decisionUnits(entries)) {
    const pool = pools.get(unit.fingerprint);
    if (pool?.length) decisions.set(unit.key, pool.shift());
  }
  const offered = [...pools.values()].reduce((total, pool) => total + pool.length, decisions.size);
  return { decisions, restored: decisions.size, dropped: Math.max(0, offered - decisions.size) };
}
