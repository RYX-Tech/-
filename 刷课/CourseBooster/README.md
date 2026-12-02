# CourseBooster 网课倍速与免 Key 答题助手

适用于 **学习通 (`*.chaoxing.com`)** 与 **知到 (`*.zhihuishu.com`)** 的 Manifest V3 浏览器扩展，支持防切屏拦截、1x–16x 倍速抗重置（安全档默认封顶 2.0x）、视频自动静音续播、播完切集/跳学习通橙色未完成任务点，以及零付费 API Key 的三层答题引擎。

## 目录结构

```text
CourseBooster/
├── manifest.json             # MV3 扩展清单
├── inject.js                 # MAIN 环境防切屏与焦点劫持
├── selectors.js              # 学习通/知到 DOM 选择器解耦层
├── content.js                # 视频巡检控制与三层免 Key 答题引擎
├── background.js             # Service Worker (Ollama 代理与本地题库查询)
├── popup.html / popup.js     # 320px 蓝白主题弹窗设置面板（零内联 JS）
├── local_question_bank.json  # 内置本地测试题库
├── start_edge.bat            # Windows 一键启动 Edge 加载本扩展
└── tests/                    # Node 单测与 Edge 端到端离线验证
```

## 快速使用

1. 双击 `start_edge.bat`，将自动以独立配置目录启动本机 Edge 并加载 `CourseBooster`。
2. 也可在 Edge 地址栏打开 `edge://extensions/`，开启「开发人员模式」后点击「加载解压缩的扩展」，选择本目录。
3. 打开弹窗可调节：
   - **安全档（推荐）**：倍速强制封顶 `2.0x`，播完随机延迟 `2~5s` 跳转下一节。
   - **答题策略**：
     - `trial_first`（默认）：本地题库命中即答，未命中自动逐项试错并在弹窗消失后写入缓存。
     - `bank_only`：仅本地题库，未命中即停止。
     - `local_ai`：本地题库 → Chrome 端侧 AI (`LanguageModel` / `ai.languageModel`) → 本地 Ollama (`127.0.0.1:11434`) → 离线自动降级试错兜底。

## 本地自动化测试

```powershell
node tests/unit.test.js
node tests/e2e_edge.test.js
```
