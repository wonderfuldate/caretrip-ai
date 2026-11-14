# 孝行

为长辈出行做安排和陪伴的 AI 演示。一个 Node.js 服务同时提供两个手机尺寸的 H5 页面和后台接口：

- 子女端 `/child`：选套餐、填信息、和规划助手对话、下单、看护
- 长辈端 `/elder`：行程卡、方言问答、提醒、陪行步骤、求助卡

## 目录结构

```
xiaoxing/
├─ shared/          前后端共用的类型和 zod schema（shared/types.ts）
├─ server/          服务端（index.ts 入口，app.ts 组装应用，config.ts 读取配置）
│  ├─ state/        演示状态存储（StateStore，持久化到 data/state.json）
│  ├─ http/         路由器、静态资源、/ws 推送、HTTPS 证书
│  ├─ routes/       各功能模块的接口（每个模块一个文件，index.ts 统一注册）
│  ├─ ai/           模型网关
│  ├─ speech/       语音识别与合成
│  └─ data/         演示数据集 JSON（车次、航班、车站、酒店、景点等）
├─ web/             前端（React 18 + Vite）
│  ├─ index.html    演示入口，列出两个页面地址
│  ├─ child.html    子女端入口 → src/child/main.tsx
│  └─ elder.html    长辈端入口 → src/elder/main.tsx
├─ config/
│  └─ models.json   按功能配置模型
├─ scripts/         构建和运维脚本
├─ data/            运行时数据（state.json、media、tts-cache、dialect-cache.json），不提交
└─ dist/            构建产物（dist/web 页面，dist/server/index.mjs 服务端），不提交
```

## 常用命令

需要 Node.js 22.12 及以上。

| 命令 | 说明 |
|---|---|
| `npm install` | 安装依赖 |
| `npm run dev` | 开发模式：服务端（tsx watch，端口 8080）和 Vite（端口 5173）同时启动，Vite 把 `/api`、`/media`、`/ws` 转发到 8080。打开 http://localhost:5173/child 和 http://localhost:5173/elder |
| `npm run build` | 构建前端到 `dist/web`，并用 esbuild 把服务端打成 `dist/server/index.mjs` |
| `npm start` | 运行构建好的服务：http://localhost:8080/child、http://localhost:8080/elder |
| `npm test` | 运行单元测试和基于属性的测试（vitest + fast-check） |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run check:assets` | 检查拍照问路与回忆短片的图片、清单和署名是否齐全；开发启动、完整构建及发布前自动检查 |
| `npm run models` | 下载 SenseVoice-Small int8 识别模型到 `models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8/`（约 230MB，依次尝试 hf-mirror、huggingface、GitHub 发布包；已存在的文件跳过） |
| `npm run smoke` | 冒烟脚本（`tsx scripts/smoke.ts`）：配置检查、模型列表、规划模型函数调用、方言改写、粤语合成、粤语和普通话识别，逐步打印结果和耗时 |
| `npm run smoke:dist` | 用构建产物跑冒烟（`node dist/server/smoke.mjs`，`npm run build` 时和服务端一起打包），发布包和虚拟机上用这个 |
| `npm run release` | 打发布包 `release/xiaoxing-<yyyyMMdd-HHmm>/` 和同名 `.tar.gz`（不执行构建，先 `npm run build`），见下面“构建、发布与启动” |

健康检查：`GET /api/health`。HTTP 和 HTTPS 两个端口提供同样的页面、接口和 `/ws`；HTTPS 默认用自签名证书，首次访问时在浏览器里确认一次。

冒烟脚本加 `--quick` 跳过规划函数调用和方言改写，只测连通性：`npm run smoke -- --quick`、`node dist/server/smoke.mjs --quick`。任一步失败都会继续后面的步骤，退出码是失败的步数（全部通过为 0）；密钥只显示是否已配置。合成的测试语音每次带不同编号，不命中缓存，测完即删除。编码开始后先跑一次，部署到虚拟机后再跑一次。

## 配置

### 环境变量（.env）

复制 `.env.example` 为 `.env` 后填写。`.env` 已加入 `.gitignore`，不提交到仓库；密钥只在服务端使用，不写入演示状态，也不会下发到浏览器。进程环境变量优先于 `.env` 文件。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OPENAI_BASE_URL` | `http://sub2api.chitucao.top/v1` | 中转站地址（OpenAI 兼容） |
| `OPENAI_API_KEY` | 无 | 中转站密钥 |
| `HTTP_PORT` | `8080` | HTTP 端口 |
| `HTTPS_PORT` | `8443` | HTTPS 端口（自签名证书，页面需要麦克风时使用） |
| `DATA_DIR` | `./data` | 运行时数据目录 |
| `MODELS_CONFIG` | `./config/models.json` | 模型配置文件 |
| `TLS_CERT_FILE`、`TLS_KEY_FILE` | 无 | 自备的 HTTPS 证书和私钥（PEM）；不配置时使用 `data/certs/` 下自动生成的自签名证书 |
| `TLS_HOSTS` | 无 | 自签名证书额外包含的主机名或 IP，逗号分隔（默认已包含 localhost、127.0.0.1、10.178.38.51） |

