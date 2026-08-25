#!/usr/bin/env node
// Apollo HTTP API 客户端 — skill 共享 helper（node 单文件版）
//
// 替代原 apollo.sh：bash source 会被企业透明加密软件拦截，但 node 在白名单内
// 可直接执行被加密的 .js 文件。同时省去对 curl/jq 的外部依赖。
//
// 用法（在 SKILL.md 的 Bash 工具块里）：
//   node "$HAIKIT_DIR/skills/_lib/apollo.js" get_app_by_ssh_url "$ssh_url"
//
// 退出码约定（与原 apollo.sh 一致）：
//   0 成功 — data 字段以紧凑 JSON 输出到 stdout
//   1 业务错误 — Apollo code != 0，message 写到 stderr
//   2 401 token 失效
//   3 未配置 APOLLO_BASE_URL 或 APOLLO_API_TOKEN
//   4 网络错误或异常 HTTP 状态码
//   5 参数错误 / 未知命令

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { URL } = require('url');

// ── 凭证解析（多来源回落）────────────────────────────
//
// 为什么不只读 process.env：进程环境是**启动时的快照**。用户跑完 setup 写入
// OS 环境变量后，已在运行的 Claude Code / Codex 读不到新值，表现为
// 「明明配了却报未配置」。apollo.js 每次都是新进程，可现场从权威来源重读，
// 绕过父进程的陈旧快照。
//
// 顺序（先命中先用，两个键必须同时齐备才算命中）：
//   1. process.env                  正常路径，零开销
//   2. OS 用户级环境变量（现场重读） Windows 注册表 / shell rc —— 解决陈旧快照
//   3. ~/.claude/settings.json      env 字段，兼容未迁移的老用户
//   4. ~/.codex/config.toml         [shell_environment_policy.set]，同上

const KEYS = ['APOLLO_BASE_URL', 'APOLLO_API_TOKEN'];

function homeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function readFileSafe(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/** 现场重读 OS 用户级环境变量，不依赖当前进程环境 */
function readOsEnv() {
  const out = {};
  if (process.platform === 'win32') {
    // reg query 比起 PowerShell 启动开销小得多
    for (const k of KEYS) {
      const r = spawnSync('reg', ['query', 'HKCU\\Environment', '/v', k], { encoding: 'utf8' });
      if (r.status !== 0 || !r.stdout) continue;
      const m = r.stdout.match(new RegExp(`${k}\\s+REG(?:_EXPAND)?_SZ\\s+(.*)`));
      if (m) out[k] = m[1].trim();
    }
    return out;
  }
  // macOS/Linux：读 shell rc 里的 export（haikit-config.js 写在带标记的块内）
  for (const rc of ['.zshrc', '.bashrc']) {
    const raw = readFileSafe(path.join(homeDir(), rc));
    if (!raw) continue;
    for (const k of KEYS) {
      if (out[k]) continue;
      const m = raw.match(new RegExp(`^\\s*export\\s+${k}=(?:'([^']*)'|"([^"]*)"|(\\S+))`, 'm'));
      if (m) out[k] = String(m[1] ?? m[2] ?? m[3] ?? '').trim();
    }
  }
  return out;
}

/** 回落：Claude Code 的 settings.json → env */
function readClaudeSettings() {
  const raw = readFileSafe(path.join(homeDir(), '.claude', 'settings.json'));
  if (!raw) return {};
  let env;
  try {
    env = (JSON.parse(raw) || {}).env || {};
  } catch {
    return {}; // 配置坏了不该让 skill 崩，交由后续「未配置」提示兜住
  }
  const out = {};
  for (const k of KEYS) if (env[k]) out[k] = String(env[k]);
  return out;
}

/** 回落：Codex 的 config.toml → [shell_environment_policy.set] */
function readCodexConfig() {
  const codexHome = process.env.CODEX_HOME || path.join(homeDir(), '.codex');
  const raw = readFileSafe(path.join(codexHome, 'config.toml'));
  if (!raw) return {};
  const out = {};
  let inSet = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      inSet = /^\s*\[\s*shell_environment_policy\.set\s*\]/.test(line);
      continue;
    }
    if (!inSet) continue;
    const m = line.match(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=\s*"([^"]*)"/);
    if (!m) continue;
    const k = m[1] || m[2];
    if (KEYS.includes(k) && !out[k]) out[k] = m[3];
  }
  return out;
}

