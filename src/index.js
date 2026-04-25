// ================================================================
// Model Ping Bot v3 — Cloudflare Worker (单文件完整版)
// 功能：定时AI模型保活、状态监控、多模型管理
// ================================================================

// ──────────────── 工具函数 ────────────────
const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    }
  });

const corsResponse = () =>
  new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });

const maskKey = (k) => (!k || k.length <= 8 ? "未设置" : k.slice(0, 6) + "••••" + k.slice(-4));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const nowTs = () => Date.now();

// ──────────────── KV 数据层 ────────────────
const kv = (env) => env.LOGS;

async function getConfig(env) {
  try { return JSON.parse(await kv(env).get("model_config") || "[]"); }
  catch { return []; }
}

async function setConfig(env, arr) {
  await kv(env).put("model_config", JSON.stringify(arr));
}

async function getGlobalKey(env) {
  return (await kv(env).get("global_api_key")) || "";
}

async function setGlobalKey(env, k) {
  await kv(env).put("global_api_key", k);
}

async function getScheduleConfig(env) {
  try {
    const data = await kv(env).get("schedule_config");
    if (!data) return { mode: "fixed", fixedInterval: 60 }; // 默认1小时
    return JSON.parse(data);
  } catch {
    return { mode: "fixed", fixedInterval: 60 };
  }
}

async function setScheduleConfig(env, cfg) {
  await kv(env).put("schedule_config", JSON.stringify({
    mode: cfg.mode || "fixed",
    fixedInterval: cfg.fixedInterval ?? 60,
    randomMin: cfg.randomMin ?? 50,
    randomMax: cfg.randomMax ?? 70,
  }));
}

async function saveResult(env, results) {
  const id = uid();
  const ts = new Date().toISOString();
  const item = { id, ts, results };

  await Promise.all([
    kv(env).put("latest", JSON.stringify(item), { expirationTtl: 604800 }),
    kv(env).put("ping:" + id, JSON.stringify(item), { expirationTtl: 604800 }),
  ]);

  try {
    const idx = JSON.parse(await kv(env).get("log_index") || "[]");
    idx.unshift(id);
    if (idx.length > 500) idx.length = 500; // 最多保留500条
    await kv(env).put("log_index", JSON.stringify(idx));
  } catch {
    await kv(env).put("log_index", JSON.stringify([id]));
  }
  return id;
}

async function getLatest(env) {
  try { return JSON.parse(await kv(env).get("latest")); }
  catch { return null; }
}

