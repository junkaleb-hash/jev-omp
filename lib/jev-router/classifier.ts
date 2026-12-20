import { normalizeChoiceAnswer } from "./client.ts";
import type { ChoiceQuestion, JudgeCall } from "./client.ts";
import type { Catalog, ClassificationPolicy, DegradedCode, QuestionOutcome } from "./types.ts";

export const DEFAULT_CLASSIFICATION_POLICY: ClassificationPolicy = {
  clearConfidence: 0.70, minUsableConfidence: 0.25, minTopProbability: 0.35, maxNormalizedEntropy: 0.88,
};

export function buildClassificationQuestions(options: { needKind: boolean; needDifficulty: boolean; catalog: Catalog }): Record<string, ChoiceQuestion> {
  const { needKind, needDifficulty, catalog } = options;
  const questions: Record<string, ChoiceQuestion> = {};
  if (needKind) questions.kind = { type: "choice", instructions: "Classify the primary work in this task.", criteria: catalog.kinds };
  if (needDifficulty) questions.difficulty = { type: "choice", instructions: "Estimate the complexity of the work required by this task.", criteria: catalog.difficulty };
  return questions;
}

export function normalizedEntropy(probabilities: Record<string, number>, classCount: number): number {
  if (classCount < 2) return 0;
  const positive = Object.values(probabilities).filter((p) => p > 0 && Number.isFinite(p));
  const sum = positive.reduce((total, p) => total + p, 0);
  const entropy = positive.reduce((total, value) => {
    const p = value / sum;
    return total - p * Math.log(p);
  }, 0);
  return Math.min(1, entropy / Math.log(classCount));
}

export function evaluateChoiceAnswer(
  rawAnswer: unknown, criteriaKeys: readonly string[], policy: ClassificationPolicy,
  options: { asked: boolean; required: boolean; questionName: string; callError?: string; callErrorCode?: DegradedCode },
): QuestionOutcome {
  const { asked, required, questionName, callError, callErrorCode } = options;
  const empty: QuestionOutcome = {
    asked, required, status: "skipped", rawChoice: null, acceptedChoice: null, secondaryChoices: [],
    confidence: null, topProbability: null, normalizedEntropy: null, probabilities: null, degradedReason: null,
  };
  if (!asked) return empty;
  const answer = normalizeChoiceAnswer(rawAnswer, criteriaKeys);
  if (callError || callErrorCode || !answer) {
    return { ...empty, status: "error", degradedReason: {
      code: callErrorCode ?? "malformed_answer", question: questionName, message: callError ?? "Judge answer was missing or malformed.",
    } };
  }
  const { choice, confidence, probabilities } = answer;
  const totalMass = Object.values(probabilities).reduce((sum, value) => sum + (value > 0 ? value : 0), 0);
  if (!(totalMass > 0)) {
    return { ...empty, status: "error", degradedReason: {
      code: "malformed_answer", question: questionName, message: "Judge probabilities had no positive mass.",
    } };
  }
  const normalized = Object.fromEntries(
    Object.entries(probabilities).map(([key, value]) => [key, value > 0 ? value / totalMass : 0]),
  );
  const topProbability = normalized[choice] ?? 0;
  const entropy = normalizedEntropy(normalized, criteriaKeys.length);
  const secondaryChoices = Object.entries(normalized)
    .filter(([key, probability]) => key !== choice && probability >= 0.15)
    .map(([key, probability]) => ({ choice: key, probability }))
    .sort((a, b) => b.probability - a.probability);
  const informative = topProbability >= policy.minTopProbability && entropy <= policy.maxNormalizedEntropy && confidence > 0;
  const clear = informative && (
    confidence >= policy.clearConfidence
    || (topProbability >= policy.clearConfidence && confidence >= policy.minUsableConfidence)
  );
  const bimodal = topProbability >= 0.42 && entropy <= 0.72;
  const mixed = informative && (confidence >= policy.minUsableConfidence || bimodal);
  return {
    ...empty, status: clear ? "clear" : mixed ? "mixed" : "unusable", rawChoice: choice,
    acceptedChoice: clear || mixed ? choice : null, confidence, topProbability, secondaryChoices,
    normalizedEntropy: entropy, probabilities: totalMass > 1.01 ? normalized : probabilities,
    degradedReason: clear || mixed ? null : { code: "low_signal", question: questionName, message: "Judge probabilities did not meet the usability thresholds." },
  };
}

/** Reads one question of a judge call. A question that was not asked counts as skipped. */
export function choiceOutcome(
  call: JudgeCall, questions: Record<string, ChoiceQuestion>, name: string, policy: ClassificationPolicy,
): QuestionOutcome {
  const answer = Object.hasOwn(call.answers, name) ? call.answers[name] : undefined;
  const failure = call.questionErrors && Object.hasOwn(call.questionErrors, name) ? call.questionErrors[name] : undefined;
  return evaluateChoiceAnswer(answer, Object.keys(questions[name]?.criteria ?? {}), policy, {
    asked: Object.hasOwn(questions, name), required: Object.hasOwn(questions, name), questionName: name,
    callError: failure?.message ?? (answer ? undefined : call.error),
    callErrorCode: failure?.code ?? (answer ? undefined : call.errorCode),
  });
}

export function pickEffortFromOutcome(efforts: readonly string[], difficulty: QuestionOutcome | undefined, catalog: Catalog): string | null {
  if (efforts.length < 2) return efforts[0] ?? null;
  const order = catalog.difficultyOrder ?? Object.keys(catalog.difficulty);
  const defaultIndex = Math.max(0, order.indexOf(catalog.defaultDifficulty ?? "substantial"));
  const probs = difficulty?.acceptedChoice ? difficulty.probabilities : null;
  const mass = probs ? order.reduce((sum, key) => sum + (probs[key] ?? 0), 0) : 0;
  const rank = probs && mass ? order.reduce((sum, key, i) => sum + (probs[key] ?? 0) * i, 0) / mass : defaultIndex;
  return efforts[Math.round(rank * (efforts.length - 1) / Math.max(1, order.length - 1))];
}
