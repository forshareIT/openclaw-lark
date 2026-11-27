// @ts-nocheck
/**
 * Local completion evidence, not a proof that an arbitrary answer is correct.
 * Classify independent clauses rather than treating an unrecognized opening as
 * a completed answer. Never inspect private reasoning or tool arguments/results.
 * Native final_answer is a transport boundary; it is not task completion evidence.
 */

const ACTION = '(?:核对|核查|检查|查询|查一下|查下|查看|查清|检索|搜索|排查|调查|分析|验证|定位|读取|盘点|整理|梳理|对照|比对|对比|确认|收集|获取|拉取|执行|处理|跟进|拆解|拆分|核算|计算|检查|接入|调用|追踪|追查|追溯|查找|找出|汇总|回复|反馈|给出|提供|呈现|展示|汇报)';
const ACTION_RE = new RegExp(ACTION, 'u');
const COMPLETED_ACTION = new RegExp(ACTION + '(?:了(?!解)|过(?!滤|程|期))|' + ACTION + '完成(?:了)?$', 'u');
const ACTION_START = new RegExp('^(?:(?:然后|随后|接着|接下来|再|同时|并|之后|先)(?:我|我们)?(?:会|将|先|再)?|(?:我|我们)(?:会|将|先|来|正在|继续|准备|打算|计划|着手|马上|现在)?)?' + ACTION, 'u');
const FUTURE_SUBJECT = /^(?:(?:我|我们|这边)(?:会|将|先|来|正在|继续|准备|打算|计划|着手|马上|现在)|(?:接下来|稍后|随后|然后|接着|现在|马上)(?:我|我们))/u;
const EXPLICIT_FUTURE = /^(?:(?:我|我们|这边)(?:会|将|准备|打算|计划)|(?:接下来|稍后|随后)(?:我|我们)(?:会|将|先)?)/u;
const FUTURE_RECIPIENT = /(?:给你|给您|向你|向您|为你|为您)(?:提供|反馈|回复|汇报|交付|呈现|结果|结论|答复)/u;
// A bare nominal skill after 会 describes ability, not an undertaking. Strong
// modalities such as 先/将/来 are handled separately and need no verb dictionary.
const NOMINAL_CAPABILITY = /^(?:我|我们)会(?:一点|一些|基础的|简单的)?\s*[A-Za-z][A-Za-z0-9+#. /-]*$/u;
const CAPABILITY_DESCRIPTION = /^(?:我|我们)(?:是|叫|负责|擅长|熟悉|能够|可以帮助|可以帮|支持)/u;
const ACTUAL_PAST = /^(?:我|我们|这边)?(?:已|已经|刚刚|刚才)/u;
const CONDITIONAL_COMPLETION = new RegExp(ACTION + '(?:了|过|完成|结束|完|好|清楚)(?:以|之)?后', 'u');
const PROCESS = /^(?:(?:我|我们|这边|本次|本轮)?(?:正在处理|正在排查|正在分析|正在核查|正在查询|正在整理|继续处理|开始处理)|(?:请)?(?:稍等|稍候|稍后|耐心等待)|(?:接下来|过程中|处理过程中|排查过程中|调查过程中|本次|本轮|全程)(?:我|我们)?(?:只|仅|不会|不做|不进行|保持)|(?:我|我们)?(?:不会|不做|不进行|仅做|只做|只进行|只读|仅查询|不触发))/u;
const ASSERTED_BLOCKER = /^(?:(?:但是|但|不过|然而|目前|当前|因为|由于|因此|可惜|实际上)\s*){0,3}(?:我|我们|这边)?(?:现在|目前|尚|仍|暂时)?(?:无法|不能|没有权限|无权限|权限不足|未能|失败|阻塞|缺少|缺失|还缺|需要你|需要您|请提供|请补充|请确认|是否方便|已取消|已停止|不再继续|停止调查)/u;
const ASSERTED_FINDING = /^(?:(?:但是|但|不过|然而|目前|当前|因此|实际|已经|已|我|我们)\s*){0,3}(?:已完成|已确认|已核实|已查明|已定位|已发现|已找到|已查到|查到了|找到了|确认了|定位到|发现|证据表明|日志表明|结果显示|(?:结论|根因|原因)(?:是|为)|是因为|实际是|可以通过|建议你|建议您|你可以|您可以)/u;

function normalize(value) {
    return value.trim()
        .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu, '$1')
        .replace(/https?:\/\/[^\s）)]+/gu, '<链接>')
        .replace(/^(?:(?:好的|好|收到|明白|了解|可以|没问题)[，,。！!\s]+){1,2}/u, '')
        .replace(/[*_`]/gu, '');
}
function classifyClause(value) {
    const text = value.trim().replace(/^(?:[-+•]|\d+[.)、])\s*/u, '');
    if (!text) return 'empty';
    if (ASSERTED_BLOCKER.test(text)) return 'blocker';
    if (NOMINAL_CAPABILITY.test(text) || CAPABILITY_DESCRIPTION.test(text)) return 'deliverable';
    // A completion word inside a future/conditional scope is not an observation:
    // "I will ... when X is complete" does not assert that X is already complete.
    const conditional = CONDITIONAL_COMPLETION.test(text);
    if (!ACTUAL_PAST.test(text)
        && ((EXPLICIT_FUTURE.test(text) || (conditional && FUTURE_SUBJECT.test(text)))
            || (FUTURE_RECIPIENT.test(text) && (EXPLICIT_FUTURE.test(text) || /(?:后|之后|以后|再)/u.test(text))))) return 'future';
    // A completed action/asserted finding is independent of any future work.
    if (ASSERTED_FINDING.test(text) || ((!conditional || ACTUAL_PAST.test(text)) && COMPLETED_ACTION.test(text))
        || (conditional && /(?:以|之)?后(?:才)?(?:发现|查明|确认了|核实了)/u.test(text))) return 'deliverable';
    if (conditional && !ACTUAL_PAST.test(text)) return 'procedure';
    if (PROCESS.test(text)) return 'process';
    // A subject/modality and an action can be separated by the object, scope,
    // method, etc. This handles arbitrary "我先按…来排查" scopes without mapping
    // each sentence, and also action lists following a colon.
    // An explicit first-person undertaking needs no known action verb. Unknown
    // verbs such as 看看/捋一下 must not silently become completed answers.
    if (FUTURE_SUBJECT.test(text)) return 'future';
    // Bare imperative steps can be the requested tutorial. They support an
    // existing first-person promise, but do not independently create one.
    if (ACTION_START.test(text)
        && !/(?:即可|就能|可以通过|可以用|用于|用来|意味着|指的是|定义为)/u.test(text)) return 'procedure';
    // A question about an investigative subject is not an asserted finding.
    if (/(?:是否|是不是|能否|为何|为什么)/u.test(text)) return 'unknown';
    // A how-to answer or an observed value can be a valid direct answer with no
    // tool call. These are positive content signals, not merely "not a plan".
    if (/(?:是|为|属于|采用|使用|对应|取自|来自|导致|等于|依赖|按.+匹配|不一致|不匹配|没有问题|未开始|尚未开始|无须|不需要|即可|就能|用于|用来|意味着|指的是|定义为)/u.test(text)
        || /(?:减去|加上|乘以|除以|相加|相减|相乘|相除|求和|汇总).+(?:得到|得出|计算出|算出)/u.test(text)
        || /[=＝]|\d\s*(?:%|％|元|秒|分钟|小时|条|行|个|倍|GB|MB|ms)/iu.test(text)) return 'deliverable';
    if (/(?:有|拿到|查到)结果后(?:再|会)|(?:稍后|随后|之后|再)(?:我|我们)?(?:再|会|将)?(?:反馈|回复|给出|汇总)/u.test(text)) return 'procedure';
    return 'unknown';
}
function assessCompletionContent(value) {
    const counts = { futureActions: 0, processClauses: 0, deliverableClauses: 0, blockers: 0, unknownClauses: 0 };
    if (typeof value !== 'string' || !value.trim()) return { kind: 'empty', ...counts };
    // Quoted/example-only outputs and actual code artifacts are legitimate
    // deliverables. A fence somewhere in an action promise is not a blanket exit.
    const original = value.trim();
    const nonQuoted = original.replace(/^\s*>.*$/gmu, '').trim();
    if (!nonQuoted) return { kind: 'deliverable', ...counts, deliverableClauses: 1 };
    let hasCodeArtifact = false;
    const textWithoutFences = nonQuoted.replace(/```([^\n]*)\n([\s\S]*?)```/gu, (_, language, body) => {
        if (body.trim() && !/^(?:text|markdown|md)?$/iu.test(language.trim())) hasCodeArtifact = true;
        return '';
    });
    if (!textWithoutFences.trim() && /```/u.test(nonQuoted)) return { kind: 'deliverable', ...counts, deliverableClauses: 1 };
    const text = normalize(textWithoutFences);
    let procedureClauses = 0;
    for (const part of text.split(/[，,。；;：:\n！!？?]+/u)) {
        const kind = classifyClause(part);
        if (kind === 'future') counts.futureActions++;
        else if (kind === 'process') counts.processClauses++;
        else if (kind === 'deliverable') counts.deliverableClauses++;
        else if (kind === 'blocker') counts.blockers++;
        else if (kind === 'procedure') procedureClauses++;
        else if (kind === 'unknown') counts.unknownClauses++;
    }
    if (counts.futureActions) counts.futureActions += procedureClauses;
    else counts.unknownClauses += procedureClauses;
    if (hasCodeArtifact) counts.deliverableClauses++;
    const kind = counts.blockers ? 'blocked'
        : counts.deliverableClauses ? 'deliverable'
        : counts.futureActions ? 'promise_only'
        : counts.processClauses && !counts.unknownClauses ? 'process_only'
        : 'unknown';
    return { kind, ...counts };
}
function isIncompleteCompletion(value, { stage = 'stop', toolObserved = false } = {}) {
    const evidence = assessCompletionContent(value);
    // Tool execution is neither necessary nor sufficient for a substantive
    // answer. A promise stays incomplete even after unrelated successful tools.
    // A status-only message is not a deliverable before or after tool work.
    // Stop gets one chance to continue; delivery remains honest if Stop was
    // absent/exhausted. Real asynchronous handoffs retain their submitted fact
    // or job identifier and therefore have independent deliverable evidence.
    const incomplete = evidence.kind === 'promise_only' || evidence.kind === 'process_only';
    return { incomplete, reason: incomplete ? (evidence.kind === 'promise_only' ? 'promise-only-final' : 'no-work-status-final') : undefined, evidence };
}

export {
  assessCompletionContent,
  isIncompleteCompletion,
};