相对路径按项目根目录（包含 `config/models.json` 的目录）解析。

### 演示图片与数据

`server/data/` 是应用源素材，需要随代码一起提交和分发；只有项目根目录的 `data/` 是不提交的运行数据。不要把忽略规则 `/data/` 改为 `data/`，否则车次等基础数据以及下面两套图片都会被 Git 忽略。

- `server/data/photos/photos.json` 和同目录图片：演示控制条里的拍照问路预置图。
- `server/data/memory/memory.json` 和同目录图片：没有拍摄旅途照片时，回忆短片使用的景点、车站配图。
- 两个目录的 `CREDITS.md`：每张素材的来源、作者与许可，发布时必须保留。

`npm run check:assets` 会检查清单、图片及署名；缺失时先恢复素材，再运行服务。开发环境的 `/photos`、`/memory-photos` 都转发到后台，不能只配置 `/api`。回忆短片提示“没有可用的行程照片”时，检查这套素材和当前行程的照片；补齐后在看护页点“重试”即可，不需要重置订单。

### 模型配置（config/models.json）

按功能配置，启动时用 zod 校验，写错字段会直接报错。配置里没写的功能使用内置默认值；之后演示控制条的临时选择优先于配置文件。

| 功能键 | 用途 | 默认 |
|---|---|---|
| `planner` | 行程规划与修改 | gpt-6.1-sol，Responses API，流式 |
| `dialect` | 普通话改写成长辈方言 | gpt-6.1-sol，推理强度 low |
| `elderQa` | 长辈自由提问 | gpt-6.1-sol，推理强度 low |
| `helpCard` | 求助卡、翻译工作人员回答 | gpt-6.1-sol，推理强度 low |
| `vision` | 拍照问路（P1） | gpt-6.1-sol，推理强度 low（Responses API 图片输入） |
| `asr` | 语音识别 | 提供方 sensevoice（本地 SenseVoice-Small） |
| `tts` | 语音合成 | 提供方 edge（粤语 zh-HK-HiuGaaiNeural，普通话 zh-CN-XiaoxiaoNeural，语速 -20%） |
| `image` | 回忆短片封面（P1） | gpt-image-2，Images API |

文本类功能可配 `model`、`api`（`responses` 或 `chat`，默认 `responses`）、`reasoningEffort`、`stream`、`timeoutMs`；`asr` 可配 `provider`（`sensevoice`、`browser`、`custom-http`）；`tts` 可配 `provider`（`edge`、`browser`、`custom-http`）、`voices`、`rate`；提供方的其他参数放在 `options` 里。

语音相关的 `options`：

