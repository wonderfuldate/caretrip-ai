# 孝行：在虚拟机上部署

发布包由本机 `npm run release` 生成（`release/xiaoxing-<yyyyMMdd-HHmm>.tar.gz`），里面有构建好的服务端和两个 H5 页面、配置、演示数据、语音缓存、SenseVoice 模型、linux-x64 的 sherpa-onnx 原生模块，一般还带一份 Node.js 二进制（`runtime/node/bin/node`）。虚拟机上不用联网安装依赖。

目标虚拟机：10.178.38.51（8 核 8G，无 GPU），经堡垒机登录。

## 步骤

```bash
# 1. 解压（假设包已上传到 ~）
cd ~
tar -xzf xiaoxing-<yyyyMMdd-HHmm>.tar.gz
cd xiaoxing-<yyyyMMdd-HHmm>

# 2. 修正权限（Windows 上打的包里文件都是 rw-rw-rw-，没有执行位）
chmod -R go-w . && chmod +x scripts/*.sh runtime/node/bin/node

# 3. 配置：填写 OPENAI_API_KEY（中转站密钥）。值里有空格或 # 时加引号
cp .env.example .env
vi .env
#   需要用别的主机名或 IP 访问 HTTPS 时，设置 TLS_HOSTS=域名或IP（逗号分隔）
#   证书默认已包含 localhost、127.0.0.1、10.178.38.51

# 4. 冒烟：检查配置、中转站、微软语音和本地识别
runtime/node/bin/node dist/server/smoke.mjs --quick
#   没带 Node.js 的包用 PATH 里的：node dist/server/smoke.mjs --quick

# 5. 启动（后台守护，进程退出后 2 秒自动重启，并从 data/state.json 恢复演示状态）
./scripts/start.sh
```

启动后脚本会打印访问地址：

- 子女端：http://10.178.38.51:8080/child、https://10.178.38.51:8443/child
- 长辈端：http://10.178.38.51:8080/elder、https://10.178.38.51:8443/elder

需要麦克风（长辈端语音提问）时用 HTTPS 地址。

```bash
tail -f logs/server.log    # 看日志
./scripts/stop.sh          # 停止（状态已写入 data/state.json，下次启动恢复）
./scripts/start.sh         # 再次启动；已在运行时只提示
```

临时换端口：`HTTP_PORT=18080 HTTPS_PORT=18443 ./scripts/start.sh`（命令行的值优先于 `.env`）。

## 目录

| 路径 | 内容 |
|---|---|
| `dist/` | 服务端 `dist/server/index.mjs`、冒烟脚本 `dist/server/smoke.mjs`、页面 `dist/web/` |
| `config/models.json` | 按功能配置模型 |
| `server/data/` | 演示数据集（车次、航班、车站、酒店、景点等），服务运行时读取 |
| `data/` | 运行时数据：`dialect-cache.json`、`tts-cache/` 随包带上；`state.json`、`media/`、`certs/` 在虚拟机上生成 |
| `models/` | SenseVoice-Small int8 模型（服务加载的 `model.int8.onnx`、`tokens.txt`，以及冒烟脚本用的 `test_wavs/yue.wav`、`zh.wav`） |
| `node_modules/` | `sherpa-onnx-node` 和 linux-x64 原生模块 `sherpa-onnx-linux-x64` |
| `runtime/node/` | Node.js linux-x64 官方二进制（打包时用 `--no-node` 则没有） |
| `scripts/` | `start.sh`、`stop.sh`；`asr-sidecar/` 是 Python 版语音识别小服务（glibc 低于 2.32 时用，见下文） |
| `logs/`、`run/` | 启动后生成：日志、PID 文件 |

## 常见问题

**端口被占用。** start.sh 发现 HTTP 端口已被监听时直接退出。用 `ss -ltnp | grep -E ':8080|:8443'` 查看占用的进程；是上一次没停干净的孝行就执行 `./scripts/stop.sh`，否则在 `.env` 里改 `HTTP_PORT`、`HTTPS_PORT`。HTTPS 端口被占用时只提供 HTTP。

**浏览器提示证书不安全。** HTTPS 用的是服务启动时生成的自签名证书（`data/certs/`），首次访问时点“高级 → 继续访问”确认一次。用 10.178.38.51 以外的地址访问时，在 `.env` 里设置 `TLS_HOSTS`，删除 `data/certs/` 后重启，证书会重新生成。

**语音识别加载失败（sherpa-onnx）。** 日志里有“语音识别模型加载失败”时：