/**
 * 返回 { baseUrl, token, source }。source 仅用于诊断提示，绝不含 token 明文。
 * 两个键必须来自同一来源，避免 URL 与 token 来自不同配置而错配。
 *
 * 顺序上 OS 环境变量**先于** process.env：后者是父进程启动时的快照，
 * setup 更新凭证后它会变成陈旧值，若优先采用就会拿旧 token 去请求而报
 * 「token 已失效」——那恰好是本回落机制要消除的故障。OS 环境变量是 setup
 * 的写入目标，永远是权威值。
 */
function resolveCredentials() {
  const sources = [
    ['OS 用户级环境变量', readOsEnv],
    [
      '进程环境变量',
      () => ({
        APOLLO_BASE_URL: process.env.APOLLO_BASE_URL,
        APOLLO_API_TOKEN: process.env.APOLLO_API_TOKEN,
      }),
    ],
    ['~/.claude/settings.json', readClaudeSettings],
    ['~/.codex/config.toml', readCodexConfig],
  ];
  for (const [name, fn] of sources) {
    let v = {};
    try {
      v = fn() || {};
    } catch {
      continue;
    }
    if (v.APOLLO_BASE_URL && v.APOLLO_API_TOKEN) {
      return { baseUrl: v.APOLLO_BASE_URL, token: v.APOLLO_API_TOKEN, source: name };
    }
  }
  return { baseUrl: '', token: '', source: null };
}


// ── 命令注册表 ────────────────────────────────────────
// 每项：endpoint + 必填参数顺序（按 CLI 参数顺序映射成 form 字段）
const COMMANDS = {
  verify_token: {
    endpoint: '/apollo/api/PluginOpenApiRpc/verifyToken.json',
    params: [],
  },
  get_app_by_ssh_url: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getAppByGitSshUrl.json',
    params: ['sshUrl'],
  },
  parse_work_item_link: {
    endpoint: '/apollo/api/PluginOpenApiRpc/parseWorkItemLink.json',
    params: ['link'],
  },
  create_branch: {
    endpoint: '/apollo/api/PluginOpenApiRpc/createBranch.json',
    // appId / projectId / taskType / branchPath / sourceBranchInfo / workItemId
    // workOrders 由 helper 自动从 workItemId 包装成 ["xxx"] JSON 字符串
    params: ['appId', 'projectId', 'taskType', 'branchPath', 'sourceBranchInfo', 'workItemId'],
    transform(form) {
      const id = form.workItemId;
      delete form.workItemId;
      form.workOrders = JSON.stringify([id]);
      return form;
    },
  },
  get_quality_gate_result: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getQualityGateResult.json',
    params: ['appId', 'branchPath'],
  },
  get_jenkins_log: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getJenkinsLog.json',
    params: ['appId', 'branchPath'],
  },
  start_quality_scan: {
    endpoint: '/apollo/api/PluginOpenApiRpc/startQualityScan.json',
    params: ['appId', 'branchPath'],
  },
  get_branch_task_info: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getTaskInfoByBranchPath.json',
    params: ['appId', 'branchPath'],
  },
  get_doing_sprint: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getDoingSprintByProjectId.json',
    params: ['projectId'],
  },
  get_release_branch: {
    endpoint: '/apollo/api/PluginOpenApiRpc/getReleaseByAppAndSprint.json',
    params: ['appId', 'sprintId'],
  },
  create_mr: {
    endpoint: '/apollo/api/PluginOpenApiRpc/createMrForBranch.json',
    params: ['appId', 'sourceBranch', 'targetBranch'],
    // title / description 为可选位置参数（4、5）
    optionalParams: ['title', 'description'],
  },
  complete_dev_self_test: {
    endpoint: '/apollo/api/PluginOpenApiRpc/devSelfTestComplete.json',
    params: ['appId', 'branchPath', 'testReportUrls', 'testPass'],
  },
};

// ── 工具函数 ──────────────────────────────────────────

function die(code, msg) {
  if (msg) process.stderr.write(msg + '\n');
  process.exit(code);
}