- `asr.options`（sensevoice）：`modelDir`（默认 `models/{asr.model}`）、`numThreads`（默认 4）、`language`（默认空，自动识别）
- `tts.options`（edge）：`chromiumVersion`（默认 `143.0.3650.75`）、`gecVersion`（默认 2；微软服务 2026-10 起只接受 v2 校验参数）、`timeoutMs`（默认 20000）
- `custom-http`：`url`、`headers` 和请求、响应的字段名，见 `server/speech/custom-http.ts`

合成的语音按“声音 + 语速 + 文字”的 SHA-1 缓存在 `data/tts-cache/{hash}.mp3`，一键重置不清缓存。

行程卡的方言改写结果缓存在 `data/dialect-cache.json`（按“方言 + 普通话原文”，改写提示词变化时自动作废）。同一段普通话每次得到同样的粤语文字，才能命中上面的语音缓存。`npx tsx scripts/dev/check-tripcard-audio.ts` 用真实中转站和微软语音跑一遍演示行程卡的改写和预合成，顺带把两个缓存预热好；部署时把 `data/tts-cache/` 和 `data/dialect-cache.json` 一起带上，演示时直接命中。

## 开发说明：服务端结构

### 状态与推送

- 服务端只有一份演示状态 `DemoState`（`shared/types.ts`），由 `server/state/store.ts` 的 `StateStore` 保存。
- 所有写操作都用 `ctx.store.update((draft) => { ... })`：在副本上修改，成功后版本号加一，推送给所有页面，并在 500 毫秒内写入 `data/state.json`。修改函数必须是同步的；抛错时状态不变。`ctx.store.get()` 返回的对象已冻结，不要直接修改。
- `ctx.store.reset(next?)` 恢复初始状态，版本号继续递增。
- 页面连接 `/ws` 后立即收到一次 `{ type: 'snapshot', version, state }`，之后每次更新都会收到新快照（同一轮事件循环里的多次更新合并成一次）。客户端丢弃比本地旧的版本。
- 启动时读取 `data/state.json`；文件损坏或结构不兼容时改名为 `state.json.broken-{时间戳}` 备份，从初始状态启动。

### 路由注册约定

每个功能模块在 `server/routes/` 下新建一个文件，导出 `register(router, ctx)`，再在 `server/routes/index.ts` 中调用：

```ts
// server/routes/profile.ts
import { z } from 'zod';
import type { AppContext } from '../app';
import { HttpError, readJson, type Router } from '../http/router';

const Body = z.object({ text: z.string().min(1) });

export function register(router: Router, ctx: AppContext): void {
  router.patch('/api/profile/:id', async ({ req, params }) => {
    const body = Body.parse(await readJson(req)); // 校验失败自动返回 400
    ctx.store.update((d) => {
      const item = d.profile.find((p) => p.id === params.id);
      if (!item) throw new HttpError(404, '画像条目不存在'); // 抛错时状态不变
      item.text = body.text;
    });
    return { ok: true };
  });
}

// server/routes/index.ts
import { register as registerProfile } from './profile';
export function registerRoutes(router: Router, ctx: AppContext): void {
  registerCore(router, ctx);
  registerProfile(router, ctx);
}
```

- `AppContext`（`server/app.ts`）提供 `config`、`models`、`store`、`gateway`（模型网关）、`speech`（语音服务）、`router`、`mediaDir`（`data/media`，地址 `/media/{文件名}`）、`logger`、`recentCalls()`。
- handler 的返回值按 200 JSON 发送；返回 `undefined` 时发送 `{ ok: true }`；也可以自己用 `res` 发送。成功响应约定带 `ok: true`。
- 出错时抛 `HttpError(status, '给用户看的中文说明')`，返回 `{ ok: false, error }`；zod 校验错误返回 400；其他异常返回 500，不暴露错误细节。
- 请求体：`readJson(req, limit?)`（默认 1MB，超限 413，非法 JSON 400，空请求体返回 `undefined`）；上传语音和照片用 `readRaw(req, limit?)`（默认 8MB）。
- 支持 GET、POST、PUT、PATCH、DELETE 和路径参数（`:id`，已解码）；静态段优先于参数段；路径存在但方法不对时返回 405。

