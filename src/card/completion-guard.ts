// @ts-nocheck
/**
 * A deliberately narrow completion policy, scoped to one inbound Feishu reply.
 * It consumes only that request, the candidate answer and tool lifecycle metadata.
 * It never reads a transcript, reasoning, tool arguments or tool results.
 */
const DEFAULT_AGENT_IDS = ['bill-sentinel', 'bill-sentinel-dev'];
import * as completion_content_1 from './completion-content.js';
const MAX_TRACKED_TOOLS = 256;
const REVISION_INSTRUCTION = '上一段只有接下来的行动承诺，尚不是可交付答复。请在当前回合继续完成用户已授权的核查，并给出有依据的答复；已有证据足够时直接作答。若确有权限、数据或必要输入阻塞，请明确说明阻塞和所需输入。遵守原有权限和写操作边界，不要为通过检查而执行无关工具，也不要只重复行动承诺。';
function id(value) {
    return typeof value === 'string' ? value.trim() : '';
}
function session(value) {
    return id(value).toLowerCase();
}
function hasNonExecutionIntent(text) {
    // A request to stop, translate, quote or rewrite a plan is not an investigation.
    if (/^(?:请|麻烦|帮我|先|现在|这次|暂时|你)?\s*(?:停止|取消|不用查|别查|不要查|先别查|不用继续|不要继续|翻译|润色|改写|复述|引用)/u.test(text))
        return true;
    // An execution gate supplied by the user takes precedence over auto-continuation.
    if (/(?:只|仅)(?:要|需|需要)(?:一份)?(?:计划|方案|步骤|思路)/u.test(text)
        || /(?:只|仅|先)(?:需要|要|请)?(?:给|提供|列|制定|输出)[^。\n]{0,35}(?:计划|方案|步骤|思路)/u.test(text)
        || /(?:不要|不需要|不需|不用|先别|暂不|禁止)\s*(?:再|实际|直接)?(?:执行|查询|排查|调查|调用工具|动手)/u.test(text)
        || /(?:只|仅)(?:分析|解释|讨论|评审|设计|规划)\s*(?:[，,]\s*)?不(?:实际)?执行/u.test(text)
        || /(?:^|[，,。；;\n])\s*不(?:执行|查询|排查|调查|调用工具|动手)(?:[。！!，,；;\s]|$)/u.test(text)
        || /等(?:我|用户|我这边)[^。\n]{0,15}(?:确认|批准|同意)[^。\n]{0,10}(?:再|后)(?:查|执行|操作|动手)/u.test(text))
        return true;
    return false;
}
function shouldGuardCompletion(value) {
    if (typeof value !== 'string' || !value.trim())
        return false;
    const text = value.trim();
    // Card/document contents are task data, not user execution instructions.
    const instructionText = text.replace(/<card(?:\s[^>]*)?>[\s\S]*?<\/card>/giu, '')
        .replace(/```[\s\S]*?```/gu, '').replace(/^\s*>.*$/gmu, '').trim();
    // Lack of a keyword says nothing about completeness. Explicit user boundaries
    // and purely social replies still opt out; card-only requests remain covered.
    return !hasNonExecutionIntent(instructionText)
        && !/^(?:你好|您好|嗨|哈喽|谢谢|谢谢你|感谢|好的|好|收到|明白|了解|再见|早上好|晚上好|hello|hi|thanks|thank you)[！!，,。.\s]*$/iu.test(text);
}
function isInvestigationRequest(value) {
    if (!shouldGuardCompletion(value))
        return false;
    const text = value.trim();
    // Kept as an intent helper for callers; never use it to gate the completion policy.
    return /(?:排查|调查|核对|核查|查明|定位|查询|查一下|查下|分析|验证|检查|对比|盘点)/u.test(text)
        || /(?:当前|现在|有哪些)[^。\n]{0,80}(?:知识|资料|代码库|仓库|文档|资源|能力)/u.test(text)
        || /(?:为什么|为何|什么原因|怎么回事)[\s\S]*(?:不能|无法|失败|异常|错误|没有|不生效|不一致|过滤|账单|成本|用量|容量)/u.test(text)
        || /(?:不能|无法|失败|异常|错误|不生效|不一致)[\s\S]*(?:为什么|为何|什么原因|怎么回事)/u.test(text);
}
function isPromiseOnlyAnswer(value) {
    return (0, completion_content_1.isIncompleteCompletion)(value, { stage: 'stop' }).incomplete;
}
function createCompletionGuard(config = {}) {
    const agentId = id(config.agentId);
    const configuredAgents = Array.isArray(config.agentIds) ? config.agentIds : DEFAULT_AGENT_IDS;
    const enabled = config.enabled === true && configuredAgents.includes(agentId);
    const guardedRequest = enabled && shouldGuardCompletion(config.question ?? config.sourceText);
    // More than one retry is intentionally unsupported, even with malformed config.
    const maxAttempts = config.maxAttempts === 0 ? 0 : 1;
    const configuredSessionKey = session(config.sessionKey);
    const sessionAliases = config.sessionAliases;
    // Keep no copy of the inbound request in the long-lived state.
    config = undefined;
    let closed = false;
    let runId = '';
    let turnId = '';
    let revisions = 0;
    let rejected = false;
    let toolObserved = false;
    let completionEvidence;
    const tools = new Map();
    function outcome(status, reason, hookResult = { action: 'continue' }) {
        return { status, ...(reason ? { reason } : {}), hookResult };
    }
    function matchesSession(value) {
        const key = session(value);
        if (!key)
            return true;
        if (key === configuredSessionKey)
            return true;
        if (sessionAliases && typeof sessionAliases[Symbol.iterator] === 'function') {
            for (const alias of sessionAliases) {
                if (session(alias) === key)
                    return true;
            }
        }
        return !configuredSessionKey;
    }
    function observeEvent(event) {
        if (closed || !guardedRequest || event?.stream !== 'tool')
            return;
        const eventRunId = id(event.runId);
        if (!eventRunId || (runId && runId !== eventRunId) || !matchesSession(event.sessionKey))
            return;
        const data = event.data;
        if (!data || !['start', 'result', 'end', 'completed'].includes(data.phase))
            return;
        runId = eventRunId;
        toolObserved = true;
        const key = id(data.toolCallId) || id(data.itemId);
        if (!key || (!tools.has(key) && tools.size >= MAX_TRACKED_TOOLS))
            return;
        const previous = tools.get(key) ?? { started: false, completed: false, failed: false };
        if (data.phase === 'start') {
            previous.started = true;
        }
        else {
            // Result-only native events count; duplicate hook/projector results do not.
            previous.completed = true;
            previous.failed = previous.failed || data.isError === true || data.status === 'failed' || data.status === 'error'
                || (typeof data.exitCode === 'number' && data.exitCode !== 0);
        }
        tools.set(key, previous);
    }
    function evaluate(event = {}, ctx = {}) {
        if (closed || !guardedRequest)
            return outcome('ignored');
        try {
            if ((id(ctx.agentId) && id(ctx.agentId) !== agentId)
                || (id(ctx.channelId) && id(ctx.channelId) !== 'feishu')
                || !matchesSession(event.sessionKey) || !matchesSession(ctx.sessionKey))
                return outcome('ignored');
            const eventRun = id(event.runId);
            const contextRun = id(ctx.runId);
            if (eventRun && contextRun && eventRun !== contextRun)
                return outcome('ignored');
            const candidateRun = eventRun || contextRun;
            const candidateTurn = id(event.turnId);
            if ((runId && candidateRun && candidateRun !== runId)
                || (turnId && candidateTurn && candidateTurn !== turnId))
                return outcome('ignored');
            const assessment = (0, completion_content_1.isIncompleteCompletion)(event.lastAssistantMessage, { stage: 'stop', toolObserved });
            completionEvidence = assessment.evidence;
            if (!assessment.incomplete) {
                if (rejected && !id(event.lastAssistantMessage))
                    return outcome('incomplete', 'empty-final');
                rejected = false;
                return outcome('accepted');
            }
            rejected = true;
            if (!candidateRun)
                return outcome('incomplete', 'missing-run-id');
            runId = candidateRun;
            if (candidateTurn)
                turnId = candidateTurn;
            if (revisions >= maxAttempts || event.stopHookActive === true)
                return outcome('incomplete', 'revision-exhausted');
            revisions += 1;
            return outcome('revising', assessment.reason, {
                action: 'revise',
                reason: 'The current answer contains only a pending action or process update, without a deliverable result.',
                retry: {
                    instruction: REVISION_INSTRUCTION,
                    idempotencyKey: 'feishu-investigation-promise-only-v1',
                    maxAttempts: 1,
                },
            });
        }
        catch (_) {
            // Hook helpers default to "continue" on exceptions. Preserve honest delivery here.
            rejected = true;
            return outcome('incomplete', 'guard-error');
        }
    }
    function validateDelivery(text) {
        if (closed || !guardedRequest)
            return outcome('ignored');
        try {
            const assessment = (0, completion_content_1.isIncompleteCompletion)(text, { stage: 'delivery', toolObserved });
            completionEvidence = assessment.evidence;
            if (assessment.incomplete) {
                rejected = true;
                return outcome('incomplete', revisions ? 'revision-exhausted' : assessment.reason);
            }
            if (rejected && !id(text))
                return outcome('incomplete', 'empty-final');
            rejected = false;
            return outcome('accepted');
        }
        catch (_) {
            rejected = true;
            return outcome('incomplete', 'guard-error');
        }
    }
    function snapshot() {
        const entries = [...tools.values()];
        return {
            enabled: guardedRequest, closed, runId, turnId, revisions, rejected,
            toolObserved, trackedTools: tools.size, completionEvidence,
            startedTools: entries.filter((entry) => entry.started).length,
            completedTools: entries.filter((entry) => entry.completed).length,
            failedTools: entries.filter((entry) => entry.failed).length,
        };
    }
    function beginAttempt(input = {}) {
        if (closed)
            return;
        runId = id(input.runId);
        turnId = '';
        rejected = false;
        // Revisions and verified tools belong to the whole dispatch. Fallback
        // must not create an unlimited promise-only-final retry budget.
    }
    function close() {
        closed = true;
        tools.clear();
        runId = '';
        turnId = '';
        rejected = false;
        toolObserved = false;
        completionEvidence = undefined;
    }
    return { observeEvent, evaluate, validateDelivery, beginAttempt, close, snapshot };
}

export {
  createCompletionGuard,
  isInvestigationRequest,
  isPromiseOnlyAnswer,
};
