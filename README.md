<p align="center">
  <img src="./icon.svg" width="64" height="64" alt="Ruimember icon" />
</p>

<h1 align="center">Ruimember</h1>

<p align="center">
  DeepSeek Harness 的<strong>输入框流光预测 + 长期记忆</strong>插件（交互灵感来自 Codex Composer Predictions）
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-%5E0.3.0--rc.4-3b82f6" alt="DSH Engine" />
  <img src="https://img.shields.io/badge/License-MIT-22c55e" alt="MIT License" />
</p>

---

## 这是什么？

**Ruimember** 是 DeepSeek Harness（DSH）底部那个带记忆的流光输入框本身。每当 Agent 完成一轮回复且输入框为空时，它会在占位处以一条带彩色流光动画的浅色虚影浮现出你最可能发送的下一句话；同时把未被采纳的差异与你的长期偏好沉淀为全局 / 项目级 Markdown 记忆，让预测与主对话越用越懂你。

- 按 `Tab` 或 `Enter` 仅将建议写入草稿，**不会自动发送**；
- 开始输入时建议立即隐藏，清空草稿后会重新出现；
- 长期记忆纯本地存储于 `~/.dsh/memory/MEMORIES.md`，随时可直接阅读和编辑。

## 核心特性

- **流光输入预测**：在空输入框占位位置渲染单行彩色渐变流光建议（遵守系统 `prefers-reduced-motion` 减弱动态效果），右侧附带 `Tab / Enter` 键帽提示；仅在回合真正结束且无排队消息、无附件、无待处理交互时显示。
- **「流光输入框本身」身份与所见边界**：明确区分用户、编程助手与输入框三方分工——它就是底部输入框本身，没有任何自行输入、修改草稿或发送的能力，只能浮现待采纳建议；默认开启轻量推理（`reasoningEffort: low`），会结合最近对话（超长截断时保留首条用户请求）、图片/附件占位以及助手**最近一轮的极简工具调用摘要**替用户把关（盯紧漏步骤、缺验证、越界乱改与不可逆风险，护短但不瞎抬杠）。
- **未采纳自动学习**：展示过建议但你最终发送了另一条不同消息时，Host 静默比较差异，将分析结果写入 `~/.dsh/memory/candidates/<SESSIONID>/<UUID>.md`。
- **定时整理与防口癖污染**：默认每 30 分钟检查新候选并整理进 `~/.dsh/memory/MEMORIES.md`（支持新增、合并更新与删除）。测试/玩梗/情绪吐槽默认归为情境性不泛化；`[语气]`、`[表达指纹]`、`[原话]` 需跨多个会话/多份候选印证才允许转正，避免偶发口癖变成全局口头禅。
- **项目隔离与受众隔离**：按 Git 仓库根识别项目，同一仓库的 linked worktree 共用项目记忆，跨项目不泄漏；注入给主对话 Agent 时自动过滤掉预测器专用的 `[语气]`、`[表达指纹]`、`[禁忌]`、`[原话]`，避免主助手模仿用户口癖。
- **内置 `memory` 工具**：向主 Agent 注册 `memory` 工具（支持 `list`、`search`、`add`、`remove`），当你明确要求“以后记住…”时可直接更新 `MEMORIES.md`。

## 工作原理

```mermaid
flowchart LR
  A["Agent 回合结束 & 输入框为空"] --> B["POST /plugins/ruimember/predict"]
  B --> C["展示单行彩色流光虚影"]
  C -->|"按 Tab / Enter"| D["写入草稿（由用户自行发送）"]
  C -->|"直接发送不同内容"| E["未采纳差异分析"]
  E --> F["candidates/&lt;session&gt;/&lt;uuid&gt;.md"]
  F -->|"定时整理（默认 30 分钟）"| G["~/.dsh/memory/MEMORIES.md"]
  G -->|"完整记忆（含风格画像）"| B
  G -->|"过滤口癖类后注入"| H["主对话 Agent System Prompt"]
```

## 安装与使用

### 安装

1. 克隆本仓库到本地：

   ```bash
   git clone https://github.com/rinoux/dsh-ruimember.git
   ```

2. 打开 DeepSeek Harness，进入 **Plugins**，选择通过本地目录安装刚刚克隆的 `dsh-ruimember` 目录并启用 **Ruimember**。

### 日常使用

1. 在任意会话里与 Agent 正常对话。
2. Agent 停下并回到空闲后，等待片刻，空输入框内会出现流光建议。
3. 按 `Tab` 或 `Enter` 将建议放入草稿继续编辑或发送；或直接输入你自己的消息（未采纳的差异会静默进入候选目录）。
4. 需要让 Agent 长期记住某条规范、验收方式或流程时，直接告诉它即可（由 `memory` 工具直接写入 `MEMORIES.md`）。

关闭插件会停用预测、反馈分析、记忆注入与定时整理；已写入的 `MEMORIES.md` 与候选文件会保留。

## 配置

默认配置位于插件的 [`cordis.patch.yml`](./cordis.patch.yml)，可在你的 DSH profile 的 `cordis.patch.yml` 中覆盖 `ruimember` 行的 `config`：

