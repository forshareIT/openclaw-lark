// @ts-nocheck
export function info(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    if (/^\d{1,32}$/.test(value)) {
      return {
        key: 'oncall:' + value,
        caseId: String(value),
        label: 'Oncall 工单 · ' + value,
        href: 'https://oncall.bytedance.net/admin/review/all?id=' + encodeURIComponent(value),
      };
    }
    return { key: 'id:' + value, caseId: String(value), label: '工单 · ' + value, href: null };
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return { key: 'id:' + value, label: String(value), href: null };
  }
  if (url.hostname === 'oncall.bytedance.net') {
    const id =
      url.pathname === '/admin/review/all'
        ? url.searchParams.get('id')
        : url.pathname === '/chats/user/userCase'
          ? url.searchParams.get('cross_oncall_flow_id')
          : null;
    if (id && /^\d{1,32}$/.test(id)) {
      return { key: 'oncall:' + id, caseId: id, label: 'Oncall 工单 · ' + id, href: url.href };
    }
  }
  return { key: 'url:' + url.href, caseId: null, label: url.hostname, href: url.href };
}
export function key(value) {
  if (/^\d{1,32}$/.test(value)) return 'oncall:' + value;
  return info(value).key;
}
export function choose(id, links = []) {
  const candidates = links
    .map((v) => info(v))
    .filter((v) => v.caseId === id && v.href)
    .map((v) => v.href);
  return (
    candidates.find((v) => new URL(v).pathname === '/chats/user/userCase') ??
    candidates[0] ??
    (/^\d{1,32}$/.test(id) ? 'https://oncall.bytedance.net/admin/review/all?id=' + encodeURIComponent(id) : id)
  );
}
