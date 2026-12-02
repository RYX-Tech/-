(() => {
  'use strict';

  if (window.__COURSE_BOOSTER_INJECTED__) return;
  window.__COURSE_BOOSTER_INJECTED__ = true;

  const BLOCKED_EVENTS = new Set([
    'visibilitychange',
    'webkitvisibilitychange',
    'blur',
    'mouseout',
    'mouseleave'
  ]);

  const defineConstant = (target, prop, value) => {
    try {
      Object.defineProperty(target, prop, {
        configurable: true,
        enumerable: true,
        get: () => value
      });
    } catch (_) {
      // Ignore non-configurable properties on restricted targets.
    }
  };

  for (const host of [Document.prototype, document]) {
    defineConstant(host, 'hidden', false);
    defineConstant(host, 'webkitHidden', false);
    defineConstant(host, 'visibilityState', 'visible');
    defineConstant(host, 'webkitVisibilityState', 'visible');
    try {
      Object.defineProperty(host, 'hasFocus', {
        configurable: true,
        writable: true,
        value: () => true
      });
    } catch (_) {
      // Fallback assignment if defineProperty fails on prototype.
      if (host === document) {
        try {
          document.hasFocus = () => true;
        } catch (_) {}
      }
    }
  }

  const origAddEventListener = EventTarget.prototype.addEventListener;
  const stopBlockedEvent = (event) => {
    if (event && typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
  };

  for (const eventName of BLOCKED_EVENTS) {
    try {
      origAddEventListener.call(window, eventName, stopBlockedEvent, true);
      origAddEventListener.call(document, eventName, stopBlockedEvent, true);
    } catch (_) {}
  }

  try {
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (typeof type === 'string' && BLOCKED_EVENTS.has(type.toLowerCase())) {
        return;
      }
      return origAddEventListener.call(this, type, listener, options);
    };
  } catch (_) {}

  // Optional MAIN-world bridge for Chrome Built-in AI if exposed only in page realm.
  origAddEventListener.call(window, 'message', async (event) => {
    const data = event?.data;
    if (!data || data.source !== 'CourseBooster' || data.type !== 'CB_MAIN_AI_QUERY') return;

    const reply = (payload) => {
      try {
        window.postMessage({
          source: 'CourseBooster',
          type: 'CB_MAIN_AI_RESULT',
          requestId: data.requestId,
          ...payload
        }, '*');
      } catch (_) {}
    };

    try {
      const lm = window.LanguageModel || window.ai?.languageModel;
      if (!lm || typeof lm.create !== 'function') {
        reply({ ok: false, unavailable: true });
        return;
      }
      const session = await lm.create({
        systemPrompt: '你是网课答题助手，只输出正确选项字母（如 A 或 A,C），不要多余文字。',
        initialPrompts: [
          { role: 'system', content: '你是网课答题助手，只输出正确选项字母（如 A 或 A,C），不要多余文字。' }
        ]
      });
      try {
        const raw = await session.prompt(String(data.prompt || ''));
        reply({ ok: true, raw: String(raw || '') });
      } finally {
        if (typeof session?.destroy === 'function') {
          try { session.destroy(); } catch (_) {}
        }
      }
    } catch (err) {
      reply({ ok: false, error: err?.message || String(err) });
    }
  });
})();
