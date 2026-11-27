// @ts-nocheck
import { PortalError } from './portal-store.js';
import { loadKey, matches, tokenFor } from './portal-entry-inbox.js';
import { timingSafeEqual } from 'node:crypto';
function matchesNativeToken(key,url,turn,token){
    if(matches(key,url,turn,token))return true;
    const compact='f1.'+tokenFor(key,url,turn).slice(3,25);
    return typeof token==='string'&&token.length===compact.length&&timingSafeEqual(Buffer.from(token),Buffer.from(compact));
}

function entryToken(data) {
    for (let value of [data?.action?.option, data?.action?.value]) {
        if (typeof value==='string') { try { value=JSON.parse(value); } catch { continue; } }
        if (typeof value?.entry==='string') return value.entry;
    }
    return undefined;
}

// Only call from the verified Feishu event dispatcher, never from an H5 body.
// The resource signature binds the native click to one account and answer.
function resolveCardContext(store,settings,accountId,turnId,context,token,{requireSignature=false}={}) {
    const turn=store.getTurn(turnId);
    if (!turn) throw new PortalError('target_not_found',404);
    if (turn.account_id!==accountId || !turn.primary_answer_message_id)
        throw new PortalError('turn_context_mismatch',403);
    if (!context?.actorId || !context.chatId || !context.answerMessageId)
        throw new PortalError('invalid_entry_context',400);
    const original=context.chatId===turn.chat_id && context.answerMessageId===turn.primary_answer_message_id;
    const signed=typeof token==='string' && settings.portal?.enabled &&
        matchesNativeToken(loadKey(store.databasePath),settings.portal.publicUrl,turn,token);
    if ((requireSignature || !original) && !signed)
        throw new PortalError('invalid_entry_link',403);
    if ((requireSignature || !original) && context.actorIdType!=='open_id')
        throw new PortalError('invalid_entry_context',400);
    // A forwarded message may have a new id (or retain the source id). It must
    // never be the registered primary answer of a different local turn.
    const known=store.db.prepare('SELECT turn_id FROM turns WHERE account_id=? AND primary_answer_message_id=?')
        .get(accountId,context.answerMessageId);
    if (known && known.turn_id!==turnId) throw new PortalError('turn_context_mismatch',403);
    if (!original && !/^om_[A-Za-z0-9_-]{1,200}$/.test(context.answerMessageId))
        throw new PortalError('invalid_entry_context',400);
    return {
        turn,
        context:{...context,chatId:turn.chat_id,answerMessageId:turn.primary_answer_message_id},
        proof:signed?{kind:'signed_card_click',turnId,chatId:context.chatId,messageId:context.answerMessageId,forwarded:!original}:null,
    };
}

export {
  entryToken,
  resolveCardContext,
};
