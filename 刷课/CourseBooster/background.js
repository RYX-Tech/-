(() => {
  'use strict';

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

  function normalizeQuestionKey(text) {
    return String(text || '')
      .trim()
      .replace(/^(?:\s*(?:[【\[（(]\s*(?:单选|多选|判断|填空|问答)题?\s*[】\]）)]|第?\s*\d+\s*题?[.、:：\s)]+|[(\[（【]\s*\d+\s*[)\]）】][.、:：\s]*))+/i, '')
      .replace(/[^\p{L}\p{N}]/gu, '')
      .toLowerCase();
  }

  function sanitizeEndpoint(raw, fallback = DEFAULT_CONFIG.ollamaEndpoint) {
    const trimmed = String(raw || fallback).trim().replace(/\/+$/, '');
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('接口地址仅支持 http/https 协议');
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }

  function resolveChatCompletionsUrl(rawEndpoint) {
    const base = sanitizeEndpoint(rawEndpoint, 'https://api.deepseek.com');
    if (/\/chat\/completions$/i.test(base)) return base;
    if (/\/v\d+(?:alpha|beta)?$/i.test(base)) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }

  function extractAnswerLetters(rawText, allowJudgeWords = true) {
    const text = String(rawText || '').trim();
    if (!text) return '';
    // Handle judge answers if model answers "正确"/"对"/"错误"/"错" without letters.
    const lettersOnly = text.toUpperCase().replace(/[^A-H]/g, '');
    if (lettersOnly) {
      return [...new Set(lettersOnly.split(''))].join(',');
    }
    if (allowJudgeWords) {
      if (/(?:^|\b)(?:正确|对|是|true|yes|√)(?:$|\b)/i.test(text)) return '对';
      if (/(?:^|\b)(?:错误|错|否|false|no|×)(?:$|\b)/i.test(text)) return '错';
    }
    return '';
  }

  function buildQuizPrompt(question, options, questionType = 'single') {
    const typeHint = questionType === 'multi'
      ? '本题为多选题，请返回所有正确选项字母并用英文逗号分隔（如 A,C）。'
      : questionType === 'judge'
        ? '本题为判断题，请只返回正确选项的字母（如 A 或 B）。'
        : '本题为单选题，请只返回 1 个正确选项字母（如 A）。';
    const optionLines = (Array.isArray(options) ? options : [])
      .map((opt, idx) => `${String.fromCharCode(65 + idx)}. ${String(opt || '').trim()}`)
      .join('\n');
    return [
      `你是网课答题助手。${typeHint} 不要输出任何分析、标点或多余文字。`,
      `题目：${String(question || '').trim()}`,
      optionLines ? `选项：\n${optionLines}` : '',
      '答案字母：'
    ].filter(Boolean).join('\n');
  }

  function matchBankAnswer(question, bank) {
    const queryKey = normalizeQuestionKey(question);
    if (!queryKey || !bank || typeof bank !== 'object') return null;

    const entries = Object.entries(bank);
    for (const [rawKey, val] of entries) {
      if (normalizeQuestionKey(rawKey) === queryKey) {
        return { answer: val, matchedBy: 'exact', key: rawKey };
      }
    }
    if (queryKey.length >= 6) {
      for (const [rawKey, val] of entries) {
        const normKey = normalizeQuestionKey(rawKey);
        if (normKey.length >= 6 && (normKey.includes(queryKey) || queryKey.includes(normKey))) {
          return { answer: val, matchedBy: 'fuzzy', key: rawKey };
        }
      }
    }
    return null;
  }

  let builtInBankCache = null;

  async function loadBuiltInBank() {
    if (builtInBankCache) return builtInBankCache;
    try {
      const url = chrome.runtime.getURL('local_question_bank.json');
      const res = await fetch(url);
      if (!res.ok) return {};
      const data = await res.json();
      if (Array.isArray(data)) {
        const map = {};
        for (const item of data) {
          if (item?.question && item?.answer !== undefined) {
            map[item.question] = item.answer;
          }
        }
        builtInBankCache = map;
      } else if (data && typeof data === 'object') {
        builtInBankCache = data;
      } else {
        builtInBankCache = {};
      }
      return builtInBankCache;
    } catch (_) {
      return {};
    }
  }

  async function handleAskLocalOllama(payload = {}) {
    try {
      const baseUrl = sanitizeEndpoint(payload.endpoint);
      const model = String(payload.model || DEFAULT_CONFIG.ollamaModel).trim() || DEFAULT_CONFIG.ollamaModel;
      const prompt = buildQuizPrompt(payload.question, payload.options, payload.questionType);
      const timeoutMs = Number(payload.timeoutMs) || 12000;

      const res = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt,
          stream: false,
          options: { temperature: 0.1 }
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (!res.ok) {
        return { ok: false, offline: res.status >= 500, error: `Ollama HTTP ${res.status}` };
      }

      const data = await res.json();
      const letters = extractAnswerLetters(data?.response);
      if (!letters) {
        return { ok: false, error: 'Ollama 未返回有效选项字母', raw: String(data?.response || '') };
      }
      return { ok: true, answer: letters, provider: `Ollama(${model})`, raw: String(data?.response || '') };
    } catch (err) {
      return { ok: false, offline: true, error: err?.message || String(err) };
    }
  }

  async function handleTestOllamaConnection(payload = {}) {
    try {
      const baseUrl = sanitizeEndpoint(payload.endpoint);
      const targetModel = String(payload.model || DEFAULT_CONFIG.ollamaModel).trim();
      const res = await fetch(`${baseUrl}/api/tags`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) {
        return { ok: false, offline: true, error: `HTTP ${res.status}` };
      }
      const data = await res.json();
      const models = Array.isArray(data?.models) ? data.models.map((m) => m.name).filter(Boolean) : [];
      const hasModel = targetModel
        ? models.some((m) => m === targetModel || m.startsWith(`${targetModel}:`))
        : true;
      return { ok: true, models, hasModel };
    } catch (err) {
      return { ok: false, offline: true, error: err?.message || String(err) };
    }
  }

  async function handleAskOpenAICompat(payload = {}) {
    try {
      const apiKey = String(payload.apiKey || '').trim();
      if (!apiKey) {
        return { ok: false, skipped: true, error: '未配置 API Key' };
      }
      const url = resolveChatCompletionsUrl(payload.endpoint);
      const model = String(payload.model || 'deepseek-chat').trim() || 'deepseek-chat';
      const prompt = buildQuizPrompt(payload.question, payload.options, payload.questionType);
      const timeoutMs = Number(payload.timeoutMs) || 15000;

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: '只输出正确选项字母（单选如 A，多选如 A,C），不要任何多余解释。' },
            { role: 'user', content: prompt }
          ],
          temperature: 0.1,
          max_tokens: 32,
          stream: false
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        return { ok: false, error: `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ''}` };
      }

      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || '';
      const answer = extractAnswerLetters(raw);
      if (!answer) {
        return { ok: false, error: '接口未返回有效选项字母', raw: String(raw) };
      }
      return { ok: true, answer, provider: `${payload.label || '云端AI'}(${model})`, raw: String(raw) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function handleTestOpenAIConnection(payload = {}) {
    const res = await handleAskOpenAICompat({
      endpoint: payload.endpoint,
      apiKey: payload.apiKey,
      model: payload.model,
      label: payload.label || '云端AI',
      question: '测试连通性：1+1 等于多少？',
      options: ['1', '2'],
      questionType: 'single',
      timeoutMs: 10000
    });
    if (res.ok) {
      return { ok: true, provider: res.provider, sampleAnswer: res.answer };
    }
    return { ok: false, error: res.error || '连接测试失败' };
  }

  async function handleAskAICascade(payload = {}) {
    const routes = [];
    const cfg = payload.config || {};

    if (String(cfg.ollamaEndpoint || '').trim()) {
      routes.push({
        name: `Ollama(${cfg.ollamaModel || DEFAULT_CONFIG.ollamaModel})`,
        run: () => handleAskLocalOllama({
          endpoint: cfg.ollamaEndpoint,
          model: cfg.ollamaModel,
          question: payload.question,
          options: payload.options,
          questionType: payload.questionType,
          timeoutMs: 4500
        })
      });
    }

    if (String(cfg.apiKey || '').trim() && String(cfg.apiEndpoint || '').trim()) {
      routes.push({
        name: `主接口(${cfg.apiModel || 'deepseek-chat'})`,
        run: () => handleAskOpenAICompat({
          endpoint: cfg.apiEndpoint,
          apiKey: cfg.apiKey,
          model: cfg.apiModel,
          label: cfg.apiProvider || '主AI',
          question: payload.question,
          options: payload.options,
          questionType: payload.questionType
        })
      });
    }

    if (cfg.aiAutoFailover !== false && String(cfg.backupApiKey || '').trim() && String(cfg.backupApiEndpoint || '').trim()) {
      routes.push({
        name: `备用接口(${cfg.backupApiModel || 'backup'})`,
        run: () => handleAskOpenAICompat({
          endpoint: cfg.backupApiEndpoint,
          apiKey: cfg.backupApiKey,
          model: cfg.backupApiModel,
          label: '备用AI',
          question: payload.question,
          options: payload.options,
          questionType: payload.questionType
        })
      });
    }

    const triedProviders = [];
    const errors = [];

    for (const route of routes) {
      triedProviders.push(route.name);
      const res = await route.run();
      if (res?.ok && res.answer) {
        return { ...res, triedProviders };
      }
      if (res?.error) {
        errors.push(`${route.name}: ${res.error}`);
      }
      if (cfg.aiAutoFailover === false) break;
    }

    return {
      ok: false,
      triedProviders,
      errors,
      error: errors.join(' | ') || '未配置可用本地或云端 AI 路线'
    };
  }

  async function handleQueryFreeBank(payload = {}) {
    try {
      const [builtIn, stored] = await Promise.all([
        loadBuiltInBank(),
        chrome.storage.local.get({ customBank: {} })
      ]);
      const customBank = stored?.customBank && typeof stored.customBank === 'object' ? stored.customBank : {};
      const merged = { ...builtIn, ...customBank };

      if (payload.question) {
        const match = matchBankAnswer(payload.question, merged);
        return {
          ok: true,
          hit: Boolean(match),
          answer: match?.answer ?? null,
          matchedBy: match?.matchedBy ?? null,
          builtInCount: Object.keys(builtIn).length,
          customCount: Object.keys(customBank).length
        };
      }

      return {
        ok: true,
        bank: merged,
        builtInCount: Object.keys(builtIn).length,
        customCount: Object.keys(customBank).length
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    chrome.runtime.onInstalled.addListener(async () => {
      try {
        const existing = await chrome.storage.local.get(null);
        const missing = {};
        for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
          if (existing[key] === undefined) missing[key] = value;
        }
        if (Object.keys(missing).length > 0) {
          await chrome.storage.local.set(missing);
        }
      } catch (_) {}
    });

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.type !== 'string') return false;

      const dispatch = async () => {
        switch (message.type) {
          case 'ASK_LOCAL_OLLAMA':
            return handleAskLocalOllama(message.payload);
          case 'TEST_OLLAMA_CONNECTION':
            return handleTestOllamaConnection(message.payload);
          case 'ASK_OPENAI_COMPAT':
            return handleAskOpenAICompat(message.payload);
          case 'TEST_OPENAI_CONNECTION':
            return handleTestOpenAIConnection(message.payload);
          case 'ASK_AI_CASCADE':
            return handleAskAICascade(message.payload);
          case 'QUERY_FREE_BANK':
            return handleQueryFreeBank(message.payload);
          default:
            return { ok: false, error: `未知消息类型: ${message.type}` };
        }
      };

      dispatch()
        .then((result) => {
          try { sendResponse(result); } catch (_) {}
        })
        .catch((err) => {
          try {
            sendResponse({ ok: false, error: err?.message || String(err) });
          } catch (_) {}
        });

      return true;
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      DEFAULT_CONFIG,
      normalizeQuestionKey,
      sanitizeEndpoint,
      resolveChatCompletionsUrl,
      extractAnswerLetters,
      buildQuizPrompt,
      buildOllamaPrompt: buildQuizPrompt,
      matchBankAnswer,
      handleAskLocalOllama,
      handleTestOllamaConnection,
      handleAskOpenAICompat,
      handleTestOpenAIConnection,
      handleAskAICascade
    };
  }
})();
