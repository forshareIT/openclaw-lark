"use strict";
(() => {
    const $ = id => document.getElementById(id);
    const turn = new URLSearchParams(location.search).get('turn_id');
    const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(turn ?? '');
    const api = new URL('api/turns/' + encodeURIComponent(turn), location.href);
    const entry=new window.FeedbackEntry(turn);
    let scope='shared',ratingBusy=false;
    const sharedFields=['reasons','custom_reasons','business_tags','custom_tags','comment','expected_answer','correction_verified','case_links'];
    const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
    const copy=value=>JSON.parse(JSON.stringify(value));
    const collaborating=()=>scope==='shared'&&Boolean(model?.shared);
    const labels = { helpful: '有帮助', resolved: '已解决', needs_improvement: '需改进' };
    const commonReasons = new Set(['accuracy', 'incomplete', 'no_evidence', 'off_topic', 'unclear']);
    let model, changed = false, pending, saving = false, selectedSignal = null;
    let customReasons = [], customTags = [], caseLinks = [], correctionKey = 'expected_answer';
    let legacyReasons = [], legacyBusiness = [];
    let contentChanged = false, saveTimer, saveBlocked = null, saveError = '', retryCount = 0, lastAttempt = 0, composing = false;
    let draftStorage;
    try { draftStorage = localStorage; } catch { /* browser storage can be disabled */ }
    const drafts = new window.FeedbackDrafts(draftStorage);
    let suggestionLimit=30;
    let currentTab = 'feedback', historyDirty = true, reasonsExpanded = false, caseBusy = false;
    const scrollPositions = { feedback: 0, history: 0 };
    const node = (tag, className, text) => {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    };
    const message = (text, error = false) => {
        const target = model && !$('content').hidden ? 'save-status' : 'status';
        for (const id of ['status', 'save-status']) {
            $(id).textContent = id === target ? text : ''; $(id).dataset.error = String(error);
        }
    };
    const errorText = code => ({ revision_conflict: '反馈已有更新。未保存内容仍留在此页，请核对后加载最新版本。',
        rating_conflict: '卡片上的评价已有更新。当前填写内容仍保留，请加载最新版本后保存。',
        entry_callback_not_received:'尚未收到飞书卡片点击身份，请从原卡片或重新转发的新卡片进入。',entry_required:'卡片身份确认已过期，请从原回答卡片重新点击“补充详情”。草稿仍保留。',entry_expired:'本次卡片确认已过期，请从原卡片重新打开。',entry_claimed:'该次点击已在另一个页面确认，请重新点击原卡片。',entry_invalid:'反馈入口无效，请从原回答卡片重新打开。',shared_only:'个人快评请在原回答卡片中操作。',
        access_denied: '你目前无法访问这条回答。群聊反馈需要确认你仍是该群成员。',
        shared_conflict:'共同补充中有相同字段被其他人更新。当前草稿保留，请加载最新版本核对。', invalid_verification:'请先填写已核对的正确结论。', feedback_disabled: '这条回答当前未开放反馈。', access_check_unavailable: '暂时无法确认会话权限，请稍后重试。',
        target_not_found: '没有找到这条回答，或记录已超过保存期限。', save_rate_limited: '保存次数较多，请稍候一分钟再试。',
        body_too_large: '本次内容过长，请缩短后再保存。', invalid_case_link: '请填写 HTTPS 工单链接或有效编号。',
        invalid_field: '请检查内容长度：原因和标签最多 8 个，每个 60 字；工单最多 8 个。',
        invalid_reason: '原因选项已更新，请重新加载后提交。',
        reason_selection_limit: '扩展原因和自定义原因合计最多 8 个，请减少后保存。',
        historical_access_unverified: '这条旧回答缺少可核验的会话信息，暂不能打开详情；原卡片的快捷评价仍可使用。',
    }[code] || '暂时无法完成，填写的内容仍保留，请稍后重试。');
    async function request(url, options = {}) {
        if(collaborating()&&String(url)===api.href+'/history')url=api.href+'/shared/history';
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options,headers:{...entry.headers(),...options.headers} });
        let data;
        try { data = await response.json(); } catch { throw Object.assign(new Error('feedback_unavailable'), { code: 'feedback_unavailable' }); }
        if (response.status === 401 && data.login_url) {
            const login = new URL(data.login_url, location.href);
            if (login.origin === location.origin && login.pathname.endsWith('/oauth/start')) {
                $('login').href = login.href; $('login-panel').hidden = false;
                message(model ? '登录已过期，未保存内容仍留在此页。请使用飞书身份继续。' : '请使用飞书身份继续。');
            }
            throw Object.assign(new Error('login_required'), { code: 'login_required' });
        }
        if (!response.ok) throw Object.assign(new Error(data.error), { code: data.error, status: response.status, fields:data.fields });
        return data;
    }
    function payload() {
        const result = { ...model.detail.payload, signal: collaborating()?null:selectedSignal === model.detail.current_signal ? null : selectedSignal,
            reasons: [...legacyReasons, ...[...document.querySelectorAll('input[name=reason]:checked')].map(input => input.value)].sort(),
            business_tags: [...legacyBusiness, ...[...document.querySelectorAll('input[name=business]:checked')].map(input => input.value)].sort(),
            custom_reasons: [...customReasons], custom_tags: [...customTags], case_links: [...caseLinks],
            comment: $('comment').value, correction_verified: $('correction-verified').checked };
        result[correctionKey] = $('expected-answer').value;
        if (correctionKey !== 'human_resolution') result.human_resolution = $('human-resolution').value;
        return result;
    }
    function signature(value) {
        return JSON.stringify({ signal: value.signal ?? null, reasons: [...value.reasons].sort(),
            custom_reasons: value.custom_reasons ?? [], business_tags: [...(value.business_tags ?? [])].sort(),
            custom_tags: value.custom_tags, case_links: value.case_links, comment: value.comment,
            expected_answer: value.expected_answer, human_resolution: value.human_resolution,
            correction_verified: Boolean(value.correction_verified) });
    }
    function refreshDirty() {
        if (!model) return;
        contentChanged = signature(payload()) !== signature({ ...model.detail.payload, signal: null });
        const unfinished = ['new-reason', 'new-tag', 'new-case'].some(id => $(id).value.trim());
        changed = contentChanged || unfinished || Boolean(pending);
        $('submit').disabled = saving || !changed;
        $('submit').textContent = saveError ? '重试保存' : '立即保存';
        $('discard').hidden = !changed;
        $('discard').disabled = saving || Boolean(pending);
        $('revision').dataset.state = saveError ? 'error' : saving ? 'saving' : changed ? 'pending' : 'saved';
        $('revision').textContent = saveError ? '尚未保存' : saving ? '正在保存…' : contentChanged ? '等待自动保存' : unfinished ? '有待确认的添加' : model.detail.revision ? '已保存 · 第 ' + model.detail.revision + ' 版' : '填写后自动保存';
    }
    function draftScope() { return collaborating()?model?.viewer.shared_draft_scope:model?.viewer.draft_scope; }
    function rememberDraft() {
        if (!model) return;
        if (!changed) return drafts.remove(draftScope());
        return drafts.put(draftScope(), { revision:model.detail.revision,base:copy(model.detail.payload),payload:payload(),request:pending,blocked:saveBlocked,
            fields:Object.fromEntries(['reason','tag','case'].map(kind=>[kind,$('new-'+kind).value])) });
    }
    function scheduleSave(delay=1100) {
        clearTimeout(saveTimer);
        if (!model || saveBlocked || composing || saving || ratingBusy || caseBusy || navigator.onLine===false || !contentChanged && !pending) return;
        const wait=Math.max(delay,2500-(Date.now()-lastAttempt));
        saveTimer=setTimeout(()=>saveFeedback(),wait);
    }
    function edited() {
        if (saveBlocked==='validation') saveBlocked=null;
        if (!saveBlocked) saveError=navigator.onLine===false?'网络已断开':'';
        retryCount=0; refreshDirty(); const stored=rememberDraft();
        if(navigator.onLine===false)message('网络已断开，尚未保存。'+(stored?'草稿已保留在此浏览器。':'请保持页面打开。'),true);
        scheduleSave();
    }
    function renderLegacyChoices() {
        renderChips('legacy-reasons',legacyReasons.map(code=>'历史分类：'+(model.reasons[code]||code)),index=>{legacyReasons.splice(index,1);renderLegacyChoices();});
        renderChips('legacy-business-tags',legacyBusiness.map(code=>'历史分类：'+(model.detail.business_labels?.[code]||model.business_tags[code]?.label||code)),index=>{legacyBusiness.splice(index,1);renderLegacyChoices();});
    }
    function renderChips(containerId, values, remove) {
        $(containerId).replaceChildren();
        values.forEach((value, index) => {
            const chip = node('span', 'chip removable'); chip.append(node('span', '', value));
            const button = node('button', 'remove', '移除'); button.type = 'button';
            button.setAttribute('aria-label', '移除' + value);
            button.addEventListener('click', () => { remove(index); edited(); });
            chip.append(button); $(containerId).append(chip);
        });
    }
    function renderCustoms() {
        renderChips('custom-reasons', customReasons, index => { customReasons.splice(index, 1); renderCustoms(); });
        renderChips('custom-tags', customTags, index => { customTags.splice(index, 1); renderCustoms(); });
        if (model) updateExtraReasons();
    }
    function updateExtraReasons() {
        const query = $('reason-search').value.normalize('NFKC').trim().toLocaleLowerCase();
        let matches = 0;
        for (const label of $('reasons').children) {
            const input = label.querySelector('input');
            const match = !query || (label.textContent + ' ' + input.value).normalize('NFKC').toLocaleLowerCase().includes(query);
            if (query && match) matches++;
            label.hidden = query ? !match && !input.checked : label.dataset.extra === 'true' && !reasonsExpanded && !input.checked;
        }
        for (let index = 0; index < customReasons.length; index++) {
            if (query && customReasons[index].normalize('NFKC').toLocaleLowerCase().includes(query)) matches++;
        }
        $('more-reasons').hidden = Boolean(query);
        $('more-reasons').textContent = reasonsExpanded ? '收起较少使用的原因' : '更多原因';
        $('more-reasons').setAttribute('aria-expanded', String(reasonsExpanded));
        $('clear-reason-search').hidden = !query;
        $('reason-search-status').hidden = !query;
        const candidates = [...new Set(model?.custom_reason_options ?? [])].filter(value => !customReasons.includes(value) &&
            (!query || value.normalize('NFKC').toLocaleLowerCase().includes(query)));
        const visible = candidates.slice(0, query ? suggestionLimit : reasonsExpanded ? suggestionLimit : 3);
        if (query) matches += candidates.length;
        $('reason-search-status').textContent = matches ? '匹配 ' + matches + ' 项；已选项仍保留显示。' : '没有匹配的原因；已选项仍保留，可以添加新的原因。';
        $('reason-suggestions').replaceChildren(); $('reason-suggestions').hidden = !visible.length;
        for (const value of visible) {
            const button = node('button', 'chip', value); button.type = 'button'; button.setAttribute('aria-label', '选择自定义原因 ' + value);
            button.addEventListener('click', () => {
                if (customReasons.length >= 8) return message('最多选择 8 个自定义原因。', true);
                customReasons.push(value); renderCustoms(); edited();
            }); $('reason-suggestions').append(button);
        }
        if(candidates.length>visible.length){const more=node('button','text-button','再显示 '+Math.min(30,candidates.length-visible.length)+' 项（剩余 '+(candidates.length-visible.length)+' 项）');more.type='button';more.addEventListener('click',()=>{reasonsExpanded=true;suggestionLimit=visible.length+30;updateExtraReasons();});$('reason-suggestions').append(more);}
        const exists = customReasons.some(value => value.normalize('NFKC').toLocaleLowerCase() === query) ||
            Object.entries(model?.reasons ?? {}).some(([code,value]) => (!model.reason_options || model.reason_options.some(r=>r.code===code&&r.active) || model.detail.payload.reasons.includes(code)) && value.normalize('NFKC').toLocaleLowerCase() === query);
        $('create-search-reason').hidden = !query || exists || matches > 0;
        $('create-search-reason').textContent = '添加“' + $('reason-search').value.trim() + '”为自定义原因';
    }
    function checkboxChip(name, value, label, checked, color) {
        const chip = node('label', 'chip');
        if (color) chip.dataset.color = color;
        const input = node('input'); input.type = 'checkbox'; input.name = name; input.value = value; input.checked = checked;
        chip.append(input, node('span', '', label)); return chip;
    }
    function caseInfo(value) {return window.FeedbackCaseFormat.info(value);}
    function renderCases() {
        $('case-links').replaceChildren();const seen=new Set();
        caseLinks.forEach(value=>{
            const key=window.FeedbackCaseFormat.key(value);if(seen.has(key))return;seen.add(key);
            const info=caseInfo(value),row=node('div','case-row'),content=node('div','case-content');
            if(info.href){const link=node('a','',info.label);link.href=info.href;link.target='_blank';link.rel='noopener noreferrer';content.append(link);}
            else content.append(node('span','case-id',info.label));
            const button=node('button','text-button remove','移除');button.type='button';button.setAttribute('aria-label','移除工单 '+info.label);
            button.addEventListener('click',()=>{caseLinks=caseLinks.filter(v=>window.FeedbackCaseFormat.key(v)!==key);renderCases();edited();});row.append(content,button);$('case-links').append(row);
        });
    }
    function render(data) {
        model = data; pending = null; selectedSignal = null;
        clearTimeout(saveTimer);saveBlocked=null;saveError='';retryCount=0;
        legacyReasons=data.detail.payload.reasons.filter(code=>code==='other');
        legacyBusiness=data.detail.payload.business_tags.filter(code=>code==='cost'||!data.business_tags?.[code]||data.business_tags[code].active===false);
        $('login-panel').hidden = true; $('viewer').textContent = data.viewer.name;
        $('question').textContent = data.target.question || '未保存原问题正文。';
        $('answer').textContent = data.target.answer || '可返回话题查看原回答。';
        $('context-title').textContent = data.target.question || '查看这条回答的原始上下文';
        $('truncated').hidden = !data.target.content_truncated;
        $('current-rating').textContent = labels[data.detail.current_signal] || '尚未评价';
        $('rating-line').dataset.signal = data.detail.current_signal || '';
        $('rating-editor').hidden = true;
        for (const input of document.querySelectorAll('input[name=signal]')) input.checked = input.value === data.detail.current_signal;
        $('reasons').replaceChildren();
        for (const [code, name] of Object.entries({...(data.detail.reason_labels ?? {}),...data.reasons})) {
            if(code==='other')continue;
            const selected = data.detail.payload.reasons.includes(code);
            const option = data.reason_options?.find(r=>r.code===code);
            const retired = data.reason_options ? !option || !option.active : false;
            if (retired && !selected) continue;
            const chip = checkboxChip('reason', code, name + (retired ? '（已停用）' : ''), selected);
            if (retired) chip.dataset.retired = 'true';
            chip.dataset.extra = String(!commonReasons.has(code)); $('reasons').append(chip);
        }
        updateExtraReasons(); $('business-tags').replaceChildren();
        for (const [code, tag] of Object.entries(data.business_tags ?? {})) {
            if(code==='cost'||tag.active===false)continue;
            $('business-tags').append(checkboxChip('business', code, tag.label, (data.detail.payload.business_tags ?? []).includes(code), tag.color));
        }
        customReasons = [...(data.detail.payload.custom_reasons ?? [])]; customTags = [...data.detail.payload.custom_tags];
        caseLinks = [...data.detail.payload.case_links]; renderCustoms(); renderCases(); renderLegacyChoices();
        $('comment').value = data.detail.payload.comment;
        correctionKey = !data.detail.payload.expected_answer && data.detail.payload.human_resolution ? 'human_resolution' : 'expected_answer';
        $('expected-answer').value = data.detail.payload[correctionKey];
        $('human-resolution').value = data.detail.payload.human_resolution;
        $('legacy-resolution').hidden = correctionKey === 'human_resolution' || !data.detail.payload.human_resolution;
        $('correction-verified').checked = Boolean(data.detail.payload.correction_verified);
        for (const id of ['context-toggle', 'rating-line', 'tabs', 'content', 'save-bar']) $(id).hidden = false;
        $('reload').hidden = true; $('history-count').hidden = !(data.detail.history_count??data.detail.revision);
        $('history-count').textContent = data.detail.history_count??data.detail.revision;
        $('new-reason').value = ''; $('new-tag').value = ''; $('new-case').value = '';
        $('reason-editor').hidden = true; $('tag-editor').hidden = true; $('case-candidates').hidden = true;
        changed = false; historyDirty = true;updateScope(); message('任意填写一项即可，修改后自动保存。'); refreshDirty();
    }
    function equivalent(value,detail) {
        return signature({...value,signal:value.signal===detail.current_signal?null:value.signal})===signature({...detail.payload,signal:null});
    }
    function recoverDraft() {
        if(collaborating())return recoverSharedDraft();
        const saved=model,detail=saved.detail,draft=drafts.get(draftScope());
        if(!draft)return;
        const fields=draft.fields??{},unfinished=Object.values(fields).some(value=>typeof value==='string'&&value.trim());
        if(equivalent(draft.payload,detail)&&!unfinished){drafts.remove(draftScope());return;}
        try {
            const acknowledged=draft.request&&equivalent(draft.request.payload,detail);
            render({...saved,detail:{...detail,payload:draft.payload,current_signal:draft.payload.signal??detail.current_signal}});
            model=saved;selectedSignal=draft.payload.signal;
            for(const kind of ['reason','tag','case'])if(typeof fields[kind]==='string'){
                $('new-'+kind).value=fields[kind];if(kind!=='case'&&fields[kind])$(kind+'-editor').hidden=false;
            }
            pending=draft.revision===detail.revision?draft.request:null;
            if(draft.blocked==='conflict'||draft.revision!==detail.revision&&!acknowledged){saveBlocked='conflict';saveError='草稿与服务器版本不同';$('reload').hidden=false;}
            refreshDirty();rememberDraft();
            message(saveBlocked?'已恢复未保存草稿，服务器已有更新；请核对后加载最新版本。':'已恢复未保存内容，将继续自动保存。',Boolean(saveBlocked));
            scheduleSave();
        }catch{render(saved);drafts.remove(draftScope());message('草稿格式已变化，请重新填写。',true);}
    }
    async function load(recover=true) {
        try {
            if(entry.fresh)await entry.confirm();
            let data;try{data=await request(api);}catch(error){if(error.code!=='entry_required'||!entry.token)throw error;await entry.confirm();data=await request(api);}
            render(viewData(data)); if(recover)recoverDraft();if (currentTab === 'history') await loadHistory();
        }
        catch (error) { if (error.code !== 'login_required' && !(error.code==='entry_callback_not_received'&&!$('entry-panel').hidden)) message(errorText(error.code), true); }
    }
    function addText(kind) {
        const input = $(kind === 'reason' ? 'new-reason' : 'new-tag'), value = input.value.trim();
        if (!value) return true;
        if (kind === 'reason') {
            const normalized = value.normalize('NFKC').toLocaleLowerCase();
            const existing = model.reason_options?.find(option => option.active && option.label.normalize('NFKC').toLocaleLowerCase() === normalized);
            const checkbox = existing && [...document.querySelectorAll('input[name=reason]')].find(item => item.value === existing.code);
            if (checkbox) {
                checkbox.checked = true; input.value = ''; $('reason-editor').hidden = true;
                updateExtraReasons(); edited(); return true;
            }
        }
        const target = kind === 'reason' ? customReasons : customTags;
        if (value.length > 60 || /[\u0000-\u001f\u007f]/.test(value) || target.length >= 8 && !target.includes(value)) {
            message('每个原因或标签不超过 60 字，最多添加 8 个。', true); input.focus(); return false;
        }
        if (!target.includes(value)) target.push(value);
        input.value = ''; $(kind + '-editor').hidden = true; renderCustoms(); edited(); return true;
    }
    function pushCase(value) {
        if (caseLinks.some(v=>window.FeedbackCaseFormat.key(v)===window.FeedbackCaseFormat.key(value))) return;
        if (caseLinks.length >= 8) throw Object.assign(new Error('invalid_field'), { code: 'invalid_field' });
        caseLinks.push(value); renderCases(); edited();
    }
    async function addCase() {
        const raw = $('new-case').value.trim(); if (!raw) return true;
        if (caseBusy) return false;
        caseBusy = true; $('add-case').disabled = true; $('case-candidates').hidden = true;
        try {
            if (/^https?:/i.test(raw)) {
                const url = new URL(raw);
                if (url.protocol !== 'https:' || url.username || url.password || raw.length > 2048) throw Object.assign(new Error(), { code: 'invalid_case_link' });
                pushCase(raw); $('case-status').textContent = '已关联，可打开原链接。';
            } else {
                if (!/^[\p{L}\p{N}_:#./-]{1,128}$/u.test(raw)) throw Object.assign(new Error(), { code: 'invalid_case_link' });
                $('case-status').textContent = '正在关联工单…';
                let result;
                try { result = await request(api.href + '/cases?case_id=' + encodeURIComponent(raw)); }
                catch (error) {
                    if (error.code === 'login_required') throw error;
                    result = { available: false, links: [] };
                }
                const selected=window.FeedbackCaseFormat.choose(raw,result.links??[]);
                pushCase(selected);$('case-status').textContent='已关联此工单。';
            }
            if ($('new-case').value.trim() === raw) $('new-case').value = '';
            refreshDirty(); return true;
        } catch (error) {
            if (error.code !== 'login_required') { $('case-status').textContent = errorText(error.code); message(errorText(error.code), true); }
            return false;
        } finally {
            caseBusy = false; $('add-case').disabled = false;
            refreshDirty();rememberDraft();scheduleSave();
        }
    }
    function displayValue(key, value, reasonLabels = model.reasons, businessLabels) {
        if (key === 'signal') return labels[value] || '尚未评价';
        if (key === 'correction_verified') return value ? '已由提交者核对' : '未标记人工核对';
        if (Array.isArray(value)) return value.map(item => key === 'reasons' ? reasonLabels[item] || item : key === 'business_tags' ? businessLabels?.[item] || model.business_tags?.[item]?.label || item : item).join('、');
        return value || '';
    }
    function excerpt(value, other) {
        const a = Array.from(value), b = Array.from(other); let prefix = 0, suffix = 0;
        while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
        while (suffix < Math.min(a.length, b.length) - prefix && a[a.length - suffix - 1] === b[b.length - suffix - 1]) suffix++;
        const start = Math.max(0, prefix - 45), end = Math.min(a.length, a.length - suffix + 45);
        let text = (start ? '…' : '') + a.slice(start, Math.min(end, start + 700)).join('');
        if (end < a.length || end - start > 700) text += '…';
        return { text, shortened: start > 0 || end < a.length || end - start > 700 };
    }
    function difference(container, label, value, other, className) {
        const block = node('div', 'difference ' + className); block.append(node('strong', '', label));
        const view = excerpt(value, other); block.append(node('pre', '', view.text || '（空）'));
        if (view.shortened) {
            const details = node('details'); details.append(node('summary', '', '查看完整内容'), node('pre', '', value)); block.append(details);
        }
        container.append(block);
    }
    async function loadHistory() {
        if (!model || !historyDirty) return;
        try {
            const { items } = await request(api.href + '/history'); const target = $('history-pane'); target.replaceChildren();
            if (!items.length) { target.append(node('p', 'empty-state', '还没有修改记录。首次保存后会在这里显示。')); historyDirty = false; return; }
            target.append(node('p', 'history-intro', collaborating()?'共同补充与个人快评按编辑人记录；旧版个人详情不在这里公开。':'只展示你的个人反馈。展开字段可查看修改前后的完整内容。'));
            const fields = { signal: '评价', reasons: '改进原因', custom_reasons: '自定义原因', business_tags: '业务分类',
                custom_tags: '自定义标签', comment: '问题描述', expected_answer: '纠正内容', human_resolution: '原有人工处理记录',
                correction_verified: '人工核对标记', case_links: '关联工单' };
            const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
            items.slice(0, 30).forEach((item, index) => {
                if(item.kind==='quick'){renderQuickHistory(target,item,date);return;}
                const previous = items[index + 1], knownBefore = Boolean(item.before_payload)||Boolean(previous) || item.revision === 1;
                const before = item.before_payload??(previous ? { ...previous.payload, signal: previous.effective_signal ?? previous.payload.signal } : {});
                const after = { ...item.payload, signal: item.effective_signal ?? item.payload.signal };
                const changes = (item.changed_fields??Object.keys(fields)).filter(key => {
                    const a = displayValue(key, before[key], previous?.reason_labels,previous?.business_labels), b = displayValue(key, after[key], item.reason_labels,item.business_labels);
                    return knownBefore ? a !== b && (item.revision !== 1 || key !== 'signal' || after.signal) : Boolean(b);
                });
                const article = node('article', 'history-event');
                article.append(node('h2', 'history-title', item.kind==='shared'?(item.revision===1?'创建共同补充':'共同补充 · 第 '+item.revision+' 版'):item.revision === 1 ? '创建反馈' : '第 ' + item.revision + ' 版'),
                    node('div', 'history-meta', date.format(item.occurred_at_ms)+' · '+(item.actor_name??'我')+(item.is_me?'（我）':'')+' · '+(item.kind==='shared'?'共同补充'+(item.identity_source==='card_callback'?' · 卡片确认':''):item.origin==='card'?'卡片快评':'个人详情')),
                    node('div', 'history-fields', changes.length ? (item.revision === 1 ? '已记录：' : '变更：') + changes.map(key => fields[key]).join('、') : '内容与上一版一致'));
                for (const key of changes) {
                    const group = node('section', 'field-change'); group.append(node('div', 'change-label', fields[key]));
                    const a = displayValue(key, before[key], previous?.reason_labels,previous?.business_labels), b = displayValue(key, after[key], item.reason_labels,item.business_labels);
                    if (knownBefore && item.revision !== 1) difference(group, '修改前', a, b, 'difference-before');
                    difference(group, item.revision === 1 ? '首次记录' : knownBefore ? '修改后' : '此版本内容', b, a, 'difference-after');
                    article.append(group);
                }
                target.append(article);
            });
            if (items.length>30||items[items.length - 1].revision > 1) target.append(node('p', 'history-note', '仅显示最近 30 次改动；更早版本未加载。'));
            historyDirty = false;
        } catch (error) { if (error.code !== 'login_required') $('history-pane').textContent = errorText(error.code); }
    }
    async function switchTab(tab, focus = false) {
        scrollPositions[currentTab] = $(currentTab + '-pane').scrollTop;
        currentTab = tab;
        for (const name of ['feedback', 'history']) {
            const active = name === tab; $(name + '-pane').hidden = !active;
            $(name + '-tab').setAttribute('aria-selected', String(active)); $(name + '-tab').tabIndex = active ? 0 : -1;
        }
        if (tab === 'history') {if(collaborating())historyDirty=true;await loadHistory();}
        $(tab + '-pane').scrollTop = scrollPositions[tab];
        if (focus) $(tab + '-tab').focus();
    }
    for (const kind of ['reason', 'tag']) {
        $('add-' + kind).addEventListener('click', () => { $(kind + '-editor').hidden = false; $('new-' + kind).focus(); });
        $('confirm-' + kind).addEventListener('click', () => addText(kind));
        $('cancel-' + kind).addEventListener('click', () => { $('new-' + kind).value = ''; $(kind + '-editor').hidden = true; refreshDirty(); });
        $('new-' + kind).addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addText(kind); } });
    }
    $('reason-search').addEventListener('input', () => {suggestionLimit=30;updateExtraReasons();});
    $('clear-reason-search').addEventListener('click', () => { $('reason-search').value = ''; updateExtraReasons(); $('reason-search').focus(); });
    $('create-search-reason').addEventListener('click', () => {
        $('new-reason').value = $('reason-search').value.trim();
        if (addText('reason')) { $('reason-search').value = ''; updateExtraReasons(); }
    });
    $('reason-search').addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
    $('more-reasons').addEventListener('click', () => { reasonsExpanded = !reasonsExpanded; updateExtraReasons(); });
    $('edit-rating').addEventListener('click', () => { $('rating-editor').hidden = !$('rating-editor').hidden; });
    $('rating-editor').addEventListener('change',event=>updatePersonalRating(event.target.value));
    $('context-toggle').addEventListener('click', async () => {
        await switchTab('feedback'); const open = $('question-answer').hidden;
        $('question-answer').hidden = !open; $('context-toggle').setAttribute('aria-expanded', String(open));
        if (open) $('feedback-pane').scrollTop = 0;
    });
    $('feedback-form').addEventListener('input', event => {
        if (event.target.id === 'reason-search') return;
        if (['expected-answer', 'human-resolution'].includes(event.target.id)) $('correction-verified').checked = false;
        edited();
    });
    $('feedback-form').addEventListener('change', event => {
        // Blurring the search field must not replace the suggestion button
        // between pointer-down and click (including the pagination control).
        if (event.target.id === 'reason-search') return;
        updateExtraReasons(); refreshDirty();
    });
    $('new-case').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addCase(); } });
    $('add-case').addEventListener('click', addCase);
    for (const tab of ['feedback', 'history']) $(tab + '-tab').addEventListener('click', () => switchTab(tab));
    $('tabs').addEventListener('keydown', event => {
        const target = ({ ArrowLeft: 'feedback', ArrowRight: 'history', Home: 'feedback', End: 'history' })[event.key];
        if (target) { event.preventDefault(); switchTab(target, true); }
    });
    async function saveFeedback({manual=false,flush=false}={}) {
        if (!model || saving || ratingBusy || caseBusy || composing || saveBlocked && !manual) return;
        if (saveBlocked==='conflict' || saveBlocked==='auth') {
            message(saveBlocked==='conflict'?'服务器版本已有变化，当前草稿保留；请先核对并加载最新版本。':'请先完成飞书身份确认，未保存草稿仍会保留。',true);return;
        }
        clearTimeout(saveTimer);
        if (manual && (!addText('reason') || !addText('tag') || !await addCase())) return;
        clearTimeout(saveTimer);refreshDirty();
        if (!contentChanged && !pending) {
            if(changed)message('请点“添加”或“关联”确认输入，之后会自动保存。');
            return;
        }
        if ($('correction-verified').checked && !$('expected-answer').value.trim()) {
            saveBlocked='validation';saveError='请先填写已核对的正确结论';message(saveError,true);refreshDirty();rememberDraft();return;
        }
        pending ??= {revision:model.detail.revision,rating_event_id:model.detail.rating_event_id,
            idempotency_key:crypto.randomUUID().replaceAll('-', ''),payload:payload(),...(collaborating()?{base:copy(model.detail.payload)}:{})};
        const sent=pending;
        const encoded=JSON.stringify(collaborating()?{revision:sent.revision,idempotency_key:sent.idempotency_key,changes:sharedChanges(sent.payload,sent.base)}:sent);
        // keepalive has a small aggregate browser quota. Large corrections
        // use visible-page autosave and the scoped recovery draft instead.
        if(flush && new TextEncoder().encode(encoded).length>60000){rememberDraft();return;}
        saving=true;saveError='';lastAttempt=Date.now();refreshDirty();rememberDraft();message('正在保存…');
        let retryDelay=null;
        try {
            const result=await request(collaborating()?api.href+'/shared':api,{method:'POST',keepalive:flush,
                headers:{'Content-Type':'application/json','X-Feedback-CSRF':model.csrf},body:encoded});
            pending=null;historyDirty=true;retryCount=0;saveBlocked=null;
            if(collaborating())settleShared(result.detail,sent);else{model.detail=result.detail;model.personal_detail=result.detail;}
            const historyCount=model.detail.history_count??model.detail.revision;
            $('history-count').textContent=historyCount;$('history-count').hidden=!historyCount;
            const personal=collaborating()?model.personal_detail:result.detail;
            $('current-rating').textContent=labels[selectedSignal||personal.current_signal]||'尚未评价';
            $('rating-line').dataset.signal=selectedSignal||personal.current_signal||'';
            refreshDirty();rememberDraft();
            message(saveBlocked==='conflict'?'有人同时更新了你正在编辑的字段，草稿已保留，请核对最新版本。':changed?'已保存提交内容，正在保留后续修改；待添加项请先确认。':'反馈已保存，可以关闭页面。',saveBlocked==='conflict');
            if(currentTab==='history')await loadHistory();
        } catch(error) {
            const code=error.code;
            if(['revision_conflict','rating_conflict','idempotency_conflict','shared_conflict'].includes(code)) {
                pending=null;saveBlocked='conflict';saveError='需要核对新版本';$('reload').hidden=false;
            } else if(code==='login_required'||code==='entry_required') {
                pending=null;saveBlocked='auth';saveError='登录已过期';
            } else if(error.status && error.status<500 && error.status!==429) {
                pending=null;saveBlocked='validation';saveError=errorText(code);
            } else {
                retryCount++;saveError='等待重试';
                if(retryCount<=4)retryDelay=error.status===429?60000:Math.min(30000,3000*2**(retryCount-1));
                else saveBlocked='retry';
            }
            refreshDirty();const stored=rememberDraft();
            if(code!=='login_required')message((code?errorText(code):'暂未保存，请检查网络后重试。')+(stored?' 草稿已保留在此浏览器。':' 请保持页面打开。'),true);
        } finally {
            saving=false;refreshDirty();rememberDraft();
            if(retryDelay!==null)scheduleSave(retryDelay);
            else if(!saveError)scheduleSave();
        }
    }
    $('feedback-form').addEventListener('submit',event=>{event.preventDefault();saveFeedback({manual:true});});
    $('feedback-form').addEventListener('compositionstart',()=>{composing=true;clearTimeout(saveTimer);});
    $('feedback-form').addEventListener('compositionend',()=>{composing=false;edited();});
    window.addEventListener('online',()=>{
        if(['conflict','auth','validation'].includes(saveBlocked))return;
        saveBlocked=null;saveError='';retryCount=0;scheduleSave(0);
    });
    window.addEventListener('offline',()=>{
        clearTimeout(saveTimer);
        if(changed){saveError='网络已断开';refreshDirty();const stored=rememberDraft();message('网络已断开，尚未保存。'+(stored?'草稿已保留在此浏览器。':'请保持页面打开。'),true);}
    });
    document.addEventListener('visibilitychange',()=>{
        if(document.visibilityState==='hidden'){rememberDraft();saveFeedback({flush:true});}
    });
    window.addEventListener('pagehide',()=>{rememberDraft();saveFeedback({flush:true});});
    $('discard').addEventListener('click', () => {
        if (changed && !window.confirm('放弃当前未保存的修改？')) return;
        drafts.remove(draftScope());render(model); if (currentTab === 'history') loadHistory();
    });
    $('reload').addEventListener('click', () => { if (!changed || window.confirm('加载最新版本会替换当前草稿，是否继续？')) { drafts.remove(draftScope());pending=null;load(false); } });
    window.addEventListener('beforeunload', event => { rememberDraft();if (changed || saving) { event.preventDefault(); event.returnValue = ''; } });

    function sharedChanges(value,base={}){return Object.fromEntries(sharedFields.filter(key=>!same(value[key],base[key])).map(key=>[key,value[key]]));}
    function viewData(data){
        data.personal_detail=data.detail;
        if(scope==='shared'&&data.shared)data.detail={...data.shared,current_signal:data.personal_detail.current_signal};
        return data;
    }
    function updateScope(){
        if(!model)return;$('scope-bar').hidden=false;
        const shared=collaborating();$('scope-title').hidden=shared;$('scope-title').textContent=shared?'共同补充':'旧版个人补充 · 仅自己可见';
        $('scope-description').textContent=shared?'大家看到同一份最新详情；快评会汇总到卡片上。':'这里的旧版补充仅本人可见；卡片快评仍对会话成员可见。';
        $('feedback-tab').textContent=shared?'共同补充':'我的反馈';
        const own=model.personal_detail?.payload??{};const ownContent=Boolean(own.comment||own.expected_answer||own.human_resolution||(own.business_tags??[]).length||(own.custom_tags??[]).length||(own.case_links??[]).length);
        $('scope-toggle').hidden=shared&&!ownContent&&!drafts.get(model.viewer.draft_scope);
        if(model.capabilities?.shared_only){$('rating-line').hidden=true;$('rating-editor').hidden=true;$('scope-toggle').hidden=true;$('scope-description').textContent='共同补充由大家一起完善；个人快评继续在原回答卡片中操作。';}
        $('scope-toggle').textContent=shared?'查看个人历史补充':'返回共同补充';
        $('shared-editor').hidden=!shared||!model.detail.updated_by;
        $('shared-editor').textContent=shared&&model.detail.updated_by?'最近更新：'+model.detail.updated_by+' · '+new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(model.detail.updated_at_ms):'';
        const causes=(model.quick_reasons??[]).map(row=>model.reasons[row.reason]??row.reason);
        $('quick-context').hidden=!shared||!causes.length;
        $('quick-context').textContent='已有快评原因：'+causes.join('、')+'。共同补充可以只填其他部分。';
    }
    function applySharedFields(value){
        legacyReasons=value.reasons.filter(code=>code==='other');legacyBusiness=value.business_tags.filter(code=>code==='cost'||!model.business_tags?.[code]||model.business_tags[code].active===false);
        for(const input of document.querySelectorAll('input[name=reason]'))input.checked=value.reasons.includes(input.value);
        for(const input of document.querySelectorAll('input[name=business]'))input.checked=value.business_tags.includes(input.value);
        if(!same(customReasons,value.custom_reasons)||!same(customTags,value.custom_tags)){customReasons=[...value.custom_reasons];customTags=[...value.custom_tags];renderCustoms();}
        if(!same(caseLinks,value.case_links)){caseLinks=[...value.case_links];renderCases();}
        renderLegacyChoices();updateExtraReasons();correctionKey='expected_answer';
        for(const [id,key] of [['comment','comment'],['expected-answer','expected_answer'],['human-resolution','human_resolution']])if($(id).value!==(value[key]??''))$(id).value=value[key]??'';
        $('correction-verified').checked=Boolean(value.correction_verified);
    }
    function settleShared(detail,sent){
        const live=payload(),merged=copy(detail.payload),conflicts=[];
        for(const key of sharedFields)if(!same(live[key],sent.payload[key])){
            if(Array.isArray(live[key])){const original=sent.payload[key]??[],removed=original.filter(v=>!live[key].includes(v)),added=live[key].filter(v=>!original.includes(v));merged[key]=[...new Set([...(merged[key]??[]).filter(v=>!removed.includes(v)),...added])];}
            else{if(!same(detail.payload[key],sent.payload[key]))conflicts.push(key);merged[key]=live[key];}
        }
        model.detail={...detail,current_signal:model.personal_detail.current_signal};applySharedFields(merged);updateScope();
        if(conflicts.length){saveBlocked='conflict';saveError='需要核对新版本';$('reload').hidden=false;}
    }
    function recoverSharedDraft(){
        const draft=drafts.get(draftScope());if(!draft)return;
        const saved=model,fields=draft.fields??{};
        const oldBase=draft.base??draft.request?.base;
        if(!oldBase){message('草稿格式已变化，请核对后重新填写。',true);return;}
        try{
            render({...saved,detail:{...saved.detail,payload:draft.payload}});model=saved;selectedSignal=null;
            for(const kind of ['reason','tag','case'])if(typeof fields[kind]==='string'){$('new-'+kind).value=fields[kind];if(kind!=='case'&&fields[kind])$(kind+'-editor').hidden=false;}
            pending=draft.request??{revision:draft.revision,idempotency_key:crypto.randomUUID().replaceAll('-',''),payload:draft.payload,base:oldBase};
            if(draft.blocked==='conflict'){pending=null;saveBlocked='conflict';saveError='需要核对新版本';$('reload').hidden=false;}
            refreshDirty();rememberDraft();message(saveBlocked?'已恢复你的草稿，请核对共同补充的新版本。':'已恢复未保存内容，将继续自动保存。',Boolean(saveBlocked));scheduleSave();
        }catch{render(saved);message('草稿暂时无法恢复，请保持页面并重试。',true);}
    }
    async function updatePersonalRating(signal){
        if(!model||ratingBusy||saving||pending){message('正在保存，请稍后再修改个人评价。');return;}
        ratingBusy=true;
        try{
            const result=await request(api.href+'/rating',{method:'POST',headers:{'Content-Type':'application/json','X-Feedback-CSRF':model.csrf},body:JSON.stringify({signal,idempotency_key:crypto.randomUUID().replaceAll('-','')})});
            model.personal_detail=result.detail;if(!collaborating())model.detail=result.detail;
            if(collaborating())model.detail.current_signal=result.detail.current_signal;
            selectedSignal=null;$('current-rating').textContent=labels[result.detail.current_signal]||'尚未评价';$('rating-line').dataset.signal=result.detail.current_signal||'';$('rating-editor').hidden=true;historyDirty=true;refreshDirty();message('个人评价已保存。共同补充仍保留。');
        }catch(error){message(errorText(error.code),true);}finally{ratingBusy=false;scheduleSave();}
    }
    function renderQuickHistory(target,item,date){
        const article=node('article','history-event');article.append(node('h2','history-title','更新卡片快评'),node('div','history-meta',date.format(item.occurred_at_ms)+' · '+item.actor_name+(item.is_me?'（我）':'')));
        const value=p=>[labels[p?.signal]??'尚未评价',p?.reason?(model.reasons[p.reason]??p.reason):'',p?.custom_reason??''].filter(Boolean).join(' · ');
        difference(article,'修改前',value(item.before_payload),value(item.payload),'difference-before');difference(article,'修改后',value(item.payload),value(item.before_payload),'difference-after');target.append(article);
    }
    $('scope-toggle').addEventListener('click',async()=>{
        if(model?.capabilities?.shared_only)return;
        if(saving||pending||changed){rememberDraft();message('请等待当前内容保存完成，再切换记录。未确认的添加可先取消。');scheduleSave(0);return;}
        scope=scope==='shared'?'personal':'shared';currentTab='feedback';await switchTab('feedback');await load();
    });
    let polling=false;
    async function refreshShared(){
        if(!collaborating()||polling||changed||pending||saving||ratingBusy||composing||document.visibilityState==='hidden'||navigator.onLine===false)return;
        polling=true;try{const response=await request(api.href+'/shared'),detail=response.detail;model.personal_detail.current_signal=response.personal_signal;model.quick_reasons=response.quick_reasons??model.quick_reasons;$('current-rating').textContent=labels[response.personal_signal]||'尚未评价';$('rating-line').dataset.signal=response.personal_signal||'';if(detail.revision!==model.detail.revision||detail.history_count!==model.detail.history_count){model.detail={...detail,current_signal:model.personal_detail.current_signal};applySharedFields(detail.payload);historyDirty=true;updateScope();const count=detail.history_count??detail.revision;$('history-count').textContent=count;$('history-count').hidden=!count;refreshDirty();if(currentTab==='history')await loadHistory();}}catch{}finally{polling=false;}
    }
    setInterval(refreshShared,15000);window.addEventListener('focus',refreshShared);
    $('retry-entry').addEventListener('click',()=>load());
    if (valid) load(); else message('请从原回答卡片打开反馈详情。', true);
})();
