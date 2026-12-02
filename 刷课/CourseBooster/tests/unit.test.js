'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const bg = require(path.join(ROOT, 'background.js'));
const content = require(path.join(ROOT, 'content.js'));
const popup = require(path.join(ROOT, 'popup.js'));

test('所有 JS 文件语法检查 (node --check) 与 JSON 合法性', () => {
  const jsFiles = ['inject.js', 'selectors.js', 'content.js', 'background.js', 'popup.js'];
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, 'popup.html');

  const bank = JSON.parse(fs.readFileSync(path.join(ROOT, 'local_question_bank.json'), 'utf8'));
  assert.ok(Object.keys(bank).length >= 3);
});

test('selectors.js 覆盖学习通章节标签页与章节测验容器', () => {
  const ctx = { window: {}, location: { hostname: 'mooc1.chaoxing.com' } };
  const code = fs.readFileSync(path.join(ROOT, 'selectors.js'), 'utf8');
  require('node:vm').runInNewContext(code, ctx);
  const cx = ctx.window.COURSE_BOOSTER_SELECTORS.sites.chaoxing;
  assert.ok(cx.chapterTabs.includes('#prev_tab .prev_ul li'));
  assert.ok(cx.workQuestionBlocks.includes('.TiMu'));
  assert.ok(cx.workQuestionOptions.includes('.answerBg'));
  assert.ok(cx.unfinishedOrangeBadges.includes('.catalog_points_yi'));
});

test('popup.html 严禁内联 JS 以符合 MV3 CSP', () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  assert.match(scriptTags[0][1], /\bsrc=["']popup\.js["']/i);
  assert.equal(scriptTags[0][2].trim(), '');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false);
});

test('题干清洗、精确与 >=6 字模糊匹配', () => {
  assert.equal(
    content.normalizeText('1. 【单选题】在计算机网络体系结构中，TCP 协议工作在哪一层？'),
    '在计算机网络体系结构中tcp协议工作在哪一层'
  );

  const bank = {
    '在计算机网络体系结构中，TCP 协议工作在哪一层？': '传输层',
    'TCP短': '不应误匹配'
  };

  assert.equal(content.matchBankAnswer('【单选】在计算机网络体系结构中 TCP协议工作在哪一层', bank), '传输层');
  assert.equal(content.matchBankAnswer('请问在计算机网络体系结构中TCP协议工作在哪一层呢', bank), '传输层');
  assert.equal(content.matchBankAnswer('TCP短词测试', bank), null);
});

test('安全档 2.0x 封顶与自由倍速 1x-16x 夹逼', () => {
  assert.equal(content.getEffectiveSpeed({ speed: 8.0, safeMode: true }), 2.0);
  assert.equal(content.getEffectiveSpeed({ speed: 1.5, safeMode: true }), 1.5);
  assert.equal(content.getEffectiveSpeed({ speed: 8.0, safeMode: false }), 8.0);
  assert.equal(content.getEffectiveSpeed({ speed: 32, safeMode: false }), 16.0);
  assert.equal(content.getEffectiveSpeed({ speed: 0.2, safeMode: false }), 1.0);
  assert.equal(popup.getEffectiveSpeed({ speed: 16, safeMode: true }), 2.0);
});

test('导入题库 JSON 解析支持对象与数组格式', () => {
  const objParsed = popup.parseImportedBank('{" 题目A ": " B "}');
  assert.deepEqual(objParsed, { '题目A': 'B' });

  const arrParsed = popup.parseImportedBank('[{"question":"题目B","answer":"A,C"}]');
  assert.deepEqual(arrParsed, { '题目B': 'A,C' });
});