```yaml
- insert:
    - id: ruimember
      name: '@local/ruimember'
      config:
        reasoningEffort: low
        maxTokens: 2000
        timeoutMs: 20000
        maxContextChars: 12000
        curationIntervalMinutes: 30
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` / `model` | profile 的默认模型 | 生成建议、分析未采纳与整理记忆所用的模型路由；必须成对设置 |
| `reasoningEffort` | `low`（优先 `low`/`minimal`，不支持时回退 `off`/`none` 或最低档） | 开启轻量推理以平衡延迟与准确度；可在配置中显式设为 `off` 追求最快响应 |
| `maxTokens` | `2000` | 单次预测的输出上限（`16`–`2000`），为隐藏推理与完整正文留足空间 |
| `maxContextChars` | `12000` | 拼进预测请求的对话正文字符预算（至少 `1000`）；超长截断时保留首条用户消息，单条过长掐中间留首尾 |
| `timeoutMs` | `20000` | Host 端单次模型请求超时（`1000`–`120000` 毫秒） |
| `curationIntervalMinutes` | `30` | 检查新候选的时间间隔（`1`–`10080` 分钟）；仅候选集合变化时触发整理 |
| `curationHour` | 旧版每日兜底 | 仅当未设置 `curationIntervalMinutes` 时生效：每天本地时间几点整理（`0`–`23`，默认 `3`） |
| `curationEnabled` | `true` | 设为 `false` 可关闭自动定时整理（未采纳候选仍照常记录） |

## 长期记忆结构

长期记忆统一保存在 `$DSH_HOME/memory/MEMORIES.md`（默认 `~/.dsh/memory/MEMORIES.md`）：

- **作用域**：全局条目写在 `# MEMORIES` 下（兼容显式 `## 全局`）；项目条目写在 `## 项目：<名称>` + `<!-- root: /abs/path -->` 分节下。
- **分类**：每条格式为 `- [分类] 内容`，支持 `偏好`、`流程`、`常用指令`、`验收`、`边界`、`语气`、`表达指纹`、`禁忌`、`原话`。
- **条数与保留策略**：全局最多 15 条、每个项目最多 25 条（超出按时间淘汰最早条目）；候选文件保留 14 天、最多 500 份。
- **随时可控**：想清空或修改记忆直接编辑 `~/.dsh/memory/MEMORIES.md`；想丢弃候选直接删除 `~/.dsh/memory/candidates/` 下对应目录。

<details>
<summary>展开查看数据流、隐私与实现细节</summary>

- **接口权限**：浏览器仅请求本机 Host 的 `/plugins/ruimember/predict` 与 `/plugins/ruimember/displayed`，均校验 `owner` 权限；预测结果不写入 Session 日志。
- **上下文构成**：对话正文包含用户直接发送的消息、Assistant 文本块及非文本媒体/文件占位（如 `[图片]`），附带最近最多 12 条（每条 ≤160 字、总计 ≤1800 字）用户纯文本表达样本，以及助手最近一轮的极简工具调用摘要（工具名、文件/命令短摘要与成败，不含完整日志或 diff）。
- **模型调用与重试**：所有辅助调用均发往配置的模型提供方（默认 profile 默认模型），并按提供方规则计费；预测禁止回复“无/None/空内容”，首次为空或失败时自动重试一次，仍无可用输出则返回 `suggestion: null`，**不使用本地写死话术兜底**。
- **未采纳分析与风格准入**：
  - 仅在展示过建议且下一条真实用户消息与预测不同（忽略纯空白差异）时触发分析；
  - 稳定度默认偏向 `situational`（测试、玩梗、情绪吐槽均不泛化），仅 `stability="stable"` 时将 `语气` 与 `原话` 送入待整理候选；
  - 量化 `表达指纹` 需本会话至少积累 5 条用户消息才计算，且高频语气词需出现 ≥3 次并跨 ≥2 条消息；`原话` 过滤不足 3 个有效字的极短消息；
  - 整理阶段新增 `[语气]`、`[表达指纹]`、`[原话]` 时，程序侧要求至少跨 2 个独立会话或 3 份以上非情境性风格候选才放行。
- **敏感信息过滤**：命中密码、密钥、Token、验证码、身份证、银行卡等敏感模式的内容会被脱敏为 `[REDACTED]`，不会写入候选或长期记忆。
- **DOM 对齐说明**：流光覆盖层通过测量 DSH 输入框内置 placeholder 布局对齐并用主题背景覆盖；若 DSH 大版本重构输入框 DOM 结构，可能需要同步适配选择器。

</details>

## 项目结构

```text
.
├── index.js          # Host 端路由、上下文与工具摘要裁剪、候选记录、定时整理与 MEMORIES.md 存取
├── client.js         # 浏览器端会话监听、流光覆盖层渲染、Tab/Enter 采纳与隐藏/重现控制
├── cordis.patch.yml  # 插件默认配置补丁
├── package.json      # DSH 插件清单与导出配置
├── icon.svg          # 插件图标
└── locale/           # 插件中英文名称与描述
    ├── en.json
    └── zh.json
```

## License

[MIT](./LICENSE) © 2026 Rinoux
