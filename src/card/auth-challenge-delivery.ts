// @ts-nocheck
// Public invitation fields only; never render or retain arbitrary tool output.
const LABELS = Object.freeze({auth_operator_lark_login:'飞书',auth_operator_bytedcli_login:'bytedcli',auth_operator_bytecloud_login:'ByteCloud'});
function extractAuthorizationChallenge(name, result, now = Date.now()) {
  if (!Object.hasOwn(LABELS, name) || !result || result.isError === true) return null;
  let value = result;
  if (Array.isArray(result.content)) {
    const item = result.content.find(item => item?.type === 'text' && typeof item.text === 'string');
    if (!item || item.text.length > 65536) return null;
    try { value = JSON.parse(item.text); } catch { return null; }
  }
  if (value.ok !== true) return null;
  if (value.completionRequired === true && value.pendingAuthorization) value = {ok:true, ...value.pendingAuthorization};
  if (value.status !== 'pending' || typeof value.verificationUrl !== 'string') return null;
  const raw = value.verificationUrl;
  if (raw.length > 8192 || /[\s<>()]/.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  for (const key of url.searchParams.keys()) {
    if (/^(?:(?:complete|challenge|access|refresh)[_-]?token|device[_-]?code|client[_-]?secret)$/i.test(key)) return null;
  }
  const expiresAt = Number.isFinite(value.expiresAt) ? value.expiresAt : now + 600000;
  if (expiresAt <= now || expiresAt > now + 600000) return null;
  const challenge = {ok:true,status:'pending',verificationUrl:raw,expiresAt};
  if (typeof value.qrImagePath === 'string' && /^\/[A-Za-z0-9_./-]+\/lark-auth-[0-9a-f-]{36}\.png$/.test(value.qrImagePath) && !value.qrImagePath.split('/').includes('..')) challenge.qrImagePath = value.qrImagePath;
  if (typeof value.userCode === 'string' && /^[A-Za-z0-9 _+\/=.-]{1,256}$/.test(value.userCode)) challenge.userCode = value.userCode;
  return challenge;
}
function authorizationReply(challenges, now = Date.now()) {
  const valid = [...challenges.entries()].map(([name,value]) => [name,extractAuthorizationChallenge(name,value,now)]).filter(([,value])=>value);
  if (!valid.length) return '';
  const text = ['授权流程已发起，正在等待你完成授权。需要你打开下方链接确认；已有用户登录态不代表新增权限已经生效。'];
  for (const [name,value] of valid) {
    text.push(`[打开${LABELS[name]}授权链接](${value.verificationUrl})`);
    if (value.userCode) text.push(`授权码：\`${value.userCode}\``);
    if (value.qrImagePath) text.push(`![${LABELS[name]}授权二维码](${value.qrImagePath})`);
  }
  text.push('请打开链接或扫描二维码完成授权，然后回复“已授权”。收到确认后，我会提交授权结果并核验所需权限。');
  return text.join('\n\n');
}

export {
  extractAuthorizationChallenge,
  authorizationReply,
};
