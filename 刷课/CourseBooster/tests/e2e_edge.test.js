'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE_EXE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CDP_PORT = 9444;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 20000, intervalMs = 250, label = 'condition') {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时 (${label}, ${timeoutMs}ms)${lastErr ? `: ${lastErr.message}` : ''}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(e.message || 'CDP WS error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, contextId = undefined) {
    const params = {
      expression,
      awaitPromise: true,
      returnByValue: true
    };
    if (contextId !== undefined) params.contextId = contextId;
    const res = await this.send('Runtime.evaluate', params);
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || JSON.stringify(res.exceptionDetails);
      throw new Error(`页面执行异常: ${detail}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function getTargets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return res.json();
}

function startStaticServer() {
  const testDir = path.join(ROOT, 'tests');
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const rel = urlPath === '/' ? 'mock_course.html' : urlPath.replace(/^\/+/, '');
    const filePath = path.resolve(testDir, rel);
    if (!filePath.startsWith(testDir) || !fs.existsSync(filePath)) {
      res.writeHead(404).end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    const mime = ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  assert.ok(fs.existsSync(EDGE_EXE), `未找到 Edge: ${EDGE_EXE}`);

  const server = await startStaticServer();
  const port = server.address().port;
  const closedPort = port + 19; // unused port to simulate offline Ollama
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-e2e-'));

  const edgeArgs = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-proxy-server',
    '--window-size=1100,800',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${tmpProfile}`,
    `--load-extension=${ROOT}`,
    '--host-resolver-rules=MAP mock.chaoxing.com 127.0.0.1, MAP video.chaoxing.com 127.0.0.1, MAP mock.zhihuishu.com 127.0.0.1, MAP video.zhihuishu.com 127.0.0.1',
    'about:blank'
  ];

  const edgeProc = spawn(EDGE_EXE, edgeArgs, { stdio: 'ignore' });

  try {
    // 1. 等待 CourseBooster 扩展 Service Worker 加载（排除 Edge 自带扩展的 background.js）
    const { swTarget, swCdp } = await waitFor(async () => {
      const targets = await getTargets();
      const candidates = targets.filter((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'));
      for (const candidate of candidates) {
        const client = new CdpClient(candidate.webSocketDebuggerUrl);
        try {
          await client.connect();
          await client.send('Runtime.enable');
          const name = await client.eval(`chrome.runtime?.getManifest?.().name || ''`);
          if (String(name).includes('CourseBooster')) {
            return { swTarget: candidate, swCdp: client };
          }
        } catch {}
        client.close();
      }
      return null;
    }, 15000, 300, 'CourseBooster Service Worker');

    const extId = new URL(swTarget.url).hostname;
    console.log(`[PASS] 扩展已加载, ID=${extId}`);

    // 初始化测试配置：开启安全档并故意设 speed=8.0 验证 2x 封顶
    await swCdp.eval(`chrome.storage.local.set({
      enabled: true,
      safeMode: true,
      speed: 8.0,
      autoMute: true,
      autoPlay: true,
      autoQuiz: true,
      autoNext: true,
      autoSkipFinished: true,
      quizMode: 'trial_first',
      useChromeBuiltInAI: true,
      ollamaEndpoint: 'http://127.0.0.1:${closedPort}',
      ollamaModel: 'qwen2.5:7b',
      customBank: {}
    })`);

    // 2. 验证 popup.html 界面渲染、CSP 零报错、2x 封顶展示、Ollama 离线测试与题库计数
    const popupUrl = `chrome-extension://${extId}/popup.html`;
    const popupTargetRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(popupUrl)}`, { method: 'PUT' });
    const popupTarget = await popupTargetRes.json();
    const popupCdp = new CdpClient(popupTarget.webSocketDebuggerUrl);
    await popupCdp.connect();
    await popupCdp.send('Runtime.enable');

    const popupCheck = await waitFor(async () => {
      const info = await popupCdp.eval(`(() => {
        const badge = document.getElementById('speedBadge')?.textContent;
        const bank = document.getElementById('bankCountLabel')?.textContent;
        const btn8 = document.querySelector('.preset-btn[data-speed="8"]');
        if (!badge || !bank || !bank.includes('内置 5')) return null;
        return { width: document.body.getBoundingClientRect().width, badge, bank, btn8Disabled: Boolean(btn8?.disabled) };
      })()`);
      return info;
    }, 10000, 200, 'popup.html render');

    assert.equal(popupCheck.width, 320);
    assert.ok(popupCheck.badge.includes('2.0x'), `期望 popup 显示 2.0x 封顶, 实际: ${popupCheck.badge}`);
    assert.equal(popupCheck.btn8Disabled, true);

    await popupCdp.eval(`document.getElementById('testOllamaBtn').click()`);
    const ollamaOfflineStatus = await waitFor(async () => {
      const txt = await popupCdp.eval(`document.getElementById('ollamaStatus').textContent`);
      return txt.includes('失败') || txt.includes('离线') ? txt : null;
    }, 8000, 200, 'popup offline ollama status');
    console.log(`[PASS] Popup 320px 渲染、安全封顶与 Ollama 离线检测: ${ollamaOfflineStatus}`);
    popupCdp.close();
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${popupTarget.id}`); } catch {}

    // 3. 打开学习通跨源 iframe 模拟课程页
    const courseUrl = `http://mock.chaoxing.com:${port}/mock_course.html?recMs=4500`;
    const pageTarget = await waitFor(async () => {
      const targets = await getTargets();
      return targets.find((t) => t.type === 'page' && t.url === 'about:blank') || targets.find((t) => t.type === 'page');
    }, 10000, 200, 'main page target');

    const pageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Page.navigate', { url: courseUrl });

    await waitFor(async () => {
      return pageCdp.eval(`Boolean(window.__MOCK_COURSE_STATE__ && document.getElementById('videoFrame'))`);
    }, 15000, 250, 'mock_course loaded');

    // 找到跨源 video.chaoxing.com iframe 的 ExecutionContext（支持同进程 iframe 与 OOPIF）
    const evalInIframe = async (expr) => {
      const targets = await getTargets();
      const iframeTarget = targets.find((t) => t.url.includes('video.chaoxing.com'));
      if (iframeTarget) {
        const icdp = new CdpClient(iframeTarget.webSocketDebuggerUrl);
        await icdp.connect();
        try {
          return await icdp.eval(expr);
        } finally {
          icdp.close();
        }
      }
      const tree = await pageCdp.send('Page.getFrameTree');
      const child = (tree.frameTree?.childFrames || []).find((f) => (f.frame?.url || '').includes('video.'));
      if (!child) return null;
      const frameId = child.frame.id;
      const ctxEvents = pageCdp.events.filter(
        (e) => e.method === 'Runtime.executionContextCreated' &&
          e.params?.context?.auxData?.frameId === frameId &&
          e.params?.context?.auxData?.isDefault === true
      );
      const latestCtx = ctxEvents[ctxEvents.length - 1]?.params?.context;
      if (!latestCtx) return null;
      return pageCdp.eval(expr, latestCtx.id);
    };

    const getIframeMetrics = () => evalInIframe(`window.__IFRAME_METRICS__`);

    // 3a. 验证防切屏（MAIN world inject.js）
    const visCheck = await pageCdp.eval(`(() => {
      window.__MOCK_COURSE__.triggerAntiCheatCheck();
      return {
        hidden: document.hidden,
        webkitHidden: document.webkitHidden,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        alerts: window.__MOCK_COURSE_STATE__.antiCheatAlerts
      };
    })()`);
    assert.equal(visCheck.hidden, false);
    assert.equal(visCheck.webkitHidden, false);
    assert.equal(visCheck.visibilityState, 'visible');
    assert.equal(visCheck.hasFocus, true);
    assert.equal(visCheck.alerts, 0);

    const iframeCheatAlerts = await waitFor(async () => {
      const m = await getIframeMetrics();
      return m ? m : null;
    }, 10000, 250, 'iframe metrics');
    assert.equal(iframeCheatAlerts.antiCheatAlerts, 0);
    console.log('[PASS] 防切屏/防失焦拦截验证通过 (顶层与跨源 iframe antiCheatAlerts=0)');

    // 3b. 验证第1题题库秒答 + 第2题试错(A->B->C)并写入缓存 + 2x封顶抗重置 + 播完跨源跳第3节橙色任务点
    const flowDone = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      if (st.quiz1Solved && st.quiz2Solved && st.currentLesson === 3) return st;
      return null;
    }, 35000, 400, 'quiz1 + quiz2 + cross-origin auto-next to orange lesson 3');

    assert.deepEqual(flowDone.quiz1Attempts, ['C']);
    assert.deepEqual(flowDone.quiz2Attempts, ['A', 'B', 'C']);
    assert.equal(flowDone.currentLesson, 3);
    console.log('[PASS] 题库秒答 + 试错(A->B->C) + 播完跨源跳转未完成橙色第3节(跳过已完成第2节) 验证通过');

    const finalIframeMetrics = await getIframeMetrics();
    assert.ok(finalIframeMetrics.rateResetAttempts >= 1, '应触发过平台重置倍速干扰');
    assert.ok(finalIframeMetrics.rateRestoredCount >= 1, '应成功抵抗重置并恢复倍速');
    assert.ok(
      finalIframeMetrics.observedRates.every((r) => r <= 2.01),
      `开启安全档时观测倍速不得超过 2.0x, 实际: ${JSON.stringify(finalIframeMetrics.observedRates)}`
    );
    assert.equal(finalIframeMetrics.muted, true);
    console.log(`[PASS] 倍速抗重置与 2x 安全封顶验证通过 (干扰=${finalIframeMetrics.rateResetAttempts}, 恢复=${finalIframeMetrics.rateRestoredCount})`);

    // 3c. 验证试错答案已写入本地缓存，再次弹出第2题时 1 次直接命中 C
    const storedBank = await swCdp.eval(`chrome.storage.local.get('customBank').then(r => r.customBank)`);
    console.log('[INFO] customBank 缓存内容:', JSON.stringify(storedBank));
    assert.ok(Object.keys(storedBank).length >= 1, '试错成功后应写入 customBank 缓存');

    await pageCdp.eval(`window.__MOCK_COURSE__.showQuiz2()`);
    const cachedQuiz2 = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      return st.quiz2Solved ? st : null;
    }, 10000, 250, 'cached quiz2 hit');
    assert.deepEqual(cachedQuiz2.quiz2Attempts, ['C']);
    console.log('[PASS] 试错写入本地缓存 + 二次命中查表直选 C 验证通过');

    // 3d. 验证关闭安全档后可解锁 4.0x 倍速 + Ollama 离线优雅降级
    await swCdp.eval(`chrome.storage.local.set({
      safeMode: false,
      speed: 4.0,
      quizMode: 'local_ai',
      useChromeBuiltInAI: false
    })`);

    const unlockedRate = await waitFor(async () => {
      const r = await evalInIframe(`document.getElementById('courseVideo')?.playbackRate`);
      return r && Math.abs(r - 4.0) < 0.05 ? r : null;
    }, 8000, 250, '4x speed unlocked when safeMode=false');
    assert.ok(Math.abs(unlockedRate - 4.0) < 0.05);
    console.log(`[PASS] 关闭安全档解锁高倍速验证通过 (playbackRate=${unlockedRate})`);

    await pageCdp.eval(`window.__MOCK_COURSE__.showQuiz2('3. Ollama 离线降级自动试错新题？', 'C')`);
    const degradedQuiz = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      return st.quiz2Solved ? st : null;
    }, 18000, 300, 'offline ollama graceful degradation to trial');
    assert.deepEqual(degradedQuiz.quiz2Attempts, ['A', 'B', 'C']);

    // 确认 Service Worker 依然存活
    const swAlive = await swCdp.eval(`1 + 1`);
    assert.equal(swAlive, 2);
    console.log('[PASS] Ollama 离线优雅降级至试错并缓存 + Service Worker 零崩溃验证通过');

    // 3e. 知到站点 (.next_lesson_bg) 播完自动下一节验证
    await swCdp.eval(`chrome.storage.local.set({ safeMode: false, speed: 2.0, quizMode: 'trial_first' })`);
    const zhsUrl = `http://mock.zhihuishu.com:${port}/mock_course.html?site=zhihuishu&autoQuiz=0&recMs=1800`;
    await pageCdp.send('Page.navigate', { url: zhsUrl });
    const zhsNext = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      if (st && st.lessonNavigations.some((n) => n.source === 'next_button')) return st;
      return null;
    }, 15000, 300, 'zhihuishu next_lesson_bg auto-next');
    assert.equal(zhsNext.currentLesson, 2);
    console.log('[PASS] 知到站点 (.next_lesson_bg) 播完自动跳转下一节验证通过');

    // 3f. 学习通同章标签页跳转 (#dct1 -> #dct2)、播完防重播冷却、以及章节测验 (.TiMu/.answerBg) 查库勾选且不盲目提交
    const tabWorkUrl = `http://mock.chaoxing.com:${port}/mock_course.html?testTabs=1&resetOnEnd=1&autoQuiz=0&recMs=1800`;
    await pageCdp.send('Page.navigate', { url: tabWorkUrl });
    const workResult = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      const banner = await pageCdp.eval(`document.getElementById('cb-work-status-banner')?.textContent || ''`);
      if (st && st.activeTab === 2 && st.workQ1Selected === 'C' && banner.includes('已自动勾选 1/3 题')) {
        return { st, banner };
      }
      return null;
    }, 15000, 300, 'chaoxing tab switch + work exam auto-select');
    assert.equal(workResult.st.workSubmitted, false);
    const iframeAfterEnd = await getIframeMetrics();
    assert.equal(iframeAfterEnd.endedCount, 1, '视频播完后在冷却期内不应重新播放');
    console.log(`[PASS] 学习通同章切换(1->2)、防重播冷却(endedCount=1)与章节测验安全勾选(${workResult.banner}) 验证通过`);

    // 3g. 验证学习通视频弹题答对后出现“恭喜你，答对了！”+“继续学习”按钮时自动点击“继续学习”关闭弹窗
    await pageCdp.eval(`window.__MOCK_COURSE__.showQuiz2('4. 答对后需点击继续学习才能关闭的验证题？', 'B', true)`);
    const continueRes = await waitFor(async () => {
      const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
      return st && st.quiz2Solved && st.quiz2ContinueClicked ? st : null;
    }, 15000, 300, 'chaoxing continue button click after correct answer');
    assert.deepEqual(continueRes.quiz2Attempts, ['A', 'B']);
    console.log('[PASS] 学习通答对后自动点击「继续学习」关闭弹窗验证通过');

    // 3h. 验证多路 AI 自动容灾 (Ollama 503 -> 主 API 429 -> 备用 API 成功) + 多选题/判断题全自动勾选 + Shadow DOM 悬浮 HUD
    const mockAiServer = http.createServer((req, res) => {
      if (req.url.startsWith('/ollama-down/')) {
        res.writeHead(503).end('ollama down');
        return;
      }
      if (req.url.startsWith('/primary-fail/')) {
        res.writeHead(429).end('quota exceeded');
        return;
      }
      if (req.url.startsWith('/backup-ok/')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const text = JSON.parse(body).messages?.[1]?.content || '';
          const answer = text.includes('多选题') ? 'A,B' : '对';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => mockAiServer.listen(11434, '127.0.0.1', r));

    try {
      await swCdp.eval(`chrome.storage.local.set({
        quizMode: 'local_ai',
        useChromeBuiltInAI: false,
        ollamaEndpoint: 'http://127.0.0.1:11434/ollama-down',
        apiProvider: 'deepseek',
        apiEndpoint: 'http://127.0.0.1:11434/primary-fail/v1/chat/completions',
        apiKey: 'mock-primary',
        apiModel: 'deepseek-chat',
        backupApiEndpoint: 'http://127.0.0.1:11434/backup-ok/v1/chat/completions',
        backupApiKey: 'mock-backup',
        backupApiModel: 'free-qwen',
        aiAutoFailover: true,
        showFloatingHud: true
      })`);

      await pageCdp.send('Page.navigate', { url: tabWorkUrl });
      const cascadeRes = await waitFor(async () => {
        const st = await pageCdp.eval(`window.__MOCK_COURSE_STATE__`);
        const hudProg = await pageCdp.eval(`document.getElementById('cb-floating-hud-host')?.shadowRoot?.getElementById('progEl')?.textContent || ''`);
        if (
          st &&
          st.activeTab === 2 &&
          st.workQ1Selected === 'C' &&
          st.workQ2Selected.join(',') === 'A,B' &&
          st.workQ3Selected === 'A' &&
          hudProg.includes('3/3')
        ) {
          return { st, hudProg };
        }
        return null;
      }, 20000, 300, 'multi-route AI failover + multi-choice + judge + HUD');
      assert.equal(cascadeRes.st.workSubmitted, false);
      console.log(`[PASS] 多路 AI 容灾(Ollama->主429->备成功) + 单/多/判断全题型 + 悬浮HUD(${cascadeRes.hudProg}) 验证通过`);
    } finally {
      mockAiServer.close();
    }

    pageCdp.close();
    swCdp.close();
    console.log('\n全部 Edge 端到端验收测试通过!');
  } finally {
    try {
      execSync(`taskkill /PID ${edgeProc.pid} /T /F`, { stdio: 'ignore' });
    } catch {}
    server.close();
    await sleep(500);
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('\n[FAIL] Edge 端到端测试失败:', err);
  process.exit(1);
});