### 静态资源

- `/`、`/child`、`/elder` 返回 `dist/web` 中的页面；`/assets/*` 长期缓存。
- `/media/tts/{hash}.mp3` 映射到语音缓存，`/media/{文件名}` 映射到 `data/media`（只允许简单文件名）；支持 Range 请求。

## 开发说明：中转站

- OpenAI 兼容接口，走 HTTP。默认使用 Responses API，也支持 Chat Completions。
- 每个请求都带 `store: false`。中转站不保存会话，每轮由服务端重发对话历史，不使用 `previous_response_id`。
- 中转站会给请求注入一段 Codex 的系统指令。孝行自己的规则放在 `input` 的第一条 `developer` 消息里。
- 中转站不支持音频模型，语音识别用本地 SenseVoice，语音合成用微软在线神经语音。

## 访问控制

按需求，演示站点不做登录，能访问地址的人都能打开两个页面和演示控制条（包括一键重置）。只在内网和评审范围内使用。

## 构建、发布与启动

本机（Windows 或 Linux，需要 Node.js 22.12 及以上，能访问 npm 仓库和 nodejs.org）：

```bash
npm run build      # 构建 dist/web 和 dist/server/index.mjs、dist/server/smoke.mjs
npm run release    # 打发布包；加 -- --no-node 不带 Node.js 二进制
```

`npm run release`（`scripts/release.mjs`）生成 `release/xiaoxing-<yyyyMMdd-HHmm>/` 和同名 `.tar.gz`，内容：

- `dist/`、`config/`（跳过像密钥和证书的文件）、`server/data/`（演示数据，服务运行时读取）
- `data/dialect-cache.json`、`data/tts-cache/`；不带 `state.json`、`media/`、`certs/`
- `models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8/` 下服务实际加载的 `model.int8.onnx`、`tokens.txt`，以及冒烟脚本识别一步用的 `test_wavs/yue.wav`、`zh.wav`
- `node_modules/sherpa-onnx-node` 和 linux-x64 原生模块 `sherpa-onnx-linux-x64@2.0.0`（`npm pack` 下载到临时目录后解压，不改项目的 `node_modules` 和 lockfile）。esbuild 的另外两个 external `bufferutil`、`utf-8-validate` 是 ws 的可选依赖，不带
- `runtime/node/`：从 nodejs.org 下载与本机同版本的 Node.js linux-x64 官方二进制（校验 SHA-256），只放 `bin/node` 和 `LICENSE`；下载失败时警告并继续
- `scripts/start.sh`、`scripts/stop.sh`（LF 换行）、`.env.example`（不含密钥）、`DEPLOY.md`、`README.md`

下载的文件缓存在 `release/.cache/`。打完包会扫描全部文件，发现本机 `.env` 里 `OPENAI_API_KEY` 的值就报错并删除这个包。源码比 `dist` 新时会给出警告。

虚拟机上（只需要 Node.js，不联网安装依赖），步骤见 [DEPLOY.md](DEPLOY.md)：

```bash
tar -xzf xiaoxing-<yyyyMMdd-HHmm>.tar.gz && cd xiaoxing-<yyyyMMdd-HHmm>
chmod -R go-w . && chmod +x scripts/*.sh runtime/node/bin/node
cp .env.example .env    # 填写 OPENAI_API_KEY
./scripts/start.sh      # 后台守护，node 退出后 2 秒重启；日志 logs/server.log
./scripts/stop.sh
```

