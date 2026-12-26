import type { PlaneOriginalReview } from "@amo-studio/protocol";

// A manual note or a previous candidate's result cannot satisfy a required shared run.
export function needsUnityEvidence(review?: PlaneOriginalReview) {
  if (!review) return false;
  const unity = review.unity;
  if (!unity?.requiresVisual && !unity?.requiresRecording) return false;
  const run = unity.current;
  return !run || run.state !== "ready" || !!run.ephemeral || (!run.image && !run.video) || run.resultId !== review.resultId ||
    (!!review.commit && run.commit !== review.commit) || (!!unity.botVerification && !unity.botReport?.passed);
}
