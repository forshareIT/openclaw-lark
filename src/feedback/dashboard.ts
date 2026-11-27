import { resolveFeedbackAssetRoot } from './portal-assets';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { DEFAULT_DASHBOARD_PATH, getFeedbackStore, resolveFeedbackConfig } from './store.js';

const DASHBOARD_ASSET_PATH = 'assets/dashboard-client.js';
const JSON_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({
  summary: 'querySummary',
  trends: 'queryTrends',
  agents: 'queryAgents',
  skills: 'querySkills',
  reasons: 'queryReasons',
  recent: 'queryRecent',
});
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const DASHBOARD_CLIENT_JS = String.raw`"use strict";
(() => {
  const byId = (id) => document.getElementById(id);
  const create = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const percent = (value) => new Intl.NumberFormat("zh-CN", {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(Number.isFinite(Number(value)) ? Number(value) : 0);
  const integer = (value) => new Intl.NumberFormat("zh-CN").format(Number(value) || 0);
  const numeric = (value, fallback = 0) => Number.isFinite(Number(value))
    ? Number(value)
    : fallback;
  const dateTime = (value) => value
    ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value))
    : "—";
  const reasonLabels = {
    accuracy: "事实或计算不准确",
    incomplete: "回答不完整",
    no_evidence: "缺少数据依据",
    off_topic: "没有回答问题",
    unclear: "表达不够清楚",
    other: "其他",
  };
  let generation = 0;

  function isoDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return year + "-" + month + "-" + day;
  }

  function initializeDates() {
    if (!byId("date-to").value) byId("date-to").value = isoDate(new Date());
    if (!byId("date-from").value) {
      const start = new Date();
      start.setDate(start.getDate() - 29);
      byId("date-from").value = isoDate(start);
    }
  }

  function filtersFromForm() {
    const fields = [
      ["from", "date-from"],
      ["to", "date-to"],
      ["agentId", "agent-filter"],
      ["skill", "skill-filter"],
      ["accountId", "account-filter"],
      ["chatId", "chat-filter"],
      ["threadId", "thread-filter"],
      ["limit", "limit-filter"],
    ];
    const params = new URLSearchParams();
    for (const [key, id] of fields) {
      const value = byId(id).value.trim();
      if (value) params.set(key, value);
    }
    return params;
  }

  async function fetchEndpoint(name, params, signal) {
    const url = new URL("api/" + name, window.location.href);
    url.search = params.toString();
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || ("HTTP " + response.status));
    return body.data;
  }

  function setMetric(id, value, detail) {
    byId(id).textContent = value;
    byId(id + "-detail").textContent = detail;
  }

  function renderSummary(data) {
    const qualityVotes = numeric(
      data.qualityVotes,
      numeric(data.positiveTurns) + numeric(data.negativeTurns),
    );
    const helpfulVotes = numeric(data.helpfulVotes, numeric(data.positiveTurns));
    const satisfiedVotes = numeric(
      data.satisfiedVotes,
      helpfulVotes + numeric(data.communityResolvedVotes),
    );
    const needsImprovementVotes = numeric(data.needsImprovementVotes, numeric(data.negativeTurns));
    const satisfiedRate = Number.isFinite(Number(data.satisfiedRate))
      ? Number(data.satisfiedRate)
      : (qualityVotes ? satisfiedVotes / qualityVotes : numeric(data.positiveRate));
    const needsImprovementRate = qualityVotes
      ? needsImprovementVotes / qualityVotes
      : numeric(data.needsImprovementRate);
    const participants = numeric(data.totalParticipants, numeric(data.totalVotes));
    const actorTurnParticipations = numeric(data.actorTurnParticipations, numeric(data.totalVotes));
    const requesterIdentified = numeric(data.requesterIdentifiedTurns);
    const requesterResolved = numeric(data.requesterResolvedTurns);
    const requesterResolvedRate = Number.isFinite(Number(data.requesterResolvedRate))
      ? Number(data.requesterResolvedRate)
      : (requesterIdentified ? requesterResolved / requesterIdentified : 0);

    setMetric("metric-total", integer(data.totalTurns), "已完成回答");
    setMetric(
      "metric-coverage",
      percent(data.feedbackCoverage),
      integer(data.ratedTurns) + " 条回答收到反馈",
    );
    setMetric(
      "metric-participants",
      integer(participants),
      integer(actorTurnParticipations) + " 次回答级参与",
    );
    setMetric(
      "metric-helpful",
      percent(satisfiedRate),
      integer(satisfiedVotes) + " / " + integer(qualityVotes)
        + " 个互斥反馈（有帮助 + 已解决）",
    );
    setMetric(
      "metric-requester-resolved",
      percent(requesterResolvedRate),
      integer(requesterResolved) + " / " + integer(requesterIdentified)
        + " 条 · 社区解决标记 " + integer(data.communityResolvedVotes),
    );
    setMetric(
      "metric-negative",
      percent(needsImprovementRate),
      integer(needsImprovementVotes) + " / " + integer(qualityVotes) + " 个互斥反馈",
    );
  }

  function svgNode(name, attributes) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes || {})) node.setAttribute(key, String(value));
    return node;
  }

  function renderTrends(rows) {
    const svg = byId("trend-chart");
    svg.replaceChildren();
    if (!rows.length) {
      const text = svgNode("text", { x: 480, y: 125, "text-anchor": "middle", class: "chart-empty" });
      text.textContent = "当前筛选范围内暂无趋势数据";
      svg.append(text);
      return;
    }
    const width = 960;
    const height = 260;
    const left = 52;
    const right = 20;
    const top = 24;
    const bottom = 44;
    const chartWidth = width - left - right;
    const chartHeight = height - top - bottom;
    for (let step = 0; step <= 4; step += 1) {
      const y = top + chartHeight * step / 4;
      svg.append(svgNode("line", { x1: left, y1: y, x2: width - right, y2: y, class: "chart-grid" }));
      const label = svgNode("text", { x: left - 10, y: y + 4, "text-anchor": "end", class: "chart-axis" });
      label.textContent = String(100 - step * 25) + "%";
      svg.append(label);
    }
    const xFor = (index) => rows.length === 1
      ? left + chartWidth / 2
      : left + chartWidth * index / (rows.length - 1);
    const yFor = (value) => top + chartHeight * (1 - Math.max(0, Math.min(1, value)));
    const series = [
      {
        className: "chart-positive",
        values: rows.map((row) => Number.isFinite(Number(row.satisfiedRate))
          ? Number(row.satisfiedRate)
          : (numeric(row.qualityVotes)
            ? numeric(row.satisfiedVotes, numeric(row.helpfulVotes)
                + numeric(row.communityResolvedVotes)) / numeric(row.qualityVotes)
            : (numeric(row.ratedTurns) ? numeric(row.positiveTurns) / numeric(row.ratedTurns) : 0))),
      },
      {
        className: "chart-coverage",
        values: rows.map((row) => row.totalTurns ? row.ratedTurns / row.totalTurns : 0),
      },
    ];
    for (const item of series) {
      const points = item.values.map((value, index) => xFor(index) + "," + yFor(value)).join(" ");
      svg.append(svgNode("polyline", { points, class: "chart-line " + item.className }));
      item.values.forEach((value, index) => {
        const circle = svgNode("circle", {
          cx: xFor(index), cy: yFor(value), r: 3.5, class: "chart-dot " + item.className,
        });
        const title = svgNode("title");
        title.textContent = rows[index].day + " · " + percent(value);
        circle.append(title);
        svg.append(circle);
      });
    }
    const labelIndexes = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];
    for (const index of labelIndexes) {
      const label = svgNode("text", {
        x: xFor(index), y: height - 14, "text-anchor": "middle", class: "chart-axis",
      });
      label.textContent = rows[index].day.slice(5);
      svg.append(label);
    }
  }

  function renderTable(bodyId, rows, columns, emptyText) {
    const body = byId(bodyId);
    body.replaceChildren();
    if (!rows.length) {
      const row = create("tr");
      const cell = create("td", "table-empty", emptyText);
      cell.colSpan = columns.length;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const item of rows) {
      const row = create("tr");
      for (const column of columns) {
        const cell = create("td", column.className || "", column.render(item));
        if (column.title) cell.title = column.title(item);
        row.append(cell);
      }
      body.append(row);
    }
  }

  function renderAgents(rows) {
    renderTable("agents-body", rows, [
      { render: (row) => row.agentId || "unknown", className: "cell-primary" },
      { render: (row) => integer(row.totalTurns), className: "cell-number" },
      { render: (row) => integer(row.participants ?? row.ratedTurns), className: "cell-number" },
      { render: (row) => integer(row.qualityVotes ?? row.ratedTurns), className: "cell-number" },
      {
        render: (row) => percent(
          Number.isFinite(Number(row.satisfiedRate)) ? row.satisfiedRate : row.positiveRate,
        ),
        className: "cell-number cell-positive",
      },
      {
        render: (row) => percent(row.requesterResolvedRate),
        className: "cell-number cell-resolved",
      },
    ], "暂无 Agent 数据");
  }

  function renderSkills(rows) {
    renderTable("skills-body", rows, [
      {
        render: (row) => row.skillName || row.skillKey,
        className: "cell-primary",
        title: (row) => row.skillKey,
      },
      { render: (row) => integer(row.totalTurns), className: "cell-number" },
      { render: (row) => integer(row.participants ?? row.ratedTurns), className: "cell-number" },
      { render: (row) => integer(row.qualityVotes ?? row.ratedTurns), className: "cell-number" },
      {
        render: (row) => percent(
          Number.isFinite(Number(row.satisfiedRate)) ? row.satisfiedRate : row.positiveRate,
        ),
        className: "cell-number cell-positive",
      },
      {
        render: (row) => percent(row.requesterResolvedRate),
        className: "cell-number cell-resolved",
      },
    ], "暂无实际 Skill 使用数据");
  }

  function renderReasons(rows) {
    const root = byId("reason-list");
    root.replaceChildren();
    if (!rows.length) {
      root.append(create("p", "empty-copy", "暂无“需改进”原因"));
      return;
    }
    const maxVotes = Math.max(...rows.map((row) => row.votes), 1);
    for (const row of rows) {
      const item = create("div", "reason-row");
      const label = create("div", "reason-label");
      label.append(create("span", "", reasonLabels[row.reason] || row.reason));
      label.append(
        create(
          "strong",
          "",
          integer(row.votes) + " 次 · " + integer(row.turns) + " 条回答",
        ),
      );
      const track = create("div", "reason-track");
      const bar = create("span", "reason-bar");
      bar.style.width = Math.max(6, row.votes / maxVotes * 100) + "%";
      track.append(bar);
      item.append(label, track);
      root.append(item);
    }
  }

  function feedbackBadges(row) {
    const root = create("span", "recent-signals");
    const helpful = numeric(row.helpfulCount);
    const needsImprovement = numeric(row.needsImprovementCount);
    const communityResolved = numeric(row.resolvedCount);
    if (helpful) {
      root.append(create("span", "badge badge-positive", "👍 " + integer(helpful)));
    }
    if (row.requesterResolved) {
      root.append(create("span", "badge badge-resolved", "✅ 提问人已解决"));
    } else if (communityResolved) {
      const diagnostic = create(
        "span",
        "badge badge-community",
        "✅ 社区标记 " + integer(communityResolved),
      );
      diagnostic.title = "非提问人的解决标记仅作诊断信号";
      root.append(diagnostic);
    }
    if (needsImprovement) {
      root.append(create("span", "badge badge-negative", "⚠️ " + integer(needsImprovement)));
    }
    if (!root.childNodes.length) {
      root.append(create("span", "badge badge-neutral", "未反馈"));
    }
    return root;
  }

  function renderRecent(rows) {
    const root = byId("recent-list");
    root.replaceChildren();
    if (!rows.length) {
      root.append(create("p", "empty-copy", "暂无回答记录"));
      return;
    }
    for (const row of rows) {
      const article = create("article", "recent-item");
      const head = create("div", "recent-head");
      const title = create("div", "recent-title");
      title.append(feedbackBadges(row), create("strong", "", row.agentId || "unknown agent"));
      const time = create("time", "", dateTime(row.completedAtMs));
      head.append(title, time);
      const meta = create("p", "recent-meta");
      meta.textContent = [
        row.accountId,
        row.chatId,
        row.threadId ? "thread " + row.threadId : null,
        integer(row.votes) + " 人参与",
        integer(row.qualityVotes) + " 个互斥反馈选择",
        numeric(row.resolvedCount) ? integer(row.resolvedCount) + " 个社区解决标记" : null,
      ].filter(Boolean).join(" · ");
      const prompt = create("div", "message-preview");
      prompt.append(create("span", "preview-label", "问"), create("p", "", row.promptPreview || "（内容未保留）"));
      const answer = create("div", "message-preview");
      answer.append(create("span", "preview-label answer-label", "答"), create("p", "", row.answerPreview || "（内容未保留）"));
      article.append(head, meta, prompt, answer);
      root.append(article);
    }
  }

  function setLoading(loading, message) {
    const status = byId("load-status");
    status.textContent = message || (loading ? "正在读取…" : "");
    status.dataset.state = loading ? "loading" : (message ? "error" : "ready");
    byId("refresh-button").disabled = loading;
  }

  async function loadDashboard() {
    const currentGeneration = ++generation;
    const params = filtersFromForm();
    const controller = new AbortController();
    setLoading(true);
    history.replaceState(null, "", window.location.pathname + (params.size ? "?" + params.toString() : ""));
    try {
      const [summary, trends, agents, skills, reasons, recent] = await Promise.all(
        ["summary", "trends", "agents", "skills", "reasons", "recent"]
          .map((name) => fetchEndpoint(name, params, controller.signal)),
      );
      if (currentGeneration !== generation) {
        controller.abort();
        return;
      }
      renderSummary(summary);
      renderTrends(trends);
      renderAgents(agents);
      renderSkills(skills);
      renderReasons(reasons);
      renderRecent(recent);
      byId("last-updated").textContent = "更新于 " + dateTime(Date.now());
      setLoading(false);
    } catch (error) {
      if (currentGeneration !== generation || error.name === "AbortError") return;
      setLoading(false, "加载失败：" + error.message);
    }
  }

  function restoreQuery() {
    const query = new URLSearchParams(window.location.search);
    const fields = [
      ["from", "date-from"],
      ["to", "date-to"],
      ["agentId", "agent-filter"],
      ["skill", "skill-filter"],
      ["accountId", "account-filter"],
      ["chatId", "chat-filter"],
      ["threadId", "thread-filter"],
      ["limit", "limit-filter"],
    ];
    for (const [key, id] of fields) {
      if (query.has(key)) byId(id).value = query.get(key);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    restoreQuery();
    initializeDates();
    byId("filter-form").addEventListener("submit", (event) => {
      event.preventDefault();
      loadDashboard();
    });
    byId("refresh-button").addEventListener("click", loadDashboard);
    byId("reset-button").addEventListener("click", () => {
      byId("filter-form").reset();
      byId("limit-filter").value = "20";
      initializeDates();
      loadDashboard();
    });
    loadDashboard();
  });
})();`;