async function getLogs(env, limit = 30) {
  try {
    const idx = JSON.parse(await kv(env).get("log_index") || "[]");
    const ids = idx.slice(0, limit);
    const items = await Promise.all(ids.map((id) => kv(env).get("ping:" + id)));
    return items.filter(Boolean).map((s) => {
      try { return JSON.parse(s); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

// ──────────────── 统计计算 ────────────────
async function getStats(env) {
  const logs = await getLogs(env, 100);
  const byModel = {};

  for (const log of logs) {
    for (const r of log.results || []) {
      const key = r.model;
      if (!byModel[key]) byModel[key] = {
        name: r.name || r.model,
        ok: 0,
        fail: 0,
        totalMs: 0,
        tokens: 0
      };
      if (r.ok) {
        byModel[key].ok++;
        byModel[key].totalMs += r.elapsed || 0;
        byModel[key].tokens += (r.prompt_tokens || 0) + (r.completion_tokens || 0);
      } else {
        byModel[key].fail++;
      }
    }
  }

  return Object.values(byModel).map((m) => ({
    ...m,
    total: m.ok + m.fail,
    successRate: m.ok + m.fail > 0 ? Math.round((m.ok / (m.ok + m.fail)) * 100) : 0,
    avgMs: m.ok > 0 ? Math.round(m.totalMs / m.ok) : 0,
  }));
}

// ──────────────── 模型调用核心 ────────────────
function stripThink(raw) {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function extractModelIdentity(raw) {
  const clean = stripThink(raw);
  // 尝试提取模型名称（通常是 "我是 xxx 模型" 或 "我是 xxx"）
  const modelMatch = clean.match(/我是[\s]*([^。，,.\n]+)/);
  if (modelMatch) return modelMatch[1].trim().slice(0, 30);
  // 如果没有匹配到，返回清理后的前30个字符
  return clean.slice(0, 30).trim() || "未识别";
}

async function pingModel(baseUrl, apiKey, modelId, userPrompt = "你是什么模型？") {
  const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const t0 = Date.now();

  // 检测是否为ModelScope API（需要流式模式）
  const isModelScope = baseUrl.includes("modelscope");

  const body = {
    model: modelId,
    messages: [
      { role: "system", content: "请用一句话简洁回答你是什么模型，不要多余解释。" },
      { role: "user", content: userPrompt }
    ],
    max_tokens: 50,
    temperature: 0.3,
    stream: isModelScope, // ModelScope需要流式模式
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });

    const elapsed = Date.now() - t0;

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        status: res.status,
        model: modelId,
        elapsed,
        error: errText.slice(0, 400)
      };
    }

    // 处理流式响应（ModelScope）
    if (isModelScope) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let fullContent = "";
      let fullReasoning = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          // 解析 SSE 格式: data: {...}
          const lines = chunk.split("\n");
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith("data: ")) {
              const data = trimmed.slice(6);
              if (data === "[DONE]") continue;
              try {
                const parsed = JSON.parse(data);
                const delta = parsed.choices?.[0]?.delta;
                if (delta) {
                  if (delta.content) fullContent += delta.content;
                  if (delta.reasoning_content) fullReasoning += delta.reasoning_content;
                }
              } catch (e) {
                // 忽略解析错误
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      const raw = fullReasoning + fullContent;
      const identity = extractModelIdentity(raw);

      return {
        ok: true,
        status: 200,
        model: modelId,
        identity,
        raw_response: raw.slice(0, 200),
        elapsed,
        prompt_tokens: 0, // 流式响应不包含token统计
        completion_tokens: 0, // 添加说明：流式响应不包含token统计
      };
    }

    // 处理非流式响应
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || "";
    const identity = extractModelIdentity(raw);
    const usage = data.usage || {};

    return {
      ok: true,
      status: res.status,
      model: modelId,
      identity,
      raw_response: raw.slice(0, 200),
      elapsed,
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
    };
  } catch (e) {
    return {
      ok: false,
      model: modelId,
      elapsed: Date.now() - t0,
      error: e.message
    };
  }
}

// ──────────────── 批量Ping ────────────────
async function runBatch(env, filterId = null) {
  const config = await getConfig(env);
  const globalKey = await getGlobalKey(env);

  let targets = config.filter((m) => !m.disabled);
  if (filterId) {
    const found = config.find((m) => m.id === filterId);
    if (!found) return { error: "模型不存在" };
    targets = [found];
  }

  if (!targets.length) return { error: "没有可用的已启用模型" };

  const results = await Promise.all(
    targets.map((m) => {
      const key = m.api_key || globalKey;
      if (!key) return Promise.resolve({
        ok: false,
        model: m.model,
        name: m.name,
        error: "未配置 API Key"
      });

      return pingModel(m.base_url, key, m.model, m.custom_prompt).then((r) => {
        r.name = m.name;
        r.custom_name = m.custom_name || "";
        // 更新该模型的 lastPing
        m.lastPing = nowTs();
        return r;
      });
    })
  );

  const id = await saveResult(env, results);
  await kv(env).put("last_trigger_ts", nowTs().toString());
  await setConfig(env, config); // 保存更新后的配置（包含lastPing）

  // 计算下次触发时间
  const cfg = await getScheduleConfig(env);
  let delayMs = cfg.fixedInterval * 60 * 1000;
  if (cfg.mode === "random") {
    const min = cfg.randomMin ?? 50;
    const max = cfg.randomMax ?? 70;
    delayMs = (min + Math.random() * (max - min)) * 60 * 1000;
  }
  await kv(env).put("next_trigger_ts", (nowTs() + delayMs).toString());

  return { ok: true, id, results };
}

// ──────────────── 定时触发 ────────────────
async function handleScheduled(env) {
  const config = await getConfig(env);
  const enabled = config.filter((m) => !m.disabled);
  if (!enabled.length) return;

  const now = nowTs();
  let anyUpdated = false;

  // 检查每个模型的独立定时器
  for (const m of enabled) {
    const lastPing = m.lastPing || 0;
    const intervalMs = (m.interval || 60) * 60 * 1000; // 默认60分钟

    if (now - lastPing >= intervalMs) {
      // 触发单个模型检测
      await runBatch(env, m.id);
      // 更新 lastPing
      m.lastPing = now;
      anyUpdated = true;
    }
  }

  // 如果有模型被检测，保存配置
  if (anyUpdated) {
    await setConfig(env, config);
  }

  // 兼容旧的全局定时器（用于显示下次检测时间）
  const cfg = await getScheduleConfig(env);
  let delayMs = cfg.fixedInterval * 60 * 1000;
  if (cfg.mode === "random") {
    const min = cfg.randomMin ?? 50;
    const max = cfg.randomMax ?? 70;
    delayMs = (min + Math.random() * (max - min)) * 60 * 1000;
  }
  await kv(env).put("next_trigger_ts", (now + delayMs).toString());
}

// ──────────────── API路由 ────────────────
async function apiConfig(req, env) {
  if (req.method === "GET") {
    return jsonResponse({
      config: await getConfig(env),
      global_masked: maskKey(await getGlobalKey(env))
    });
  }
  const body = await req.json().catch(() => ({}));
  if (body.global_api_key !== undefined) await setGlobalKey(env, body.global_api_key);
  if (body.config !== undefined) await setConfig(env, body.config);
  return jsonResponse({ ok: true });
}

async function apiTrigger(req, env, ctx) {
  const config = await getConfig(env);
  if (!config.length) return jsonResponse({ error: "没有配置模型" }, 400);

  const body = await req.json().catch(() => ({}));
  ctx.waitUntil(runBatch(env, body.model_id || null));
  return jsonResponse({ ok: true, msg: "已触发，结果稍后可见" });
}

async function apiLatest(env) {
  const [latest, next, last] = await Promise.all([
    getLatest(env),
    kv(env).get("next_trigger_ts"),
    kv(env).get("last_trigger_ts"),
  ]);
  return jsonResponse({
    latest,
    next_trigger: next ? parseInt(next) : null,
    last_trigger: last ? parseInt(last) : null
  });
}

async function apiLogs(req, env) {
  const limit = parseInt(new URL(req.url).searchParams.get("limit")) || 30;
  return jsonResponse({ logs: await getLogs(env, limit) });
}

async function apiScheduleGet(env) {
  return jsonResponse({ schedule: await getScheduleConfig(env) });
}

async function apiSchedulePost(req, env) {
  const body = await req.json().catch(() => ({}));
  await setScheduleConfig(env, body);
  return jsonResponse({ ok: true });
}

async function apiStats(env) {
  return jsonResponse({ stats: await getStats(env) });
}

// ──────────────── Web界面 ────────────────
function buildPage() {
  // CSS样式
  const css = `
:root{--bg:#0a0a0f;--bg2:#12121a;--bg3:#1a1a25;--border:#2a2a3a;--text:#e8e8f0;--muted:#6b6b88;--green:#00d084;--red:#ff4757;--blue:#4d8dff;--amber:#ffa502;--radius:10px}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh;line-height:1.6}
.container{max-width:1200px;margin:0 auto;padding:20px}
.header{text-align:center;margin-bottom:30px;padding:20px 0;border-bottom:1px solid var(--border)}
.header h1{font-size:28px;margin-bottom:8px;background:linear-gradient(90deg,var(--green),var(--blue));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.header p{color:var(--muted);font-size:14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}
@media(max-width:768px){.grid{grid-template-columns:1fr}}
.card{background:var(--bg2);border:1px solid var(--border);border-radius:var(--radius);padding:20px;margin-bottom:20px}
.card-title{font-size:16px;font-weight:600;margin-bottom:15px;display:flex;align-items:center;gap:8px}
.card-title .icon{font-size:20px}
.stat-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:15px;margin-bottom:20px}
.stat-item{text-align:center;padding:15px;background:var(--bg3);border-radius:var(--radius)}
.stat-value{font-size:24px;font-weight:700;color:var(--green);font-family:monospace}
.stat-label{font-size:12px;color:var(--muted);margin-top:4px}
.input-group{margin-bottom:15px}
.input-group label{display:block;font-size:13px;color:var(--muted);margin-bottom:5px}
.input-group input,.input-group select{width:100%;padding:10px 12px;background:var(--bg3);border:1px solid var(--border);border-radius:6px;color:var(--text);font-size:14px;outline:none;transition:border-color .2s}
.input-group input:focus,.input-group select:focus{border-color:var(--green)}
.btn{padding:10px 20px;border:none;border-radius:6px;font-size:14px;cursor:pointer;transition:all .2s;font-weight:500}
.btn-primary{background:var(--green);color:#000}
.btn-primary:hover{background:#00b874}
.btn-danger{background:var(--red);color:#fff}
.btn-danger:hover{background:#ff3344}
.btn-secondary{background:var(--bg3);color:var(--text);border:1px solid var(--border)}
.btn-secondary:hover{background:var(--border)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.model-item{display:flex;align-items:center;justify-content:space-between;padding:12px;background:var(--bg3);border-radius:8px;margin-bottom:10px;border:1px solid var(--border)}
.model-item.disabled{opacity:.5}
.model-info h4{font-size:14px;margin-bottom:2px}
.model-info p{font-size:12px;color:var(--muted);font-family:monospace}
.model-actions{display:flex;gap:8px;align-items:center}
.toggle{width:44px;height:24px;background:var(--border);border-radius:12px;position:relative;cursor:pointer;transition:background .2s}
.toggle.active{background:var(--green)}
.toggle::after{content:'';position:absolute;width:20px;height:20px;background:#fff;border-radius:50%;top:2px;left:2px;transition:transform .2s}
.toggle.active::after{transform:translateX(20px)}
.result-item{padding:12px;border-radius:8px;margin-bottom:10px;border-left:4px solid var(--border);background:var(--bg3)}
.result-item.success{border-left-color:var(--green)}
.result-item.error{border-left-color:var(--red)}
.result-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
.result-name{font-weight:600;font-size:14px}
.result-status{font-size:11px;padding:2px 8px;border-radius:4px;background:var(--bg2)}
.result-status.success{background:rgba(0,208,132,.2);color:var(--green)}
.result-status.error{background:rgba(255,71,87,.2);color:var(--red)}
.result-identity{font-size:16px;color:var(--green);margin:8px 0;font-weight:500}
.result-meta{font-size:12px;color:var(--muted);font-family:monospace}
.result-error{font-size:12px;color:var(--red);margin-top:6px}
.log-item{padding:10px 12px;background:var(--bg3);border-radius:6px;margin-bottom:8px;font-size:13px}
.log-time{font-size:11px;color:var(--muted);font-family:monospace;margin-bottom:4px}
.log-tags{display:flex;flex-wrap:wrap;gap:6px}
.tag{font-size:11px;padding:3px 8px;border-radius:4px;font-family:monospace}
.tag.ok{background:rgba(0,208,132,.15);color:var(--green)}
.tag.fail{background:rgba(255,71,87,.15);color:var(--red)}
.empty{text-align:center;padding:40px;color:var(--muted)}
.empty-icon{font-size:48px;margin-bottom:10px;opacity:.5}
.tabs{display:flex;gap:4px;margin-bottom:20px;border-bottom:1px solid var(--border);padding-bottom:10px}
.tab{padding:8px 16px;border-radius:6px;cursor:pointer;font-size:14px;transition:all .2s}
.tab:hover{background:var(--bg3)}
.tab.active{background:var(--green);color:#000;font-weight:500}
.tab-content{display:none}
.tab-content.active{display:block}
.preset-select{width:100%;margin-bottom:15px}
.global-key-display{padding:12px;background:var(--bg3);border-radius:6px;font-family:monospace;font-size:13px;color:var(--muted);word-break:break-all;margin-bottom:15px;border:1px solid var(--border)}
.stats-table{width:100%;border-collapse:collapse;font-size:13px}
.stats-table th{text-align:left;padding:10px;color:var(--muted);font-weight:500;border-bottom:1px solid var(--border);font-size:12px}
.stats-table td{padding:10px;border-bottom:1px solid var(--border)}
.stats-table tr:last-child td{border:none}
.rate-bar{height:6px;background:var(--border);border-radius:3px;overflow:hidden;margin-top:4px}
.rate-fill{height:100%;background:var(--green);border-radius:3px}
.rate-fill.low{background:var(--red)}
.rate-fill.mid{background:var(--amber)}
.toast{position:fixed;top:20px;right:20px;padding:12px 20px;border-radius:8px;font-size:14px;z-index:1000;animation:slideIn .3s;box-shadow:0 4px 20px rgba(0,0,0,.3)}
@keyframes slideIn{from{transform:translateX(100%);opacity:0}}
.toast.success{background:rgba(0,208,132,.9);color:#000}
.toast.error{background:rgba(255,71,87,.9);color:#fff}
.toast.info{background:rgba(77,141,255,.9);color:#fff}
.loading{display:inline-block;width:20px;height:20px;border:2px solid var(--border);border-top-color:var(--green);border-radius:50%;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--green);animation:pulse 2s infinite;margin-left:8px}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.5}}
`;

  // HTML内容 - 使用 String.raw 避免模板字符串解析
  const html = String.raw`<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Model Ping Bot - AI模型监控</title>
<style>${css}</style>
</head>
<body>
<div class="container">
<div class="header">
<h1>🤖 Model Ping Bot <span class="status-dot"></span></h1>
<p>AI模型定时监控与状态检测系统</p>
</div>

<div class="stat-grid">
<div class="stat-item">
<div class="stat-value" id="stat-last">—</div>
<div class="stat-label">上次检测</div>
</div>
<div class="stat-item">
<div class="stat-value" id="stat-next">—</div>
<div class="stat-label">下次检测</div>
</div>
<div class="stat-item">
<div class="stat-value" id="stat-rate">—</div>
<div class="stat-label">成功率</div>
</div>
<div class="stat-item">
<div class="stat-value" id="stat-avg">—</div>
<div class="stat-label">平均延迟</div>
</div>
</div>

<div class="tabs">
<div class="tab active" data-tab="models">📋 模型管理</div>
<div class="tab" data-tab="results">📊 检测结果</div>
<div class="tab" data-tab="logs">📜 历史日志</div>
<div class="tab" data-tab="stats">📈 统计分析</div>
</div>

<!-- 模型管理 -->
<div class="tab-content active" id="tab-models">
<div class="card">
<div class="card-title"><span class="icon">🔑</span> 全局 API Key</div>
<div class="global-key-display" id="global-key-display">加载中...</div>
<div class="input-group">
<label>设置全局 API Key（可选，所有模型共用）</label>
<input type="password" id="global-key-input" placeholder="输入全局 API Key">
</div>
<button class="btn btn-primary" onclick="saveGlobalKey()">保存全局 Key</button>
</div>

<div class="card">
<div class="card-title"><span class="icon">➕</span> 添加模型</div>
<div class="input-group">
<label>模型名称（给自己看的）</label>
<input type="text" id="model-name" placeholder="例如：Qwen3-30B">
</div>
<div class="input-group">
<label>API 服务商预设</label>
<select id="preset-select" onchange="applyPreset()">
<option value="">— 选择服务商 —</option>
<option value="modelscope">ModelScope（阿里云）</option>
<option value="dashscope">DashScope（通义千问）</option>
<option value="siliconflow">SiliconFlow（硅基流动）</option>
<option value="openrouter">OpenRouter</option>
<option value="custom">自定义</option>
</select>
</div>
<div class="input-group">
<label>Base URL</label>
<input type="text" id="model-url" placeholder="https://api.example.com/v1">
</div>
<div class="input-group">
<label>模型 ID</label>
<input type="text" id="model-id" placeholder="例如：Qwen/Qwen3-30B-A3B">
</div>
<div class="input-group">
<label>专用 API Key（留空使用全局）</label>
<input type="password" id="model-key" placeholder="可选">
</div>
        <div class="input-group">
          <label>自定义提示词（可选，默认："你是什么模型？"）</label>
          <input type="text" id="model-prompt" placeholder="你是什么模型？">
        </div>
        <div class="input-group">
          <label>检测间隔（分钟，5-1440，默认60）</label>
          <input type="number" id="model-interval" value="60" min="5" max="1440">
        </div>
        <button class="btn btn-primary" onclick="addModel()">添加模型</button>
</div>

<div class="card">
<div class="card-title" style="display:flex;justify-content:space-between;align-items:center">
<span><span class="icon">📋</span> 已配置模型</span>
<button class="btn btn-primary" onclick="triggerAll()" id="btn-trigger-all">
⚡ 立即检测全部
</button>
</div>
<div id="model-list">
<div class="empty">
<div class="empty-icon">📭</div>
暂无模型，请在上方添加
</div>
</div>
</div>
</div>

<!-- 检测结果 -->
<div class="tab-content" id="tab-results">
<div class="card">
<div class="card-title"><span class="icon">📊</span> 最新检测结果</div>
<div id="latest-results">
<div class="empty">
<div class="empty-icon">⏳</div>
暂无检测结果
</div>
</div>
<div style="text-align:right;margin-top:10px;font-size:12px;color:var(--muted)" id="latest-time"></div>
</div>
</div>

<!-- 历史日志 -->
<div class="tab-content" id="tab-logs">
<div class="card">
<div class="card-title"><span class="icon">📜</span> 检测历史（最近30次）</div>
<div id="log-list">
<div class="empty">
<div class="empty-icon">📭</div>
暂无历史记录
</div>
</div>
</div>
</div>

<!-- 统计分析 -->
<div class="tab-content" id="tab-stats">
<div class="card">
<div class="card-title"><span class="icon">📈</span> 模型统计（最近100次）</div>
<div id="stats-content">
<div class="empty">
<div class="empty-icon">📊</div>
暂无统计数据
</div>
</div>
</div>
</div>
</div>

<script>
// API 预设配置
const presets = {
  modelscope: { url: 'https://api-inference.modelscope.cn/v1', model: 'Qwen/Qwen3-30B-A3B' },
  dashscope: { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
  siliconflow: { url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-30B-A3B' },
  openrouter: { url: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-30b-a3b:free' }
};

function applyPreset() {
  const preset = document.getElementById('preset-select').value;
  if (presets[preset]) {
    document.getElementById('model-url').value = presets[preset].url;
    document.getElementById('model-id').value = presets[preset].model;
  }
}

// Toast通知
function toast(msg, type = 'info') {
  const div = document.createElement('div');
  div.className = 'toast ' + type;
  div.textContent = msg;
  document.body.appendChild(div);
  setTimeout(() => div.remove(), 3000);
}

// API调用
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  return r.json();
}

// 时间格式化
function fmtAgo(ts) {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 60000) return '刚刚';
  if (d < 3600000) return Math.floor(d/60000) + ' 分钟前';
  if (d < 86400000) return Math.floor(d/3600000) + ' 小时前';
  return Math.floor(d/86400000) + ' 天前';
}

function fmtCountdown(ts) {
  if (!ts) return '—';
  const d = ts - Date.now();
  if (d <= 0) return '即将触发';
  if (d < 60000) return Math.floor(d/1000) + ' 秒后';
  return '约 ' + Math.floor(d/60000) + ' 分钟后';
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('zh-CN');
}

// 保存全局Key
async function saveGlobalKey() {
  const key = document.getElementById('global-key-input').value.trim();
  if (!key) { toast('请输入 API Key', 'error'); return; }
  await api('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ global_api_key: key })
  });
  document.getElementById('global-key-input').value = '';
  toast('全局 Key 已保存', 'success');
  loadConfig();
}

// 添加模型
async function addModel() {
  const name = document.getElementById('model-name').value.trim();
  const url = document.getElementById('model-url').value.trim();
  const modelId = document.getElementById('model-id').value.trim();
  const key = document.getElementById('model-key').value.trim();
  const prompt = document.getElementById('model-prompt').value.trim();
  const interval = parseInt(document.getElementById('model-interval').value) || 60;

  if (!name || !url || !modelId) {
    toast('请填写完整信息', 'error');
    return;
  }

  const data = await api('/api/config');
  const arr = data.config || [];
  arr.push({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name, base_url: url, model: modelId,
    api_key: key, custom_prompt: prompt, interval: interval
  });

  await api('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: arr })
  });

  toast('模型已添加: ' + name, 'success');
  document.getElementById('model-name').value = '';
  document.getElementById('model-url').value = '';
  document.getElementById('model-id').value = '';
  document.getElementById('model-key').value = '';
  document.getElementById('model-prompt').value = '';
  document.getElementById('model-interval').value = '60';
  loadConfig();
}

// 删除模型
async function deleteModel(id) {
  if (!confirm('确认删除此模型？')) return;
  const data = await api('/api/config');
  const arr = (data.config || []).filter(m => m.id !== id);
  await api('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: arr })
  });
  toast('模型已删除', 'success');
  loadConfig();
}

// 切换模型启用状态
async function toggleModel(id) {
  const data = await api('/api/config');
  const arr = (data.config || []).map(m =>
    m.id === id ? { ...m, disabled: !m.disabled } : m
  );
  await api('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: arr })
  });
  loadConfig();
}

// 测试单个模型
async function testModel(id) {
  toast('正在测试...', 'info');
  await api('/api/trigger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model_id: id })
  });
  toast('测试已发送', 'success');
  setTimeout(loadLatest, 3000);
}

// 触发全部检测
async function triggerAll() {
  const btn = document.getElementById('btn-trigger-all');
  btn.disabled = true;
  btn.textContent = '检测中...';
  toast('正在检测所有模型...', 'info');
  await api('/api/trigger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  toast('检测已触发', 'success');
  btn.disabled = false;
  btn.textContent = '⚡ 立即检测全部';
  setTimeout(() => { loadLatest(); loadLogs(); }, 3000);
}

// Escape HTML to prevent XSS
function escapeHtml(text) {
  if (!text) return '';
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 加载配置
async function loadConfig() {
  const data = await api('/api/config');
  document.getElementById('global-key-display').textContent = data.global_masked;

  const list = document.getElementById('model-list');
  if (!data.config || !data.config.length) {
    list.innerHTML = '<div class="empty"><div class="empty-icon">📭</div>暂无模型，请在上方添加</div>';
    return;
  }

  const html = data.config.map(function(m) {
    var disabledClass = m.disabled ? 'disabled' : '';
    var toggleClass = m.disabled ? '' : 'active';
    var intervalText = m.interval ? '检测间隔: ' + m.interval + '分钟' : '检测间隔: 60分钟';
    var lastPingText = m.lastPing ? ' · 上次: ' + fmtAgo(m.lastPing) : '';
    return '<div class="model-item ' + disabledClass + '">' +
    '<div class="model-info"><h4>' + escapeHtml(m.name) + '</h4><p>' + escapeHtml(m.model) + '</p><p style="font-size:11px;color:var(--muted);margin-top:4px;">' + intervalText + lastPingText + '</p></div>' +
    '<div class="model-actions">' +
    '<div class="toggle ' + toggleClass + '" onclick="toggleModel(&quot;' + m.id + '&quot;)"></div>' +
    '<button class="btn btn-secondary" onclick="testModel(&quot;' + m.id + '&quot;)">测试</button>' +
    '<button class="btn btn-danger" onclick="deleteModel(&quot;' + m.id + '&quot;)">删除</button>' +
    '</div>' +
    '</div>';
  }).join('');
  list.innerHTML = html;
}

// 加载最新结果
async function loadLatest() {
  const data = await api('/api/latest');
  document.getElementById('stat-last').textContent = fmtAgo(data.last_trigger);
  document.getElementById('stat-next').textContent = fmtCountdown(data.next_trigger);

  const box = document.getElementById('latest-results');
  if (!data.latest || !data.latest.results) {
    box.innerHTML = '<div class="empty"><div class="empty-icon">⏳</div>暂无检测结果</div>';
    return;
  }

  const okList = data.latest.results.filter(function(r) { return r.ok; });
  const total = data.latest.results.length;
  document.getElementById('stat-rate').textContent = total ? Math.round(okList.length/total*100) + '%' : '—';
  document.getElementById('stat-avg').textContent = okList.length ?
    Math.round(okList.reduce(function(a,r) { return a+r.elapsed; }, 0)/okList.length) + 'ms' : '—';

  const resultsHtml = data.latest.results.map(function(r) {
    var okContent = r.ok ?
      '<div class="result-identity">"' + escapeHtml(r.identity) + '"</div>' +
      '<div class="result-meta">' + r.elapsed + 'ms · ' + r.prompt_tokens + '+' + r.completion_tokens + ' tokens</div>' :
      '<div class="result-error">' + escapeHtml(r.error || '未知错误') + '</div>' +
      '<div class="result-meta">' + (r.elapsed || 0) + 'ms</div>';
    return '<div class="result-item ' + (r.ok ? 'success' : 'error') + '">' +
      '<div class="result-header">' +
        '<span class="result-name">' + escapeHtml(r.name || r.model) + '</span>' +
        '<span class="result-status ' + (r.ok ? 'success' : 'error') + '">' + (r.ok ? '成功' : '失败') + '</span>' +
      '</div>' + okContent + '</div>';
  }).join('');
  box.innerHTML = resultsHtml;

  document.getElementById('latest-time').textContent = '检测时间: ' + fmtTime(data.latest.ts);
}

// 加载日志
async function loadLogs() {
  const data = await api('/api/logs?limit=30');
  const box = document.getElementById('log-list');
  if (!data.logs || !data.logs.length) {
    box.innerHTML = '<div class="empty"><div class="empty-icon">📭</div>暂无历史记录</div>';
    return;
  }

  const logsHtml = data.logs.map(function(log) {
    var okCount = log.results.filter(function(r) { return r.ok; }).length;
    var total = log.results.length;
    return '<div class="log-item">' +
      '<div class="log-time">' + fmtTime(log.ts) + '</div>' +
      '<div class="log-tags">' +
        '<span class="tag ok">成功: ' + okCount + '</span>' +
        '<span class="tag fail">失败: ' + (total - okCount) + '</span>' +
      '</div>' +
    '</div>';
  }).join('');
  box.innerHTML = logsHtml;
}

// 加载统计
async function loadStats() {
  const data = await api('/api/stats');
  const box = document.getElementById('stats-content');
  if (!data.stats || !data.stats.length) {
    box.innerHTML = '<div class="empty"><div class="empty-icon">📊</div>暂无统计数据</div>';
    return;
  }

  const statsHtml = data.stats.map(function(s) {
    var rc = s.successRate >= 90 ? '' : s.successRate >= 60 ? 'mid' : 'low';
    return '<tr>' +
      '<td>' + escapeHtml(s.name) + '</td>' +
      '<td>' + s.total + '</td>' +
      '<td>' + s.successRate + '%<div class="rate-bar"><div class="rate-fill ' + rc + '" style="width:' + s.successRate + '%"></div></div></td>' +
      '<td>' + (s.avgMs ? s.avgMs + 'ms' : '—') + '</td>' +
      '<td>' + (s.tokens || 0) + '</td>' +
    '</tr>';
  }).join('');
  box.innerHTML = '<table class="stats-table"><thead><tr><th>模型</th><th>总次数</th><th>成功率</th><th>平均延迟</th><th>总Token</th></tr></thead><tbody>' + statsHtml + '</tbody></table>';
}

// Tab切换
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('tab-' + tab.dataset.tab).classList.add('active');
  });
});

// 自动刷新
function startAutoRefresh() {
  setInterval(() => {
    loadLatest();
    loadLogs();
  }, 30000);
}

// 初始化
async function init() {
  await loadConfig();
  await loadLatest();
  await loadLogs();
  await loadStats();
  startAutoRefresh();
}

init();
</script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" }
  });
}

// ──────────────── 错误页面 ────────────────
const NO_KV_PAGE = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<title>配置错误</title>
<style>
body{background:#0a0a0f;color:#e8e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.box{text-align:center;max-width:500px;padding:30px;border:1px solid #2a2a3a;border-radius:10px}
h2{color:#ff4757;margin-bottom:15px}
p{color:#6b6b88;line-height:1.8}
code{background:#1a1a25;padding:4px 12px;border-radius:6px;font-family:monospace;color:#00d084}
</style>
</head>
<body>
<div class="box">
<h2>⚠️ 需要绑定 KV 命名空间</h2>
<p>请在 Cloudflare Dashboard → Worker → 设置 → 变量中，绑定 KV 命名空间：<br><br>
<code>LOGS</code><br><br>
绑定后刷新页面即可。</p>
</div>
</body>
</html>`;

// ──────────────── Worker 入口 ────────────────
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return corsResponse();

    // 检查KV绑定
    if (!env.LOGS) {
      return new Response(NO_KV_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 路由
    if (path === "/" || path === "") return buildPage();
    if (path === "/api/config") return apiConfig(request, env);
    if (path === "/api/trigger") return apiTrigger(request, env, ctx);
    if (path === "/api/latest") return apiLatest(env);
    if (path === "/api/logs") return apiLogs(request, env);
    if (path === "/api/stats") return apiStats(env);
    if (path === "/api/schedule") {
      if (request.method === "POST") return apiSchedulePost(request, env);
      return apiScheduleGet(env);
    }

    return jsonResponse({ error: "not found" }, 404);
  },

  // Cron 定时触发
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },
};