test('background.js Ollama 请求格式 (stream:false, temp:0.1, 无 Key) 与离线优雅降级', async () => {
  let receivedBody = null;
  let receivedHeaders = null;

  const mockOllama = http.createServer((req, res) => {
    receivedHeaders = req.headers;
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }));
      return;
    }
    if (req.url === '/api/generate') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        receivedBody = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: '答案是 A, C' }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const { port } = mockOllama.address();
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const ping = await bg.handleTestOllamaConnection({ endpoint, model: 'qwen2.5:7b' });
    assert.equal(ping.ok, true);
    assert.equal(ping.hasModel, true);

    const ask = await bg.handleAskLocalOllama({
      endpoint,
      model: 'qwen2.5:7b',
      question: '测试多选题',
      options: ['对1', '错', '对2']
    });
    assert.equal(ask.ok, true);
    assert.equal(ask.answer, 'A,C');
    assert.equal(receivedBody.stream, false);
    assert.equal(receivedBody.options.temperature, 0.1);
    assert.equal(receivedHeaders.authorization, undefined);
  } finally {
    mockOllama.close();
  }

  // Closed port -> must gracefully return offline without throwing
  const offlineAsk = await bg.handleAskLocalOllama({
    endpoint,
    model: 'qwen2.5:7b',
    question: '离线测试',
    options: ['A', 'B']
  });
  assert.equal(offlineAsk.ok, false);
  assert.equal(offlineAsk.offline, true);

  const offlinePing = await bg.handleTestOllamaConnection({ endpoint, model: 'qwen2.5:7b' });
  assert.equal(offlinePing.ok, false);
  assert.equal(offlinePing.offline, true);
});

test('content.js 题型识别 (单选/多选/判断)、判断题归一化与多选试错组合', () => {
  assert.equal(content.detectQuestionType('1. 【多选题】请选择正确项', []), 'multi');
  assert.equal(content.detectQuestionType('2. 【判断题】以下说法是否正确', []), 'judge');
  assert.equal(content.detectQuestionType('3. 下列说法正确的是', []), 'single');

  assert.equal(content.normalizeJudgeToken('对'), 'TRUE');
  assert.equal(content.normalizeJudgeToken('√'), 'TRUE');
  assert.equal(content.normalizeJudgeToken('错误'), 'FALSE');
  assert.equal(content.normalizeJudgeToken('×'), 'FALSE');

  assert.deepEqual(content.buildTrialCombos(3, false), [[0], [1], [2]]);
  assert.deepEqual(content.buildTrialCombos(3, true), [[0], [1], [2], [0, 1], [0, 2], [1, 2]]);
});

test('background.js 多路 AI 故障自动切换 (Ollama 离线 -> 主接口 429 -> 备用接口成功)', async () => {
  assert.equal(bg.resolveChatCompletionsUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(bg.resolveChatCompletionsUrl('https://api.siliconflow.cn/v1'), 'https://api.siliconflow.cn/v1/chat/completions');
  assert.equal(bg.resolveChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4'), 'https://open.bigmodel.cn/api/paas/v4/chat/completions');

  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/primary/')) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate limit' }));
      return;
    }
    if (req.url.startsWith('/backup/')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        assert.equal(parsed.temperature, 0.1);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'A,C' } }] }));
      });
      return;
    }
    res.writeHead(503).end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  try {
    const res = await bg.handleAskAICascade({
      question: '多选题容灾测试',
      options: ['甲', '乙', '丙'],
      questionType: 'multi',
      config: {
        ollamaEndpoint: `http://127.0.0.1:${port}/ollama-down`,
        ollamaModel: 'qwen2.5:7b',
        apiProvider: 'deepseek',
        apiEndpoint: `http://127.0.0.1:${port}/primary/v1/chat/completions`,
        apiKey: 'primary-key',
        apiModel: 'deepseek-chat',
        backupApiEndpoint: `http://127.0.0.1:${port}/backup/v1/chat/completions`,
        backupApiKey: 'backup-key',
        backupApiModel: 'free-model',
        aiAutoFailover: true
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.answer, 'A,C');
    assert.equal(res.triedProviders.length, 3);
    assert.match(res.provider, /backup-key|free-model|备用AI/);
  } finally {
    srv.close();
  }
});