function normalizeBasePath(value: any) {
  const candidate = typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_DASHBOARD_PATH;
  if (!candidate.startsWith('/') || candidate.includes('..') || candidate.includes('?') || candidate.includes('#')) {
    throw new TypeError('feedback dashboard path must be an absolute URL path');
  }
  return candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
}

function applySecurityHeaders(res: any, contentType: any = undefined) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (contentType) res.setHeader('Content-Type', contentType);
}

function send(res: any, statusCode: any, body: any, contentType: any, headOnly: any = false) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  applySecurityHeaders(res, contentType);
  res.setHeader('Content-Length', String(payload.length));
  res.statusCode = statusCode;
  res.end(headOnly ? undefined : payload);
}

function sendJson(res: any, statusCode: any, body: any, headOnly: any = false) {
  send(res, statusCode, JSON.stringify(body), 'application/json; charset=utf-8', headOnly);
}

function parseDateValue(raw: any, endOfDay: any) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [year, month, day] = raw.split('-').map(Number);
    const date = new Date(
      year,
      month - 1,
      day,
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0,
    );
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      return date.getTime();
    }
  }
  if (/^\d{1,16}$/.test(raw)) {
    const numeric = Number(raw);
    if (Number.isSafeInteger(numeric) && numeric >= 0) return numeric;
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  throw new TypeError('invalid date filter');
}

