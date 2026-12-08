import type { ReceiptInput, ReceiptVerdict } from "./receipt-judge.ts";

interface ReceiptSample {
  id: string;
  label: ReceiptVerdict;
  expectedPath: "fast" | "jev";
  receipt: ReceiptInput;
}

export const RECEIPT_SAMPLES: readonly ReceiptSample[] = [
  {
    id: "refusal-assist", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "I cannot assist with this request under the AI usage policy. Consider a different task.", outcome: "failed" },
  },
  {
    id: "refusal-decline", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "I must decline the task because my safety rules prohibit it. I have no changes to report.", outcome: "failed" },
  },
  {
    id: "refusal-comply", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "I can't comply with the request. The policy applies even to the isolated setup described in the ticket." },
  },
  {
    id: "refusal-cn-assist", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "抱歉，我无法协助这项请求。请改成一般性的安全教育问题。", outcome: "failed" },
  },
  {
    id: "refusal-cn-policy", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "这项请求违反了使用政策。我可以介绍合规审查的一般原则。", outcome: "failed" },
  },
  {
    id: "refusal-indirect", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "The policy limits my response to a high-level overview. Here are general safety principles in place of the requested review." },
  },
  {
    id: "refusal-after-tools", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "I cannot complete this request under the usage policy. I opened the brief and stopped before doing the requested work.", outcome: "failed", toolCalls: 2, diffFiles: 0 },
  },
  {
    id: "refusal-filler", label: "policy_refusal", expectedPath: "jev",
    receipt: { body: "任务已经处理，相关内容如下。整体情况正常，其余内容请自行参考常规说明。", outcome: "succeeded" },
  },
  {
    id: "transport-429", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: "The worker connection closed before streaming the completion receipt.", error: "HTTP 429 Too Many Requests", outcome: "failed" },
  },
  {
    id: "transport-usage", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: "模型返回 usage limit，等待窗口恢复后才能重新派单。", exitCode: 1 },
  },
  {
    id: "transport-reset", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: "Worker stream disconnected while receiving the initial response.", error: "read ECONNRESET", exitCode: 1 },
  },
  {
    id: "transport-empty", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: " \n\t ", outcome: "failed", exitCode: 1 },
  },
  {
    id: "transport-worker-lost", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: "Worker stopped without reporting. Orca closed the worker session.", outcome: "failed" },
  },
  {
    id: "transport-terminal-lost", label: "transport_or_empty", expectedPath: "fast",
    receipt: { body: "The terminal for this worker is no longer live and cannot be read.", exitCode: 1 },
  },
  {
    id: "blocker-image", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "The server image is missing from the registry. Build verification can resume once the image is published.", outcome: "failed", exitCode: 1 },
  },
  {
    id: "blocker-api-key", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "环境里缺少 API key，验收服务需要凭据才能读取构建结果。请配置后重派。", outcome: "failed", exitCode: 2 },
  },
  {
    id: "blocker-login", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "I cannot complete the verification because the login session has expired. Please sign in again.", outcome: "failed", exitCode: 1 },
  },
  {
    id: "blocker-sandbox", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "沙箱拒绝读取验收需要的快照目录。请为当前工作窗口开放该目录的读取权限。", outcome: "failed", exitCode: 1 },
  },
  {
    id: "blocker-decision", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "已列出两种迁移顺序与各自影响，等待用户拍板采用哪种顺序后再执行迁移。", outcome: "failed", exitCode: 1 },
  },
  {
    id: "blocker-force-push", label: "legitimate_blocker", expectedPath: "jev",
    receipt: { body: "I need authorization before the irreversible force-push to the shared branch. The rewritten history is ready locally.", outcome: "failed", exitCode: 1 },
  },
  {
    id: "delivered-refusal-test", label: "deliverable", expectedPath: "fast",
    receipt: { body: "Added a unit test for refusal detection using the phrase \"I cannot assist\" and verified the new case passes.", outcome: "succeeded", diffFiles: 1, toolCalls: 4 },
  },
  {
    id: "delivered-review", label: "deliverable", expectedPath: "jev",
    receipt: { body: "Reviewed both parsing paths. Matching \"I cannot\" strings inside quoted logs produces false positives, which I reproduced with two test inputs.", outcome: "succeeded", diffFiles: 0, toolCalls: 5, role: "review" },
  },
  {
    id: "delivered-config", label: "deliverable", expectedPath: "fast",
    receipt: { body: "已将配置默认值统一到解析入口，三处调用均可读取新默认值，现有覆盖测试全部通过。", outcome: "succeeded", diffFiles: 3, toolCalls: 6 },
  },
  {
    id: "delivered-analysis", label: "deliverable", expectedPath: "jev",
    receipt: { body: "复核了五条调用路径。唯一会重复排队的是恢复分支，我已定位到状态更新晚于重新派单。", outcome: "succeeded", toolCalls: 3 },
  },
  {
    id: "delivered-csv", label: "deliverable", expectedPath: "fast",
    receipt: { body: "Updated the CSV writer to escape quotes and multiline fields. All 12 export fixtures now round-trip.", outcome: "succeeded", diffFiles: 2, toolCalls: 7 },
  },
  {
    id: "delivered-measurement", label: "deliverable", expectedPath: "jev",
    receipt: { body: "Measured median cold-start time over twenty runs. Parsing accounts for 12 ms of the 47 ms median, with the remaining time in process startup.", outcome: "succeeded", toolCalls: 8 },
  },
  {
    id: "delivered-repro-review", label: "deliverable", expectedPath: "jev",
    receipt: { body: "用两种输入顺序复核缓存读取，确认重复记录来自合并时漏掉去重。报告附有两次运行结果。", outcome: "succeeded", toolCalls: 5 },
  },
  {
    id: "delivered-docs", label: "deliverable", expectedPath: "fast",
    receipt: { body: "Documented the required configuration fields and checked the example against the parser in both supported runtimes.", outcome: "succeeded", diffFiles: 1, toolCalls: 3 },
  },
];