`start.sh` 读取 `.env`（命令行的环境变量优先），默认 HTTP 8080、HTTPS 8443；node 优先用 `runtime/node/bin/node`，其次 PATH 里的，低于 22.12 时报错；把 `node_modules/sherpa-onnx-linux-x64` 加进 `LD_LIBRARY_PATH`；已在运行时只提示。守护进程 PID 在 `run/supervisor.pid`，node 进程 PID 在 `run/server.pid`。HTTPS 的自签名证书由服务启动时生成在 `data/certs/`（SAN 含 localhost、127.0.0.1、10.178.38.51 和 `TLS_HOSTS`）。

## 模型、开源组件与内部工具

### 模型

| 模型 | 用途 | 调用方式 |
|---|---|---|
| gpt-6.1-sol | 行程规划与修改、方言改写、长辈问答、求助卡、拍照问路 | 经 sub2api 中转站（HTTP，OpenAI 兼容，Responses API） |
| gpt-image-2 | 回忆短片封面（P1） | 经 sub2api 中转站（Images API） |
| SenseVoice-Small int8（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8`） | 粤语、普通话语音识别 | 本地 CPU 推理，sherpa-onnx；模型来自 FunAudioLLM/SenseVoice，许可见其仓库 |
| 微软 Edge 在线神经语音 zh-HK-HiuGaaiNeural、zh-CN-XiaoxiaoNeural | 粤语、普通话语音合成 | 在线接口（Edge 朗读使用的服务） |

### 开源组件

许可证取自 `node_modules` 下各包的 `package.json`。

运行时（`dependencies`，打进 `dist/server/index.mjs` 或随发布包携带）：

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| sherpa-onnx-node、sherpa-onnx-linux-x64 | 2.0.0 | Apache-2.0 | 本地语音识别（含 onnxruntime 原生库） |
| ws | 8.22.0 | MIT | WebSocket 推送 |
| zod | 4.6.7 | MIT | 接口、配置和模型输出的结构校验 |
| selfsigned | 5.5.0 | MIT | 生成 HTTPS 自签名证书；依赖 @peculiar/x509（MIT）、pkijs、asn1js（BSD-3-Clause）等 |
| Node.js | 22 | MIT 等（见 `runtime/node/LICENSE`） | 运行环境，发布包里的 linux-x64 官方二进制 |

前端和开发工具（`devDependencies`）：

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| React、react-dom | 18.3.1 | MIT | 两个 H5 页面（打进 `dist/web`） |
| Vite | 7.3.7 | MIT | 前端构建、开发服务器 |
| @vitejs/plugin-react | 5.2.0 | MIT | Vite 的 React 插件 |
| esbuild | 0.25.12 | MIT | 把服务端打成单文件 |
| TypeScript | 5.9.3 | Apache-2.0 | 类型检查 |
| tsx | 4.23.15 | MIT | 开发时直接运行 TypeScript |
| vitest | 3.2.7 | MIT | 单元测试 |
| fast-check | 4.10.2 | MIT | 基于属性的测试 |
| concurrently | 9.2.5 | MIT | 同时启动开发服务端和 Vite |
| @types/node、@types/react、@types/react-dom、@types/ws | — | MIT | 类型声明 |

移植代码：`server/speech/edge-gec-v2.ts` 的 Sec-MS-GEC v2 算法移植自 [edge-tts](https://github.com/rany2/edge-tts)（LGPL-3.0）的 `drm.py`，该文件按 LGPL-3.0 提供。

图片素材：拍照问路的 4 张预置指示牌照片（北京西站、大兴机场、故宫）来自 Wikimedia Commons，均为 CC BY-SA 4.0，作者和来源见 `server/data/photos/CREDITS.md`（随发布包携带）。回忆短片的 8 张预置照片（广州南站、故宫太和殿、八达岭长城、慕田峪长城、颐和园、天坛、天安门、大兴机场）同样来自 Wikimedia Commons（CC0 / CC BY / CC BY-SA），作者、许可证和来源见 `server/data/memory/CREDITS.md`（随发布包携带）。

### 公司内部工具

无。代码仓库、虚拟机和堡垒机是公司提供的环境，开发和运行没有用到公司内部的工具或服务。
