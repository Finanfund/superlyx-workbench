export function findAdoptedCanonicalAlignment(candidates, { publishDigest, canonicalDigest, authoringSourceTreeDigest = null, requireSourceTreeProof = false }) {
  if (!publishDigest || !canonicalDigest || !Array.isArray(candidates)) return null;
  const match = candidates.find((candidate) => (
    candidate?.state === "adopted"
    && candidate.sourcePublishDigest === publishDigest
    && candidate.adoptedDigest === canonicalDigest
    && (!requireSourceTreeProof || Boolean(authoringSourceTreeDigest && candidate.metadata?.adoptedAuthoringSourceTreeDigest))
    && (!candidate.metadata?.adoptedAuthoringSourceTreeDigest
      || candidate.metadata.adoptedAuthoringSourceTreeDigest === authoringSourceTreeDigest)
  ));
  if (!match) return null;
  return {
    candidateId: match.candidateId,
    sourcePublishDigest: match.sourcePublishDigest,
    adoptedDigest: match.adoptedDigest,
    adoptedAt: match.adoptedAt || null
  };
}