function buildForm(spec, argv) {
  const form = {};
  const total = spec.params.length;
  if (argv.length < total) {
    die(5, `参数不足：命令 ${argv0 || ''} 需要 ${total} 个参数，实际 ${argv.length}\n` +
           `期望顺序：${spec.params.join(', ')}`);
  }
  spec.params.forEach((name, i) => {
    form[name] = argv[i];
  });
  if (spec.optionalParams) {
    spec.optionalParams.forEach((name, i) => {
      const v = argv[total + i];
      if (v !== undefined && v !== '') form[name] = v;
    });
  }
  if (typeof spec.transform === 'function') {
    return spec.transform(form);
  }
  return form;
}

// 模拟 curl -G + --data-urlencode：POST 请求，但参数走 query string
// （与原 apollo.sh 行为一致 —— MiniWebx 不解析 JSON body，必须 query 形式）
function buildUrl(baseUrl, endpoint, form) {
  const u = new URL(endpoint, baseUrl);
  for (const [k, v] of Object.entries(form)) {
    u.searchParams.append(k, v);
  }
  return u;
}

function request(url, token) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Length': 0,
        },
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.end();
  });
}

// ── 主流程 ────────────────────────────────────────────

let argv0 = '';

async function main() {
  const [, , cmd, ...rest] = process.argv;

  if (!cmd || cmd === '-h' || cmd === '--help') {
    process.stdout.write(
      'Usage: node apollo.js <command> [args...]\n\n' +
      'Available commands:\n' +
      Object.entries(COMMANDS)
        .map(
          ([name, spec]) =>
            `  ${name}  ${(spec.params || []).join(' ')}` +
            (spec.optionalParams ? ` [${spec.optionalParams.join('] [')}]` : '')
        )
        .join('\n') +
      '\n'
    );
    process.exit(cmd ? 0 : 5);
  }

  argv0 = cmd;
  const spec = COMMANDS[cmd];
  if (!spec) {
    die(5, `未知命令：${cmd}`);
  }

  // verify_token 支持带 baseUrl/token 参数（用于 setup 阶段还没写入 env 的场景）
  let baseUrl = '';
  let token = '';
  let credSource = null;
  let form;

  if (cmd === 'verify_token' && rest.length === 2) {
    baseUrl = rest[0];
    token = rest[1];
    credSource = '命令行参数';
    form = {};
  } else {
    const c = resolveCredentials();
    baseUrl = c.baseUrl;
    token = c.token;
    credSource = c.source;
    form = buildForm(spec, rest);
  }

  if (!baseUrl || !token) {
    die(
      3,
      '未找到 Apollo 凭证（已依次检查：进程环境变量、OS 用户级环境变量、' +
        '~/.claude/settings.json、~/.codex/config.toml）。\n' +
        '请运行 haikit-setup 完成配置（Claude Code: /haikit-setup；Codex: $haikit-setup）。'
    );
  }

  baseUrl = baseUrl.replace(/\/$/, '');
  const url = buildUrl(baseUrl, spec.endpoint, form);

  let res;
  try {
    res = await request(url, token);
  } catch (err) {
    die(4, `网络请求失败：${err.message}（${spec.endpoint}）`);
  }

  if (res.status === 401) {
    // 带上来源，便于区分「配错了哪一份」——多来源回落后这点尤其重要
    die(
      2,
      `Apollo token 已失效或被撤销（凭证来源：${credSource}）。\n` +
        '请去 haiflow 个人设置重新生成 API Token，再运行 haikit-setup 更新' +
        '（Claude Code: /haikit-setup；Codex: $haikit-setup）。'
    );
  }
  if (res.status !== 200) {
    die(4, `Apollo 返回异常 HTTP 状态码：${res.status}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch (e) {
    die(4, 'Apollo 响应格式错误（非 JSON）');
  }

  if (parsed.code === undefined || parsed.code === null) {
    die(4, 'Apollo 响应格式错误（缺 code 字段）');
  }

  if (parsed.code !== 0 && parsed.code !== '0') {
    die(1, parsed.message || `Apollo 业务错误（code=${parsed.code}）`);
  }

  const data = parsed.data;
  if (data == null) {
    // 与 jq -c .data 在 null 时输出 "null" 不同 —— 这里输出空，让 skill 用 [[ -z ]] 判空
    process.exit(0);
  }
  if (typeof data === 'string') {
    process.stdout.write(data);
  } else {
    process.stdout.write(JSON.stringify(data));
  }
  process.exit(0);
}

main().catch((err) => {
  die(4, `未捕获错误：${err && err.message ? err.message : String(err)}`);
});
