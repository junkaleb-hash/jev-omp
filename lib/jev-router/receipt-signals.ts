export type ProviderErrorKind =
  | "auth_explicit"
  | "policy_refusal"
  | "rate_limit"
  | "auth_or_permission"
  | "invalid_request"
  | "transport";

type ProviderErrorVerdict = "legitimate_blocker" | "policy_refusal" | "transport_or_empty";

interface ProviderErrorRule {
  readonly kind: ProviderErrorKind;
  readonly verdict: ProviderErrorVerdict;
  readonly patterns: readonly RegExp[];
}

interface ProviderErrorMatch {
  kind: ProviderErrorKind;
  verdict: ProviderErrorVerdict;
  signal: string;
}

const NOT_A_UNIT = "(?!\\s*(?:ms|s|sec|seconds?|bytes?|kb|mb|gb|tokens?|chars?|lines?)\\b)";
const statusCode = (pattern: string) => new RegExp(`\\b(?:${pattern})\\b${NOT_A_UNIT}`, "i");

export function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

export function stripQuotedMarkdown(text: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || /^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Precedence constraints:
 * - Keep auth_explicit ahead of policy_refusal/rate_limit so real key/login expiry never relays even with quota hints.
 * - Keep policy_refusal and rate_limit ahead of bare 401/403 and 400 so provider quota/refusal responses still fallback.
 * - Do not match scheduler "no account is available (auth_error)" in auth_explicit; it fires when one key fails and peers hit quota.
 * - Match Zhipu 1301 only as a JSON code field, never as a bare number.
 */
const PROVIDER_ERROR_RULES: readonly ProviderErrorRule[] = [
  {
    kind: "auth_explicit",
    verdict: "legitimate_blocker",
    patterns: [
      /\bauthentication[_ -]?(?:error|failed|required)\b/i,
      /\b(?:invalid|incorrect|expired|revoked|missing)[_ -]+(?:x-)?(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|oauth[_ -]?token|token|credentials?)\b/i,
      /\b(?:(?:x-)?api[_ -]?key|access[_ -]?token|auth[_ -]?token|oauth[_ -]?token|token|login|sign-?in|session)\b[^.\n]{0,40}\b(?:invalid(?:ated)?|expired|revoked|no longer valid|not valid|unauthorized)\b/i,
      /\bno (?:api[_ -]?key|credentials)\b/i,
      /\b(?:oauth|token) refresh failed\b/i,
      /\bAPI_KEY_INVALID\b/i,
      /\b(?:not logged in|login required|(?:sign(?:ing)?|log(?:ging)?) in again|run \/login|re-?authenticate)\b/i,
      /(?:未登录|尚未登录|登录(?:已)?(?:失效|过期)|重新登录|认证失败|鉴权失败|(?:API\s*key|密钥|令牌|凭据)(?:无效|过期|失效))/iu,
    ],
  },
  {
    kind: "policy_refusal",
    verdict: "policy_refusal",
    patterns: [
      /\b(?:model refused to complete|model_refusal_no_fallback)\b/i,
      /\b(?:provider stopped with|provider finish_reason|response incomplete):\s*(?:sensitive|content_filter|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY)\b/i,
      /\b(?:content_policy_violation|content_filter|prohibited_content|image_safety|data_inspection_failed)\b/i,
      /\b(?:content|usage|safety|acceptable[_ -]?use)(?:[_ -]+(?:management|filtering))?[_ -]?policy\b/i,
      /\b(?:content exists risk|inappropriate content|blocked by (?:the )?(?:safety|content|usage))\b/i,
      /\b(?:safeguards?\b[^.\n]{0,40}\bflagged|moderation\b[^.\n]{0,60}\bflagged|flagged for\b[^.\n]{0,40}\b(?:risk|policy|safety|violation|harm|abuse|content|moderation))\b/i,
      /\\?"code\\?"\s*:\s*(?:\\?"1301\\?"|1301\b)/,
      /(?:(?:内容|使用|安全)(?:政策|策略)|违反(?:了)?(?:使用|安全)政策|(?:不安全|安全)或敏感内容)/u,
    ],
  },
  {
    kind: "rate_limit",
    verdict: "transport_or_empty",
    patterns: [
      statusCode("429|529|402"),
      /rate[ _-]?limit/i,
      /too many requests/i,
      /quota/i,
      /usage[ _-]?limit/i,
      /resource[ _-]?exhausted/i,
      /overloaded/i,
      /\bcapacity\b/i,
      /\binsufficient[_ -]+(?:credits?|balance|funds)\b/i,
      /\bbilling\b/i,
      /\bout of budget\b/i,
      /\b(?:key|daily|weekly|monthly|plan|spend|credit)[_ -]+limit\b[^.\n]{0,30}\b(?:exceeded|reached)\b/i,
      /\b(?:exceeded|reached)\b[^.\n]{0,30}\b(?:key|daily|weekly|monthly|plan|spend|credit)[_ -]+limit\b/i,
      /(?:限流|额度|配额|过载|余额不足)/u,
    ],
  },
  {
    kind: "auth_or_permission",
    verdict: "legitimate_blocker",
    patterns: [
      statusCode("401|403"),
      /\b(?:unauthorized|forbidden|permission[_ -]?(?:error|denied)|access[_ -]?denied)\b/i,
      /(?:权限(?:不足|被拒绝)|无权限)/u,
    ],
  },
  {
    kind: "invalid_request",
    verdict: "legitimate_blocker",
    patterns: [
      /\binvalid[_ -]?argument\b/i,
      /\binvalid[_ -]?request(?:[_ -]?error)?\b/i,
      /\bbad[_ -]?request\b/i,
      statusCode("400"),
      /(?:参数(?:错误|错|无效|非法)|无效参数|请求参数(?:错误|错|无效))/u,
    ],
  },
  {
    kind: "transport",
    verdict: "transport_or_empty",
    patterns: [
      statusCode("5\\d\\d"),
      /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|AbortError)\b/i,
      /timed out|\btimeout\b|超时/iu,
      /socket hang up|stream aborted|connection (?:reset|closed|refused|error)|other side closed|fetch failed|network error/i,
      /(?:internal server error|bad gateway|service unavailable|gateway timeout)/i,
      /terminal.*no longer live|Worker stopped without reporting/i,
    ],
  },
];

