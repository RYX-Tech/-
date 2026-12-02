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

  const PROVIDER_PRESETS = {
    deepseek: { endpoint: 'https://api.deepseek.com', model: 'deepseek-chat' },
    siliconflow: { endpoint: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
    zhipu: { endpoint: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    dashscope: { endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' }
  };

  const CHECKBOX_KEYS = [
    'enabled',
    'safeMode',
    'autoMute',
    'autoPlay',
    'autoQuiz',
    'autoNext',
    'autoSkipFinished',
    'useChromeBuiltInAI',
    'aiAutoFailover',
    'showFloatingHud'
  ];

  const TEXT_KEYS = [
    'ollamaEndpoint',
    'ollamaModel',
    'apiEndpoint',
    'apiKey',
    'apiModel',
    'backupApiEndpoint',
    'backupApiKey',
    'backupApiModel'
  ];

  let state = { ...DEFAULT_CONFIG };
  let builtInCount = 0;

  const $ = (id) => document.getElementById(id);

  function getEffectiveSpeed(cfg = state) {
    const raw = Math.min(16, Math.max(1, Number(cfg.speed) || 1));
    return cfg.safeMode ? Math.min(2.0, raw) : raw;
  }

  function setStatus(elId, text, tone = '') {
    const el = $(elId);
    if (!el) return;
    el.textContent = text;
    el.className = tone ? `status-line ${tone}` : 'status-line';
  }

  function renderSpeedUI() {
    const eff = getEffectiveSpeed();
    const raw = Math.min(16, Math.max(1, Number(state.speed) || 1));
    $('speedRange').value = String(state.safeMode ? eff : raw);
    $('speedBadge').textContent = state.safeMode && raw > 2
      ? `${eff.toFixed(1)}x (封顶)`
      : `${eff.toFixed(1)}x`;
    $('speedHint').textContent = state.safeMode
      ? '安全档已开启：倍速强制封顶 2.0x，播完延迟 2~5s'
      : '自由倍速模式：支持 1.0x - 16.0x，请注意平台风控';

    for (const btn of document.querySelectorAll('.preset-btn')) {
      const val = Number(btn.dataset.speed);
      const locked = state.safeMode && val > 2;
      btn.disabled = locked;
      btn.title = locked ? '安全模式下倍速封顶 2.0x' : '';
      btn.classList.toggle('active', Math.abs(eff - val) < 0.01);
    }
  }

  function renderBankCount() {
    const customCount = state.customBank && typeof state.customBank === 'object'
      ? Object.keys(state.customBank).length
      : 0;
    $('bankCountLabel').textContent = `缓存 ${customCount} / 内置 ${builtInCount}`;
  }

  function renderAll() {
    for (const key of CHECKBOX_KEYS) {
      const el = $(key);
      if (el) el.checked = Boolean(state[key]);
    }
    $('enabledText').textContent = state.enabled ? '已开启' : '已暂停';
    $('quizMode').value = state.quizMode || 'trial_first';
    $('apiProvider').value = state.apiProvider || 'deepseek';
    for (const key of TEXT_KEYS) {
      const el = $(key);
      if (el) el.value = state[key] ?? DEFAULT_CONFIG[key] ?? '';
    }
    renderSpeedUI();
    renderBankCount();
  }

  async function savePatch(patch) {
    state = { ...state, ...patch };
    await chrome.storage.local.set(patch);
  }

  async function ensureEndpointOriginPermission(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (typeof chrome !== 'undefined' && chrome.permissions?.request) {
        await chrome.permissions.request({ origins: [`${parsed.origin}/*`] }).catch(() => false);
      }
    } catch (_) {}
  }

  function parseImportedBank(rawJson) {
    const parsed = JSON.parse(rawJson);
    const entries = {};
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item.question === 'string' && item.answer !== undefined) {
          const q = item.question.trim();
          if (q) entries[q] = String(item.answer).trim();
        }
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        const q = String(k || '').trim();
        if (q && v !== undefined && v !== null) {
          entries[q] = Array.isArray(v) ? v.join(',') : String(v).trim();
        }
      }
    } else {
      throw new Error('JSON 必须是对象或问答数组');
    }
    return entries;
  }

  async function testOllamaConnection() {
    const endpoint = $('ollamaEndpoint').value.trim() || DEFAULT_CONFIG.ollamaEndpoint;
    const model = $('ollamaModel').value.trim() || DEFAULT_CONFIG.ollamaModel;
    await savePatch({ ollamaEndpoint: endpoint, ollamaModel: model });
    setStatus('ollamaStatus', '正在测试本地 Ollama 连接...');

    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_OLLAMA_CONNECTION',
        payload: { endpoint, model }
      });
      if (resp?.ok) {
        const count = Array.isArray(resp.models) ? resp.models.length : 0;
        const modelTip = resp.hasModel ? `模型 ${model} 可用` : `已连接，但未找到 ${model}`;
        setStatus('ollamaStatus', `连接成功 (${count} 个模型) · ${modelTip}`, 'ok');
      } else {
        setStatus('ollamaStatus', `离线或连接失败：${resp?.error || '无法连接'}`, 'err');
      }
    } catch (err) {
      setStatus('ollamaStatus', `测试异常：${err?.message || String(err)}`, 'err');
    }
  }

  async function testApiConnection() {
    const endpoint = $('apiEndpoint').value.trim() || DEFAULT_CONFIG.apiEndpoint;
    const apiKey = $('apiKey').value.trim();
    const model = $('apiModel').value.trim() || DEFAULT_CONFIG.apiModel;
    if (!apiKey) {
      setStatus('apiStatus', '请先填入 API Key 再测试连接', 'err');
      return;
    }

    await ensureEndpointOriginPermission(endpoint);
    if ($('backupApiEndpoint').value.trim()) {
      await ensureEndpointOriginPermission($('backupApiEndpoint').value.trim());
    }

    const patch = {
      apiEndpoint: endpoint,
      apiKey,
      apiModel: model
    };
    if (state.quizMode !== 'local_ai') {
      patch.quizMode = 'local_ai';
      $('quizMode').value = 'local_ai';
    }
    await savePatch(patch);
    setStatus('apiStatus', `正在测试 ${model} 连通性...`);

    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_OPENAI_CONNECTION',
        payload: { endpoint, apiKey, model, label: state.apiProvider }
      });
      if (resp?.ok) {
        setStatus('apiStatus', `连接成功 (${resp.provider}) · 已启用多路 AI 容灾`, 'ok');
      } else {
        setStatus('apiStatus', `连接失败：${resp?.error || '请检查 Key/地址'}`, 'err');
      }
    } catch (err) {
      setStatus('apiStatus', `测试异常：${err?.message || String(err)}`, 'err');
    }
  }

  function bindEvents() {
    for (const key of CHECKBOX_KEYS) {
      $(key).addEventListener('change', async (e) => {
        const checked = e.target.checked;
        const patch = { [key]: checked };
        if (key === 'safeMode' && checked && Number(state.speed) > 2) {
          patch.speed = 2.0;
        }
        await savePatch(patch);
        renderAll();
      });
    }

    $('speedRange').addEventListener('input', async (e) => {
      const raw = Number(e.target.value) || 1;
      const nextSpeed = state.safeMode ? Math.min(2.0, raw) : raw;
      await savePatch({ speed: nextSpeed });
      renderSpeedUI();
    });

    $('speedPresets').addEventListener('click', async (e) => {
      const btn = e.target.closest('.preset-btn');
      if (!btn || btn.disabled) return;
      const val = Number(btn.dataset.speed) || 1;
      const nextSpeed = state.safeMode ? Math.min(2.0, val) : val;
      await savePatch({ speed: nextSpeed });
      renderSpeedUI();
    });

    $('quizMode').addEventListener('change', async (e) => {
      await savePatch({ quizMode: e.target.value });
    });

    $('apiProvider').addEventListener('change', async (e) => {
      const provider = e.target.value;
      const preset = PROVIDER_PRESETS[provider];
      const patch = { apiProvider: provider };
      if (preset) {
        patch.apiEndpoint = preset.endpoint;
        patch.apiModel = preset.model;
      }
      await savePatch(patch);
      renderAll();
    });

    for (const key of TEXT_KEYS) {
      $(key).addEventListener('change', async (e) => {
        const val = e.target.value.trim();
        const nextVal = (!val && (key === 'ollamaEndpoint' || key === 'ollamaModel'))
          ? DEFAULT_CONFIG[key]
          : val;
        e.target.value = nextVal;
        const patch = { [key]: nextVal };
        if (key === 'apiKey' && nextVal && state.quizMode !== 'local_ai') {
          patch.quizMode = 'local_ai';
          $('quizMode').value = 'local_ai';
          setStatus('apiStatus', '已保存 Key 并自动切换为「多路 AI 容灾」模式', 'ok');
        }
        await savePatch(patch);
      });
    }

    $('testApiBtn').addEventListener('click', testApiConnection);
    $('testOllamaBtn').addEventListener('click', testOllamaConnection);

    $('importBankBtn').addEventListener('click', () => {
      $('importFileInput').click();
    });

    $('importFileInput').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const imported = parseImportedBank(text);
        const merged = { ...(state.customBank || {}), ...imported };
        await savePatch({ customBank: merged });
        renderBankCount();
        setStatus('bankStatus', `成功导入 ${Object.keys(imported).length} 条题目`, 'ok');
      } catch (err) {
        setStatus('bankStatus', `导入失败：${err?.message || String(err)}`, 'err');
      }
    });

    $('exportBankBtn').addEventListener('click', () => {
      const data = JSON.stringify(state.customBank || {}, null, 2);
      const blob = new Blob([data], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'coursebooster-question-bank.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus('bankStatus', `已导出 ${Object.keys(state.customBank || {}).length} 条缓存题库`, 'ok');
    });

    $('clearBankBtn').addEventListener('click', async () => {
      await savePatch({ customBank: {} });
      renderBankCount();
      setStatus('bankStatus', '已清空本地缓存题库', 'ok');
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      for (const [k, ch] of Object.entries(changes)) {
        state[k] = ch.newValue;
      }
      renderAll();
    });
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get(DEFAULT_CONFIG);
      state = { ...DEFAULT_CONFIG, ...stored };
    } catch (_) {
      state = { ...DEFAULT_CONFIG };
    }

    try {
      const resp = await chrome.runtime.sendMessage({ type: 'QUERY_FREE_BANK' });
      if (resp?.ok) builtInCount = Number(resp.builtInCount) || 0;
    } catch (_) {}

    renderAll();
    bindEvents();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseImportedBank, getEffectiveSpeed, PROVIDER_PRESETS };
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
})();
