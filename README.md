# Model Ping Bot 🤖

AI模型定时监控与状态检测系统 - 基于 Cloudflare Workers 的轻量级模型保活服务。

## 功能特性

- **多模型支持**: 支持 ModelScope、DashScope、SiliconFlow、OpenRouter 等主流AI API
- **定时检测**: 每个模型可独立设置检测间隔（5-1440分钟）
- **实时监控**: Web 界面展示模型状态、延迟、成功率
- **历史记录**: 保留最近500条检测日志，支持统计分析
- **流式响应**: 自动适配 ModelScope 等需要流式模式的API
- **隐私保护**: API Key 本地存储，支持全局/独立配置

## 快速开始

### 1. 克隆仓库

```bash
git clone https://github.com/YOUR_USERNAME/model-ping-bot.git
cd model-ping-bot
```

### 2. 安装依赖

```bash
npm install -g wrangler
```

### 3. 配置 KV 命名空间

```bash
wrangler kv:namespace create "LOGS"
```

复制返回的 ID 到 `wrangler.toml`:

```toml
[[env.production.kv_namespaces]]
binding = "LOGS"
id = "YOUR_KV_NAMESPACE_ID"
```

### 4. 部署

```bash
wrangler deploy
```

## 配置说明

### 支持的API服务商

| 服务商 | Base URL | 特点 |
|--------|----------|------|
| ModelScope | `https://api-inference.modelscope.cn/v1` | 阿里云，需流式模式 |
| DashScope | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 通义千问 |
| SiliconFlow | `https://api.siliconflow.cn/v1` | 硅基流动 |
| OpenRouter | `https://openrouter.ai/api/v1` | 多模型聚合 |

### 模型配置字段

```json
{
  "id": "唯一标识",
  "name": "显示名称",
  "base_url": "API基础地址",
  "model": "模型ID",
  "api_key": "专用API Key（可选）",
  "custom_prompt": "自定义提示词（可选）",
  "interval": 60,
  "lastPing": 时间戳,
  "disabled": false
}
```

## 技术架构

```
Cloudflare Workers (Serverless)
├── KV Storage (配置与日志)
├── Cron Triggers (定时任务)
└── Web UI (纯前端，无构建)
```

### 核心功能

- **`pingModel()`**: 支持流式/非流式 API 调用
- **`handleScheduled()`**: 独立定时器管理每个模型
- **`runBatch()`**: 并行检测多个模型

## 注意事项

1. **API Key 安全**: 所有 Key 存储在 Cloudflare KV 中，代码中已添加 `.gitignore` 防止意外提交
2. **免费额度**: Cloudflare Workers 每日 10 万次请求，KV 每日 10 万次读取
3. **Token 统计**: 流式响应（如 ModelScope）不返回 token 数量，显示为 0+0

## 开发

```bash
# 本地开发
wrangler dev

# 查看日志
wrangler tail
```

## License

MIT

---

> ⚠️ **隐私提醒**: 请勿在代码中硬编码 API Key，使用 Web UI 配置或环境变量。
