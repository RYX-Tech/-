(() => {
  'use strict';

  if (typeof window !== 'undefined') {
    if (window.__COURSE_BOOSTER_CONTENT_LOADED__) return;
    window.__COURSE_BOOSTER_CONTENT_LOADED__ = true;
  }

  const DEFAULT_CONFIG = {
    enabled: true,
    speed: 2.0,
    safeMode: true,
    autoMute: true,
    autoPlay: true,
    autoQuiz: true,
    autoNext: true,
    autoSkipFinished: true,
    quizMode: 'trial_first',
    useChromeBuiltInAI: true,
    ollamaEndpoint: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen2.5:7b',
    apiProvider: 'deepseek',
    apiEndpoint: 'https://api.deepseek.com',
    apiKey: '',
    apiModel: 'deepseek-chat',
    backupApiEndpoint: '',
    backupApiKey: '',
    backupApiModel: '',
    aiAutoFailover: true,
    showFloatingHud: true,
    customBank: {}
  };

  const PATROL_INTERVAL_MS = 1500;
  const QUIZ_THROTTLE_MS = 1200;
  const SUBMIT_DELAY_MS = 450;
  const VERIFY_CLOSE_MS = 1000;

  let config = { ...DEFAULT_CONFIG };
  let builtInBank = {};
  let externalQuizVisible = false;
  let lastBroadcastQuizState = null;
  let isApplyingRate = false;
  let lastNextClickAt = 0;
  let workExamBusy = false;
  let lastWorkSignature = '';
  let hudPaused = false;
  let hudCollapsed = false;
  let unmatchedWorkList = [];

  const boundVideos = new WeakSet();
  const endedHandledAt = new WeakMap();
  const recentlyEndedUntil = new WeakMap();

  const quizState = {
    pending: false,
    lastActionAt: 0,
    currentKey: '',
    triedCombos: new Set(),
    bankCheckedKey: '',
    aiCheckedKey: '',
    bankMissStoppedKey: '',
    trialExhaustedKey: ''
  };

  const hudState = {
    statusText: '初始化中...',
    logs: [],
    progressText: ''
  };

  let hudRefs = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getSelectorsApi() {
    return window.COURSE_BOOSTER_SELECTORS || {
      getOrderedSiteConfigs: () => []
    };
  }

  function stripQuestionPrefix(text) {
    return String(text || '')
      .trim()
      .replace(/^(?:\s*(?:[【\[（(]\s*(?:单选|多选|判断|填空|问答)题?\s*[】\]）)]|第?\s*\d+\s*题?[.、:：\s)]+|[(\[（【]\s*\d+\s*[)\]）】][.、:：\s]*))+/i, '')
      .trim();
  }

  function normalizeText(text) {
    return stripQuestionPrefix(text)
      .replace(/[^\p{L}\p{N}]/gu, '')
      .toLowerCase();
  }

  function stripOptionLabel(text) {
    return String(text || '')
      .trim()
      .replace(/^[A-H]\s*[.、:：\s)\]]\s*/i, '')
      .trim();
  }

  function extractAnswerLetters(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return '';
    const cleaned = text.toUpperCase().replace(/[^A-H]/g, '');
    if (cleaned) return [...new Set(cleaned.split(''))].join(',');
    if (/(?:^|\b)(?:正确|对|是|true|yes|√)(?:$|\b)/i.test(text)) return '对';
    if (/(?:^|\b)(?:错误|错|否|false|no|×)(?:$|\b)/i.test(text)) return '错';
    return '';
  }

  function getEffectiveSpeed(cfg = config) {
    const raw = Number(cfg.speed);
    const base = Number.isFinite(raw) ? Math.min(16, Math.max(1, raw)) : 1.0;
    return cfg.safeMode ? Math.min(2.0, base) : base;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryUnique(selectors, root = document) {
    const seen = new Set();
    const out = [];
    for (const sel of selectors) {
      try {
        for (const el of root.querySelectorAll(sel)) {
          if (!seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
        }
      } catch (_) {}
    }
    return out;
  }

  function getOrderedSites() {
    return getSelectorsApi().getOrderedSiteConfigs(location.hostname);
  }

  function collectSelectors(prop) {
    const list = [];
    for (const site of getOrderedSites()) {
      if (Array.isArray(site[prop])) list.push(...site[prop]);
    }
    return list;
  }

  function findActiveQuiz() {
    const containerSelectors = collectSelectors('quizContainers');
    const titleSelectors = collectSelectors('quizTitles');
    const optionSelectors = collectSelectors('quizOptions');

    for (const container of queryUnique(containerSelectors)) {
      if (!isElementVisible(container)) continue;

      const titleEl = queryUnique(titleSelectors, container).find((el) => isElementVisible(el)) ||
        queryUnique(titleSelectors, container)[0];
      const titleText = titleEl ? titleEl.textContent.trim() : '';
      if (!titleText) continue;

      const options = queryUnique(optionSelectors, container).filter((el) => isElementVisible(el));
      if (options.length === 0) continue;

      return { container, titleText, options };
    }
    return null;
  }

  function findSubmitButton(container) {
    const submitSelectors = collectSelectors('quizSubmit');
    const candidates = queryUnique(submitSelectors, container)
      .filter((el) => !/继续|关闭/.test(el.textContent.trim()));
    const match = candidates.find((el) => isElementVisible(el) && !el.disabled);
    if (match) return match;
    const textMatch = [...container.querySelectorAll('a, button, [role="button"], input[type="button"], input[type="submit"]')]
      .find((el) => isElementVisible(el) && !el.disabled && /^(提交|提交答案|确定)$/.test((el.textContent || el.value || '').trim()));
    return textMatch || candidates[0] || null;
  }

  function findCloseButton(container) {
    const closeSelectors = collectSelectors('quizClose');
    const bySel = queryUnique(closeSelectors, container).find((el) => isElementVisible(el) && !el.disabled);
    if (bySel) return bySel;
    const clickable = [...container.querySelectorAll('a, button, [role="button"], span, div')]
      .find((el) => isElementVisible(el) && !el.disabled && /^(继续学习|继续播放|关闭|完成学习|继续)$/.test(el.textContent.trim()));
    return clickable || null;
  }

  function hasVisibleQuizLocal() {
    return Boolean(findActiveQuiz());
  }

  function hasVisibleQuizAnyFrame() {
    return hasVisibleQuizLocal() || externalQuizVisible;
  }

  function syncQuizStateCrossFrame(localVisible) {
    if (localVisible === lastBroadcastQuizState) return;
    lastBroadcastQuizState = localVisible;

    const payload = { source: 'CourseBooster', type: 'CB_QUIZ_STATE', visible: localVisible };
    if (window === window.top) {
      for (const frame of document.querySelectorAll('iframe')) {
        try { frame.contentWindow?.postMessage(payload, '*'); } catch (_) {}
      }
    } else {
      try { window.top.postMessage(payload, '*'); } catch (_) {}
    }
  }

  function getMergedBank() {
    const custom = config.customBank && typeof config.customBank === 'object' ? config.customBank : {};
    return { ...builtInBank, ...custom };
  }

  function matchBankAnswer(question, bank) {
    const queryKey = normalizeText(question);
    if (!queryKey || !bank || typeof bank !== 'object') return null;

    const entries = Object.entries(bank);
    for (const [rawKey, value] of entries) {
      if (normalizeText(rawKey) === queryKey) {
        return value;
      }
    }
    if (queryKey.length >= 6) {
      for (const [rawKey, value] of entries) {
        const normKey = normalizeText(rawKey);
        if (normKey.length >= 6 && (normKey.includes(queryKey) || queryKey.includes(normKey))) {
          return value;
        }
      }
    }
    return null;
  }

  function getOptionLetter(optEl, idx) {
    const numEl = optEl.querySelector?.('.num_option, .num_option_dx');
    const explicit = (numEl?.getAttribute('data') || numEl?.textContent || '').trim().toUpperCase();
    if (/^[A-H]$/.test(explicit)) return explicit;
    const match = optEl.textContent.trim().match(/^([A-H])(?:\s*[.、:：\s)\]]|$)/i);
    return match ? match[1].toUpperCase() : String.fromCharCode(65 + idx);
  }

  function extractOptionBody(optEl) {
    const bodyEl = optEl.querySelector?.('.answer_p, .option-text');
    if (bodyEl && bodyEl.textContent.trim()) {
      return bodyEl.textContent.trim();
    }
    return stripOptionLabel(optEl.textContent) || optEl.textContent.trim();
  }

  function detectQuestionType(titleText, optionEls) {
    const title = String(titleText || '');
    const hasCheckbox = optionEls.some((el) =>
      el.matches('input[type="checkbox"]') || Boolean(el.querySelector?.('input[type="checkbox"], .num_option_dx'))
    );
    if (hasCheckbox || /多选|不定项/.test(title)) return 'multi';

    if (/判断/.test(title)) return 'judge';
    if (optionEls.length === 2) {
      const bodies = optionEls.map((el) => normalizeText(extractOptionBody(el)));
      const isPair = bodies.every((b) => ['对', '错', '正确', '错误', '是', '否', 't', 'f', 'true', 'false'].includes(b));
      if (isPair) return 'judge';
    }
    return 'single';
  }

  function clearCheckedCheckboxes(optionEls) {
    for (const optEl of optionEls) {
      const cb = optEl.matches('input[type="checkbox"]')
        ? optEl
        : optEl.querySelector?.('input[type="checkbox"]');
      if (cb && cb.checked) cb.click();
    }
  }

  function isOptionAlreadySelected(optEl) {
    const input = optEl.matches('input[type="radio"], input[type="checkbox"]')
      ? optEl
      : optEl.querySelector?.('input[type="radio"], input[type="checkbox"]');
    if (input && input.checked) return true;
    return Boolean(
      optEl.matches('.cur, .active, .selected, .check_answer, .check_answer_dx, [aria-checked="true"]') ||
      optEl.querySelector?.('.check_answer, .check_answer_dx, .cur, .active')
    );
  }

  function activateOption(optEl) {
    if (isOptionAlreadySelected(optEl)) return;
    const input = optEl.matches('input[type="radio"], input[type="checkbox"]')
      ? optEl
      : optEl.querySelector?.('input[type="radio"], input[type="checkbox"]');
    optEl.click();
    if (input && !input.checked) {
      input.click();
    }
  }

  function normalizeJudgeToken(raw) {
    const norm = normalizeText(raw);
    if (['对', '正确', '是', 'true', 'yes', 't'].includes(norm) || String(raw).trim() === '√') return 'TRUE';
    if (['错', '错误', '否', 'false', 'no', 'f'].includes(norm) || String(raw).trim() === '×') return 'FALSE';
    return null;
  }

  function selectOptionsByAnswer(optionEls, answer) {
    clearCheckedCheckboxes(optionEls);

    const targets = [];
    if (Array.isArray(answer)) {
      targets.push(...answer.map((x) => String(x || '').trim()).filter(Boolean));
    } else {
      const raw = String(answer || '').trim();
      if (!raw) return false;
      if (/^[A-H]([\s,，、;；]*[A-H])*$/i.test(raw)) {
        const letters = [...new Set(raw.toUpperCase().replace(/[^A-H]/g, '').split(''))];
        let clicked = 0;
        optionEls.forEach((optEl, idx) => {
          const optLetter = getOptionLetter(optEl, idx);
          if (letters.includes(optLetter) || letters.includes(String.fromCharCode(65 + idx))) {
            activateOption(optEl);
            clicked += 1;
          }
        });
        return clicked > 0;
      }
      targets.push(...raw.split(/\s*(?:\|\||###)\s*/).map((s) => s.trim()).filter(Boolean));
    }

    let matchedCount = 0;
    for (const target of targets) {
      const judgeTarget = normalizeJudgeToken(target);
      const targetNorm = normalizeText(target);
      const targetNoLabelNorm = normalizeText(stripOptionLabel(target));
      if (!targetNorm && !targetNoLabelNorm && !judgeTarget) continue;

      for (const optEl of optionEls) {
        const bodyText = extractOptionBody(optEl);
        const fullText = optEl.textContent.trim();
        const fullNorm = normalizeText(fullText);
        const bodyNorm = normalizeText(bodyText);
        const judgeMatch = Boolean(judgeTarget && normalizeJudgeToken(bodyText) === judgeTarget);
        const exactMatch =
          (targetNoLabelNorm && (bodyNorm === targetNoLabelNorm || fullNorm === targetNoLabelNorm)) ||
          (targetNorm && (bodyNorm === targetNorm || fullNorm === targetNorm));
        const fuzzyMatch =
          targetNoLabelNorm.length >= 4 &&
          (bodyNorm.includes(targetNoLabelNorm) || targetNoLabelNorm.includes(bodyNorm));

        if (judgeMatch || exactMatch || fuzzyMatch) {
          activateOption(optEl);
          matchedCount += 1;
          if (targets.length === 1) break;
        }
      }
    }
    return matchedCount > 0;
  }

  async function saveToCustomBank(rawQuestion, answerText) {
    const cleanKey = stripQuestionPrefix(rawQuestion) || normalizeText(rawQuestion);
    const normNew = normalizeText(cleanKey);
    if (!normNew || !answerText) return;

    try {
      const stored = await chrome.storage.local.get({ customBank: {} });
      const prev = stored?.customBank && typeof stored.customBank === 'object' ? stored.customBank : {};
      const nextBank = {};
      for (const [k, v] of Object.entries(prev)) {
        if (normalizeText(k) !== normNew) {
          nextBank[k] = v;
        }
      }
      nextBank[cleanKey] = answerText;
      config.customBank = nextBank;
      await chrome.storage.local.set({ customBank: nextBank });
    } catch (_) {}
  }

  function buildOptionTexts(optionEls) {
    return optionEls.map((el) => extractOptionBody(el));
  }

  async function queryChromeBuiltInAI(question, optionTexts, questionType = 'single') {
    if (!config.useChromeBuiltInAI) return null;

    const prompt = [
      `题目类型：${questionType === 'multi' ? '多选题' : questionType === 'judge' ? '判断题' : '单选题'}。只返回正确选项字母（如 A 或 A,C）：`,
      `题目：${question}`,
      ...optionTexts.map((t, i) => `${String.fromCharCode(65 + i)}. ${t}`)
    ].join('\n');

    const localModel = globalThis.LanguageModel || globalThis.ai?.languageModel;
    if (localModel && typeof localModel.create === 'function') {
      try {
        const session = await localModel.create({
          systemPrompt: '只输出正确选项字母（如 A 或 A,C），不要输出解释。',
          initialPrompts: [{ role: 'system', content: '只输出正确选项字母（如 A 或 A,C），不要输出解释。' }]
        });
        try {
          const raw = await session.prompt(prompt);
          const letters = extractAnswerLetters(raw);
          if (letters) return { answer: letters, provider: '端侧AI' };
        } finally {
          if (typeof session?.destroy === 'function') {
            try { session.destroy(); } catch (_) {}
          }
        }
      } catch (_) {}
    }

    return new Promise((resolve) => {
      const requestId = `cb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMsg);
        resolve(null);
      }, 2000);

      const onMsg = (event) => {
        const d = event?.data;
        if (!d || d.source !== 'CourseBooster' || d.type !== 'CB_MAIN_AI_RESULT' || d.requestId !== requestId) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        const letters = d.ok ? extractAnswerLetters(d.raw) : '';
        resolve(letters ? { answer: letters, provider: '端侧AI' } : null);
      };

      window.addEventListener('message', onMsg);
      try {
        window.postMessage({ source: 'CourseBooster', type: 'CB_MAIN_AI_QUERY', requestId, prompt }, '*');
      } catch (_) {
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve(null);
      }
    });
  }

  async function queryAICascade(question, optionTexts, questionType = 'single') {
    const builtInHit = await queryChromeBuiltInAI(question, optionTexts, questionType);
    if (builtInHit) return builtInHit;

    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'ASK_AI_CASCADE',
        payload: {
          question,
          options: optionTexts,
          questionType,
          config: {
            ollamaEndpoint: config.ollamaEndpoint,
            ollamaModel: config.ollamaModel,
            apiProvider: config.apiProvider,
            apiEndpoint: config.apiEndpoint,
            apiKey: config.apiKey,
            apiModel: config.apiModel,
            backupApiEndpoint: config.backupApiEndpoint,
            backupApiKey: config.backupApiKey,
            backupApiModel: config.backupApiModel,
            aiAutoFailover: config.aiAutoFailover
          }
        }
      });
      if (resp?.ok && resp.answer) {
        return { answer: resp.answer, provider: resp.provider || 'AI' };
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function isQuizCleared(prevContainer, prevKey) {
    if (!prevContainer || !prevContainer.isConnected || !isElementVisible(prevContainer)) {
      return true;
    }
    const active = findActiveQuiz();
    if (!active) return true;
    return normalizeText(active.titleText) !== prevKey;
  }

  async function submitAndAwaitClose(container, qKey) {
    await sleep(SUBMIT_DELAY_MS);
    const submitBtn = findSubmitButton(container);
    if (submitBtn) submitBtn.click();
    await sleep(VERIFY_CLOSE_MS);

    if (!isQuizCleared(container, qKey)) {
      const closeBtn = findCloseButton(container);
      if (closeBtn) {
        closeBtn.click();
        await sleep(450);
      }
    }
    return isQuizCleared(container, qKey);
  }

  function resetQuizTrackingForKey(qKey) {
    quizState.currentKey = qKey;
    quizState.triedCombos = new Set();
    quizState.bankCheckedKey = '';
    quizState.aiCheckedKey = '';
    quizState.bankMissStoppedKey = '';
    quizState.trialExhaustedKey = '';
  }

  function buildTrialCombos(optionCount, isMulti) {
    const combos = [];
    for (let i = 0; i < optionCount; i++) combos.push([i]);
    if (isMulti && optionCount <= 5) {
      for (let i = 0; i < optionCount; i++) {
        for (let j = i + 1; j < optionCount; j++) {
          combos.push([i, j]);
        }
      }
    }
    return combos;
  }

  function pushHudLog(entry) {
    hudState.logs.unshift(entry);
    if (hudState.logs.length > 5) hudState.logs.length = 5;
    renderHud();
  }

  function updateHudStatus(statusText, progressText = hudState.progressText) {
    hudState.statusText = statusText;
    hudState.progressText = progressText;
    renderHud();
  }

  async function copyUnmatchedQuestions() {
    if (unmatchedWorkList.length === 0) return;
    const text = unmatchedWorkList.map((item, idx) =>
      `${idx + 1}. ${item.question}\n${item.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`
    ).join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      updateHudStatus(`已复制 ${unmatchedWorkList.length} 道未答题目到剪贴板`);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.remove();
      updateHudStatus(`已复制 ${unmatchedWorkList.length} 道未答题目`);
    }
  }

  function ensureFloatingHud() {
    if (!config.showFloatingHud || !document.body) return null;
    if (hudRefs && hudRefs.host.isConnected) return hudRefs;

    const existing = document.getElementById('cb-floating-hud-host');
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = 'cb-floating-hud-host';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:"Microsoft YaHei",sans-serif;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .panel{width:268px;background:#fff;border:1.5px solid #1677ff;border-radius:10px;box-shadow:0 8px 24px rgba(22,119,255,.18);overflow:hidden;font-size:12px;color:#1e293b}
        .head{display:flex;align-items:center;justify-content:space-between;background:#1677ff;color:#fff;padding:7px 10px;font-weight:700}
        .head-btn{background:rgba(255,255,255,.2);border:none;color:#fff;border-radius:4px;padding:2px 7px;cursor:pointer;font-size:11px}
        .body{padding:8px 10px;background:#f4f8ff}
        .status{font-weight:600;color:#1e3a8a;margin-bottom:4px;line-height:1.4}
        .prog{font-size:11px;color:#475569;margin-bottom:6px}
        .logs{background:#fff;border:1px solid #dbeafe;border-radius:6px;padding:5px 7px;max-height:86px;overflow-y:auto;font-size:11px;line-height:1.45;margin-bottom:7px}
        .log-item{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .actions{display:flex;gap:5px;flex-wrap:wrap}
        .btn{flex:1;border:1px solid #1677ff;background:#1677ff;color:#fff;border-radius:5px;padding:4px 6px;font-size:11px;cursor:pointer;white-space:nowrap}
        .btn.ghost{background:#fff;color:#1677ff;border-color:#93c5fd}
        .hidden{display:none}
      </style>
      <div class="panel">
        <div class="head">
          <span>CourseBooster 助手</span>
          <button type="button" class="head-btn" id="toggleBtn">—</button>
        </div>
        <div class="body" id="bodyEl">
          <div class="status" id="statusEl">准备就绪</div>
          <div class="prog" id="progEl"></div>
          <div class="logs" id="logsEl">暂无操作日志</div>
          <div class="actions">
            <button type="button" class="btn" id="rerunBtn">重跑答题</button>
            <button type="button" class="btn ghost" id="pauseBtn">暂停</button>
            <button type="button" class="btn ghost hidden" id="copyBtn">复制未答(0)</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(host);

    const refs = {
      host,
      bodyEl: shadow.getElementById('bodyEl'),
      toggleBtn: shadow.getElementById('toggleBtn'),
      statusEl: shadow.getElementById('statusEl'),
      progEl: shadow.getElementById('progEl'),
      logsEl: shadow.getElementById('logsEl'),
      rerunBtn: shadow.getElementById('rerunBtn'),
      pauseBtn: shadow.getElementById('pauseBtn'),
      copyBtn: shadow.getElementById('copyBtn')
    };

    refs.toggleBtn.addEventListener('click', () => {
      hudCollapsed = !hudCollapsed;
      refs.bodyEl.classList.toggle('hidden', hudCollapsed);
      refs.toggleBtn.textContent = hudCollapsed ? '展开' : '—';
    });

    refs.pauseBtn.addEventListener('click', () => {
      hudPaused = !hudPaused;
      refs.pauseBtn.textContent = hudPaused ? '继续' : '暂停';
      updateHudStatus(hudPaused ? '已手动暂停自动操作' : '已恢复运行');
    });

    refs.rerunBtn.addEventListener('click', () => {
      hudPaused = false;
      refs.pauseBtn.textContent = '暂停';
      lastWorkSignature = '';
      processChapterWorkExam().catch(() => {});
    });

    refs.copyBtn.addEventListener('click', () => {
      copyUnmatchedQuestions().catch(() => {});
    });

    hudRefs = refs;
    return refs;
  }

  function renderHud() {
    if (!config.showFloatingHud) {
      if (hudRefs?.host?.isConnected) hudRefs.host.remove();
      return;
    }
    const hasRelevantContent =
      findVideos().length > 0 ||
      Boolean(findActiveQuiz()) ||
      queryUnique(collectSelectors('workQuestionBlocks')).some((b) => isElementVisible(b));
    if (!hasRelevantContent) return;

    const refs = ensureFloatingHud();
    if (!refs) return;
    refs.statusEl.textContent = hudState.statusText;
    refs.progEl.textContent = hudState.progressText;
    refs.logsEl.innerHTML = '';
    if (hudState.logs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'log-item';
      empty.textContent = '等待任务触发...';
      refs.logsEl.appendChild(empty);
    } else {
      for (const line of hudState.logs) {
        const div = document.createElement('div');
        div.className = 'log-item';
        div.textContent = line;
        refs.logsEl.appendChild(div);
      }
    }
    refs.copyBtn.classList.toggle('hidden', unmatchedWorkList.length === 0);
    refs.copyBtn.textContent = `复制未答(${unmatchedWorkList.length})`;
  }

  async function processQuiz() {
    if (!config.enabled || !config.autoQuiz || hudPaused || quizState.pending) return;

    const active = findActiveQuiz();
    if (!active) return;

    const qKey = normalizeText(active.titleText);
    if (!qKey) return;

    if (quizState.currentKey !== qKey) {
      resetQuizTrackingForKey(qKey);
    }

    if (quizState.bankMissStoppedKey === qKey || quizState.trialExhaustedKey === qKey) {
      return;
    }

    const now = Date.now();
    if (now - quizState.lastActionAt < QUIZ_THROTTLE_MS) return;

    quizState.pending = true;
    quizState.lastActionAt = now;

    try {
      const visibleMsg = active.container.innerText || '';
      const preContinueBtn = findCloseButton(active.container);
      if (preContinueBtn && /(?:答对了|恭喜你|回答正确)/.test(visibleMsg)) {
        preContinueBtn.click();
        await sleep(450);
        if (isQuizCleared(active.container, qKey)) {
          resetQuizTrackingForKey('');
          pushHudLog('弹题已答对，点击「继续学习」');
          quizState.lastActionAt = Date.now();
          return;
        }
      }

      // Tier 1: Local built-in + storage cache bank
      if (quizState.bankCheckedKey !== qKey) {
        quizState.bankCheckedKey = qKey;
        const hit = matchBankAnswer(active.titleText, getMergedBank());
        if (hit !== null && selectOptionsByAnswer(active.options, hit)) {
          const cleared = await submitAndAwaitClose(active.container, qKey);
          if (cleared) {
            resetQuizTrackingForKey('');
            pushHudLog(`弹题 [本地题库] 命中 ✓`);
          }
          quizState.lastActionAt = Date.now();
          return;
        }
        if (config.quizMode === 'bank_only') {
          quizState.bankMissStoppedKey = qKey;
          updateHudStatus('仅题库模式未命中，已暂停等待');
          return;
        }
      }

      // Tier 2: Local AI + Cloud API Cascade (only in local_ai mode)
      if (config.quizMode === 'local_ai' && quizState.aiCheckedKey !== qKey) {
        quizState.aiCheckedKey = qKey;
        const optionTexts = buildOptionTexts(active.options);
        const qType = detectQuestionType(active.titleText, active.options);
        const aiRes = await queryAICascade(active.titleText, optionTexts, qType);

        if (aiRes && selectOptionsByAnswer(active.options, aiRes.answer)) {
          const cleared = await submitAndAwaitClose(active.container, qKey);
          if (cleared) {
            await saveToCustomBank(active.titleText, aiRes.answer);
            resetQuizTrackingForKey('');
            pushHudLog(`弹题 [${aiRes.provider}] 命中 (${aiRes.answer}) ✓`);
            quizState.lastActionAt = Date.now();
            return;
          }
        }
        quizState.lastActionAt = Date.now();
        return;
      }

      // Tier 3: Trial-and-error fallback (single options, then 2-option combos if multi-select)
      const qType = detectQuestionType(active.titleText, active.options);
      const combos = buildTrialCombos(active.options.length, qType === 'multi');
      const nextCombo = combos.find((combo) => !quizState.triedCombos.has(combo.join(',')));
      if (!nextCombo) {
        quizState.trialExhaustedKey = qKey;
        updateHudStatus('弹题所有选项试错完毕，等待人工干预');
        return;
      }

      const comboKey = nextCombo.join(',');
      quizState.triedCombos.add(comboKey);

      clearCheckedCheckboxes(active.options);
      const chosenBodies = [];
      for (const idx of nextCombo) {
        const el = active.options[idx];
        chosenBodies.push(extractOptionBody(el) || getOptionLetter(el, idx));
        activateOption(el);
      }
      const cacheValue = nextCombo.length > 1
        ? nextCombo.map((idx) => getOptionLetter(active.options[idx], idx)).join(',')
        : chosenBodies[0];

      const cleared = await submitAndAwaitClose(active.container, qKey);
      if (cleared) {
        await saveToCustomBank(active.titleText, cacheValue);
        resetQuizTrackingForKey('');
        pushHudLog(`弹题试错成功并缓存 (${cacheValue}) ✓`);
      }
      quizState.lastActionAt = Date.now();
    } catch (err) {
      console.warn('[CourseBooster] 答题引擎异常已捕获:', err);
    } finally {
      quizState.pending = false;
    }
  }

  function applyVideoSpeed(video, targetSpeed) {
    if (!video || isApplyingRate) return;
    if (Math.abs(video.playbackRate - targetSpeed) <= 0.01) return;
    isApplyingRate = true;
    try {
      video.playbackRate = targetSpeed;
    } catch (_) {
    } finally {
      isApplyingRate = false;
    }
  }

  function isRowActive(row, activeSelectors) {
    if (!row) return false;
    for (const sel of activeSelectors) {
      try {
        if (row.matches(sel) || row.querySelector(sel) || row.closest(sel)) return true;
      } catch (_) {}
    }
    return false;
  }

  function findNextChapterTab() {
    const containers = queryUnique(collectSelectors('chapterTabContainers'));
    const tabSelectors = collectSelectors('chapterTabs');
    const activeTabSelectors = collectSelectors('activeChapterTab');

    for (const container of containers) {
      if (!isElementVisible(container)) continue;
      const tabs = queryUnique(tabSelectors, container).filter((el) => isElementVisible(el));
      if (tabs.length < 2) continue;
      const activeIdx = tabs.findIndex((tab) => isRowActive(tab, activeTabSelectors));
      if (activeIdx >= 0 && activeIdx + 1 < tabs.length) {
        const nextTab = tabs[activeIdx + 1];
        return nextTab.querySelector('a, span, [onclick]') || nextTab;
      }
    }
    return null;
  }

  function findNextUnfinishedOrangeTask() {
    const badgeSelectors = collectSelectors('unfinishedOrangeBadges');
    const activeSelectors = collectSelectors('activeChapterSelectors');
    if (badgeSelectors.length === 0) return null;

    const badges = queryUnique(badgeSelectors).filter((badge) => {
      if (!isElementVisible(badge)) return false;
      if (badge.classList.contains('jobUnfinishCount') || badge.classList.contains('catalog_points_yi')) {
        const text = badge.textContent.trim();
        if (/^0+$/.test(text)) return false;
      }
      return true;
    });

    if (badges.length === 0) return null;

    const rows = [];
    const seenRows = new Set();
    for (const badge of badges) {
      const row =
        badge.closest('.posCatalog_select, .ncells, .cells, li, .catalog-item, .chapter-item') ||
        badge.parentElement ||
        badge;
      if (!seenRows.has(row)) {
        seenRows.add(row);
        rows.push(row);
      }
    }

    const activeIdx = rows.findIndex((row) => isRowActive(row, activeSelectors));
    let targetRow = null;
    if (activeIdx >= 0) {
      targetRow = rows.slice(activeIdx + 1).find((row) => !isRowActive(row, activeSelectors)) ||
        rows.find((row) => !isRowActive(row, activeSelectors));
    } else {
      targetRow = rows.find((row) => !isRowActive(row, activeSelectors)) || rows[0];
    }

    if (!targetRow) return null;
    return (
      targetRow.querySelector('[onclick], .posCatalog_name, a, button, .chapter-link, [role="button"]') ||
      targetRow
    );
  }

  function findNextLessonButton() {
    const nextSelectors = collectSelectors('nextButtons');
    return queryUnique(nextSelectors).find((el) => isElementVisible(el) && !el.disabled) || null;
  }

  function findNextCatalogSibling() {
    const activeSelectors = collectSelectors('activeChapterSelectors');
    const rows = queryUnique(['.posCatalog_select', '.ncells', '.cells', '.catalog-item'])
      .filter((r) => isElementVisible(r));
    const idx = rows.findIndex((r) => isRowActive(r, activeSelectors));
    if (idx >= 0 && idx + 1 < rows.length) {
      const nextRow = rows[idx + 1];
      return nextRow.querySelector('[onclick], .posCatalog_name, a, button') || nextRow;
    }
    return null;
  }

  function triggerNextInTop() {
    const now = Date.now();
    if (now - lastNextClickAt < 1500) return false;

    const nextTab = findNextChapterTab();
    if (nextTab) {
      lastNextClickAt = now;
      nextTab.click();
      return true;
    }

    if (config.autoSkipFinished) {
      const orangeTask = findNextUnfinishedOrangeTask();
      if (orangeTask) {
        lastNextClickAt = now;
        orangeTask.scrollIntoView?.({ block: 'nearest' });
        orangeTask.click();
        return true;
      }
    }

    const nextBtn = findNextLessonButton();
    if (nextBtn) {
      lastNextClickAt = now;
      nextBtn.scrollIntoView?.({ block: 'nearest' });
      nextBtn.click();
      return true;
    }

    const fallbackOrange = findNextUnfinishedOrangeTask();
    if (fallbackOrange) {
      lastNextClickAt = now;
      fallbackOrange.scrollIntoView?.({ block: 'nearest' });
      fallbackOrange.click();
      return true;
    }

    if (!config.autoSkipFinished) {
      const sibling = findNextCatalogSibling();
      if (sibling) {
        lastNextClickAt = now;
        sibling.scrollIntoView?.({ block: 'nearest' });
        sibling.click();
        return true;
      }
    }
    return false;
  }

  function notifyOrTriggerNext() {
    if (window === window.top) {
      triggerNextInTop();
      return;
    }
    try {
      window.top.postMessage({ source: 'CourseBooster', type: 'CB_VIDEO_ENDED' }, '*');
    } catch (_) {
      triggerNextInTop();
    }
  }

  function checkInitialFinishedSkip() {
    if (window !== window.top || !config.enabled || !config.autoSkipFinished || !config.autoNext) return;
    if (hasVisibleQuizAnyFrame()) return;

    const activeSelectors = collectSelectors('activeChapterSelectors');
    const finishedSelectors = collectSelectors('finishedChapterSelectors');
    const badgeSelectors = collectSelectors('unfinishedOrangeBadges');

    const activeNode = queryUnique(activeSelectors).find((el) => isElementVisible(el));
    if (!activeNode) return;

    const hasOrange = badgeSelectors.some((sel) => {
      try {
        const b = activeNode.querySelector(sel);
        return b && isElementVisible(b) && !((b.classList.contains('jobUnfinishCount') || b.classList.contains('catalog_points_yi')) && /^0+$/.test(b.textContent.trim()));
      } catch (_) {
        return false;
      }
    });
    if (hasOrange) return;

    const markedFinished = finishedSelectors.some((sel) => {
      try {
        return activeNode.matches(sel) || Boolean(activeNode.querySelector(sel));
      } catch (_) {
        return false;
      }
    });
    if (!markedFinished) return;

    const hasPlayingLocalVideo = [...document.querySelectorAll('video')].some((v) => !v.paused && !v.ended);
    if (!hasPlayingLocalVideo) {
      triggerNextInTop();
    }
  }

  function bindVideo(video) {
    if (!video || boundVideos.has(video)) return;
    boundVideos.add(video);

    video.addEventListener('ratechange', () => {
      if (!config.enabled || isApplyingRate) return;
      const target = getEffectiveSpeed(config);
      if (Math.abs(video.playbackRate - target) > 0.01) {
        applyVideoSpeed(video, target);
      }
    });

    video.addEventListener('ended', () => {
      if (!config.enabled || !config.autoNext) return;
      const now = Date.now();
      if (now - (endedHandledAt.get(video) || 0) < 2000) return;
      endedHandledAt.set(video, now);

      const delay = config.safeMode
        ? 2000 + Math.floor(Math.random() * 3001)
        : 1500;

      recentlyEndedUntil.set(video, now + delay + 10000);
      updateHudStatus('视频播完，等待自动跳转下一任务...');

      setTimeout(() => {
        if (!config.enabled || !config.autoNext || hasVisibleQuizAnyFrame()) return;
        notifyOrTriggerNext();
      }, delay);
    });
  }

  function findVideos() {
    const selectors = ['video', ...collectSelectors('videos')];
    return queryUnique(selectors).filter((el) => el.tagName === 'VIDEO');
  }

  function updateWorkBanner(anchorEl, matched, total, mode, aiOfflineDetected = false) {
    let banner = document.getElementById('cb-work-status-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'cb-work-status-banner';
      banner.style.cssText = [
        'margin:8px 0 12px',
        'padding:8px 12px',
        'border-radius:8px',
        'background:#f4f8ff',
        'border:1px solid #1677ff',
        'color:#1e3a8a',
        'font-size:12px',
        'line-height:1.5'
      ].join(';');
      anchorEl?.parentElement?.insertBefore(banner, anchorEl);
    }
    let modeNote;
    if (mode === 'local_ai') {
      modeNote = aiOfflineDetected
        ? '部分题库未命中且 AI 路线均未返回结果，未盲目试错'
        : '已启用题库 + 多路 AI 容灾匹配';
    } else {
      modeNote = '当前为本地题库匹配（章节测验禁止盲目试错提交，可在弹窗导入题库或开启本地/云端 AI 后再作答）';
    }
    banner.textContent = `CourseBooster 章节测验助手：已自动勾选 ${matched}/${total} 题（${modeNote}）；请核对后手动提交。`;
  }

  function buildWorkSignature(blocks) {
    return [
      blocks.length,
      config.quizMode,
      config.apiEndpoint,
      Boolean(config.apiKey),
      config.apiModel,
      Boolean(config.backupApiKey),
      Object.keys(config.customBank || {}).length,
      normalizeText(blocks[0]?.textContent.slice(0, 60))
    ].join('|');
  }

  async function processChapterWorkExam() {
    if (!config.enabled || !config.autoQuiz || hudPaused || workExamBusy) return;
    if (findActiveQuiz()) return;

    const titleSelectors = collectSelectors('workQuestionTitles');
    const optionSelectors = collectSelectors('workQuestionOptions');
    const candidateBlocks = queryUnique(collectSelectors('workQuestionBlocks')).filter((b) => {
      if (!isElementVisible(b)) return false;
      const hasTitle = Boolean(queryUnique(titleSelectors, b).some((el) => el.textContent.trim()));
      const hasOpt = queryUnique(optionSelectors, b).some((el) => isElementVisible(el));
      return hasTitle && hasOpt;
    });
    const blocks = candidateBlocks.filter((b) => !candidateBlocks.some((other) => other !== b && b.contains(other)));
    if (blocks.length === 0) return;

    const sig = buildWorkSignature(blocks);
    if (sig === lastWorkSignature) return;

    workExamBusy = true;
    unmatchedWorkList = [];

    try {
      let matched = 0;
      let aiUnavailable = false;
      const total = blocks.length;

      for (let i = 0; i < blocks.length; i++) {
        if (!config.enabled || !config.autoQuiz || hudPaused) break;
        const block = blocks[i];
        const titleEl = queryUnique(titleSelectors, block).find((el) => isElementVisible(el)) ||
          queryUnique(titleSelectors, block)[0];
        const titleText = titleEl ? titleEl.textContent.trim() : '';
        const options = queryUnique(optionSelectors, block).filter((el) => isElementVisible(el));
        if (!titleText || options.length === 0) continue;

        const qType = detectQuestionType(titleText, options);
        updateHudStatus(`正在处理第 ${i + 1}/${total} 题 (${qType === 'multi' ? '多选' : qType === 'judge' ? '判断' : '单选'})...`, `已匹配 ${matched}/${total} 题`);

        if (total > 1) {
          try { block.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
        }
        const prevOutline = block.style.outline;
        block.style.outline = '2px solid #1677ff';

        const bank = getMergedBank();
        let answer = matchBankAnswer(titleText, bank);
        let sourceLabel = answer !== null ? '本地题库' : '';

        if (answer === null && config.quizMode === 'local_ai') {
          const optionTexts = buildOptionTexts(options);
          const aiRes = await queryAICascade(titleText, optionTexts, qType);
          if (aiRes?.answer) {
            answer = aiRes.answer;
            sourceLabel = aiRes.provider;
            await saveToCustomBank(titleText, answer);
          } else {
            aiUnavailable = true;
          }
        }

        if (answer !== null && selectOptionsByAnswer(options, answer)) {
          matched += 1;
          pushHudLog(`Q${i + 1} [${sourceLabel}] -> ${Array.isArray(answer) ? answer.join(',') : answer} ✓`);
        } else {
          unmatchedWorkList.push({
            question: stripQuestionPrefix(titleText) || titleText,
            options: buildOptionTexts(options)
          });
          pushHudLog(`Q${i + 1} [未命中] ✗`);
        }

        block.style.outline = prevOutline;
        if (total > 1 && i + 1 < total) {
          await sleep(160);
        }
      }

      lastWorkSignature = buildWorkSignature(blocks);
      updateWorkBanner(blocks[0], matched, total, config.quizMode, aiUnavailable);
      updateHudStatus(
        unmatchedWorkList.length > 0
          ? `已勾选 ${matched}/${total} 题，${unmatchedWorkList.length} 题未命中可一键复制`
          : `全部 ${matched}/${total} 题已自动勾选，请核对后提交`,
        `完成 ${matched}/${total} 题`
      );
    } catch (err) {
      console.warn('[CourseBooster] 章节测验处理异常已捕获:', err);
    } finally {
      workExamBusy = false;
    }
  }

  async function patrolTick() {
    if (!config.enabled) return;

    const localQuizVisible = hasVisibleQuizLocal();
    syncQuizStateCrossFrame(localQuizVisible);

    const quizActive = localQuizVisible || externalQuizVisible;
    const targetSpeed = getEffectiveSpeed(config);
    const now = Date.now();
    const videos = findVideos();

    for (const video of videos) {
      bindVideo(video);
      if (!video.paused && !video.ended && video.duration && video.currentTime > 1 && video.currentTime < video.duration - 0.8) {
        endedHandledAt.delete(video);
        recentlyEndedUntil.delete(video);
      }
      if (config.autoMute && !video.muted) {
        video.muted = true;
        video.defaultMuted = true;
      }
      applyVideoSpeed(video, targetSpeed);

      const inEndedCooldown = now < (recentlyEndedUntil.get(video) || 0);
      const hasMedia = Boolean(video.currentSrc || video.srcObject || video.readyState > 0);
      if (config.autoPlay && !quizActive && !inEndedCooldown && hasMedia && video.paused && !video.ended) {
        video.play().catch(() => {});
      }
    }

    if (videos.length > 0 && !quizActive && !workExamBusy) {
      const anyPlaying = videos.some((v) => !v.paused && !v.ended);
      if (anyPlaying) {
        updateHudStatus(
          `视频 ${targetSpeed.toFixed(1)}x 播放中${config.safeMode ? ' (安全封顶)' : ''}`,
          '防切屏已开启 · 弹题自动处理'
        );
      }
    }

    if (config.autoQuiz && localQuizVisible) {
      await processQuiz();
      syncQuizStateCrossFrame(hasVisibleQuizLocal());
    } else if (!localQuizVisible && !quizState.pending && quizState.currentKey) {
      resetQuizTrackingForKey('');
    }

    if (config.autoQuiz && !localQuizVisible) {
      await processChapterWorkExam();
    }

    checkInitialFinishedSkip();
    renderHud();
  }

  function bindWindowMessageListener() {
    window.addEventListener('message', (event) => {
      const data = event?.data;
      if (!data || data.source !== 'CourseBooster') return;

      if (data.type === 'CB_QUIZ_STATE') {
        externalQuizVisible = Boolean(data.visible);
      } else if (data.type === 'CB_VIDEO_ENDED' && window === window.top) {
        if (config.enabled && config.autoNext && !hasVisibleQuizAnyFrame()) {
          triggerNextInTop();
        }
      }
    });
  }

  async function loadBuiltInBank() {
    try {
      const res = await fetch(chrome.runtime.getURL('local_question_bank.json'));
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json)) {
          const map = {};
          for (const item of json) {
            if (item?.question && item?.answer !== undefined) map[item.question] = item.answer;
          }
          builtInBank = map;
          return;
        }
        if (json && typeof json === 'object') {
          builtInBank = json;
          return;
        }
      }
    } catch (_) {}

    try {
      const resp = await chrome.runtime.sendMessage({ type: 'QUERY_FREE_BANK' });
      if (resp?.ok && resp.bank) builtInBank = resp.bank;
    } catch (_) {}
  }

  async function init() {
    bindWindowMessageListener();
    try {
      const [stored] = await Promise.all([
        chrome.storage.local.get(DEFAULT_CONFIG),
        loadBuiltInBank()
      ]);
      config = { ...DEFAULT_CONFIG, ...stored };
    } catch (_) {
      config = { ...DEFAULT_CONFIG };
    }

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      for (const [key, change] of Object.entries(changes)) {
        config[key] = change.newValue;
      }
      if (config.enabled) {
        const target = getEffectiveSpeed(config);
        for (const video of findVideos()) {
          if (config.autoMute && !video.muted) video.muted = true;
          applyVideoSpeed(video, target);
        }
      }
      renderHud();
    });

    await patrolTick();
    setInterval(() => {
      patrolTick().catch(() => {});
    }, PATROL_INTERVAL_MS);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      DEFAULT_CONFIG,
      stripQuestionPrefix,
      normalizeText,
      stripOptionLabel,
      extractAnswerLetters,
      getEffectiveSpeed,
      matchBankAnswer,
      detectQuestionType,
      normalizeJudgeToken,
      buildTrialCombos
    };
  } else {
    init();
  }
})();
