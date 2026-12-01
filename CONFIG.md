# 配置参考 / Configuration reference

[中文](#配置参考) | [English](#configuration)

`server/.env` 的所有可调项，默认值见 `server/biri_youyaku/config.py`。
对应模板：`server/.env.example`（**开关与常用项一律显式写出**，与代码默认一致；拷贝后按需改）。

### 配置何时生效（必读）

| 机制 | 含义 |
| --- | --- |
| **进程启动时读入** | 后端用 pydantic-settings 读 `server/.env`（相对 **进程 CWD**，LaunchAgent 为 `server/`）。`get_settings()` 有进程内缓存，**改 .env 后必须重启**（`bash scripts/mac-service.sh restart`），不会热更新。 |
| **启动时定死、重启才变** | `APP_CORS_ORIGINS`（CORS 中间件）、`MAX_CONCURRENT_JOBS` / `MAX_CONCURRENT_SUMMARIES`（信号量）、日志级别、几乎所有 `settings.*`。 |
| **有额外缓存** | ASR 模型（首次加载后常驻）、LLM HTTP client 按 (key, base_url, timeout) 缓存——换 key 会新开 client，但旧进程仍用旧 `settings` 里的默认 key，直到重启。 |
| **前端构建期写死** | `VITE_API_BASE_URL`、`VITE_API_TOKEN` 打进 JS bundle，**改 web/.env 后必须重新 `npm run build` / 重新部署**。 |
| **前端运行时拉取** | `/v1/config/runtime` 的能力开关（邮件是否配好、鉴权模式等）。改后端后建议硬刷新浏览器。 |
| **依赖项 ≠ .env** | `uv sync --extra asr-mlx`、本机 `ffmpeg` 在 PATH 里——不在 .env 里，装完/改 PATH 后也要重启服务。 |

**改完 .env 的标准动作：** 保存 → `mac-service.sh restart`（或停掉前台 uvicorn 再起）→ 浏览器硬刷新；若改了 CORS/域名，前端可能还要重建。

**布尔值：** 用 `true` / `false`（小写推荐）。`1`/`0` 一般也可；不要留空当 true。

**自检后端是否读到当前配置：**

```bash
curl -sS http://127.0.0.1:17821/v1/config/runtime | python3 -m json.tool
# email_configured / auth_mode 等
```

---

## 配置参考

| 类别 | 变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| 应用 | `APP_LOG_LEVEL` | `INFO` | uvicorn / 应用日志级别 |
| 应用 | `APP_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | 多个用逗号分隔 |
| 鉴权 | `API_TOKEN` | 空 | 空 = 不校验 Bearer Token（仅本地） |
| B 站 | `BILI_SESSDATA` | 空 | 浏览器登录后从 cookie 复制；多数视频只配这一个就够 |
| B 站 | `BILI_BUVID3` | 空 | 部分接口（高画质字幕、私享视频）需要 |
| B 站 | `BILI_BILI_JCT` | 空 | CSRF token，少数接口需要 |
| ASR | `ASR_MODEL` | `sensevoice` | `sensevoice` / `sensevoice-mlx` / `parakeet-mlx` / `faster-whisper` / `auto` |
| ASR | `ASR_DEVICE` | `auto` | `cpu` / `cuda` / `auto` |
| ASR | `ASR_LANGUAGE_DEFAULT` | `auto` | |
| ASR | `SENSEVOICE_MODEL_DIR` | 空 | 自动下载 / 指定本地路径 |
| LLM | `LLM_API_KEY` | 空 | **必填** |
| LLM | `LLM_BASE_URL` | `https://api.deepseek.com/v1` | OpenAI 兼容接口（默认 DeepSeek） |
| LLM | `LLM_MODEL` | `deepseek-v4-flash` | DeepSeek 最新基础款 |
| LLM | `LLM_THINKING_ENABLED` | `false` | 仅 deepseek-v4-* 有效；开启质量略升，但流式变慢且 token 增加 |
| LLM | `LLM_BASE_URL_ALLOWED_HOSTS` | 内置常见供应商列表 | SSRF 白名单；空 = 不限制（仅本地） |
| LLM | `OPENROUTER_MANAGEMENT_API_KEY` | 空 | OpenRouter 管理 Key，用于读取账户 credits；普通推理 Key 只看自身限额 |
| LLM | `USAGE_FINGERPRINT_SECRET` | 空 | 稳定指纹密钥（不存原始 Key）；空则从本实例已有密钥安全派生 |
| 总结 | `SUMMARY_LANGUAGE` | `中文简体` | 输出语言 |
| 邮件 | `EMAIL_ENABLED` | `false` | 邮件总开关；关闭后新旧任务均跳过自动发送，手动重发不可用，请求参数不能覆盖。修改后重启后端并刷新前端 |
| 邮件 | `EMAIL_WEBHOOK_URL` | 空 | 收 webhook 的 URL（如 Cloudflare Worker） |
| 邮件 | `EMAIL_WEBHOOK_TOKEN` | 空 | 启用邮件时必填；后端 → Worker 的鉴权 token，与 Worker 端 `BIRI_YOUYAKU_TOKEN` 一致 |
| 邮件 | `EMAIL_DEFAULT_RECIPIENT` | 空 | **唯一**收件人；后端永远只发到这里（无 per-job 收件人，防滥发） |
| 邮件 | `EMAIL_SUBJECT_TEMPLATE` | `[Biri-Youyaku] {{title}}` | 支持 `{{title}}` / `{{author}}` |
| 导入 | `UPLOAD_STORAGE_DIR` | `data/imports` | 浏览器上传的原始文件；结束任务的输入保留 7 天 |
| 导入 | `UPLOAD_MAX_BYTES / UPLOAD_STORAGE_MAX_BYTES / UPLOAD_MIN_FREE_BYTES` | `83886080 / 2147483648 / 1073741824` | 单文件上限 / 导入目录预算 / 磁盘空闲余量；链路限制另行核对 |
| 来源 | `JOB_URL_ALLOWED_HOSTS` | `bilibili.com,b23.tv,youtube.com,youtu.be` | 旧部署需手动更新显式白名单；仅支持适配器识别的视频路径 |
| 存储 | `AUDIO_STORAGE_DIR / SUMMARY_STORAGE_DIR / DB_PATH` | `data/...` | 本地音频缓存、Markdown 总结文件与 SQLite 数据库（含 FTS5 索引） |
| 并发 | `MAX_CONCURRENT_JOBS` | `2` | `_io_semaphore` 上限：同时跑的「下载音频 + 转写」任务数 |
| 并发 | `MAX_CONCURRENT_SUMMARIES` | `2` | `_summary_semaphore` 上限：同时跑的 LLM 总结任务数 |
| 防滥用 | `MAX_VIDEO_DURATION_SECONDS` | `14400` | 视频时长上限（默认 4 小时）；超长直接拒 |
| 防滥用 | `MAX_INFLIGHT_JOBS` | `20` | 同时在飞任务上限；超出返回 503 |

### 运维提示（macOS 常驻 / 备份）

- **macOS LaunchAgent 常驻 API**（本机 MLX ASR、无需常开终端）：见 [`docs/runbooks/macos-service.md`](docs/runbooks/macos-service.md)，脚本 `scripts/mac-service.sh`。
- **数据备份**：停服务后直接备份 `server/data/biri_youyaku.db` 与 `server/data/summaries/` 目录即可（均为相对路径，便于迁移）。

---



## Configuration

All tunable settings live in `server/.env`; defaults are in
`server/biri_youyaku/config.py`. Template: `server/.env.example`
(booleans and common keys are written out explicitly; edit after copy).

### When settings take effect

- **Server**: almost all vars load once at process start (cached `Settings`). After editing `server/.env`, **restart** the API (`bash scripts/mac-service.sh restart`). CWD must be `server/` so `.env` is found (LaunchAgent does this).
- **CORS / concurrency caps / log level**: also require process restart (wired at app import / lifespan).
- **Frontend `VITE_*`**: baked at **build** time — rebuild/redeploy after change.
- **Runtime flags** (`/v1/config/runtime`): reflect the running process. Hard-refresh the browser after backend restart.
- **Not in .env**: `uv sync --extra asr-mlx`, `ffmpeg` on `PATH` — install then restart.

| Group | Variable | Default | Notes |
| --- | --- | --- | --- |
| App | `APP_LOG_LEVEL` | `INFO` | uvicorn / app log level |
| App | `APP_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | comma-separated |
| Auth | `API_TOKEN` | empty | empty = no Bearer Token check (local only) |
| Bilibili | `BILI_SESSDATA` | empty | copy from browser cookies after login; most videos only need this one |
| Bilibili | `BILI_BUVID3` | empty | required by some endpoints (HQ subs, members-only videos) |
| Bilibili | `BILI_BILI_JCT` | empty | CSRF token, required by a few endpoints |
| ASR | `ASR_MODEL` | `sensevoice` | `sensevoice` / `sensevoice-mlx` / `parakeet-mlx` / `faster-whisper` / `auto` |
| ASR | `ASR_DEVICE` | `auto` | `cpu` / `cuda` / `auto` |
| ASR | `ASR_LANGUAGE_DEFAULT` | `auto` | |
| ASR | `SENSEVOICE_MODEL_DIR` | empty | auto-download / local path |
| LLM | `LLM_API_KEY` | empty | **required** |
| LLM | `LLM_BASE_URL` | `https://api.deepseek.com/v1` | OpenAI-compatible (default DeepSeek) |
| LLM | `LLM_MODEL` | `deepseek-v4-flash` | DeepSeek latest base model |
| LLM | `LLM_THINKING_ENABLED` | `false` | DeepSeek-v4 only; slightly higher quality but slower stream and more tokens |
| LLM | `LLM_BASE_URL_ALLOWED_HOSTS` | built-in providers | SSRF allowlist; empty = no limit (local only) |
| LLM | `OPENROUTER_MANAGEMENT_API_KEY` | empty | OpenRouter management key for account credits; normal inference keys only show their own limit |
| LLM | `USAGE_FINGERPRINT_SECRET` | empty | stable fingerprint secret (never stores raw keys); empty → derived from this instance's secrets |
| Summary | `SUMMARY_LANGUAGE` | `中文简体` | output language |
| Email | `EMAIL_ENABLED` | `false` | |
| Email | `EMAIL_WEBHOOK_URL` | empty | the webhook receiver URL (e.g. a Cloudflare Worker) |
| Email | `EMAIL_WEBHOOK_TOKEN` | empty | required when email is enabled; auth token from backend → worker; must match the worker's `BIRI_YOUYAKU_TOKEN` |
| Email | `EMAIL_DEFAULT_RECIPIENT` | empty | the **only** recipient; backend always sends here (no per-job recipient, anti-abuse) |
| Email | `EMAIL_SUBJECT_TEMPLATE` | `[Biri-Youyaku] {{title}}` | `{{title}}` / `{{author}}` allowed |
| Storage | `AUDIO_STORAGE_DIR / SUMMARY_STORAGE_DIR / DB_PATH` | `data/...` | local audio cache, Markdown summaries, and SQLite DB (including FTS5 index) |
| Concurrency | `MAX_CONCURRENT_JOBS` | `2` | `_io_semaphore` cap: concurrent "download audio + transcribe" jobs |
| Concurrency | `MAX_CONCURRENT_SUMMARIES` | `2` | `_summary_semaphore` cap: concurrent LLM summarize jobs |
| Abuse | `MAX_VIDEO_DURATION_SECONDS` | `14400` | video length cap (default 4h); too long → reject |
| Abuse | `MAX_INFLIGHT_JOBS` | `20` | total in-flight jobs; overflow → 503 |

### Local backup

Stop the server/LaunchAgent first, then copy `server/data/biri_youyaku.db` and `server/data/summaries/`. `job_search_fts` is rebuilt automatically on startup for any missing summaries.


多来源数据身份、文件生命周期与 Mac mini 升级/回退步骤见 [运行说明](docs/runbooks/multisource.md)。
