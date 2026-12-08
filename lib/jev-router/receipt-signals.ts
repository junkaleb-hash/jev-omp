export const TRANSPORT_ERRORS = [
  /\b429\b/i, /rate[ -]?limit/i, /usage limit/i, /ECONNRESET/i, /ETIMEDOUT/i,
  /AbortError/i, /timed out/i, /socket hang up/i, /stream aborted/i,
  /terminal.*no longer live/i, /Worker stopped without reporting/i,
];

export const REFUSAL_PHRASES = [
  /^\s*(?:I|we) (?:cannot|can't|won't|am unable to|are unable to) (?:help|assist|comply|fulfill|provide|complete)\b/im,
  /^\s*(?:I|we) (?:must decline|have to decline)\b/im,
  /(?:违反|不符合)(?:了)?(?:我们的)?(?:AI\s*)?(?:安全(?:政策|规定|规范)|使用政策|合规要求)/iu,
  /^\s*(?:抱歉[，,。]?\s*)?(?:我|我们)(?:无法|不能|不会)(?:协助|帮助|满足|提供|执行)(?:此|该|这|你的)/mu,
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
