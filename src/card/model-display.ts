// @ts-nocheck
// Presentation only: never rewrite model identities used by routing or usage checks.

function configuredAlias(cfg, modelRef) {
    const models = cfg?.agents?.defaults?.models;
    if (!models || !Object.hasOwn(models, modelRef))
        return undefined;
    const value = models[modelRef]?.alias;
    if (typeof value !== 'string')
        return undefined;
    const alias = value.trim();
    return alias && alias.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(alias) ? alias : undefined;
}

function configuredProviderModelName(cfg, modelRef) {
    const providers = cfg?.models?.providers;
    if (!providers || typeof providers !== 'object')
        return undefined;
    const slash = modelRef.indexOf('/');
    if (slash > 0) {
        const prov = modelRef.slice(0, slash);
        const modelId = modelRef.slice(slash + 1);
        const entry = providers[prov]?.models?.find?.((m) => m?.id === modelId);
        const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
        if (name && name.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(name))
            return name;
    }
    return undefined;
}

function resolveModelDisplay(cfg, model, options = {}) {
    if (typeof model !== 'string' || !model.trim())
        return undefined;
    const raw = model.trim();
    const exact = configuredAlias(cfg, raw);
    if (exact)
        return exact;
    // `ark/` is the existing Codex provider's model namespace. Bare endpoint
    // IDs are ambiguous between native OpenClaw and Codex unless the validated
    // metrics explicitly came from the native Codex usage event.
    const canonical = raw.startsWith('ark/') ? `codex/${raw}`
        : options.nativeCodex === true && /^ep-[A-Za-z0-9-]+$/.test(raw) ? `codex/ark/${raw}`
            : undefined;
    const canonicalAlias = canonical ? configuredAlias(cfg, canonical) : undefined;
    if (canonicalAlias)
        return canonicalAlias;
    // Fallback to configured provider model display name for opaque endpoint IDs (e.g. ark/ep-...)
    if (/^(?:[A-Za-z0-9._-]+\/)?ep-[A-Za-z0-9-]+$/.test(raw)) {
        return configuredProviderModelName(cfg, raw);
    }
    return undefined;
}

function withFooterModelDisplay(metrics, cfg, options = {}) {
    if (!metrics)
        return metrics;
    const { modelDisplay: _previousDisplay, ...rawMetrics } = metrics;
    const modelDisplay = resolveModelDisplay(cfg, rawMetrics.model, options);
    return modelDisplay ? { ...rawMetrics, modelDisplay } : rawMetrics;
}

function formatFallbackNoticeModels(text, cfg) {
    if (typeof text !== 'string')
        return text;
    const display = model => resolveModelDisplay(cfg, model) ?? model;
    // Match the fixed core notice contract. Only its model fields change;
    // error reasons and arbitrary model prose are never searched/replaced.
    const fallback = /^(↪️ Model Fallback: )([A-Za-z0-9._:/-]+)( \(selected )([A-Za-z0-9._:/-]+)(; [\s\S]*)$/u.exec(text);
    if (fallback)
        return `${fallback[1]}${display(fallback[2])}${fallback[3]}${display(fallback[4])}${fallback[5]}`;
    const cleared = /^(↪️ Model Fallback cleared: )([A-Za-z0-9._:/-]+)(?: \(was ([A-Za-z0-9._:/-]+)\))?$/u.exec(text);
    if (cleared)
        return `${cleared[1]}${display(cleared[2])}${cleared[3] ? ` (was ${display(cleared[3])})` : ''}`;
    return text;
}

export {
  resolveModelDisplay,
  withFooterModelDisplay,
  formatFallbackNoticeModels,
};
