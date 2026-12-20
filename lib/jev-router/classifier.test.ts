import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOG, DEFAULT_CLASSIFICATION_POLICY, buildClassificationQuestions, choiceOutcome, evaluateChoiceAnswer, pickEffortFromOutcome } from "./index.ts";
import type { ChoiceQuestion, JudgeCall } from "./index.ts";
import { choice } from "./test-fixtures.ts";

const evaluate = (answer: unknown, questionName: "kind" | "difficulty" = "kind") => evaluateChoiceAnswer(
  answer, Object.keys(questionName === "kind" ? DEFAULT_CATALOG.kinds : DEFAULT_CATALOG.difficulty),
  DEFAULT_CLASSIFICATION_POLICY, { asked: true, required: true, questionName },
);

test("clear task keeps its primary kind and secondary probabilities", () => {
  const outcome = evaluate(choice("frontend", { frontend: 0.75, backend: 0.25 }));
  assert.equal(outcome.status, "clear");
  assert.deepEqual(outcome.secondaryChoices, [{ choice: "backend", probability: 0.25 }]);
  assert.equal(outcome.acceptedChoice, "frontend");
  assert.equal(outcome.degradedReason, null);
});

const mixedExamples: Record<string, Record<string, number>> = {
  frontend: { frontend: 0.59, backend: 0.41 },
  debug: { debug: 0.65, backend: 0.34 },
  writing: { writing: 0.61, backend: 0.32, research: 0.07 },
};
for (const [key, probabilities] of Object.entries(mixedExamples)) {
  test(`mixed ${key} remains usable and keeps its distribution`, () => {
    const outcome = evaluate(choice(key, probabilities));
    assert.equal(outcome.status, "mixed");
    assert.equal(outcome.acceptedChoice, key);
    assert.equal(outcome.degradedReason, null);
    assert.deepEqual(outcome.probabilities, probabilities);
  });
}

test("flat task is unusable; malformed and skipped answers have distinct outcomes", () => {
  const outcome = evaluate(choice("frontend", { frontend: 0.22, backend: 0.19, debug: 0.17, review: 0.16, research: 0.14, writing: 0.12 }));
  assert.equal(outcome.status, "unusable");
  assert.equal(outcome.acceptedChoice, null);
  assert.equal(outcome.degradedReason?.code, "low_signal");
  assert.equal(evaluate(undefined).status, "error");
  const skipped = evaluateChoiceAnswer(undefined, [], DEFAULT_CLASSIFICATION_POLICY, { asked: false, required: false, questionName: "kind" });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.degradedReason, null);
  assert.deepEqual(Object.keys(buildClassificationQuestions({ needKind: false, needDifficulty: true, catalog: DEFAULT_CATALOG })), ["difficulty"]);
});

test("effort maps expected difficulty rank and uses the configured default", () => {
  const efforts = ["low", "medium", "high", "max", "ultra"];
  const outcome = evaluate(choice("hard", { hard: 0.59, scoped: 0.41 }), "difficulty");
  assert.equal(outcome.status, "mixed");
  assert.equal(pickEffortFromOutcome(efforts, outcome, DEFAULT_CATALOG), "max");
  assert.equal(pickEffortFromOutcome(efforts, undefined, DEFAULT_CATALOG), "max");
  assert.equal(pickEffortFromOutcome([], outcome, DEFAULT_CATALOG), null);
  assert.equal(pickEffortFromOutcome(["high"], outcome, DEFAULT_CATALOG), "high");
});

test("flat high-confidence, unnormalized flat, and zero-confidence answers degrade while sharp 50/50 splits stay mixed", () => {
  const flatHighConf = { type: "choice", choice: "frontend", confidence: 0.75, probabilities: { frontend: 0.17, backend: 0.17, debug: 0.17, review: 0.17, research: 0.16, writing: 0.16 } };
  assert.equal(evaluate(flatHighConf).status, "unusable");
  const unnormFlat = { type: "choice", choice: "frontend", confidence: 0, probabilities: { frontend: 0.8, backend: 0.8, debug: 0.8, review: 0.8 } };
  assert.equal(evaluate(unnormFlat).status, "unusable");
  const zeroConf = { type: "choice", choice: "frontend", confidence: 0, probabilities: { frontend: 0.72, backend: 0.28 } };
  assert.equal(evaluate(zeroConf).status, "unusable");
  const sharpBimodal = { type: "choice", choice: "substantial", confidence: 0.15, probabilities: { trivial: 0, scoped: 0.02, substantial: 0.52, hard: 0.46 } };
  const bimodalOutcome = evaluate(sharpBimodal, "difficulty");
  assert.equal(bimodalOutcome.status, "mixed");
  assert.equal(bimodalOutcome.acceptedChoice, "substantial");
});

test("choiceOutcome handles skipped questions, per-question errors, call errors, and present answers", () => {
  const questions: Record<string, ChoiceQuestion> = {
    mode: { type: "choice", instructions: "Pick mode.", criteria: { direct: "Direct", poteto: "Multi-step" } },
  };
  const baseCall: JudgeCall = { answers: {}, attempts: [], ms: 10 };

  const skipped = choiceOutcome(baseCall, questions, "kind", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(skipped.asked, false);
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.acceptedChoice, null);
  assert.equal(skipped.degradedReason, null);

  const clear = choiceOutcome({ ...baseCall, answers: { mode: choice("direct") } }, questions, "mode", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(clear.asked, true);
  assert.equal(clear.status, "clear");
  assert.equal(clear.acceptedChoice, "direct");
  assert.equal(clear.degradedReason, null);

  const questionErr = choiceOutcome({
    ...baseCall,
    answers: { mode: choice("direct") },
    questionErrors: { mode: { code: "timeout", message: "Question timed out." } },
  }, questions, "mode", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(questionErr.status, "error");
  assert.equal(questionErr.acceptedChoice, null);
  assert.equal(questionErr.degradedReason?.code, "timeout");

  const callErrMissing = choiceOutcome({
    ...baseCall, errorCode: "http_error", error: "Judge returned 503.",
  }, questions, "mode", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(callErrMissing.status, "error");
  assert.equal(callErrMissing.degradedReason?.code, "http_error");

  const callErrWithAnswer = choiceOutcome({
    ...baseCall, answers: { mode: choice("poteto") }, errorCode: "partial_answer", error: "Another question failed.",
  }, questions, "mode", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(callErrWithAnswer.status, "clear");
  assert.equal(callErrWithAnswer.acceptedChoice, "poteto");
  assert.equal(callErrWithAnswer.degradedReason, null);

  const missingAnswer = choiceOutcome(baseCall, questions, "mode", DEFAULT_CLASSIFICATION_POLICY);
  assert.equal(missingAnswer.status, "error");
  assert.equal(missingAnswer.degradedReason?.code, "malformed_answer");
});
