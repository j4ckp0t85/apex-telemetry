// Renderer controller for the AI riding evaluation modal.
(function () {
  const PROVIDER_LINKS = {
    gemini: 'https://aistudio.google.com/apikey',
    groq: 'https://console.groq.com/keys',
    openrouter: 'https://openrouter.ai/keys',
    ollama: 'https://ollama.com/download',
    'local-openai': 'https://learn.microsoft.com/azure/ai-foundry/foundry-local/get-started'
  };

  const DEFAULT_MODELS = {
    gemini: 'gemini-3.8-flash',
    groq: 'llama-3.3-70b-versatile',
    openrouter: 'openrouter/free',
    ollama: '',
    'local-openai': ''
  };

  const DEFAULT_ENDPOINTS = {
    ollama: 'http://127.0.0.1:11434',
    'local-openai': 'http://127.0.0.1:1234/v1'
  };

  const CUSTOM_MODEL_VALUE = '__custom__';
  const isLocalProvider = provider => provider === 'ollama' || provider === 'local-openai';

  window.setupAiEvaluation = function setupAiEvaluation() {
    const modal = document.querySelector('#aiModal');
    const dialog = modal?.querySelector('.ai-dialog');
    const savedModal = document.querySelector('#aiSavedModal');
    const savedDialog = savedModal?.querySelector('.ai-dialog');
    const openBtn = document.querySelector('#aiEvaluateBtn');
    const viewSavedBtn = document.querySelector('#aiViewSavedBtn');
    const toastEl = document.querySelector('#aiToast');
    const shell = document.querySelector('.shell');
    if (!modal || !dialog || !openBtn) return;

    const el = id => modal.querySelector('#' + id);
    const savedEl = id => savedModal?.querySelector('#' + id) || null;
    const api = window.telemetryAPI;
    let config = {
      provider: 'gemini',
      model: DEFAULT_MODELS.gemini,
      models: {},
      endpoints: { ...DEFAULT_ENDPOINTS },
      configuredKeys: { gemini: false, groq: false, openrouter: false },
      includeGps: true
    };
    const modelCache = new Map();
    let configLoaded = false;
    let running = false;
    let elapsedTimer = null;
    let startedAt = 0;
    let lastTrigger = null;
    let lastSavedTrigger = null;
    let currentPayload = null;
    let currentContext = { sessions: [], mode: 'all' };
    let currentPrompt = '';
    let lastResultText = '';
    let lastResultMeta = null;
    let savedEvaluationRecord = null;
    let savedLookupGeneration = 0;
    let toastHideTimer = null;
    let toastFadeTimer = null;
    let lastSelectionKey = null;
    let evaluationGeneration = 0;

    const singleSessionInfo = ctx => {
      if (!ctx || (ctx.mode !== 'session' && ctx.mode !== 'example')) return null;
      if (!Array.isArray(ctx.sessions) || ctx.sessions.length !== 1) return null;
      const name = typeof ctx.sessions[0]?.name === 'string' ? ctx.sessions[0].name.trim() : '';
      return name ? { sessionKey: name, sessionName: name } : null;
    };

    const getFocusable = (container = dialog) => container
      ? [...container.querySelectorAll(
        'button:not([disabled]):not(.hidden), input:not([disabled]):not(.hidden), select:not([disabled]):not(.hidden), [tabindex]:not([tabindex="-1"])'
      )].filter(node => node.offsetParent !== null)
      : [];

    function handleModalKeydown(event, container, onClose) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = getFocusable(container);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    function currentModelValue() {
      const select = el('aiModelSelect');
      if (select.value === CUSTOM_MODEL_VALUE) return el('aiModel').value.trim();
      return select.value.trim();
    }

    function syncCustomInputVisibility() {
      const custom = el('aiModelSelect').value === CUSTOM_MODEL_VALUE;
      el('aiModel').classList.toggle('hidden', !custom);
    }

    function populateModelSelect(models, desiredModel, { customSelected = false } = {}) {
      const provider = el('aiProvider').value;
      const select = el('aiModelSelect');
      const fallback = DEFAULT_MODELS[provider] || '';
      const discovered = Array.isArray(models) ? models.filter(Boolean) : [];
      const items = [];
      const seen = new Set();
      const pushUnique = id => {
        if (id && !seen.has(id)) {
          seen.add(id);
          items.push(id);
        }
      };

      for (const id of discovered) pushUnique(id);
      if (!discovered.length && fallback) pushUnique(fallback);
      if (desiredModel && !customSelected) pushUnique(desiredModel);

      const options = [];
      if (!items.length) {
        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = i18n.t('AI_MODEL_AUTO');
        options.push(autoOpt);
      }
      for (const id of items) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        options.push(opt);
      }
      const customOpt = document.createElement('option');
      customOpt.value = CUSTOM_MODEL_VALUE;
      customOpt.textContent = i18n.t('AI_MODEL_CUSTOM_OPTION');
      options.push(customOpt);

      select.replaceChildren(...options);

      if (customSelected) {
        select.value = CUSTOM_MODEL_VALUE;
        el('aiModel').value = desiredModel || '';
      } else if (desiredModel && seen.has(desiredModel)) {
        select.value = desiredModel;
        el('aiModel').value = desiredModel;
      } else if (items.length) {
        select.value = items[0];
        el('aiModel').value = items[0];
      } else {
        select.value = '';
        el('aiModel').value = '';
      }
      syncCustomInputVisibility();
    }

    function viewModeLabel(mode) {
      if (mode === 'session') return i18n.t('SINGLE_SESSION');
      if (mode === 'example') return i18n.t('EXAMPLE_TELEMETRY');
      if (mode === 'range') return i18n.t('DATE_RANGE');
      return i18n.t('ALL_SESSIONS');
    }

    function computeCurrentInput() {
      const ctx = window.getAiEvaluationContext ? window.getAiEvaluationContext() : { sessions: [], mode: 'all' };
      const includeGps = el('aiIncludeGps').checked;
      const payload = window.AiPayload.buildAiPayload({
        sessions: ctx.sessions,
        mode: ctx.mode,
        includeGps
      });
      const promptKey = payload?.scope === 'session' ? 'AI_PROMPT_SINGLE_SESSION' : 'AI_PROMPT_AGGREGATE';
      const prompt = i18n.t(promptKey);
      return { ctx, payload, prompt };
    }

    function refreshPreview() {
      const { ctx, payload, prompt } = computeCurrentInput();
      currentContext = ctx;
      currentPayload = payload;
      currentPrompt = prompt;
      const gpsToggle = el('aiIncludeGps');
      const enrichToggle = el('aiEnrichGps');
      const gpsNote = el('aiGpsAvailability');
      if (!payload) {
        el('aiContextBadge').textContent = '';
        el('aiPromptPreview').textContent = '';
        el('aiStartBtn').disabled = true;
        el('aiCopyPromptBtn').disabled = true;
        return;
      }
      const sizeKiB = i18n.number(Math.max(0.1, payload.byteLength / 1024), 1);
      const sessionCountText = i18n.t('SESSION_COUNT', { count: payload.sessionCount });
      const contextKey = payload.scope === 'session' ? 'AI_CONTEXT_SINGLE' : 'AI_CONTEXT_AGGREGATE';
      const modePrefix = ctx.mode === 'session' ? '' : `${viewModeLabel(ctx.mode)} · `;
      el('aiContextBadge').textContent = `${modePrefix}${i18n.t(contextKey, {
        sessions: sessionCountText,
        rows: i18n.number(payload.includedRows, 0),
        size: sizeKiB
      })}`;
      gpsToggle.disabled = !payload.hasGps || running;
      enrichToggle.disabled = !payload.hasGps || !gpsToggle.checked || running;
      gpsNote.classList.toggle('hidden', payload.hasGps);
      updatePrivacyNotice();
      el('aiPromptPreview').textContent = window.AiPayload.composeEvaluationInput({
        prompt,
        payload,
        contextLabel: el('aiContextBadge').textContent
      });
      if (!running) {
        el('aiStartBtn').disabled = false;
        el('aiCopyPromptBtn').disabled = false;
      }
    }

    function updatePrivacyNotice() {
      const provider = el('aiProvider').value;
      const local = isLocalProvider(provider);
      const base = local
        ? i18n.t('AI_PRIVACY_LOCAL')
        : provider === 'gemini'
          ? i18n.t('AI_PRIVACY_GEMINI')
          : i18n.t('AI_PRIVACY_CLOUD');
      const enrichActive = Boolean(currentPayload?.hasGps && el('aiIncludeGps').checked && el('aiEnrichGps').checked);
      el('aiPrivacyNotice').textContent = enrichActive ? `${base} ${i18n.t('AI_PRIVACY_GEO_ENRICH')}` : base;
    }

    function setKeyAccordionExpanded(expanded) {
      const card = el('aiKeyRow');
      const bar = el('aiKeyBar');
      const drawer = el('aiKeyDrawer');
      const toggleLabel = el('aiKeyToggleLabel');
      const isOpen = Boolean(expanded);
      card.dataset.expanded = String(isOpen);
      bar.setAttribute('aria-expanded', String(isOpen));
      drawer.setAttribute('aria-hidden', String(!isOpen));
      drawer.inert = !isOpen;
      toggleLabel.textContent = i18n.t(isOpen ? 'HIDE_DETAILS' : 'DETAILS');
    }

    function updateProviderUI({ preserveKeyAccordion = false } = {}) {
      const provider = el('aiProvider').value;
      const local = isLocalProvider(provider);
      el('aiKeyRow').classList.toggle('hidden', local);
      el('aiEndpointRow').classList.toggle('hidden', !local);

      const savedModel = config.models?.[provider] || DEFAULT_MODELS[provider] || '';
      if (el('aiModelSelect').dataset.provider !== provider) {
        el('aiModelSelect').dataset.provider = provider;
        const cached = modelCache.get(provider);
        populateModelSelect(cached || [], savedModel);
        el('aiModelsHint').textContent = cached
          ? i18n.t('AI_MODELS_LOADED', { count: i18n.number(cached.length, 0) })
          : '';
      }

      if (local) {
        el('aiEndpoint').value = config.endpoints?.[provider] || DEFAULT_ENDPOINTS[provider];
      } else {
        const hasKey = Boolean(config.configuredKeys?.[provider]);
        const card = el('aiKeyRow');
        card.dataset.configured = String(hasKey);
        const statusEl = el('aiKeyStatus');
        statusEl.textContent = hasKey ? i18n.t('AI_KEY_SAVED') : i18n.t('AI_KEY_MISSING');
        statusEl.className = hasKey ? 'ai-key-status saved' : 'ai-key-status missing';
        el('aiKeySummary').textContent = i18n.t(hasKey ? 'AI_KEY_CONFIGURED_SUMMARY' : 'AI_KEY_MISSING_SUMMARY');
        el('aiApiKey').classList.toggle('hidden', hasKey);
        el('aiSaveKey').classList.toggle('hidden', hasKey);
        el('aiClearKey').classList.toggle('hidden', !hasKey);
        el('aiClearKey').disabled = !hasKey || running;
        if (!preserveKeyAccordion) setKeyAccordionExpanded(!hasKey);
      }
      updatePrivacyNotice();
    }

    async function loadConfig() {
      if (configLoaded || typeof api?.aiGetConfig !== 'function') return;
      try {
        const loaded = await api.aiGetConfig();
        if (loaded && typeof loaded === 'object') {
          config = loaded;
          el('aiProvider').value = config.provider || 'gemini';
          el('aiIncludeGps').checked = config.includeGps !== false;
          el('aiEnrichGps').checked = config.enrichGps !== false;
          el('aiModelSelect').dataset.provider = '';
          updateProviderUI();
        }
        configLoaded = true;
      } catch (error) {
        // Keep defaults if backend handler is not present in isolated fixtures.
        configLoaded = true;
        updateProviderUI();
      }
    }

    function setStage(stage) {
      const order = ['preparing', 'enriching', 'connecting', 'streaming'];
      const currentIdx = order.indexOf(stage);
      modal.querySelectorAll('.ai-stage').forEach(node => {
        const idx = order.indexOf(node.dataset.stage);
        node.classList.toggle('active', idx === currentIdx);
        node.classList.toggle('done', currentIdx > idx);
      });
    }

    function formatElapsed(ms) {
      const parts = window.AiPayload.decomposeElapsedMs(ms);
      if (parts.days > 0) {
        return i18n.t('AI_ELAPSED_DAYS_HOURS_MINUTES_SECONDS', {
          days: i18n.number(parts.days, 0),
          hours: i18n.number(parts.hours, 0),
          minutes: i18n.number(parts.minutes, 0),
          seconds: i18n.number(parts.seconds, 0)
        });
      }
      if (parts.hours > 0) {
        return i18n.t('DURATION_HOURS_MINUTES_SECONDS', {
          hours: i18n.number(parts.hours, 0),
          minutes: i18n.number(parts.minutes, 0),
          seconds: i18n.number(parts.seconds, 0)
        });
      }
      if (parts.minutes > 0) {
        return i18n.t('AI_ELAPSED_MINUTES_SECONDS', {
          minutes: i18n.number(parts.minutes, 0),
          seconds: i18n.number(parts.seconds, 0)
        });
      }
      return i18n.t('AI_ELAPSED_SECONDS', {
        seconds: i18n.number(parts.totalSeconds, 1)
      });
    }

    function updateElapsed() {
      el('aiElapsed').textContent = formatElapsed(Date.now() - startedAt);
    }

    function setRunning(active) {
      running = active;
      el('aiProvider').disabled = active;
      el('aiModelSelect').disabled = active;
      el('aiModel').disabled = active;
      el('aiRefreshModels').disabled = active;
      el('aiApiKey').disabled = active;
      el('aiSaveKey').disabled = active;
      el('aiClearKey').disabled = active || !config.configuredKeys?.[el('aiProvider').value];
      el('aiEndpoint').disabled = active;
      el('aiIncludeGps').disabled = active || !currentPayload?.hasGps;
      el('aiEnrichGps').disabled = active || !currentPayload?.hasGps || !el('aiIncludeGps').checked;
      el('aiStartBtn').classList.toggle('hidden', active);
      el('aiCancelBtn').classList.toggle('hidden', !active);
      el('aiProgressBox').classList.toggle('hidden', !active);
      if (active) {
        startedAt = Date.now();
        updateElapsed();
        clearInterval(elapsedTimer);
        elapsedTimer = setInterval(updateElapsed, 100);
      } else {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
    }

    function showModalError(error) {
      const box = el('aiErrorBox');
      box.textContent = i18n.message(error);
      box.classList.remove('hidden');
    }

    function clearModalError() {
      const box = el('aiErrorBox');
      box.textContent = '';
      box.classList.add('hidden');
    }

    function renderResult(markdownText, meta = '', resultMeta = null) {
      lastResultText = markdownText;
      lastResultMeta = resultMeta;
      el('aiResultBox').classList.toggle('hidden', !markdownText);
      el('aiResultMeta').textContent = meta;
      el('aiResultContent').innerHTML = window.AiPayload.renderSafeMarkdown(markdownText);
      const canSave = Boolean(
        markdownText &&
        resultMeta &&
        resultMeta.model &&
        typeof api?.aiSaveEvaluation === 'function' &&
        singleSessionInfo(currentContext)
      );
      el('aiSaveResultBtn').classList.toggle('hidden', !canSave);
      el('aiSaveResultBtn').disabled = false;
    }

    function showToast(message) {
      if (!toastEl || !message) return;
      clearTimeout(toastHideTimer);
      clearTimeout(toastFadeTimer);
      toastEl.textContent = message;
      toastEl.classList.remove('hidden', 'visible');
      void toastEl.offsetWidth;
      toastEl.classList.add('visible');
      toastHideTimer = setTimeout(() => {
        toastEl.classList.remove('visible');
        toastFadeTimer = setTimeout(() => {
          toastEl.classList.add('hidden');
        }, 280);
      }, 3200);
    }

    async function refreshSavedEvaluationLookup(ctx = currentContext) {
      const gen = ++savedLookupGeneration;
      const info = singleSessionInfo(ctx);
      if (!viewSavedBtn || !info || typeof api?.aiGetEvaluation !== 'function') {
        savedEvaluationRecord = null;
        viewSavedBtn?.classList.add('hidden');
        return;
      }
      viewSavedBtn.classList.add('hidden');
      try {
        const record = await api.aiGetEvaluation(info.sessionKey);
        if (gen !== savedLookupGeneration) return;
        savedEvaluationRecord = record || null;
        viewSavedBtn.classList.toggle('hidden', !savedEvaluationRecord);
      } catch {
        if (gen !== savedLookupGeneration) return;
        savedEvaluationRecord = null;
        viewSavedBtn.classList.add('hidden');
      }
    }

    async function saveCurrentEvaluation() {
      const info = singleSessionInfo(currentContext);
      if (!info || !lastResultText || !lastResultMeta?.model || typeof api?.aiSaveEvaluation !== 'function') return;
      const saveBtn = el('aiSaveResultBtn');
      saveBtn.disabled = true;
      clearModalError();
      try {
        const saved = await api.aiSaveEvaluation({
          sessionKey: info.sessionKey,
          sessionName: info.sessionName,
          provider: lastResultMeta.provider,
          providerLabel: lastResultMeta.providerLabel,
          model: lastResultMeta.model,
          elapsedMs: lastResultMeta.elapsedMs,
          responseText: lastResultText
        });
        savedLookupGeneration += 1;
        savedEvaluationRecord = saved;
        viewSavedBtn?.classList.toggle('hidden', !saved);
        showToast(i18n.t('AI_EVALUATION_SAVED_TOAST'));
      } catch (error) {
        showModalError(error);
      } finally {
        saveBtn.disabled = false;
      }
    }

    function openSavedModal() {
      if (!savedModal || !savedEvaluationRecord) return;
      lastSavedTrigger = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : viewSavedBtn;
      savedEl('aiSavedContextBadge').textContent = savedEvaluationRecord.sessionName;
      savedEl('aiSavedModel').textContent = savedEvaluationRecord.model || '—';
      savedEl('aiSavedProvider').textContent = savedEvaluationRecord.providerLabel || savedEvaluationRecord.provider || '—';
      savedEl('aiSavedAt').textContent = Number.isFinite(savedEvaluationRecord.savedAtMs)
        ? i18n.date(savedEvaluationRecord.savedAtMs, { dateStyle: 'medium', timeStyle: 'short' })
        : '—';
      savedEl('aiSavedElapsedMeta').textContent = savedEvaluationRecord.elapsedMs > 0
        ? formatElapsed(savedEvaluationRecord.elapsedMs)
        : '';
      savedEl('aiSavedContent').innerHTML = window.AiPayload.renderSafeMarkdown(savedEvaluationRecord.responseText || '');
      savedModal.classList.remove('hidden');
      document.body.classList.add('ai-modal-open');
      if (shell) shell.inert = true;
      savedEl('aiSavedModalClose').focus();
    }

    function closeSavedModal() {
      if (!savedModal || savedModal.classList.contains('hidden')) return;
      savedModal.classList.add('hidden');
      document.body.classList.remove('ai-modal-open');
      if (shell) shell.inert = false;
      if (lastSavedTrigger && typeof lastSavedTrigger.focus === 'function') lastSavedTrigger.focus();
    }

    async function deleteSavedEvaluation() {
      if (!savedEvaluationRecord?.sessionKey || typeof api?.aiDeleteEvaluation !== 'function') return;
      const deleteBtn = savedEl('aiSavedDeleteBtn');
      if (deleteBtn) deleteBtn.disabled = true;
      try {
        await api.aiDeleteEvaluation(savedEvaluationRecord.sessionKey);
        savedLookupGeneration += 1;
        savedEvaluationRecord = null;
        viewSavedBtn?.classList.add('hidden');
        closeSavedModal();
        showToast(i18n.t('AI_EVALUATION_DELETED_TOAST'));
      } catch (error) {
        showModalError(error);
      } finally {
        if (deleteBtn) deleteBtn.disabled = false;
      }
    }

    async function persistConfig() {
      if (typeof api?.aiSaveConfig !== 'function') return;
      const provider = el('aiProvider').value;
      const payload = {
        provider,
        model: currentModelValue(),
        includeGps: el('aiIncludeGps').checked,
        enrichGps: el('aiEnrichGps').checked
      };
      if (isLocalProvider(provider)) payload.endpoint = el('aiEndpoint').value.trim();
      try {
        config = await api.aiSaveConfig(payload);
      } catch (error) {
        showModalError(error);
      }
    }

    function canAutoListModels(provider) {
      return isLocalProvider(provider) || provider === 'openrouter' || Boolean(config.configuredKeys?.[provider]);
    }

    async function maybeAutoRefreshModels() {
      const provider = el('aiProvider').value;
      if (!modelCache.has(provider) && canAutoListModels(provider)) {
        await refreshModels({ silent: true });
      }
    }

    async function openModal() {
      lastTrigger = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : openBtn;
      clearModalError();
      await loadConfig();
      updateProviderUI();
      refreshPreview();
      modal.classList.remove('hidden');
      document.body.classList.add('ai-modal-open');
      if (shell) shell.inert = true;
      el('aiStartBtn').focus();
      maybeAutoRefreshModels();
    }

    function closeModal() {
      if (running) api?.aiCancel?.();
      setRunning(false);
      modal.classList.add('hidden');
      document.body.classList.remove('ai-modal-open');
      if (shell) shell.inert = false;
      if (lastTrigger && typeof lastTrigger.focus === 'function') lastTrigger.focus();
    }

    async function saveApiKey() {
      const provider = el('aiProvider').value;
      const apiKey = el('aiApiKey').value.trim();
      if (!apiKey) {
        showModalError(new Error('Enter a valid API key.'));
        return;
      }
      clearModalError();
      try {
        config = await api.aiSaveKey({ provider, apiKey });
        el('aiApiKey').value = '';
        modelCache.delete(provider);
        updateProviderUI();
        await refreshModels({ silent: true });
      } catch (error) {
        showModalError(error);
      }
    }

    async function clearApiKey() {
      clearModalError();
      try {
        const provider = el('aiProvider').value;
        config = await api.aiClearKey({ provider });
        modelCache.delete(provider);
        el('aiModelSelect').dataset.provider = '';
        updateProviderUI();
        el('aiApiKey').focus();
      } catch (error) {
        showModalError(error);
      }
    }

    async function refreshModels({ silent = false } = {}) {
      if (typeof api?.aiListModels !== 'function') return;
      const provider = el('aiProvider').value;
      if (!silent) clearModalError();
      el('aiRefreshModels').disabled = true;
      try {
        const result = await api.aiListModels({
          provider,
          endpoint: isLocalProvider(provider) ? el('aiEndpoint').value.trim() : undefined
        });
        if (el('aiProvider').value !== provider) return;
        const list = Array.isArray(result?.models) ? result.models : [];
        modelCache.set(provider, list);
        const current = currentModelValue();
        const customSelected = el('aiModelSelect').value === CUSTOM_MODEL_VALUE;
        const hasExplicitSaved = Boolean(config.models?.[provider]);
        const nextModel = (!current || (!hasExplicitSaved && provider === 'gemini' && !list.includes(current)))
          ? (list[0] || current)
          : current;
        populateModelSelect(list, nextModel, { customSelected });
        el('aiModelsHint').textContent = i18n.t('AI_MODELS_LOADED', { count: i18n.number(list.length, 0) });
        if (nextModel !== current) await persistConfig();
      } catch (error) {
        if (!silent) showModalError(error);
      } finally {
        el('aiRefreshModels').disabled = running;
      }
    }

    async function startEvaluation() {
      refreshPreview();
      if (!currentPayload) return;
      clearModalError();
      renderResult('');
      await persistConfig();
      const provider = el('aiProvider').value;
      const model = currentModelValue();
      const endpoint = isLocalProvider(provider) ? el('aiEndpoint').value.trim() : undefined;
      const useEnrich = Boolean(currentPayload.hasGps && el('aiIncludeGps').checked && el('aiEnrichGps').checked);
      const enrichPill = modal.querySelector('.ai-stage[data-stage="enriching"]');
      if (enrichPill) enrichPill.classList.toggle('hidden', !useEnrich);
      const gpsTracks = useEnrich
        ? window.AiPayload.extractGpsTracks(currentContext.sessions, { mode: currentContext.mode })
        : null;

      setRunning(true);
      setStage('preparing');
      el('aiProgressLabel').textContent = i18n.t('AI_PROGRESS_PREPARING');
      const gen = evaluationGeneration;

      try {
        const result = await api.aiEvaluate({
          provider,
          model,
          endpoint,
          prompt: currentPrompt,
          csvText: currentPayload.csv,
          gpsTracks,
          enrichGps: useEnrich
        });
        if (gen !== evaluationGeneration) return;
        if (result.enrichedCsv && result.enrichedCsv !== currentPayload.csv) {
          el('aiPromptPreview').textContent = window.AiPayload.composeEvaluationInput({
            prompt: currentPrompt,
            payload: { csv: result.enrichedCsv },
            contextLabel: el('aiContextBadge').textContent
          });
        }
        const elapsedLabel = formatElapsed(result.elapsedMs || 0);
        const providerLabel = el('aiProvider').selectedOptions?.[0]?.textContent || result.provider;
        renderResult(
          result.text,
          `${providerLabel} · ${result.model} · ${elapsedLabel}`,
          {
            provider: result.provider,
            providerLabel,
            model: result.model,
            elapsedMs: result.elapsedMs || 0
          }
        );
        if (result.model && currentModelValue() !== result.model) {
          populateModelSelect(modelCache.get(provider) || [], result.model);
          await persistConfig();
        }
      } catch (error) {
        if (gen !== evaluationGeneration) return;
        showModalError(error);
      } finally {
        if (gen === evaluationGeneration) setRunning(false);
      }
    }

    async function copyTextWithFeedback(text, button, labelKey) {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const original = i18n.t(labelKey);
        button.textContent = i18n.t('AI_COPIED');
        setTimeout(() => {
          button.textContent = original;
        }, 1600);
      } catch (error) {
        showModalError(error);
      }
    }

    api?.onAiProgress?.(progress => {
      if (!running) return;
      if (progress.phase === 'enriching') {
        setStage('enriching');
        el('aiProgressLabel').textContent = i18n.t('AI_PROGRESS_ENRICHING');
      } else if (progress.phase === 'connecting') {
        setStage('connecting');
        const providerLabel = el('aiProvider').selectedOptions?.[0]?.textContent || progress.provider;
        el('aiProgressLabel').textContent = i18n.t('AI_PROGRESS_CONNECTING', {
          provider: providerLabel,
          model: progress.model || 'auto'
        });
      } else if (progress.phase === 'streaming') {
        setStage('streaming');
        el('aiProgressLabel').textContent = i18n.t('AI_PROGRESS_STREAMING');
        if (progress.text) {
          const providerLabel = el('aiProvider').selectedOptions?.[0]?.textContent || progress.provider;
          renderResult(progress.text, `${providerLabel} · ${progress.model || ''}`.trim());
        }
      }
    });

    openBtn.addEventListener('click', openModal);
    el('aiModalX').addEventListener('click', closeModal);
    el('aiModalClose').addEventListener('click', closeModal);
    modal.addEventListener('click', event => {
      if (event.target === modal && !running) closeModal();
    });

    el('aiProvider').addEventListener('change', async () => {
      clearModalError();
      updateProviderUI();
      await persistConfig();
      maybeAutoRefreshModels();
    });
    el('aiModelSelect').addEventListener('change', async () => {
      syncCustomInputVisibility();
      if (el('aiModelSelect').value === CUSTOM_MODEL_VALUE) {
        el('aiModel').focus();
      } else {
        el('aiModel').value = el('aiModelSelect').value;
        await persistConfig();
      }
    });
    el('aiModel').addEventListener('change', persistConfig);
    el('aiEndpoint').addEventListener('change', async () => {
      modelCache.delete(el('aiProvider').value);
      await persistConfig();
      maybeAutoRefreshModels();
    });
    el('aiIncludeGps').addEventListener('change', async () => {
      refreshPreview();
      await persistConfig();
    });
    el('aiEnrichGps').addEventListener('change', async () => {
      refreshPreview();
      await persistConfig();
    });

    el('aiKeyBar').addEventListener('click', () => {
      if (running) return;
      const expanded = el('aiKeyRow').dataset.expanded === 'true';
      setKeyAccordionExpanded(!expanded);
      if (!expanded) {
        (!el('aiApiKey').classList.contains('hidden') ? el('aiApiKey') : el('aiClearKey')).focus();
      }
    });
    el('aiKeyBar').addEventListener('keydown', event => {
      if (running) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const expanded = el('aiKeyRow').dataset.expanded === 'true';
        setKeyAccordionExpanded(!expanded);
        if (!expanded) {
          (!el('aiApiKey').classList.contains('hidden') ? el('aiApiKey') : el('aiClearKey')).focus();
        }
      }
    });
    el('aiSaveKey').addEventListener('click', saveApiKey);
    el('aiClearKey').addEventListener('click', clearApiKey);
    el('aiRefreshModels').addEventListener('click', () => refreshModels({ silent: false }));
    el('aiGetKeyLink').addEventListener('click', async () => {
      const url = PROVIDER_LINKS[el('aiProvider').value];
      if (url) await api?.openExternal?.(url);
    });
    el('aiLocalGuideLink').addEventListener('click', async () => {
      const url = PROVIDER_LINKS[el('aiProvider').value];
      if (url) await api?.openExternal?.(url);
    });

    el('aiStartBtn').addEventListener('click', startEvaluation);
    el('aiCancelBtn').addEventListener('click', () => api?.aiCancel?.());
    el('aiCopyPromptBtn').addEventListener('click', () => {
      refreshPreview();
      copyTextWithFeedback(el('aiPromptPreview').textContent, el('aiCopyPromptBtn'), 'AI_COPY_PROMPT_CSV');
    });
    el('aiSaveResultBtn').addEventListener('click', saveCurrentEvaluation);
    el('aiCopyResultBtn').addEventListener('click', () => {
      copyTextWithFeedback(lastResultText, el('aiCopyResultBtn'), 'AI_COPY_RESPONSE');
    });

    viewSavedBtn?.addEventListener('click', openSavedModal);
    savedEl('aiSavedModalX')?.addEventListener('click', closeSavedModal);
    savedEl('aiSavedModalClose')?.addEventListener('click', closeSavedModal);
    savedEl('aiSavedDeleteBtn')?.addEventListener('click', deleteSavedEvaluation);
    savedEl('aiSavedCopyBtn')?.addEventListener('click', () => {
      copyTextWithFeedback(savedEvaluationRecord?.responseText || '', savedEl('aiSavedCopyBtn'), 'AI_COPY_RESPONSE');
    });
    savedModal?.addEventListener('click', event => {
      if (event.target === savedModal) closeSavedModal();
    });
    savedModal?.addEventListener('keydown', event => handleModalKeydown(event, savedDialog, closeSavedModal));

    modal.addEventListener('keydown', event => handleModalKeydown(event, dialog, closeModal));

    function selectionSignature(ctx) {
      const mode = ctx?.mode || 'all';
      const sessions = Array.isArray(ctx?.sessions) ? ctx.sessions : [];
      const keys = sessions
        .map(s => `${s?.id ?? s?.name ?? ''}:${s?.start ?? ''}:${s?.rows?.length ?? s?.samples?.length ?? 0}`)
        .join('|');
      return `${mode}::${sessions.length}::${keys}`;
    }

    function resetCachedEvaluation() {
      evaluationGeneration += 1;
      if (running) api?.aiCancel?.();
      setRunning(false);
      closeSavedModal();
      renderResult('');
      clearModalError();
      currentPayload = null;
      currentContext = { sessions: [], mode: 'all' };
      currentPrompt = '';
      el('aiContextBadge').textContent = '';
      el('aiPromptPreview').textContent = '';
      el('aiProgressLabel').textContent = '';
      el('aiElapsed').textContent = '';
      el('aiStartBtn').disabled = true;
      el('aiCopyPromptBtn').disabled = true;
    }

    window.refreshAiEvaluationTrigger = () => {
      const ctx = window.getAiEvaluationContext ? window.getAiEvaluationContext() : { sessions: [], mode: 'all' };
      const nextKey = selectionSignature(ctx);
      if (lastSelectionKey !== null && nextKey !== lastSelectionKey) {
        resetCachedEvaluation();
        if (!modal.classList.contains('hidden')) refreshPreview();
      }
      lastSelectionKey = nextKey;
      openBtn.disabled = !ctx.sessions || ctx.sessions.length === 0;
      refreshSavedEvaluationLookup(ctx);
    };
    window.refreshAiEvaluationTrigger();
  };
})();