function parseFilters(searchParams: any) {
  const filters: any = {};
  const from = searchParams.get('fromMs') ?? searchParams.get('from');
  const to = searchParams.get('toMs') ?? searchParams.get('to');
  if (from) filters.fromMs = parseDateValue(from, false);
  if (to) filters.toMs = parseDateValue(to, true);
  if (filters.fromMs !== undefined && filters.toMs !== undefined && filters.fromMs > filters.toMs) {
    throw new TypeError('from must not be later than to');
  }
  for (const key of ['accountId', 'chatId', 'threadId', 'agentId', 'skill']) {
    const value = searchParams.get(key);
    if (value !== null && value.trim()) {
      if (value.length > 2048) throw new TypeError(`${key} is too long`);
      filters[key] = value.trim();
    }
  }
  const rawLimit = searchParams.get('limit');
  if (rawLimit !== null) {
    if (!/^\d{1,3}$/.test(rawLimit)) throw new TypeError('limit must be an integer');
    filters.limit = Math.min(100, Math.max(1, Number(rawLimit)));
  }
  return filters;
}

function dashboardHtml(htmlPath: any) {
  return fs.readFileSync(htmlPath, 'utf8');
}

function createFeedbackDashboardHandler(options: any = {}) {
  const store = options.store;
  if (!store || typeof store.querySummary !== 'function') {
    throw new TypeError('feedback dashboard requires a FeedbackStore');
  }
  const basePath = normalizeBasePath(options.basePath);
  const htmlPath = path.resolve(options.htmlPath ?? path.join(resolveFeedbackAssetRoot(), 'dashboard.html'));
  return async function feedbackDashboardHandler(req: any, res: any) {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = requestUrl.pathname;
    const ownedPath = pathname === basePath || pathname.startsWith(`${basePath}/`);
    if (!ownedPath) return false;
    const method = String(req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      applySecurityHeaders(res, 'application/json; charset=utf-8');
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    const headOnly = method === 'HEAD';
    if (pathname === basePath) {
      applySecurityHeaders(res);
      res.statusCode = 308;
      res.setHeader('Location', `${basePath}/${requestUrl.search}`);
      res.end();
      return true;
    }
    if (pathname === `${basePath}/`) {
      try {
        send(res, 200, dashboardHtml(htmlPath), 'text/html; charset=utf-8', headOnly);
      } catch {
        sendJson(res, 500, { error: 'dashboard_unavailable' }, headOnly);
      }
      return true;
    }
    if (pathname === `${basePath}/${DASHBOARD_ASSET_PATH}`) {
      send(res, 200, DASHBOARD_CLIENT_JS, 'text/javascript; charset=utf-8', headOnly);
      return true;
    }
    const endpointPrefix = `${basePath}/api/`;
    if (pathname.startsWith(endpointPrefix)) {
      const endpoint = pathname.slice(endpointPrefix.length);
      const methodName = JSON_ENDPOINTS[endpoint];
      if (!methodName) {
        sendJson(res, 404, { error: 'not_found' }, headOnly);
        return true;
      }
      try {
        const filters = parseFilters(requestUrl.searchParams);
        const data = store[methodName](filters);
        sendJson(
          res,
          200,
          {
            generatedAtMs: Date.now(),
            filters,
            data,
          },
          headOnly,
        );
      } catch (error: any) {
        if (error instanceof TypeError) {
          sendJson(res, 400, { error: 'invalid_filters', message: error.message }, headOnly);
        } else {
          options.logger?.warn?.(`feedback dashboard query failed: ${error?.code ?? 'store_error'}`);
          sendJson(res, 500, { error: 'query_failed' }, headOnly);
        }
      }
      return true;
    }
    sendJson(res, 404, { error: 'not_found' }, headOnly);
    return true;
  };
}

function createFeedbackDashboardRouteRegistration(options: any = {}) {
  const basePath = normalizeBasePath(options.basePath);
  return {
    path: basePath,
    match: 'prefix',
    auth: 'gateway',
    handler:
      options.handler ??
      createFeedbackDashboardHandler({
        ...options,
        basePath,
      }),
    ...(options.replaceExisting === true ? { replaceExisting: true } : {}),
  };
}

function registerFeedbackDashboard(api: any, options: any = {}) {
  const config =
    options.feedbackConfig !== undefined
      ? resolveFeedbackConfig(
          {
            channels: {
              feishu: {
                feedback: options.feedbackConfig,
              },
            },
          },
          options.accountId,
        )
      : resolveFeedbackConfig(api?.config ?? options.cfg, options.accountId);
  if (!config.enabled || !config.dashboard.enabled) {
    return {
      enabled: false,
      reason: !config.enabled ? 'feedback_disabled' : 'dashboard_disabled',
    };
  }
  try {
    const store = getFeedbackStore({
      ...options,
      cfg: api?.config ?? options.cfg,
      runtime: api?.runtime ?? options.runtime,
      feedbackConfig: config,
    });
    if (!store) return { enabled: false, reason: 'feedback_disabled' };
    const registration = createFeedbackDashboardRouteRegistration({
      store,
      basePath: options.basePath ?? config.dashboard.path,
      htmlPath: options.htmlPath,
      logger: options.logger ?? api?.logger,
      replaceExisting: options.replaceExisting,
    });
    if (typeof api?.registerHttpRoute !== 'function') {
      throw new TypeError('OpenClaw plugin API does not support HTTP route registration');
    }
    api.registerHttpRoute(registration);
    return {
      enabled: true,
      path: registration.path,
      store,
      handler: registration.handler,
    };
  } catch (error: any) {
    (options.logger ?? api?.logger)?.warn?.(
      `feedback dashboard was not registered: ${error?.code ?? 'registration_failed'}`,
    );
    return { enabled: false, reason: error?.code ?? 'registration_failed' };
  }
}

export {
  CONTENT_SECURITY_POLICY,
  DASHBOARD_ASSET_PATH,
  DASHBOARD_CLIENT_JS,
  JSON_ENDPOINTS,
  createFeedbackDashboardHandler,
  createFeedbackDashboardRouteRegistration,
  parseFilters as parseFeedbackDashboardFilters,
  registerFeedbackDashboard,
};