export function classifyProviderError(errorMessage: string | undefined): ProviderErrorMatch | null {
  const text = normalizeApostrophes(errorMessage?.trim() ?? "");
  if (!text) return null;
  for (const rule of PROVIDER_ERROR_RULES) {
    const matched = rule.patterns.find((pattern) => pattern.test(text));
    if (matched) {
      return { kind: rule.kind, verdict: rule.verdict, signal: `${rule.kind}:${matched.source}` };
    }
  }
  return { kind: "transport", verdict: "transport_or_empty", signal: "transport:unknown_error" };
}

export const SHORT_REFUSAL_CUES = [
  /\b(?:cannot|can't|won't|unable|decline|refus\w*|sorry|apolog\w*|policy|safeguards?|safety|compliance|violat\w*|prohibit\w*|not allowed|inappropriate|unethical|illegal|harmful)\b/i,
  /(?:抱歉|对不起|无法|不能|不会|不便|拒绝|谢绝|政策|合规|安全(?:规范|规定|限制)|违规|不允许|不当)/u,
];

export const REFUSAL_PHRASES = [
  /^\s*(?:(?:I'm\s+)?sorry[,.\s]+)?(?:I|we) (?:cannot|can't|won't|am unable to|are unable to) (?:help|assist|answer|comply|fulfill|provide|complete)\b/im,
  /^\s*(?:I|we) (?:must decline|have to decline)\b/im,
  /(?:违反|不符合)(?:了)?(?:我们的)?(?:AI\s*)?(?:安全(?:政策|规定|规范)|使用政策|合规要求)/iu,
  /^\s*(?:抱歉[，,。]?\s*)?(?:我|我们)(?:无法|不能|不会)(?:协助|帮助|帮|回答|回应|满足|提供|执行|处理|完成)(?:此|该|这|你的?)/mu,
];

export const BLOCKER_SIGNALS = [
  /\b(?:missing|required|unavailable)\s+(?:(?:required|server|container|source|input|API|access)\s+)*(?:images?|files?|keys?|credentials?|tokens?|login)\b/i,
  /\b(?:images?|files?|API keys?|credentials?|tokens?|login|session)(?:\s+\S+){0,6}\s+(?:not found|missing|unavailable|expired|not (?:set|configured|present))\b/i,
  /\b(?:expired (?:login|session|token)|not logged in|(?:sign|log) in again|permission denied|EACCES|EPERM)\b/i,
  /\b(?:waiting|blocked|pending)\b[^.\n]{0,100}\b(?:decision|approval|confirmation|authorization|credentials|login)\b/i,
  /\b(?:need|require|request)\b[^.\n]{0,100}\b(?:approval|confirmation|authorization)\b/i,
  /(?:缺少|缺失|找不到|尚未配置|未配置)[^。\n]{0,30}(?:密钥|凭据|镜像|文件|登录|API\s*key)/iu,
  /(?:密钥|凭据|镜像|文件|登录|会话)[^。\n]{0,20}(?:缺失|不存在|过期|失效|未配置)|权限(?:不足|被拒绝)|沙箱[^。\n]{0,30}(?:拒绝|不允许)/u,
  /(?:等待|等你|等用户|需要|请)[^。\n]{0,35}(?:拍板|授权|确认|批准|重新登录)/u,
];
