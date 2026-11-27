// @ts-nocheck
import { REASONS } from './portal-model.js';
import { resolveReasonCatalog } from './reason-catalog.js';
import { portalLinks } from './portal-settings.js';

function buildPortalFeedbackElements(turnId, selected, portal, helpers) {
    const links = portalLinks(turnId, portal);
    const {entry,...urls}=links;
    const signed=value=>entry?{...value,entry}:value;
    const formEntry=entry?'f1.'+entry.slice(3,25):''; // 132-bit native-form signature; names must fit 100 characters.
    const formName=prefix=>prefix+'|'+turnId+(formEntry?'|'+formEntry:'');
    const empty = helpers.normalizeBucket({});
    const summary = helpers.normalizeSummary(selected) ?? { participantCount: 0, helpful: empty,
        resolved: empty, needsImprovement: { ...empty, reasons: [] } };
    const catalog = selected?.reasonCatalog ?? portal.reasonCatalog ?? resolveReasonCatalog();
    const reasonLabels = { ...REASONS, ...Object.fromEntries(catalog.map(r=>[r.code,r.label])), ...(selected?.reasonLabels ?? {}) };
    const active = catalog.filter(r=>r.active);
    const customReasons = (selected?.needsImprovement?.customReasons ?? []).filter(item =>
        typeof item.text === 'string' && item.text.trim() && item.text.length <= 60 && Number(item.count) > 0);
    const custom = customReasons.slice(0, Math.max(0, 99-active.length));
    const reasonCounts = (selected?.needsImprovement?.reasons ?? summary.needsImprovement.reasons)
        .filter(item => typeof item.reason === 'string' && Number(item.count) > 0);
    const quick = (signal, label, bucket) => {
        const button = helpers.feedbackButton(turnId, signal, label, undefined, bucket.count);
        button.width = 'fill'; button.size = 'medium';
        button.behaviors = [{ type: 'callback', value: signed(button.value) }]; delete button.value;
        return button;
    };
    const detailButton = { tag: 'button', type: 'default', size: 'small',
        text: { tag: 'plain_text', content: '补充详情' },
        behaviors: [...(entry?[{type:'callback',value:{action:'openclaw_feedback_open',turn_id:turnId,entry}}]:[]),{ type: 'open_url', ...urls }] };
    const options = active.map(({code:reason,label}) => ({
        text: { tag: 'plain_text', content: label }, value: JSON.stringify(signed({
            action: 'openclaw_feedback_v3', turn_id: turnId, signal: 'needs_improvement', reason })) }));
    for (const item of custom) options.push({ text: { tag: 'plain_text', content: item.text },
        value: JSON.stringify(signed({ action: 'openclaw_feedback_v3', turn_id: turnId,
            signal: 'needs_improvement', custom_reason: item.text })) });
    options.push({ text: { tag: 'plain_text', content: '自定义原因…' },
        value: JSON.stringify(signed({ action: 'openclaw_feedback_custom', turn_id: turnId })) });
    const reasonSelect = { tag: 'select_static', name: 'openclaw_feedback|' + turnId + '|needs_improvement',
        placeholder: { tag: 'plain_text', content: '⚠️ 需改进' + (summary.needsImprovement.count ? ' ' + summary.needsImprovement.count : '') + ' · 选择原因' },
        options, width: 'fill' };
    const note = content => ({ tag: 'markdown', content, text_size: 'notation' });
    const reasonText = [...reasonCounts.map(item => helpers.escapeMarkdownText(reasonLabels[item.reason] || item.reason) + (item.count > 1 ? ' ' + item.count : '')),
        ...customReasons.map(item => helpers.escapeMarkdownText(item.text) + (item.count > 1 ? ' ' + item.count : ''))]
        .slice(0, 3).join(' · ');
    const people = (bucket, id) => bucket.count ? helpers.participantElements(bucket, id) : [];
    const column = (elements, weight = 0) => ({ tag: 'column', width: weight ? 'weighted' : 'auto',
        ...(weight ? { weight } : {}), vertical_align: 'top', vertical_spacing: '4px', elements });
    // Keep each participant list inside its own choice column. On mobile,
    // the positive pair stays together and the reason menu spans the next row.
    const positiveRow = { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
        columns: [column([quick('helpful', '👍 有帮助', summary.helpful),
                ...people(summary.helpful, 'ocl_fb_helpful')], 1),
            column([quick('resolved', '✅ 已解决', summary.resolved),
                ...people(summary.resolved, 'ocl_fb_resolved')], 1)] };
    const actionRow = { tag: 'column_set', flex_mode: 'stretch', horizontal_spacing: '8px',
        columns: [column([positiveRow], 2), column([reasonSelect,
            ...people(summary.needsImprovement, 'ocl_fb_negative'),
            ...(reasonText ? [note(reasonText)] : []),
            ...(custom.length < customReasons.length ? [note('更多自定义原因可在「补充详情」中搜索')] : [])], 1)] };
    const customSlot = selected?.customReasonOpen ? {
        tag: 'form', element_id: 'ocl_fb_portal', name: 'openclaw_feedback_custom|' + turnId,
        direction: 'horizontal', horizontal_spacing: '8px', vertical_align: 'center',
        elements: [
            { tag: 'input', name: 'custom_reason', required: false, max_length: 60, width: 'fill',
                placeholder: { tag: 'plain_text', content: '补充回答的问题，如：缺少跨期说明' } },
            { tag: 'button', name: formName('openclaw_feedback_custom_submit'),
                text: { tag: 'plain_text', content: '保存原因' }, type: 'primary_filled', size: 'small', form_action_type: 'submit' },
            { tag: 'button', name: formName('openclaw_feedback_custom_cancel'),
                text: { tag: 'plain_text', content: '取消' }, type: 'default', size: 'small', form_action_type: 'submit' },
        ],
    } : { tag: 'column_set', element_id: 'ocl_fb_portal', columns: [],
        horizontal_spacing: '0px', margin: '0px' };
    return [
        { tag: 'hr' },
        { tag: 'column_set', element_id: 'ocl_fb_header', flex_mode: 'none', horizontal_spacing: '8px', vertical_align: 'center',
            columns: [column([note('评价这条回答' + (summary.participantCount ? ' · ' + summary.participantCount + ' 人参与' : ''))], 1), column([detailButton])] },
        { tag: 'column_set', element_id: 'ocl_fb_controls', flex_mode: 'none', horizontal_spacing: '8px',
            columns: [column([actionRow], 1)] },
        customSlot,
    ];
}


export {
  buildPortalFeedbackElements,
};