```bash
ls node_modules/sherpa-onnx-linux-x64/          # 应有 sherpa-onnx.node 和若干 .so
export LD_LIBRARY_PATH=$PWD/node_modules/sherpa-onnx-linux-x64:$LD_LIBRARY_PATH
runtime/node/bin/node -e "require('./node_modules/sherpa-onnx-node'); console.log('ok')"
```

start.sh 已经把这个目录加进 `LD_LIBRARY_PATH`。仍然失败时多半是系统 glibc 太旧（`ldd --version` 查看）：sherpa-onnx-node 的预编译库需要 glibc 2.32 及以上。这时按下一节改用语音识别小服务。

**CentOS 7 等 glibc 低于 2.32 的机器：用语音识别小服务。** `scripts/asr-sidecar/server.py` 用 Python 版 sherpa-onnx（有 glibc 2.17 的 wheel）加载同一个 SenseVoice 模型，只监听 `127.0.0.1:18300`；服务端用 `custom-http` 提供方对接，前端照常上传录音。

```bash
# 1. 装一份独立的 Python 3.11（python-build-standalone，支持 glibc 2.17），解压到 /opt/xx-python
#    虚拟机访问不了 GitHub 时在本机下载后传上去；校验值见同一 release 的 SHA256SUMS
#    https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10+20241016-x86_64-unknown-linux-gnu-install_only.tar.gz
mkdir -p /opt/xx-python-extract && tar -xzf cpython-3.11.10+20241016-x86_64-unknown-linux-gnu-install_only.tar.gz -C /opt/xx-python-extract
mv /opt/xx-python-extract/python /opt/xx-python && rmdir /opt/xx-python-extract

# 2. 安装依赖（sherpa-onnx 1.12.40、numpy 1.26.4，需要能访问 PyPI；不能访问时在本机
#    pip download --platform manylinux2014_x86_64 --only-binary=:all: --python-version 3.11 -r requirements.txt 后传上去，
#    再 pip install --no-index --find-links <目录> -r requirements.txt）
/opt/xx-python/bin/python3 -m pip install --only-binary=:all: -r scripts/asr-sidecar/requirements.txt

# 3. config/models.json 的 asr 改成：
#    "asr": { "provider": "custom-http", "options": { "url": "http://127.0.0.1:18300/asr", "timeoutMs": 15000 } }

# 4. 重启：start.sh 发现 asr 指向 127.0.0.1:18300 时自动拉起小服务，stop.sh 一起停止
./scripts/stop.sh && ./scripts/start.sh
curl -sS http://127.0.0.1:18300/health
curl -sS -H 'Content-Type: audio/wav' --data-binary @models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8/test_wavs/yue.wav 'http://127.0.0.1:18300/asr?hint=yue'
```

- Python 解释器的查找顺序：`PYTHON` 环境变量、`runtime/python/bin/python3`、`/opt/xx-python/bin/python3`、PATH 里的 `python3`
- `.env` 里 `ASR_SIDECAR=1` 强制启动、`ASR_SIDECAR=0` 不启动；`ASR_SIDECAR_PORT` 改端口（同时改 models.json 里的地址）
- 日志 `logs/asr.log`，PID 在 `run/asr.pid`（守护循环）和 `run/asr-server.pid`（Python）；Python 退出后 2 秒自动重启
- 也可以单独运行：`nohup ./scripts/asr-sidecar/run.sh >/dev/null 2>&1 &`
- 冒烟脚本 `dist/server/smoke.mjs` 的第 6 步走同样的配置，会经小服务识别 `yue.wav`、`zh.wav`

**自带的 node 无法运行。** Node.js 22 官方二进制需要 glibc 2.28 及以上（CentOS 7 不满足）。start.sh 会自动改用 PATH 里的 node；都没有时安装 Node.js 22.12 及以上。

**访问不了中转站。** 冒烟脚本的模型列表一步失败、日志里有“获取模型列表失败”时，先在虚拟机上测连通：`curl -sS -m 10 http://sub2api.chitucao.top/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"`（先 `set -a; . ./.env; set +a`）。不通就申请开通虚拟机到中转站的网络；需要代理时在 `.env` 里改 `OPENAI_BASE_URL`。微软语音访问不了时，已带的 `data/tts-cache/` 仍可播放预合成的行程卡语音。

**进程异常退出。** 守护循环会在 2 秒后重启 node，日志里有“服务退出（退出码 N），2 秒后重启”。重启后从 `data/state.json` 恢复演示状态。
