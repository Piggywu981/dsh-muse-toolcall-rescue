# dsh-muse-toolcall-rescue

[![npm version](https://img.shields.io/npm/v/dsh-muse-toolcall-rescue)](https://www.npmjs.com/package/dsh-muse-toolcall-rescue)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)

DeepSeek Harness (DSH) 插件：修复 Muse 模型把工具调用写成可见 XML 文本的问题，让这些调用能被当成真正的工具调用执行。

## 这是什么问题

部分 Muse 路由没有走原生结构化 `tool_calls` 通道，而是把工具调用以 `atem:` / `antml:` 形式的 XML 拼在回复正文里。Harness 无法把正文当工具调用解析，于是界面上直接显示一坨原始标记，调用也不会执行（属性还经常用反引号而不是引号，进一步破坏 XML 解析）。

其他模型通常走 API 原生通道并经过对齐训练，基本不会出现这种泄漏，所以它看起来像是 Muse 独有的问题。

## 工作原理

插件分两层，互相兜底：

1. **预防**：注入一段系统提示（`tool-calling:native-only`），要求模型只能通过原生工具调用通道调用工具，正文里永远不写工具调用标记。
2. **救援**：通过 `llm/stream` waterfall 监听流式输出，增量扫描文本块。一旦发现完整的泄漏段落（wrapper 或裸 invoke 形式，容忍反引号属性），就解析参数、按已声明的工具 schema 强转类型（number / integer / boolean / array / object），把泄漏标记从正文中去掉，并以原生 `tool-call` 块重新发出，同时把结束原因改写为 `tool-calls`。

安全规则：

- 只对 `provider/model` 匹配 `modelPattern`（默认 `muse`，不区分大小写）的路由生效，其他模型完全透传。
- 泄漏调用的工具名必须在本次请求声明的工具列表里；若 invoke 名不是声明的工具（例如模型把通道名 `commentary` 写成了工具名），则只有当参数名（做 `path` → `file_path` 等常见别名后）能唯一匹配某个声明工具的 schema 且满足必填项时才推断执行；无法唯一匹配或解析失败的段落原样留作正文，不执行、不丢内容。
- 普通文本保持实时流式输出，只短暂扣留可能长成标记的后缀和疑似泄漏段内部。
- 流被中断时绝不伪造执行，未闭合内容原样吐回。
- 救回的调用使用全局唯一 id（递增序号 + 随机后缀），避免跨轮/跨重试重复导致 provider 报重复 `function_call_output` 或孤儿 `tool_use`。

## 安装

### 方式一：npm（发布后）

```bash
npm install dsh-muse-toolcall-rescue
```

然后在 DSH 插件管理中以该包名安装 bundle（`install_bundle` 目标填 `dsh-muse-toolcall-rescue`）。

### 方式二：GitHub 源码

```bash
git clone https://github.com/Piggywu981/dsh-muse-toolcall-rescue.git
```

在 DSH 插件管理中以本地目录路径安装 bundle（`install_bundle` 目标填克隆目录的绝对路径）。无需额外依赖或构建步骤。

## 配置

在插件行的 `config` 中设置（默认值见 `cordis.patch.yml`）：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 整体开关 |
| `rescueToolCalls` | `true` | 流式救援层开关 |
| `promptGuard` | `true` | 系统提示预防段开关 |
| `modelPattern` | `muse` | 对 `provider/model` 匹配的正则（非法时按字面匹配）；填 `.*` 对所有模型生效 |

更细的说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 故障排查

- **仍然看到原始标记**：确认模型路由命中 `modelPattern`，且插件已启用；也可以临时把 `modelPattern` 改宽（例如 `.*`）验证是否是路由命名不匹配。
- **历史会话报重复 `call_id` / 孤儿 `tool_use`**：那通常是旧版本（固定 id `call-rescued-1`）写进会话历史的记录，无法通过插件修复已有历史；开启新会话使用 1.0.1 之后就不会再产生新重复。
- **想完全停用**：在插件页关闭，或把 `enabled` 设为 `false`。

## 开发

```bash
node --test index.test.mjs
```

测试覆盖：截图式反引号泄漏还原、antml wrapper 及参数类型强转、未知工具留作正文、小步流式分片、端到端 `llm/stream` 救援、非目标模型透传、跨流 id 唯一性回归。

发布（维护者）：登录 npm 后在仓库目录执行 `npm publish`；`prepublishOnly` 会自动跑测试。

## 文件结构

```
index.js            插件实现（扫描器、解析器、两层机制）
index.test.mjs      测试（node:test，零依赖）
cordis.patch.yml    DSH bundle 声明与默认配置
locale/             en / zh 插件元数据
icon.svg            插件图标
docs/DETAIL.md      行为与安全规则细则
package.json        npm 发行清单
```

## 许可

MIT，见 [LICENSE](LICENSE)。
