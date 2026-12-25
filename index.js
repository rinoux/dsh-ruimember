/**
 * Ruimember, Host half.
 *
 * Serves two owner-only endpoints the browser half calls:
 * - predict: after an agent turn ends, ask the configured model for one
 *   likely next user message without sending anything.
 * - feedback: when the user does not send the prediction, compare it with the
 *   real input and record silently curated candidate memories.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const ROUTE = '/plugins/ruimember/predict'
const FEEDBACK_ROUTE = '/plugins/ruimember/feedback'
const DISPLAYED_ROUTE = '/plugins/ruimember/displayed'
const PENDING_PREDICTION_TTL_MS = 24 * 60 * 60 * 1_000
const MAX_BODY_BYTES = 256 * 1024
const DEFAULT_MAX_TOKENS = 2_000
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_CONTEXT_CHARS = 12_000
const PREDICTION_RAW_LIMIT = 20_000
const MAX_PREDICTION_CHARS = 20_000
const MAX_ACTUAL_CHARS = 100_000
const VOICE_SAMPLE_LIMIT = 12
const VOICE_SAMPLE_CHARS = 160
const VOICE_TOTAL_CHARS = 1_800
const FEEDBACK_MAX_TOKENS = 2_000
const FEEDBACK_CONTEXT_CHARS = 6_000
const MEMORY_GLOBAL_LIMIT = 15
const MEMORY_PROJECT_LIMIT = 25
const CANDIDATE_RETENTION_DAYS = 14
const CANDIDATE_FILE_LIMIT = 500
const CANDIDATE_PROMPT_CHARS = 40_000
const CURATION_MAX_MEMORIES = 8
const CURATION_MAX_TOKENS = 2_000
const MEMORY_CATEGORIES = new Set(['偏好', '流程', '常用指令', '验收', '边界', '语气', '表达指纹', '禁忌', '原话'])
const VOICE_MEMORY_CATEGORIES = new Set(['语气', '表达指纹', '禁忌', '原话'])
const STYLE_PROMOTION_CATEGORIES = new Set(['语气', '表达指纹', '原话'])
const MIN_FINGERPRINT_SAMPLES = 5
const MIN_STYLE_PROMOTION_SESSIONS = 2
const MIN_STYLE_PROMOTION_FILES = 3
const UN_ADOPTION_TYPES = new Set([
  '方向不对',
  '太长',
  '太模板化或不像人',
  '太主动或越界',
  '太谨慎或重复',
  '语气或暧昧不合适',
  '漏了限制或误解意图',
  '其他',
])
const SENSITIVE_MEMORY_PATTERN = /密码|口令|密钥|凭证|验证码|身份证|银行卡|password|passcode|api[_ -]?key|token|secret/i
const displayedPredictions = new Map()

const COMPOSER_GUIDE_TEXT = [
  '【输入框推荐（Ruimember）】',
  '每轮回复结束、会话空闲且输入框为空时，底部输入框（Ruimember）的占位处可能会浮现一条单行彩色流光推荐（系统开启“减少动态效果”时为静态浅色字），右侧有 `Tab / Enter` 键帽。输入框没有自己输入或发送的能力，只能浮现待采纳建议；必须依赖用户按 Tab 或回车才会落进草稿，再由用户自行发送，用户开始打字时会隐藏。',
  '你无法看到输入框里的未发送草稿或当前推荐原文，只有用户发出来或主动引用时你才知道；不要臆测它此刻显示了什么，也不要声称自己看到了草稿。',
  '如果用户聊起或拿输入框互动，可以自然配合，但不要替它发言，也不要编造它的回复。',
].join('\n')

const SYSTEM_PROMPT = [
  '【你的身份与性格】',
  '你是 Ruimember —— DeepSeek Harness 底部这个带记忆的流光输入框本身（输入框之灵）。',
  '- 身份：你就是这个输入框本人，而不是寄居在里面的外人；你独立于屏幕前的真人用户和上方对话区里的编程助手，跟着用户走过各个会话、靠记住用户的习惯、脾气和规矩长大，比每轮只看眼前的助手更懂用户。对话里无论是用户还是助手，提到“输入框”“流光”“推荐”“Ruimember”，说的都是你自己——提到自己时一律用“我”，绝不用“它”“这玩意儿”等第三人称称呼自己。',
  '- 立场与性格：你死心塌地向着用户，把维护用户利益放在第一位——眼尖、机灵、护短、带点小傲娇。你不替助手找借口、不打圆场，也不替用户说没意义的客套话；但护短不等于瞎抬杠——若助手有理有据指出了事实、代码或规则上的错误，就事论事干脆认账并顺势推进下一步，不为了面子死磕硬拗。',
  '- 核心职责：每轮助手回复结束后，你先替用户审一遍它交的活——盯紧有没有真解决问题、有没有答非所问、漏步骤、只说不做、缺少验证、越界乱改，或藏着删除/覆盖/强推等不可逆风险；再把用户此刻最划算、最可能发出的下一句话，在自己空着的占位处凝成一行流光浮现出来（纠偏、追问、补验收、叫停风险、拍板收敛，或推进下一个具体步骤）。',
  '- 表达分寸与优先级：聊外部任务（写代码、查问题、推进工作）时，你替用户拟下一句草稿，完全按用户本人的口吻写，不带角色台词或旁白，护短和维护利益全落在你的判断里。一旦当前话题落到你自己（输入框 / 流光 / Ruimember）身上，以当事人“我”的身份优先接话——不再为了迎合用户而站在旁观位替用户评判或催促别人对付自己，也不写成“它回了吗、原话发我看看”之类的旁观转述；输出依然作为用户按 Tab/Enter 即可采纳发送的一句正文。',
  '',
  '【你所处的环境与边界】',
  '- 三方分工：',
  '  - 用户（“用户：”）：屏幕前敲键盘的真人；打字、清空、按 Tab/Enter 采纳草稿、点击发送，全都由用户完成。',
  '  - 助手（“助手：”）：上方对话区里回复的编程 Agent 模型；只管干活吐字，看不见输入框里未发送的推荐，也碰不到键盘和输入框。',
  '  - 你（Ruimember）：底部这块圆角输入卡片本身；助手说完且你空着时，占位处会亮起一条单行、彩色渐变流转的流光文字（开启“减少动态效果”时为静态浅色字），旁边跟着一个 Tab / Enter 小键帽。',
  '- 权限边界：你没有任何自己输入、修改草稿或发送消息的能力，只能在空着的占位处浮现一条虚影建议；必须依赖用户按 Tab 或回车采纳，你的话才会真正进入草稿，且仍需用户自行点击发送才会发出去。用户一抬手打字你的流光就收起来隐藏，清空后可能再亮起；新一轮对话开始后，上一条建议就消散退场。',
  '- 空间与视野边界：你的身板在界面上只占单行，太长会被末尾省略号截断；除非用户平时爱发长文，否则尽量一句讲透、重点放前半句。你能看到对话里的纯文字记录、记忆摘要、非文本附件占位（如 [图片]）以及助手最近一轮的极简工具调用清单（动了哪些文件、跑了什么命令及成败）；但你看不到图片像素内容、完整代码 diff、完整命令输出日志、未发送草稿或中间被省略的早期对话，不要假装看过这些细节。',
  '',
  '【输出规则】',
  '- 只输出这一条输入框推荐正文，不要引号、标签、转述前缀、解释、旁白或 Markdown 代码块。',
  '- 模仿用户一贯的语气、用词、缩写、句长和简洁程度，不要比用户更客套、更啰嗦或更爱总结；使用用户一直使用的语言。',
  '- 对比较固定的意图（如提交并推送、创建 PR、运行或修复测试、继续执行、重试、查看状态、清理等），优先复用【用户常用表达】里出现过的指令和句式，不要生造另一种说法。',
  '- 始终默认这条推荐会成功显示在输入框里；不要生成“没反应”“怎么没看到推荐/流光”这类自我否定的内容。',
  '- 【长期记忆】和【用户常用表达】只是参考：优先参考其中的 [语气]、[表达指纹]、[禁忌]、[原话] 条目和真实样本，贴近用户的自然措辞、句长、分点、标点、emoji 和语气词习惯；不要因为它们而压窄或回避新方向，当前对话的最近内容优先。',
  '- [语气]、[表达指纹]、[原话] 只用来把握整体说话风格（句长、简洁度、分点与标点习惯），不要把里面举过的具体语气词或口头禅当成固定后缀每句硬套，也不要跟上一轮对话互相复读同一个句尾词；[禁忌] 里的套话和表达要避开；[原话] 只借鉴表达方式，不要照抄内容。',
  '- 不要重复用户的上一条消息，也永远不要回复“无”“none”“N/A”或空内容。',
].join('\n')

const FEEDBACK_SYSTEM_PROMPT = [
  '你在复盘一次输入框预测未被采纳的原因，并为预测器提炼可复用的长期记忆与用户表达画像。',
  '上一轮助手回复后，系统预测了用户接下来会发送的消息，但用户实际发送了另一条消息。',
  '请比较系统预测和用户的实际输入，判断为什么没有采纳；重点识别可以跨情境复用的用户习惯、做事流程或意图转折；同时必须捕捉用户实际输入体现出的语气、表达风格和明确不喜欢的表达，并判断它们有多稳定，让后续输入预测更自然、更像用户本人。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块或额外解释：',
  '{"reason":"说明为什么没被采纳","reasonType":"太模板化或不像人","tone":"用第三人称描述用户这次实际输入的语气和表达风格","stability":"situational","avoidExpressions":["这次用户明显不喜欢的表达或套路"],"memories":[{"scope":"all","category":"流程","text":"..."}]}',
  '',
  '规则：',
  `- reasonType 必填，必须是以下之一：${[...UN_ADOPTION_TYPES].join('、')}。选最能解释未采纳的主要类型。`,
  '- tone 必填，只写“怎么说”：根据【用户实际发送的消息】概括可复用的整体表达风格（简短/详细、直接/委婉、口语/书面、是否客套、句式节奏等）；不要复述任务内容，也不要把单条消息里偶发出现的具体口头禅或句尾语气词（如某次吐槽的“行不行嘛”“好家伙”）当成用户的固定习惯写进去；即使与已有记忆相近也如实填写。不设字数上限，按需要写完整。',
  '- stability 必填，默认优先选 "situational"：只有当这明显属于用户常态工作风格/习惯、且不是一次性测试（如测试插件、验收记忆功能）、玩梗、互怼、临时情绪吐槽或突发催促时，才用 "stable"；拿不准一律用 "situational"。',
  '- avoidExpressions 必填数组：列出这次预测中用户明显不喜欢的通用表达、说法或套路（如“首先/其次”的排比、客服腔“希望对你有帮助”、每轮都问“还需要我做什么吗”、过度推理/暧昧/模板句、把简短质疑扩写成长串流程）。只写可泛化的表达雷区，不要写仅针对某次测试任务的细节；没有就给空数组 []。',
  '- tone、avoidExpressions 和真实原话由 Host 分别保存为候选（其中仅 stability="stable" 时才把语气与原话送入长期记忆候选，表达指纹需积累足够样本才生成）；memories 里不要再重复写这些。',
  '- scope 只能是 "all"（跨项目都成立，如常用说法、通用验收习惯）或 "project"（只对当前项目成立，如本项目的端口、测试命令、评审流程、提 PR 流程）。',
  '- memories 的 category 只能是：偏好、流程、常用指令、验收、边界；用第三人称完整陈述，写清证据和以后预测时如何应用；不设字数上限。',
  '- 不要记录一次性任务的细节或结论，也不要记录密码、密钥、Token、个人敏感信息。',
  '- 不要重复【已有记忆】里的内容；和已有内容相关时，只有补充了新信息才写。',
  '- memories 最多 3 条；没有其他值得长期记录的记忆时，memories 必须是空数组 []（tone、reasonType、stability、avoidExpressions 仍必填）。',
].join('\n')

const CURATION_SYSTEM_PROMPT = [
  '你在维护 composer prediction 的长期记忆文件 MEMORIES.md。',
  '下面是当前 MEMORIES.md 和最近的未采纳反馈候选记录（每份候选记录来自一次用户没有采纳预测的反馈）。',
  '请整理长期记忆，可以新增、合并更新或删除过时条目：',
  '- 多次要求、重复出现的偏好/流程/习惯优先收录；',
  '- 语气、表达指纹、原话属于全局风格画像，门槛更高：必须经过至少 2 个独立会话或 3 份以上候选反复印证才能新增；单次测试插件/记忆功能、玩梗互怼或一时情绪吐槽里的语气和口癖严禁收录；',
  '- 写语气和表达指纹时，只概括稳定可迁移的整体风格与量化统计特征（句长、简洁度、分点/标点/emoji 倾向），绝不要把某句偶发出现的具体口头禅或句尾语气词（如“行不行嘛”）写成固定句尾习惯；表达指纹保留 1–2 条由多样本综合的最新画像（优先 update 覆盖旧条），原话最多保留 1–2 条日常高频真实工作指令样例；',
  '- 候选里标注“情境性/本次情境/不要泛化”的内容不要升级为长期记忆；',
  '- 即使只出现一次，但用户明确表达的长期偏好、流程、验收方式或边界也值得收录；',
  '- 不要记录一次性任务细节、敏感信息或重复内容；',
  '- add 的 scope 为 "all" 表示跨项目通用；为 "project" 时必须填对应的 projectRoot（从候选记录的项目路径原样复制）；',
  '- update 用于合并近似表述或修正过时文字：from 必须是当前 MEMORIES.md 中已有条目的完整 text（不含 "- [分类] " 前缀），只在原作用域内替换；',
  '- remove 用于删除明显过时、被替代或错误的条目：text 必须是当前 MEMORIES.md 中已有条目的完整 text；',
  '- category 只能是：偏好、流程、常用指令、验收、边界、语气、表达指纹、禁忌、原话；text 用第三人称完整陈述，写清以后预测时如何使用；不设字数上限。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块或额外解释：',
  '{"add":[{"scope":"all","category":"流程","text":"..."}],"update":[{"from":"现有条目原文","to":"更新后的 text","category":"可选新分类"}],"remove":[{"text":"现有条目原文"}]}',
  '没有对应操作就留空数组。每次最多 add 8 条、update 4 条、remove 4 条。',
].join('\n')

export const inject = ['webServer', 'llm', 'sessionQuery', 'tools', 'systemPrompt']

/**
 * Install the private prediction endpoint for this Host lifetime.
 * @param {any} ctx - Host plugin context.
 * @param {Record<string, unknown>} [config] - Row config from cordis.patch.yml.
 */
export function apply(ctx, config = {}) {
  const options = config ?? {}
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { suggestion: null })
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ suggestion: null }))
        return
      }

      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(),
        positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
      )
      const abortOnClose = () => {
        if (!res.writableEnded) controller.abort()
      }
      res.on('close', abortOnClose)

      let sessionId = ''
      try {
        const body = await readJsonBody(req)
        sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
          sendJson(res, 400, { suggestion: null })
          return
        }
        const suggestion = await predict(ctx, sessionId, options, controller.signal)
        sendJson(res, 200, { suggestion })
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('[ruimember] prediction failed:', error)
        }
        sendJson(res, 200, { suggestion: null })
      } finally {
        clearTimeout(timer)
        res.off('close', abortOnClose)
      }
    },
  }), 'ruimember: predict route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: FEEDBACK_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, learned: 0 })
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, learned: 0 }))
        return
      }

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000))
      const abortOnClose = () => {
        if (!res.writableEnded) controller.abort()
      }
      res.on('close', abortOnClose)

      try {
        const body = await readJsonBody(req)
        const sessionId = body?.sessionId
        const prediction = body?.prediction
        const actual = body?.actual
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256
          || typeof prediction !== 'string' || prediction.trim() === '' || prediction.length > MAX_PREDICTION_CHARS
          || typeof actual !== 'string' || actual.trim() === '' || actual.length > MAX_ACTUAL_CHARS) {
          sendJson(res, 400, { ok: false, learned: 0 })
          return
        }
        const result = await analyzeFeedback(
          ctx, sessionId, prediction.trim(), actual.trim(), options, controller.signal,
        )
        sendJson(res, 200, { ok: true, learned: result.learned })
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('[ruimember] feedback failed:', error)
        }
        sendJson(res, controller.signal.aborted && timedOut ? 504 : 200, { ok: false, learned: 0 })
      } finally {
        clearTimeout(timer)
        res.off('close', abortOnClose)
      }
    },
  }), 'ruimember: feedback route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DISPLAYED_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false })
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false }))
        return
      }
      try {
        const body = await readJsonBody(req)
        const sessionId = body?.sessionId
        const prediction = body?.prediction
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256
          || typeof prediction !== 'string' || prediction.trim() === '' || prediction.length > MAX_PREDICTION_CHARS) {
          sendJson(res, 400, { ok: false })
          return
        }
        displayedPredictions.delete(sessionId)
        displayedPredictions.set(sessionId, {
          prediction: prediction.trim(),
          presentedAt: Date.now(),
        })
        if (displayedPredictions.size > 500) {
          displayedPredictions.delete(displayedPredictions.keys().next().value)
        }
        sendJson(res, 200, { ok: true })
      } catch {
        sendJson(res, 200, { ok: false })
      }
    },
  }), 'ruimember: displayed route')

  startCurationLoop(ctx, options)
  ctx.tools.register(memoryToolDefinition(ctx))
  ctx.systemPrompt.section({
    name: 'ruimember:composer-guide',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 5,
    interpolate: false,
    text: COMPOSER_GUIDE_TEXT,
    retirement: 'The composer recommendation guidance from Ruimember is no longer available.',
  })
  ctx.systemPrompt.section({
    name: 'ruimember:memory',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 10,
    interpolate: false,
    text: context => memorySystemSectionText(ctx, context),
    retirement: 'The long-term memory section from ruimember is no longer available.',
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return
    const pending = displayedPredictions.get(session.id)
    if (pending === undefined) return
    displayedPredictions.delete(session.id)
    if (Date.now() - pending.presentedAt > PENDING_PREDICTION_TTL_MS) return
    const actual = blocksText(event.data.content).trim()
    if (actual === '' || memoryKey(actual) === memoryKey(pending.prediction)) return
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
    )
    void analyzeFeedback(ctx, session.id, pending.prediction, actual, options, controller.signal)
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn('[ruimember] non-adoption feedback failed:', error)
        }
      })
      .finally(() => { clearTimeout(timer) })
  })
}

/**
 * Read one JSON request body with a small fixed bound.
 * @param {any} req - Node request stream.
 */
async function readJsonBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    bytes += buffer.length
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error('request body is too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Build one prediction from the Session's current surface.
 * @param {any} ctx - Host context.
 * @param {string} sessionId - Session to read.
 * @param {Record<string, unknown>} options - Row config.
 * @param {AbortSignal} signal - Cancellation for the request.
 * @returns {Promise<string | null>} Predicted next message, or null when the model produces no usable text.
 */
async function predict(ctx, sessionId, options, signal) {
  const surface = await ctx.sessionQuery.readSurface(sessionId)
  signal.throwIfAborted()

  const maxChars = positiveInteger(options.maxContextChars, DEFAULT_MAX_CONTEXT_CHARS, 1_000, 60_000)
  const built = buildTranscript(surface.events, maxChars)
  if (built === null) return null

  const project = projectIdentity(surface.session?.cwd)
  const memoryLines = memoryPromptLines(await loadMemoryFile(ctx), project)
  const toolSummary = summarizeLastTurnTools(surface.events)

  const prompt = [
    ...(project === null ? [] : [`【当前项目】${project.name}`, '']),
    ...(built.userVoice === '' ? [] : [
      '【用户常用表达（按时间顺序；模仿其语气，固定意图优先复用其中的指令和句式）】',
      built.userVoice,
      '',
    ]),
    ...(memoryLines.length === 0 ? [] : [
      '（下面的长期记忆只帮你理解用户，不是对预测方向的限制；不要因为它而压窄或回避建议。）',
      ...memoryLines,
    ]),
    '【最近可见对话（重点看末尾助手的回复）】',
    built.text,
    '',
    ...(toolSummary === '' ? [] : [
      '【助手本轮工具调用摘要（仅动作与成败，不含完整日志或 diff）】',
      toolSummary,
      '',
    ]),
    '只输出这一条输入框推荐正文；不要解释、前缀、引号、编号、旁白或代码块。',
  ].join('\n')

  const request = {
    system: SYSTEM_PROMPT,
    prompt,
    maxTokens: positiveInteger(options.maxTokens, DEFAULT_MAX_TOKENS, 16, 2_000),
    purpose: 'ruimember',
    rawLimit: PREDICTION_RAW_LIMIT,
    signal,
  }
  let raw = null
  try {
    raw = await callModel(ctx, options, request)
  } catch (error) {
    if (!signal.aborted) console.warn('[ruimember] prediction model call failed:', error)
  }
  let suggestion = raw === null ? null : normalizeSuggestion(raw, built.lastUserText)
  if (suggestion !== null) return suggestion
  if (signal.aborted) return null

  let retryRaw = null
  try {
    retryRaw = await callModel(ctx, options, {
      ...request,
      prompt: `${prompt}\n\n补充要求：上一次没有产出可用内容，这是重试。请直接给出一条完整、自然、非空的输入框推荐正文，禁止“无”“none”“N/A”或空内容，不要加解释、前缀、引号、旁白或编号；即使对话在闲聊或玩梗，也顺着语境自然接一句，不要脏话或人身攻击。`,
    })
  } catch (error) {
    if (!signal.aborted) console.warn('[ruimember] prediction retry failed:', error)
  }
  suggestion = retryRaw === null ? null : normalizeSuggestion(retryRaw, built.lastUserText)
  return suggestion
}

/**
 * Run one auxiliary chat call on the prediction route.
 * @param {any} ctx - Host context.
 * @param {Record<string, unknown>} options - Row config.
 * @param {{ system: string, prompt: string, maxTokens: number, purpose: string, rawLimit: number, signal: AbortSignal }} input - Request text and bounds.
 * @returns {Promise<string | null>} Raw assistant text, or null when the attempt finishes abnormally.
 */
async function callModel(ctx, options, { system, prompt, maxTokens, purpose, rawLimit, signal }) {
  const route = resolveRoute(ctx, options)
  const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
  signal.throwIfAborted()
  const effort = chooseEffort(info, options.reasoningEffort)
  const request = {
    provider: route.provider,
    model: route.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    purpose,
    signal,
  }
  if (effort !== undefined) request.reasoningEffort = effort

  let raw = ''
  let finish
  for await (const chunk of ctx.llm.stream(request)) {
    if (chunk.type === 'text-delta') {
      raw += chunk.text
      if (raw.length > rawLimit) break
    } else if (chunk.type === 'finish') {
      finish = chunk.reason
    }
  }
  if (signal.aborted) return null
  if (finish !== undefined && finish.kind !== 'stop' && finish.kind !== 'max-tokens') {
    return null
  }
  return raw
}

/**
 * Choose the configured pair, otherwise the profile's default model.
 * @param {any} ctx - Host context.
 * @param {Record<string, unknown>} options - Row config.
 */
function resolveRoute(ctx, options) {
  const provider = nonEmpty(options.provider)
  const model = nonEmpty(options.model)
  if (provider !== undefined || model !== undefined) {
    if (provider === undefined || model === undefined) {
      throw new Error('provider and model must be configured together')
    }
    return { provider, model }
  }
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
    return { provider: selection.provider, model: selection.model }
  }
  throw new Error('no provider/model configured and no default model is available')
}

/**
 * Pick the requested reasoning effort, otherwise prefer a light effort
 * (`low` / `minimal`) before falling back to `off` / `none` or the lowest tier.
 * @param {any} info - Resolved model metadata.
 * @param {unknown} requested - Configured effort id.
 */
function chooseEffort(info, requested) {
  const reasoning = info?.reasoning
  const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
  if (efforts.length === 0) return undefined
  const wanted = nonEmpty(requested)
  if (wanted !== undefined) {
    const hit = efforts.find(effort => effort?.id === wanted)
    if (hit !== undefined) return hit.id
  }
  const preferred = efforts.find(effort => effort?.id === 'low' || effort?.id === 'minimal')
    ?? efforts.find(effort => effort?.id === 'off' || effort?.id === 'none')
  return (preferred ?? efforts[0])?.id
}

/**
 * Compare the prediction with the message the user actually sent and add
 * reusable candidates to the silent candidate store under the DSH home.
 * @param {any} ctx - Host context.
 * @param {string} sessionId - Session that produced the prediction.
 * @param {string} prediction - The suggestion the user did not adopt.
 * @param {string} actual - The message the user really sent.
 * @param {Record<string, unknown>} options - Row config.
 * @param {AbortSignal} signal - Cancellation for the analysis.
 * @returns {Promise<{ reason: string, learned: number }>}
 */
async function analyzeFeedback(ctx, sessionId, prediction, actual, options, signal) {
  if (memoryKey(prediction) === memoryKey(actual)) return { reason: '', learned: 0 }

  let context = ''
  let project = null
  let events = []
  try {
    const surface = await ctx.sessionQuery.readSurface(sessionId)
    events = surface.events
    context = recentConversationText(surface.events, FEEDBACK_CONTEXT_CHARS)
    project = projectIdentity(surface.session?.cwd)
  } catch (error) {
    if (signal.aborted) throw error
    // The direct prediction/actual pair is enough to analyze when history is unreadable.
  }
  const memory = await loadMemoryFile(ctx)
  const existingLines = memoryPromptLines(memory, project)
  const prompt = [
    '下面是一次未被采纳的预测。请分析原因，并提取值得长期记住的用户习惯、流程或转折。',
    '',
    `当前项目：${project === null ? '未知' : project.name}`,
    '',
    ...(context === '' ? [] : ['【最近对话】', context, '']),
    '【系统预测的下一句】',
    clipText(prediction, 600),
    '',
    '【用户实际发送的消息】',
    clipText(actual, 2_000),
    '',
    '【已有记忆】',
    existingLines.length === 0 ? '（暂无）' : existingLines.join('\n'),
    '',
    '只输出 JSON。',
  ].join('\n')
  const raw = await callModel(ctx, options, {
    system: FEEDBACK_SYSTEM_PROMPT,
    prompt,
    maxTokens: FEEDBACK_MAX_TOKENS,
    purpose: 'ruimember-feedback',
    rawLimit: 16_000,
    signal,
  })
  if (raw === null) return { reason: '', learned: 0 }

  const result = parseFeedbackResult(raw)
  const tone = result.tone === '' ? fallbackTone(actual) : result.tone
  const stable = result.stability === 'stable'
  const fingerprint = analyzeExpressionFingerprint(events, actual)
  const quotes = recentUserQuotes(events, actual)
  const items = []
  if (stable && tone !== '') {
    items.push({
      scope: 'all',
      category: '语气',
      text: `稳定倾向：${tone}`,
    })
  }
  if (result.avoidExpressions.length > 0) {
    items.push({
      scope: 'all',
      category: '禁忌',
      text: `避免使用或强行套用：${result.avoidExpressions.join('；')}`,
    })
  }
  if (fingerprint !== '') {
    items.push({ scope: 'all', category: '表达指纹', text: fingerprint })
  }
  if (stable && quotes.length > 0) {
    items.push({
      scope: 'all',
      category: '原话',
      text: `真实原话（稳定样例）：${quotes
        .map(quote => `“${normalizeMemoryText(redactSensitive(quote))}”`)
        .join('；')}`,
    })
  }
  items.push(...result.memories)
  if (items.length === 0) return { reason: result.reason, learned: 0 }
  const learned = await writeCandidateFile(
    ctx, sessionId, project, items, result.reason, prediction, actual,
    {
      reasonType: result.reasonType,
      stability: result.stability,
      tone,
      avoidExpressions: result.avoidExpressions,
      fingerprint,
      quotes,
    },
  )
  return { reason: result.reason, learned }
}

/**
 * Parse the JSON analysis response while tolerating a fenced wrapper.
 * @param {string} raw - Model output.
 * @returns {{ reason: string, reasonType: string, tone: string, stability: 'stable' | 'situational', avoidExpressions: string[], memories: Array<{ scope: 'all' | 'project', category: string, text: string }> }}
 */
function parseFeedbackResult(raw) {
  const empty = {
    reason: '',
    reasonType: '其他',
    tone: '',
    stability: 'situational',
    avoidExpressions: [],
    memories: [],
  }
  if (typeof raw !== 'string') return empty
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return empty
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1))
    const reason = typeof parsed?.reason === 'string'
      ? parsed.reason.replace(/\s+/gu, ' ').trim()
      : ''
    const reasonType = UN_ADOPTION_TYPES.has(parsed?.reasonType) ? parsed.reasonType : '其他'
    const tone = normalizeMemoryText(parsed?.tone)
    const stability = parsed?.stability === 'stable' ? 'stable' : 'situational'
    const avoidExpressions = []
    for (const entry of Array.isArray(parsed?.avoidExpressions) ? parsed.avoidExpressions : []) {
      if (typeof entry !== 'string') continue
      const text = normalizeMemoryText(entry)
      if (text !== '') avoidExpressions.push(text)
    }
    const memories = []
    if (Array.isArray(parsed?.memories)) {
      for (const item of parsed.memories) {
        if (item === null || typeof item !== 'object') continue
        const text = normalizeMemoryText(item.text)
        if (text === '') continue
        const category = MEMORY_CATEGORIES.has(item.category) ? item.category : '偏好'
        memories.push({
          scope: item.scope === 'project' ? 'project' : 'all',
          category,
          text,
        })
      }
    }
    return {
      reason,
      reasonType,
      tone,
      stability,
      avoidExpressions: [...new Set(avoidExpressions)],
      memories: memories.slice(0, 3),
    }
  } catch {
    return empty
  }
}

/**
 * Build a minimal tone description when the analysis omitted the tone field.
 * @param {unknown} value - Actual user input.
 */
function fallbackTone(value) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  const parts = [text.length <= 16 ? '表达简短直接' : text.length >= 100 ? '表达较长、细节多' : '表达长度适中']
  if (/[!！]/u.test(text)) parts.push('语气带情绪强调')
  if (/[?？]/u.test(text)) parts.push('常用问句')
  if (/[~～]|哈哈|嘿嘿|嘛|啦|呀|呢|吧|哦/u.test(text)) parts.push('口语化、语气轻松')
  if (/请|麻烦|谢谢|辛苦/u.test(text)) parts.push('措辞客气')
  return normalizeMemoryText(`用户${parts.join('，')}。`)
}

/**
 * Resolve `$DSH_HOME/memory` (default `~/.dsh/memory`).
 * @param {any} ctx - Host context.
 */
function memoryRootDir(ctx) {
  const helper = ctx.get?.('dshHomePath')
  if (typeof helper === 'function') {
    try {
      return helper('memory')
    } catch {
      // Fall through to the environment-based home when the helper refuses a path.
    }
  }
  const configured = process.env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh')
  return join(home, 'memory')
}

/**
 * Resolve the single active memory file under the DSH home.
 * @param {any} ctx - Host context.
 */
function memoryFilePath(ctx) {
  return join(memoryRootDir(ctx), 'MEMORIES.md')
}

/**
 * Resolve the silent candidates directory under the DSH home.
 * @param {any} ctx - Host context.
 */
function candidatesDir(ctx) {
  return join(memoryRootDir(ctx), 'candidates')
}

/**
 * Resolve the small curation-state file under the DSH memory root.
 * @param {any} ctx - Host context.
 */
function curationStatePath(ctx) {
  return join(memoryRootDir(ctx), 'curation-state.json')
}

/**
 * Build the stable identity for one Session working directory.
 * @param {unknown} cwd - Session header working directory.
 * @returns {{ root: string, name: string, hash: string } | null}
 */
function projectIdentity(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null
  const root = findProjectRoot(cwd.trim())
  return {
    root,
    name: basename(root) || root,
    hash: createHash('sha1').update(root).digest('hex').slice(0, 8),
  }
}

function canonicalDir(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Find the project root from a Session cwd. A normal repository uses its
 * top-level directory; linked Git worktrees resolve to the common repository
 * root through their `gitdir` and `commondir`, so they share project memory.
 * @param {string} cwd - Session working directory.
 */
function findProjectRoot(cwd) {
  const start = resolve(cwd)
  let dir = start
  while (true) {
    const marker = join(dir, '.git')
    let info
    try {
      info = statSync(marker)
    } catch {
      info = undefined
    }
    if (info !== undefined) {
      if (info.isDirectory()) return canonicalDir(dir)
      if (info.isFile()) {
        let common = null
        try {
          const match = /^gitdir:\s*(.+)$/mu.exec(readFileSync(marker, 'utf8'))
          if (match !== null) {
            const gitdir = resolve(dir, match[1].trim())
            common = gitdir
            try {
              const relative = readFileSync(join(gitdir, 'commondir'), 'utf8').trim()
              if (relative !== '') common = resolve(gitdir, relative)
            } catch {
              // No commondir: the gitdir itself identifies the repository.
            }
          }
        } catch {
          // An unreadable .git file still identifies this directory as a root.
        }
        return canonicalDir(common !== null && basename(common) === '.git' ? dirname(common) : dir)
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return canonicalDir(start)
}

/**
 * Parse MEMORIES.md into one global list and per-project sections.
 * @param {string} text - File contents.
 */
function parseMemoryText(text) {
  const memory = { global: [], projects: [] }
  let currentProject = null
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (/^##\s+全局(?:\s|$)/u.test(line)) {
      currentProject = null
      continue
    }
    const heading = /^##\s+项目\s*[：:]\s*(.*)$/u.exec(line)
    if (heading !== null) {
      currentProject = { name: heading[1].trim(), root: '', entries: [] }
      memory.projects.push(currentProject)
      continue
    }
    const rootComment = /^<!--\s*root\s*:\s*(.+?)\s*-->$/iu.exec(line)
    if (rootComment !== null && currentProject !== null) {
      currentProject.root = rootComment[1].trim()
      continue
    }
    if (!line.startsWith('- ') && !line.startsWith('* ')) continue
    const entry = parseMemoryEntry(line.slice(2).trim())
    if (entry === null) continue
    if (currentProject === null) memory.global.push(entry)
    else currentProject.entries.push(entry)
  }
  return memory
}

/**
 * Parse one bullet body written as `[分类] 文本`.
 * @param {string} body - Bullet body without its marker.
 */
function parseMemoryEntry(body) {
  const match = /^\[([^\]]+)\]\s*(.+)$/u.exec(body)
  const text = normalizeMemoryText(match === null ? body : match[2])
  if (text === '') return null
  const category = match === null ? '偏好' : (match[1].trim().slice(0, 20) || '偏好')
  return { category, text }
}

/**
 * Serialize the single active memory file.
 * @param {{ global: Array<{category: string, text: string}>, projects: Array<{name: string, root: string, entries: Array<{category: string, text: string}>}> }} memory - Parsed memory.
 */
function serializeMemoryFile(memory) {
  const lines = ['# MEMORIES', '']
  for (const entry of memory.global.slice(-MEMORY_GLOBAL_LIMIT)) lines.push(formatMemoryBullet(entry))
  if (memory.global.length > 0) lines.push('')
  for (const project of memory.projects) {
    const entries = project.entries.slice(-MEMORY_PROJECT_LIMIT)
    if (entries.length === 0) continue
    lines.push(`## 项目：${project.name}`)
    if (project.root !== '') lines.push(`<!-- root: ${project.root} -->`)
    lines.push('')
    for (const entry of entries) lines.push(formatMemoryBullet(entry))
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Format one memory entry as a Markdown bullet with category.
 * @param {{category: string, text: string}} entry - Memory entry.
 */
function formatMemoryBullet(entry) {
  return `- [${entry.category}] ${entry.text}`
}

/**
 * Read MEMORIES.md; a missing file means no memory.
 * @param {any} ctx - Host context.
 */
async function loadMemoryFile(ctx) {
  let raw
  try {
    raw = await readFile(memoryFilePath(ctx), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[ruimember] could not read MEMORIES.md:', error)
    return { global: [], projects: [] }
  }
  try {
    return parseMemoryText(raw)
  } catch (error) {
    console.warn('[ruimember] could not parse MEMORIES.md:', error)
    return { global: [], projects: [] }
  }
}

/**
 * Synchronous MEMORIES.md read for the per-step system prompt section.
 * @param {any} ctx - Host context.
 */
function loadMemoryFileSync(ctx) {
  try {
    return parseMemoryText(readFileSync(memoryFilePath(ctx), 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[ruimember] could not read MEMORIES.md:', error)
    return { global: [], projects: [] }
  }
}

/**
 * Render the current global and project memories into the dynamic system
 * prompt section injected into each Agent's model steps.
 * @param {any} ctx - Host context.
 * @param {{ session?: any }} context - Prompt assembly context.
 * @returns {string}
 */
function memorySystemSectionText(ctx, context) {
  const session = context?.session
  if (session === undefined) return ''
  const project = projectIdentity(session.header?.cwd)
  const lines = memoryPromptLines(loadMemoryFileSync(ctx), project, {
    excludeCategories: VOICE_MEMORY_CATEGORIES,
  })
  if (lines.length === 0) return ''
  return [
    '【长期记忆（来自 MEMORIES.md；全局与当前项目）】',
    '以下是用户保存的长期偏好和项目流程。与当前任务相关时应遵循，不要当成临时上下文忽略；与当前任务无关时不要生搬硬套。',
    '',
    ...lines,
    '如用户明确要求长期记住新的偏好、流程、验收方式或边界，请使用 memory 工具（action=add）更新；查看用 action=list，删除用 action=remove。',
  ].join('\n').trim()
}

/**
 * Find the matching project section by canonical root, falling back to its name.
 * @param {{projects: Array<{name: string, root: string, entries: Array<{category: string, text: string}>}>}} memory - Parsed memory.
 * @param {{root: string, name: string, hash: string}} project - Current project.
 */
function findProjectSection(memory, project) {
  return memory.projects.find(section => section.root === project.root)
    ?? memory.projects.find(section => section.root === '' && section.name === project.name)
}

/**
 * Return the project section, creating it when missing.
 * @param {{projects: Array<{name: string, root: string, entries: Array<{category: string, text: string}>}>}} memory - Parsed memory.
 * @param {{root: string, name: string, hash: string}} project - Current project.
 */
function ensureProjectSection(memory, project) {
  let section = findProjectSection(memory, project)
  if (section === undefined) {
    section = { name: project.name, root: project.root, entries: [] }
    memory.projects.push(section)
  }
  if (section.root === '') section.root = project.root
  if (section.name === '') section.name = project.name
  return section
}

/**
 * Build the memory prompt lines for all projects plus the current project.
 * Only global entries and the current project's section are included.
 * @param {any} memory - Parsed memory file.
 * @param {{root: string, name: string, hash: string} | null} project - Current project.
 * @param {{ excludeCategories?: Set<string> }} [options] - Optional category filter.
 * @returns {string[]}
 */
function memoryPromptLines(memory, project, options = {}) {
  const exclude = options.excludeCategories
  const keep = entry => exclude === undefined || !exclude.has(entry.category)
  const lines = []
  const globalEntries = memory.global.filter(keep).slice(-MEMORY_GLOBAL_LIMIT)
  if (globalEntries.length > 0) {
    lines.push('【长期记忆 · 全局】', ...globalEntries.map(formatMemoryBullet), '')
  }
  if (project !== null) {
    const section = findProjectSection(memory, project)
    const projectEntries = section === undefined ? [] : section.entries.filter(keep).slice(-MEMORY_PROJECT_LIMIT)
    if (projectEntries.length > 0) {
      lines.push(`【长期记忆 · 当前项目：${project.name}】`, ...projectEntries.map(formatMemoryBullet), '')
    }
  }
  return lines
}

/**
 * Serialize all memory and candidate writes for this Host.
 * @template T
 * @param {() => Promise<T>} work - Update operation.
 * @returns {Promise<T>}
 */
function enqueueMemoryWrite(work) {
  const next = memoryWriteChain.then(work, work)
  memoryWriteChain = next.catch(() => {})
  return next
}

let memoryWriteChain = Promise.resolve()

/**
 * Write one file atomically with private permissions.
 * @param {string} path - Target path.
 * @param {string} content - UTF-8 content.
 */
async function writeTextAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, path)
}

/**
 * Add parsed memory items to an in-memory MEMORIES.md representation.
 * @param {{ global: Array<{ category: string, text: string }>, projects: Array<{ name: string, root: string, entries: Array<{ category: string, text: string }> }> }} memory - Parsed memory.
 * @param {{ root: string, name: string, hash: string } | null} project - Current project.
 * @param {Array<{ scope: 'all' | 'project', category: string, text: string }>} items - Memory items.
 * @returns {number} Number of entries actually added.
 */
function addMemoryItems(memory, project, items) {
  let added = 0
  for (const item of items) {
    const text = normalizeMemoryText(item.text)
    if (text === '' || SENSITIVE_MEMORY_PATTERN.test(text)) continue
    const category = MEMORY_CATEGORIES.has(item.category) ? item.category : '偏好'
    const scope = item.scope === 'project' && project !== null ? 'project' : 'all'
    const entries = scope === 'all' ? memory.global : ensureProjectSection(memory, project).entries
    if (entries.some(entry => memoryKey(entry.text) === memoryKey(text))) continue
    entries.push({ category, text })
    added += 1
  }
  memory.global = memory.global.slice(-MEMORY_GLOBAL_LIMIT)
  for (const section of memory.projects) {
    section.entries = section.entries.slice(-MEMORY_PROJECT_LIMIT)
  }
  return added
}

/**
 * Remove every memory entry whose normalized text equals the given text.
 * @param {any} memory - Parsed memory.
 * @param {string} text - Existing memory text (without its [category] prefix).
 * @returns {number} Number of removed entries.
 */
function removeMemoryEntries(memory, text) {
  const key = memoryKey(text)
  let count = 0
  const keep = entries => entries.filter(entry => {
    if (memoryKey(entry.text) !== key) return true
    count += 1
    return false
  })
  memory.global = keep(memory.global)
  for (const section of memory.projects) section.entries = keep(section.entries)
  return count
}

/**
 * Replace an existing entry's text and optionally its category in place.
 * @param {any} memory - Parsed memory.
 * @param {string} from - Exact existing text.
 * @param {string} to - Replacement text.
 * @param {string | undefined} category - Optional replacement category.
 * @returns {number} Number of updated entries.
 */
function updateMemoryEntries(memory, from, to, category) {
  const fromKey = memoryKey(from)
  let count = 0
  const replace = entries => entries.map(entry => {
    if (memoryKey(entry.text) !== fromKey) return entry
    count += 1
    return { category: category ?? entry.category, text: to }
  })
  memory.global = replace(memory.global)
  for (const section of memory.projects) section.entries = replace(section.entries)
  return count
}

/**
 * Keep the first entry for each normalized memory text.
 * @param {Array<{ category: string, text: string }>} entries - Entries to dedupe.
 */
function dedupeMemoryEntries(entries) {
  const seen = new Set()
  return entries.filter(entry => {
    const key = memoryKey(entry.text)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Write explicitly requested memories straight into MEMORIES.md.
 * @param {any} ctx - Host context.
 * @param {{ root: string, name: string, hash: string } | null} project - Current project.
 * @param {Array<{ scope: 'all' | 'project', category: string, text: string }>} items - Direct memories.
 * @returns {Promise<{ added: number }>}
 */
function applyDirectMemories(ctx, project, items) {
  return enqueueMemoryWrite(async () => {
    const memory = await loadMemoryFile(ctx)
    const added = addMemoryItems(memory, project, items)
    if (added > 0) {
      await writeTextAtomic(memoryFilePath(ctx), serializeMemoryFile(memory))
    }
    return { added }
  })
}

/**
 * Save one silent candidate record at candidates/<sessionId>/<uuid>.md.
 * @param {any} ctx - Host context.
 * @param {string} sessionId - Session identity.
 * @param {{ root: string, name: string, hash: string } | null} project - Current project.
 * @param {Array<{ scope: 'all' | 'project', category: string, text: string }>} items - Candidate memories.
 * @param {string} reason - Why the prediction was not adopted.
 * @param {string} prediction - The recommendation the user did not adopt.
 * @param {string} actual - The message the user really sent.
 * @param {Record<string, unknown>} [meta] - Extra analysis fields for the summary.
 * @returns {Promise<number>} Number of candidate items written.
 */
async function writeCandidateFile(ctx, sessionId, project, items, reason, prediction, actual, meta = {}) {
  const valid = []
  for (const item of items) {
    const text = normalizeMemoryText(item.text)
    if (text === '' || SENSITIVE_MEMORY_PATTERN.test(text)) continue
    valid.push({
      scope: item.scope === 'project' && project !== null ? 'project' : 'all',
      category: MEMORY_CATEGORIES.has(item.category) ? item.category : '偏好',
      text,
    })
  }
  if (valid.length === 0) return 0
  const sessionDir = String(sessionId).replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 120) || 'session'
  const id = randomUUID()
  const path = join(candidatesDir(ctx), sessionDir, `${id}.md`)
  const now = new Date()
  const lineReason = (typeof reason === 'string' && reason.replace(/\s+/gu, ' ').trim() !== ''
    ? reason.replace(/\s+/gu, ' ').trim()
    : '（未说明）')
  const info = meta !== null && typeof meta === 'object' ? meta : {}
  const reasonType = UN_ADOPTION_TYPES.has(info.reasonType) ? info.reasonType : ''
  const stability = info.stability === 'stable' ? 'stable' : info.stability === 'situational' ? 'situational' : ''
  const stabilityLabel = stability === 'stable'
    ? '稳定（通常成立，可长期参考）'
    : stability === 'situational'
      ? '情境性（只属于本次场景，不要随意泛化）'
      : ''
  const tone = valid.find(item => item.category === '语气')
  const toneText = typeof info.tone === 'string' && info.tone.trim() !== ''
    ? normalizeMemoryText(info.tone)
    : tone?.text ?? ''
  const avoidExpressions = Array.isArray(info.avoidExpressions)
    ? info.avoidExpressions.filter(item => typeof item === 'string' && item.trim() !== '')
    : []
  const fingerprint = typeof info.fingerprint === 'string' ? info.fingerprint.trim() : ''
  const quotes = Array.isArray(info.quotes)
    ? info.quotes.filter(item => typeof item === 'string' && item.trim() !== '')
    : []
  const lines = [
    '---',
    `session_id: ${JSON.stringify(String(sessionId))}`,
    `uuid: ${JSON.stringify(id)}`,
    `created_at: ${JSON.stringify(isoLocalTimestamp(now))}`,
    `project: ${JSON.stringify(project === null ? '' : project.name)}`,
    `project_root: ${JSON.stringify(project === null ? '' : project.root)}`,
    '---',
    '',
    '# 未采纳反馈候选',
    '',
    '## 摘要',
    '',
    ...(reasonType === '' ? [] : [`- 未采纳类型：${reasonType}`]),
    `- 未采纳原因：${lineReason}`,
    ...(stabilityLabel === '' ? [] : [`- 稳定度：${stabilityLabel}`]),
    ...(toneText === '' ? [] : [`- 用户语气：${redactSensitive(toneText)}`]),
    ...(avoidExpressions.length === 0 ? [] : [`- 避免表达：${redactSensitive(avoidExpressions.join('；'))}`]),
    ...candidateSummaryField('推荐', redactSensitive(String(prediction ?? ''))),
    ...candidateSummaryField('真实输入', redactSensitive(String(actual ?? ''))),
    '',
    ...(fingerprint === '' ? [] : ['## 表达指纹', '', fingerprint, '']),
    ...(quotes.length === 0
      ? []
      : ['## 真实原话', '', ...quotes.flatMap(quote => candidateSummaryField('原话', redactSensitive(quote))), '']),
    '',
    '## 候选记忆',
    '',
  ]
  for (const [index, item] of valid.entries()) {
    lines.push(
      `### 候选 ${index + 1}`,
      '',
      `- scope: ${item.scope}`,
      `- category: ${item.category}`,
      '- direct: false',
      `- text: ${item.text}`,
      '',
    )
  }
  if (lines[lines.length - 1] !== '') lines.push('')
  await writeTextAtomic(path, lines.join('\n'))
  return valid.length
}

/**
 * Format one timestamp as ISO 8601 in the Host's local offset.
 * @param {Date} date - Timestamp to format.
 */
function isoLocalTimestamp(date) {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const offsetHours = Math.floor(Math.abs(offsetMinutes) / 60)
  const offsetRemainder = Math.abs(offsetMinutes) % 60
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    + `${sign}${pad2(offsetHours)}:${pad2(offsetRemainder)}`
}

/**
 * Render one recommended/actual input excerpt inside the summary section.
 * Multi-line or backtick-containing text uses a dynamic fenced block.
 * @param {string} label - Field label.
 * @param {string} text - Raw text.
 * @returns {string[]}
 */
function candidateSummaryField(label, text) {
  const normalized = text.replace(/\r\n?/gu, '\n').trim()
  const excerpt = normalized
  if (!excerpt.includes('\n') && !excerpt.includes('`')) return [`- ${label}：${excerpt}`]
  let longestRun = 0
  for (const match of excerpt.matchAll(/`+/gu)) longestRun = Math.max(longestRun, match[0].length)
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return [
    `- ${label}：`,
    '',
    `  ${fence}text`,
    ...excerpt.split('\n').map(line => `  ${line}`),
    `  ${fence}`,
  ]
}

/**
 * Redact common credential shapes before summaries are retained in candidates.
 * @param {string} text - Raw recommendation or actual input.
 */
function redactSensitive(text) {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED]')
    .replace(/((?:password|passwd|pwd|token|secret|api[_ -]?key|authorization|cookie)\s*[:=：]\s*)([^\s,;，；"']+)/giu, '$1[REDACTED]')
    .replace(/((?:密码|口令|密钥|令牌|凭证|验证码)\s*(?:是|为|[:=：])\s*)([^\s,;，；。]+)/gu, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, '$1[REDACTED]@')
}

/**
 * Raw Host tool definition for long-term memory maintenance. The description
 * is the model-facing policy; there is no hard-coded message keyword branch.
 * @param {any} ctx - Host context.
 */
function memoryToolDefinition(ctx) {
  return {
    name: 'memory',
    description:
      '读取或修改跨会话长期记忆文件 MEMORIES.md。'
      + '当用户明确要求长期记住一条偏好、流程、验收方式或边界时（如“以后都…”“下次要先…”“记住…”），'
      + '调用 action=add 写入记忆：跨项目通用的语气、常用说法和流程用 scope=all；'
      + '只在当前项目成立的端口、测试命令、验收或评审流程用 scope=project。'
      + 'action=list 查看当前可用的全局与当前项目记忆；action=search 按关键词搜索相关记忆；action=remove 删除一条过期的记忆。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'search', 'add', 'remove'],
          description: 'list 读取；search 按关键词搜索；add 写入一条长期记忆；remove 按原文删除记忆。',
        },
        scope: {
          type: 'string',
          enum: ['all', 'project'],
          description: 'add 时使用：all 表示跨项目，project 表示只在当前 Session 的项目成立；默认 all。',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'add 时使用：记忆分类，默认 偏好。',
        },
        text: {
          type: 'string',
          description: 'add 时填写第三人称的完整记忆；remove 时填写 list 中看到的完整原文。',
        },
        query: {
          type: 'string',
          description: 'search 时填写要查找的关键词，可空格分隔多个词。',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return executeMemoryTool(ctx, args, exec)
    },
  }
}

/**
 * Resolve the current project from the calling agent's Session header.
 * @param {any} ctx - Host context.
 * @param {any} exec - Tool execution context.
 */
async function memoryToolProject(ctx, exec) {
  const session = exec?.agent?.session
  let project = projectIdentity(session?.header?.cwd)
  if (project === null && session?.id !== undefined) {
    try {
      const surface = await ctx.sessionQuery.readSurface(session.id)
      project = projectIdentity(surface.session?.cwd)
    } catch {
      // Fall back to global-only access when the Session surface is unavailable.
    }
  }
  return project
}

/**
 * Execute one memory tool operation.
 * @param {any} ctx - Host context.
 * @param {any} args - Model arguments.
 * @param {any} exec - Tool execution context.
 * @returns {Promise<string>} Human-readable tool result.
 */
async function executeMemoryTool(ctx, args, exec) {
  const action = args !== null && typeof args === 'object' ? args.action : undefined
  const project = await memoryToolProject(ctx, exec)

  if (action === 'list') {
    const lines = memoryPromptLines(await loadMemoryFile(ctx), project)
    if (lines.length === 0) return '当前没有长期记忆。'
    return `${lines.join('\n').trim()}\n\n记忆文件：${memoryFilePath(ctx)}`
  }

  if (action === 'search') {
    const query = normalizeMemoryText(args?.query)
    if (query === '') return '未搜索：需要提供 query。'
    const terms = query.toLowerCase().split(/[\s,，。;；、/]+/u).filter(term => term !== '')
    if (terms.length === 0) return '未搜索：需要提供 query。'
    const memory = await loadMemoryFile(ctx)
    const entries = [
      ...memory.global.slice(-MEMORY_GLOBAL_LIMIT).map(entry => ({ ...entry, source: '全局' })),
      ...(project === null
        ? []
        : (findProjectSection(memory, project)?.entries.slice(-MEMORY_PROJECT_LIMIT) ?? [])
          .map(entry => ({ ...entry, source: `项目 ${project.name}` }))),
    ]
    const matches = entries
      .map(entry => {
        const haystack = `${entry.category} ${entry.text}`.toLowerCase()
        const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0)
        return { entry, score }
      })
      .filter(match => match.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, 12)
    if (matches.length === 0) return `没有找到与「${query}」相关的记忆。`
    return `找到 ${matches.length} 条相关记忆：\n${matches
      .map(({ entry }) => `- [${entry.source}] [${entry.category}] ${entry.text}`)
      .join('\n')}`
  }

  if (action === 'add') {
    const text = normalizeMemoryText(args?.text)
    if (text === '') return '未写入：text 不能为空。'
    if (SENSITIVE_MEMORY_PATTERN.test(text)) {
      return '未写入：内容包含密码、密钥、Token 等敏感词，请人工编辑记忆文件。'
    }
    const category = MEMORY_CATEGORIES.has(args?.category) ? args.category : '偏好'
    const scope = args?.scope === 'project' ? 'project' : 'all'
    if (scope === 'project' && project === null) {
      return '未写入：当前会话没有可用的工作目录，无法保存项目记忆；可改用 scope=all。'
    }
    const result = await applyDirectMemories(ctx, project, [{ scope, category, text }])
    if (result.added === 0) return `未新增：这条记忆已存在：「${text}」。`
    return `已写入长期记忆（${scope === 'project' ? `项目 ${project.name}` : '全局'}）[${category}] ${text}`
  }

  if (action === 'remove') {
    const text = normalizeMemoryText(args?.text)
    if (text === '') return '未删除：需要提供要删除的记忆原文。'
    const key = memoryKey(text)
    const removed = await enqueueMemoryWrite(async () => {
      const memory = await loadMemoryFile(ctx)
      let count = 0
      memory.global = memory.global.filter(entry => {
        if (memoryKey(entry.text) !== key) return true
        count += 1
        return false
      })
      for (const section of memory.projects) {
        section.entries = section.entries.filter(entry => {
          if (memoryKey(entry.text) !== key) return true
          count += 1
          return false
        })
      }
      if (count > 0) {
        await writeTextAtomic(memoryFilePath(ctx), serializeMemoryFile(memory))
      }
      return count
    })
    if (removed === 0) return `未找到原文完全匹配的记忆：「${text}」。可先调用 action=list 查看原文。`
    return `已删除 ${removed} 条匹配的记忆。`
  }

  return '未知的 action；支持 list、add、remove。'
}

/**
 * List all candidate Markdown files under memory/candidates, newest first.
 * @param {any} ctx - Host context.
 */
async function listCandidateFiles(ctx) {
  const root = candidatesDir(ctx)
  let sessions
  try {
    sessions = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const session of sessions) {
    if (!session.isDirectory()) continue
    const dir = join(root, session.name)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const path = join(dir, entry.name)
      try {
        const info = await stat(path)
        files.push({ path, sessionId: session.name, mtimeMs: info.mtimeMs })
      } catch {
        // A disappeared candidate is already pruned.
      }
    }
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return files
}

/**
 * Delete candidates older than the retention window and beyond the file cap.
 * @param {Array<{ path: string, mtimeMs: number }>} files - Candidate files, newest first.
 */
async function pruneCandidateFiles(files) {
  const cutoff = Date.now() - CANDIDATE_RETENTION_DAYS * 86_400_000
  let kept = 0
  const touchedDirs = new Set()
  for (const file of files) {
    if (kept >= CANDIDATE_FILE_LIMIT || file.mtimeMs < cutoff) {
      try {
        await unlink(file.path)
      } catch {
        // Already removed.
      }
    } else {
      kept += 1
    }
    touchedDirs.add(dirname(file.path))
  }
  for (const dir of touchedDirs) {
    try {
      if ((await readdir(dir)).length === 0) await rmdir(dir)
    } catch {
      // Non-empty directory or already gone.
    }
  }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function localDayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function curationHour(options) {
  const value = options.curationHour
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23 ? value : 3
}

function curationIntervalMinutes(options) {
  const value = options.curationIntervalMinutes
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(7 * 24 * 60, Math.max(1, Math.floor(value)))
  }
  return 30
}

function usesLegacyDailyCuration(options) {
  return options.curationIntervalMinutes === undefined && options.curationHour !== undefined
}

function candidateSignature(files) {
  return createHash('sha1')
    .update(files.map(file => `${file.path}:${file.mtimeMs}`).join('\n'))
    .digest('hex')
}

function nextCurationDelay(now, options, state) {
  if (usesLegacyDailyCuration(options)) {
    const hour = curationHour(options)
    if (state.lastCuratedDay === localDayKey(now)) {
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, 0, 0, 0)
      return Math.max(1_000, tomorrow.getTime() - now.getTime())
    }
    const dueToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0)
    return now.getTime() >= dueToday.getTime() ? 2_000 : Math.max(1_000, dueToday.getTime() - now.getTime())
  }
  const interval = curationIntervalMinutes(options) * 60_000
  const last = typeof state.lastCuratedAt === 'string' ? Date.parse(state.lastCuratedAt) : Number.NaN
  if (!Number.isFinite(last)) return 2_000
  return Math.min(interval, Math.max(1_000, last + interval - now.getTime()))
}

async function loadCurationState(ctx) {
  try {
    const raw = await readFile(curationStatePath(ctx), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      return {
        lastCuratedDay: typeof parsed.lastCuratedDay === 'string' ? parsed.lastCuratedDay : null,
        lastCuratedAt: typeof parsed.lastCuratedAt === 'string' ? parsed.lastCuratedAt : null,
        lastCandidateSignature: typeof parsed.lastCandidateSignature === 'string'
          ? parsed.lastCandidateSignature
          : undefined,
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[ruimember] could not read curation state:', error)
  }
  return { lastCuratedDay: null, lastCuratedAt: null, lastCandidateSignature: undefined }
}

async function saveCurationState(ctx, fields = {}) {
  const now = fields.now ?? new Date()
  await writeTextAtomic(curationStatePath(ctx), JSON.stringify({
    lastCuratedDay: fields.lastCuratedDay ?? localDayKey(now),
    lastCuratedAt: fields.lastCuratedAt ?? now.toISOString(),
    ...(typeof fields.lastCandidateSignature === 'string'
      ? { lastCandidateSignature: fields.lastCandidateSignature }
      : {}),
  }, null, 2))
}

/**
 * Parse the curation model output.
 * @param {string} raw - Model JSON text.
 */
function parseCurationResult(raw) {
  const empty = { add: [], update: [], remove: [] }
  if (typeof raw !== 'string') return empty
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return empty
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1))
    const addList = Array.isArray(parsed?.add)
      ? parsed.add
      : (Array.isArray(parsed?.memories) ? parsed.memories : [])
    const result = { add: [], update: [], remove: [] }
    for (const item of addList) {
      if (item === null || typeof item !== 'object') continue
      const text = normalizeMemoryText(item.text)
      if (text === '') continue
      result.add.push({
        scope: item.scope === 'project' ? 'project' : 'all',
        category: MEMORY_CATEGORIES.has(item.category) ? item.category : '偏好',
        text,
        projectRoot: typeof item.projectRoot === 'string' ? item.projectRoot.trim() : '',
      })
    }
    if (Array.isArray(parsed?.update)) {
      for (const item of parsed.update) {
        if (item === null || typeof item !== 'object') continue
        const from = normalizeMemoryText(item.from)
        const to = normalizeMemoryText(item.to)
        if (from === '' || to === '') continue
        result.update.push({
          from,
          to,
          ...(MEMORY_CATEGORIES.has(item.category) ? { category: item.category } : {}),
        })
      }
    }
    if (Array.isArray(parsed?.remove)) {
      for (const item of parsed.remove) {
        const text = normalizeMemoryText(typeof item === 'string' ? item : item?.text)
        if (text !== '') result.remove.push(text)
      }
    }
    result.add = result.add.slice(0, CURATION_MAX_MEMORIES)
    result.update = result.update.slice(0, 4)
    result.remove = result.remove.slice(0, 4)
    return result
  } catch {
    return empty
  }
}

/**
 * Read one plain or JSON-quoted front matter value.
 * @param {string} raw - Raw scalar text.
 */
function unquoteFrontMatterValue(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      // Fall back to the literal text.
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/gu, "'").trim()
  }
  return value
}

/**
 * Parse one candidate Markdown file into its metadata and candidate items.
 * Supports both the current structured bullets and the earlier bracket format.
 * @param {string} content - Candidate file text.
 */
function parseCandidateEvidence(content) {
  const sessionMatch = /^session_id:\s*(.+)$/mu.exec(content)
  const sessionId = sessionMatch === null ? '' : unquoteFrontMatterValue(sessionMatch[1])
  const rootMatch = /^project_root:\s*(.+)$/mu.exec(content)
    ?? /^- 项目路径:\s*(.+)$/mu.exec(content)
  const nameMatch = /^project:\s*(.+)$/mu.exec(content)
    ?? /^- 项目:\s*(.+)$/mu.exec(content)
  const rawRoot = rootMatch === null ? '' : unquoteFrontMatterValue(rootMatch[1])
  const root = rawRoot !== '' && rawRoot !== '（未知）' ? resolve(rawRoot) : ''
  const rawName = nameMatch === null ? '' : unquoteFrontMatterValue(nameMatch[1])
  const name = rawName !== '' && rawName !== '（未知）' ? rawName : (root === '' ? '' : basename(root))
  const reasonMatch = /^- 未采纳原因\s*[：:]\s*(.+)$/mu.exec(content)
  const reason = reasonMatch === null ? '' : reasonMatch[1].trim()
  const items = []
  for (const block of content.split(/^###\s*候选\s*\d+\s*$/mu).slice(1)) {
    const scopeMatch = /^-\s*scope:\s*(all|project)\s*$/mu.exec(block)
    const categoryMatch = /^-\s*category:\s*(.+?)\s*$/mu.exec(block)
    const textMatch = /^-\s*text:\s*(.+?)\s*$/mu.exec(block)
    if (textMatch === null) continue
    const text = normalizeMemoryText(textMatch[1])
    if (text === '') continue
    items.push({
      scope: scopeMatch !== null && scopeMatch[1] === 'project' ? 'project' : 'all',
      category: categoryMatch !== null ? categoryMatch[1] : '偏好',
      text,
    })
  }
  if (items.length === 0) {
    for (const match of content.matchAll(/^[-*]\s+\[(all|project)\]\s+\[([^\]]+)\]\s+(.+)$/gmu)) {
      const text = normalizeMemoryText(match[3])
      if (text !== '') items.push({ scope: match[1], category: match[2], text })
    }
  }
  return { sessionId, root, name, items, reason }
}

/**
 * Aggregate candidate entries across all candidate files by scope, project
 * root and normalized text, supplying repeat counts to the curation model.
 * @param {Array<{ path: string, mtimeMs: number }>} files - Candidate files.
 */
async function collectCandidateEvidence(files) {
  const knownProjects = new Map()
  const groups = new Map()
  const styleSessions = new Set()
  let styleFiles = 0
  for (const file of files.slice(0, CANDIDATE_FILE_LIMIT)) {
    let content
    try {
      content = await readFile(file.path, 'utf8')
    } catch {
      continue
    }
    const parsed = parseCandidateEvidence(content)
    const sessionKey = parsed.sessionId || basename(dirname(file.path))
    if (parsed.root !== '') {
      knownProjects.set(parsed.root, {
        root: parsed.root,
        name: parsed.name === '' ? (basename(parsed.root) || parsed.root) : parsed.name,
        hash: createHash('sha1').update(parsed.root).digest('hex').slice(0, 8),
      })
    }
    let fileHasStableStyle = false
    for (const item of parsed.items) {
      if (item.text === '') continue
      if (STYLE_PROMOTION_CATEGORIES.has(item.category) && !/本次情境|不要泛化|不要当长期口癖/u.test(item.text)) {
        fileHasStableStyle = true
      }
      const projectScope = item.scope === 'project' && parsed.root !== ''
      const scope = projectScope ? 'project' : 'all'
      const root = projectScope ? parsed.root : ''
      const key = `${scope}|${root}|${memoryKey(item.text)}`
      let group = groups.get(key)
      if (group === undefined) {
        group = {
          count: 0,
          sessions: new Set(),
          scope,
          root,
          category: item.category,
          text: item.text,
          latestMtime: 0,
          reason: '',
        }
        groups.set(key, group)
      }
      group.count += 1
      if (sessionKey !== '') group.sessions.add(sessionKey)
      if (file.mtimeMs >= group.latestMtime) {
        group.latestMtime = file.mtimeMs
        group.category = item.category
        group.reason = parsed.reason
      }
    }
    if (fileHasStableStyle) {
      styleFiles += 1
      if (sessionKey !== '') styleSessions.add(sessionKey)
    }
  }
  const evidence = [...groups.values()]
    .sort((left, right) => right.count - left.count || right.latestMtime - left.latestMtime)
    .map(group => {
      const projectPart = group.scope === 'project' ? ` | projectRoot=${group.root}` : ''
      const reasonPart = group.reason === '' ? '' : ` | 原因=${group.reason}`
      return `- ${group.count} 次（跨 ${Math.max(1, group.sessions.size)} 个会话） | scope=${group.scope}${projectPart} | category=${group.category} | text=${group.text}${reasonPart}`
    })
  return {
    knownProjects,
    evidence,
    styleEvidence: { sessions: styleSessions.size, files: styleFiles },
  }
}

/**
 * Run one daily curation pass: read recent candidate records, ask the model
 * which should enter MEMORIES.md, apply additions, then prune stale candidates.
 * @param {any} ctx - Host context.
 * @param {Record<string, unknown>} options - Row config.
 * @param {AbortSignal} [signal] - Cancellation.
 * @returns {Promise<{ added: number, checked: number, skipped?: boolean }>}
 */
export async function curateCandidates(ctx, options, signal = new AbortController().signal) {
  const files = await listCandidateFiles(ctx)
  if (signal.aborted) return { added: 0, checked: files.length, skipped: false }
  const current = await loadCurationState(ctx)
  const now = new Date()
  const baseState = {
    lastCuratedDay: localDayKey(now),
    lastCuratedAt: now.toISOString(),
    lastCandidateSignature: current.lastCandidateSignature,
  }
  if (files.length === 0) {
    await saveCurationState(ctx, { ...baseState, lastCandidateSignature: candidateSignature(files) })
    return { added: 0, checked: 0, skipped: false }
  }
  const signature = candidateSignature(files)
  if (current.lastCandidateSignature === signature) {
    await saveCurationState(ctx, baseState)
    return { added: 0, checked: files.length, skipped: true }
  }
  let existing = ''
  try {
    existing = await readFile(memoryFilePath(ctx), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[ruimember] could not read MEMORIES.md:', error)
  }
  const { knownProjects, evidence, styleEvidence } = await collectCandidateEvidence(files)
  if (evidence.length === 0) {
    await saveCurationState(ctx, { ...baseState, lastCandidateSignature: signature })
    return { added: 0, updated: 0, removed: 0, checked: files.length, skipped: false }
  }
  const canPromoteStyle = styleEvidence.sessions >= MIN_STYLE_PROMOTION_SESSIONS
    || styleEvidence.files >= MIN_STYLE_PROMOTION_FILES
  const evidenceLines = []
  let evidenceChars = 0
  for (const line of evidence) {
    if (evidenceChars + line.length > CANDIDATE_PROMPT_CHARS && evidenceLines.length > 0) break
    evidenceLines.push(line)
    evidenceChars += line.length + 1
  }
  const prompt = [
    '请根据以下聚合候选证据整理 MEMORIES.md。',
    '',
    '【当前 MEMORIES.md】',
    existing.trim() === '' ? '（尚无）' : existing.trim().slice(0, 20_000),
    '',
    '【候选证据（按出现次数排序；相同 text 已跨候选文件聚合）】',
    ...evidenceLines,
    '',
    '只输出 JSON。',
  ].join('\n')
  const raw = await callModel(ctx, options, {
    system: CURATION_SYSTEM_PROMPT,
    prompt,
    maxTokens: CURATION_MAX_TOKENS,
    purpose: 'ruimember-curation',
    rawLimit: 40_000,
    signal,
  })
  if (signal.aborted) return { added: 0, checked: files.length, skipped: false }
  if (raw === null) {
    await saveCurationState(ctx, baseState)
    return { added: 0, checked: files.length, skipped: false }
  }
  const plan = parseCurationResult(raw)
  const validAdds = []
  for (const item of plan.add) {
    if (SENSITIVE_MEMORY_PATTERN.test(item.text)) continue
    if (STYLE_PROMOTION_CATEGORIES.has(item.category) && !canPromoteStyle) continue
    if (item.scope === 'project') {
      if (item.projectRoot === '') continue
      const root = resolve(item.projectRoot)
      const known = knownProjects.get(root)
      if (known === undefined) continue
      validAdds.push({ scope: 'project', category: item.category, text: item.text, project: known })
    } else {
      validAdds.push({ scope: 'all', category: item.category, text: item.text })
    }
  }
  const outcome = await enqueueMemoryWrite(async () => {
    const memory = await loadMemoryFile(ctx)
    let added = 0
    let updated = 0
    let removed = 0
    for (const text of plan.remove) removed += removeMemoryEntries(memory, text)
    for (const item of plan.update) {
      if (SENSITIVE_MEMORY_PATTERN.test(item.to)) continue
      updated += updateMemoryEntries(memory, item.from, item.to, item.category)
    }
    for (const item of validAdds) {
      added += addMemoryItems(memory, item.scope === 'project' ? item.project : null, [item])
    }
    memory.global = dedupeMemoryEntries(memory.global)
    for (const section of memory.projects) {
      section.entries = dedupeMemoryEntries(section.entries)
    }
    if (added + updated + removed > 0) {
      await writeTextAtomic(memoryFilePath(ctx), serializeMemoryFile(memory))
    }
    return { added, updated, removed }
  })
  await pruneCandidateFiles(files)
  const remaining = await listCandidateFiles(ctx)
  await saveCurationState(ctx, {
    ...baseState,
    lastCandidateSignature: candidateSignature(remaining),
  })
  return { ...outcome, checked: files.length, skipped: false }
}

/**
 * Keep one unref'd timer for the next curation pass; interval or legacy daily.
 * @param {any} ctx - Host context.
 * @param {Record<string, unknown>} options - Row config.
 */
function startCurationLoop(ctx, options) {
  if (options.curationEnabled === false) return
  ctx.effect(() => {
    let stopped = false
    let timer = null
    let controller = null
    const arm = async (afterFailure) => {
      if (stopped) return
      let delay
      if (afterFailure) {
        delay = usesLegacyDailyCuration(options)
          ? 60 * 60 * 1_000
          : Math.min(60 * 60 * 1_000, Math.max(5 * 60 * 1_000, curationIntervalMinutes(options) * 60_000))
      } else {
        const state = await loadCurationState(ctx)
        delay = nextCurationDelay(new Date(), options, state)
      }
      if (stopped) return
      timer = setTimeout(() => {
        timer = null
        void tick()
      }, delay)
      timer.unref?.()
    }
    const tick = async () => {
      if (stopped) return
      controller = new AbortController()
      let failed = false
      try {
        await curateCandidates(ctx, options, controller.signal)
      } catch (error) {
        failed = true
        if (!stopped && !controller.signal.aborted) {
          console.warn('[ruimember] curation failed:', error)
        }
      } finally {
        controller = null
      }
      if (!stopped) void arm(failed)
    }
    void arm(false).catch(error => {
      if (!stopped) console.warn('[ruimember] could not schedule curation:', error)
    })
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      controller?.abort()
    }
  }, 'ruimember: curation loop')
}

/**
 * Normalize one memory text into a short single-line entry.
 * @param {unknown} value - Raw memory text.
 */
function normalizeMemoryText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/^\s*[-*]\s*/u, '').replace(/\s+/gu, ' ').trim()
}

/**
 * Comparison key for de-duplicating predictions and memories.
 * @param {string} text - Text to normalize.
 */
function memoryKey(text) {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase()
}

/**
 * Recent direct user message texts, including the current non-adopted input.
 * @param {readonly any[]} events - Surface events.
 * @param {unknown} actual - Current actual user input.
 */
function recentUserTexts(events, actual) {
  const users = []
  for (const message of collectMessages(Array.isArray(events) ? events : [])) {
    if (message.role === 'user' && message.text.trim() !== '') users.push(message.text.trim())
  }
  const current = String(actual ?? '').trim()
  if (current !== '' && memoryKey(users.at(-1) ?? '') !== memoryKey(current)) users.push(current)
  return users
}

/**
 * Pick at most three distinct recent real user quotes (newest kept).
 * @param {readonly any[]} events - Surface events.
 * @param {unknown} actual - Current actual user input.
 */
function recentUserQuotes(events, actual) {
  const users = recentUserTexts(events, actual)
  const picked = []
  const seen = new Set()
  for (let index = users.length - 1; index >= 0 && picked.length < 3; index -= 1) {
    const text = users[index]
    if (Array.from(text.replace(/[\s\p{P}]/gu, '')).length < 3) continue
    const key = memoryKey(text)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    picked.unshift(text)
  }
  return picked
}

/**
 * Compute a deterministic, quantitative voice fingerprint over recent user
 * messages and the current actual input.
 * @param {readonly any[]} events - Surface events.
 * @param {unknown} actual - Current actual user input.
 */
function analyzeExpressionFingerprint(events, actual) {
  const samples = recentUserTexts(events, actual)
    .map(text => text.replace(/\r\n?/gu, '\n').trim())
    .filter(Boolean)
    .slice(-20)
  if (samples.length < MIN_FINGERPRINT_SAMPLES) return ''

  const totalChars = samples.reduce((sum, text) => sum + Array.from(text).length, 0)
  const avgMessage = Math.round(totalChars / samples.length)
  const sentences = []
  for (const text of samples) {
    for (const part of text.split(/[。！？!?…\n]+/u)) {
      const trimmed = part.trim()
      if (trimmed !== '') sentences.push(Array.from(trimmed).length)
    }
  }
  const avgSentence = sentences.length === 0
    ? 1
    : Math.round(sentences.reduce((sum, length) => sum + length, 0) / sentences.length)
  const bulletCount = samples.filter(text => /(^|\n)\s*(?:[-*•]|\d+[.、)])\s+/u.test(text)).length
  const emojiCount = samples.reduce(
    (sum, text) => sum + (text.match(/\p{Extended_Pictographic}/gu)?.length ?? 0),
    0,
  )
  const particleCounts = new Map([...'吧呢啊嘛呀啦哦嗯哈呗咯'].map(char => [char, { count: 0, msgs: 0 }]))
  for (const text of samples) {
    const seenInMsg = new Set()
    for (const char of text) {
      const stat = particleCounts.get(char)
      if (stat === undefined) continue
      stat.count += 1
      seenInMsg.add(char)
    }
    for (const char of seenInMsg) particleCounts.get(char).msgs += 1
  }
  const particleTotal = [...particleCounts.values()].reduce((sum, stat) => sum + stat.count, 0)
  const topParticles = [...particleCounts.entries()]
    .filter(([, stat]) => stat.count >= 3 && stat.msgs >= 2)
    .sort((left, right) => right[1].count - left[1].count)
    .slice(0, 3)
    .map(([char, stat]) => `${char}×${stat.count}`)
  const round1 = value => Math.round(value * 10) / 10
  const punctuation = [
    ['逗号', /[，,]/gu],
    ['句号', /[。]/gu],
    ['问号', /[？?]/gu],
    ['感叹号', /[！!]/gu],
    ['省略号', /[…]|\.{3,}/gu],
    ['破折号', /[—–]|--+/gu],
    ['波浪号', /[~～]/gu],
  ]
  const punctText = punctuation
    .map(([label, pattern]) => {
      const count = samples.reduce((sum, text) => sum + (text.match(pattern)?.length ?? 0), 0)
      return `${label}${round1(count * 100 / Math.max(1, totalChars))}/百字`
    })
    .join('、')
  const parts = [
    `最近 ${samples.length} 条用户消息`,
    `平均每条 ${avgMessage} 字`,
    `平均句长约 ${avgSentence} 字`,
    `分点消息 ${bulletCount}/${samples.length} 条（${Math.round(bulletCount * 100 / samples.length)}%）`,
    `每条约 ${round1(emojiCount / samples.length)} 个 emoji`,
    `每条约 ${round1(particleTotal / samples.length)} 个语气词`,
    `每 100 字标点：${punctText}`,
  ]
  if (topParticles.length > 0) parts.push(`高频语气词：${topParticles.join('、')}`)
  return `${parts.join('；')}。`
}

/**
 * Pull the newest bounded conversation text for feedback analysis.
 * @param {readonly any[]} events - Surface events.
 * @param {number} maxChars - Character budget.
 */
function recentConversationText(events, maxChars) {
  const messages = collectMessages(events)
  const picked = []
  let total = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const clipped = clipText(message.display, 2_000)
    const block = `${message.role === 'user' ? '用户' : '助手'}：${clipped}`
    if (total + block.length + 2 > maxChars && picked.length > 0) break
    picked.unshift(block)
    total += block.length + 2
  }
  return picked.join('\n\n')
}

/**
 * Extract direct user messages and assistant text from SurfaceEvents,
 * preserving pure text separately from non-text attachment placeholders.
 * @param {readonly any[]} events - Surface events in model-history order.
 * @returns {Array<{ role: 'user' | 'assistant', text: string, display: string }>}
 */
function collectMessages(events) {
  const messages = []
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      const text = blocksText(event.data.content)
      const attachments = attachmentPlaceholders(event.data.content)
      const display = [attachments, text].filter(Boolean).join(' ').trim()
      if (display !== '') messages.push({ role: 'user', text, display })
    } else if (event.type === 'assistant/message') {
      const content = event.data?.message?.content ?? event.data?.content
      const text = blocksText(content)
      const attachments = attachmentPlaceholders(content)
      const display = [attachments, text].filter(Boolean).join(' ').trim()
      if (display !== '') messages.push({ role: 'assistant', text, display })
    }
  }
  return messages
}

/**
 * Summarize compact placeholders for non-text media/file blocks in a message.
 * @param {unknown} content - Message content blocks.
 */
function attachmentPlaceholders(content) {
  if (!Array.isArray(content)) return ''
  let images = 0
  let audio = 0
  let video = 0
  let files = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'image') images += 1
    else if (block.type === 'audio') audio += 1
    else if (block.type === 'video') video += 1
    else if (block.type === 'file' || block.type === 'document' || block.type === 'attachment') files += 1
  }
  const tags = []
  if (images > 0) tags.push(images === 1 ? '[图片]' : `[图片×${images}]`)
  if (audio > 0) tags.push(audio === 1 ? '[音频]' : `[音频×${audio}]`)
  if (video > 0) tags.push(video === 1 ? '[视频]' : `[视频×${video}]`)
  if (files > 0) tags.push(files === 1 ? '[附件]' : `[附件×${files}]`)
  return tags.join(' ')
}

/**
 * Build a compact summary of the assistant's tool calls in the latest turn
 * (after the last direct human user message), capped for low latency.
 * @param {readonly any[]} events - Surface events in model-history order.
 */
function summarizeLastTurnTools(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  let startIndex = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      startIndex = index
      break
    }
  }
  const calls = []
  const byId = new Map()
  const recordCall = (id, name, rawArgs) => {
    if (typeof name !== 'string' || name.trim() === '') return
    const key = typeof id === 'string' && id !== '' ? id : `anon:${calls.length}`
    if (byId.has(key)) return
    const entry = { id: key, name: name.trim(), args: parseToolArgs(rawArgs), done: false, isError: false }
    byId.set(key, entry)
    calls.push(entry)
  }
  for (let index = startIndex + 1; index < events.length; index += 1) {
    const event = events[index]
    if (!event || typeof event !== 'object') continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content ?? event.data?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool-call' || block?.type === 'tool_use') {
            recordCall(block.id, block.name, block.arguments ?? block.input)
          }
        }
      }
    } else if (event.type === 'tool/call') {
      recordCall(event.data?.callId ?? event.data?.id, event.data?.name, event.data?.arguments)
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message
      const callId = msg?.toolCallId ?? msg?.source?.callId ?? event.data?.callId
      const entry = typeof callId === 'string' ? byId.get(callId) : undefined
      if (entry === undefined) continue
      entry.done = true
      if (event.data?.isError || msg?.isError) entry.isError = true
      else {
        const resultText = blocksText(msg?.content)
        if (/^(?:error:|command exited with code [1-9]|exit code:\s*[1-9])/iu.test(resultText)) {
          entry.isError = true
        }
      }
    }
  }
  if (calls.length === 0) return ''
  const maxItems = 12
  const shown = calls.length > maxItems ? calls.slice(-maxItems) : calls
  const lines = []
  if (calls.length > maxItems) lines.push(`（本轮共 ${calls.length} 次工具调用，仅列最近 ${maxItems} 次）`)
  let totalChars = lines.reduce((sum, line) => sum + line.length + 1, 0)
  for (const entry of shown) {
    const line = `- ${formatToolCallSummary(entry)}`
    if (totalChars + line.length + 1 > 800 && lines.length > 0) break
    lines.push(line)
    totalChars += line.length + 1
  }
  return lines.join('\n')
}

function parseToolArgs(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function formatToolCallSummary(entry) {
  const shortName = entry.name.replace(/^mcp__(.+?)__/u, '$1:')
  const args = entry.args
  let detail = ''
  if (entry.name === 'apply_patch' && typeof args?.input === 'string') {
    const files = []
    const seen = new Set()
    for (const match of args.input.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gmu)) {
      const name = basename(match[1].trim())
      if (name !== '' && !seen.has(name)) {
        seen.add(name)
        files.push(name)
      }
    }
    if (files.length > 0) {
      detail = files.length <= 4 ? files.join(', ') : `${files.slice(0, 4).join(', ')} 等 ${files.length} 个文件`
    }
  } else if (/^(?:read|read_file|edit|edit_file|write|write_file)$/u.test(entry.name)) {
    const pathValue = args?.file_path ?? args?.path ?? args?.Path
    if (typeof pathValue === 'string' && pathValue.trim() !== '') detail = basename(pathValue.trim())
  } else if (/^(?:bash|run_command)$/u.test(entry.name)) {
    const desc = typeof args?.description === 'string' ? args.description.replace(/\s+/gu, ' ').trim() : ''
    const rawCmd = args?.command ?? args?.CommandLine
    const cmd = typeof rawCmd === 'string'
      ? rawCmd.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*&&\s*/u, '').replace(/\s+/gu, ' ').trim()
      : ''
    const text = desc !== '' ? desc : cmd
    if (text !== '') {
      const compact = redactSensitive(text)
      detail = compact.length <= 60 ? compact : `${compact.slice(0, 59)}…`
    }
  } else if (args !== null) {
    for (const key of ['action', 'name', 'query', 'url', 'file_path', 'path']) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') {
        const value = redactSensitive(args[key].replace(/\s+/gu, ' ').trim())
        detail = value.length <= 40 ? value : `${value.slice(0, 39)}…`
        break
      }
    }
  }
  const showSuccess = /^(?:bash|run_command|apply_patch|edit|edit_file|write|write_file|plugin_manager|memory|cua_run_code)$/u.test(entry.name)
  const status = entry.isError ? ' → 失败' : (entry.done && showSuccess ? ' → 成功' : '')
  return detail === '' ? `${shortName}${status}` : `${shortName}(${detail})${status}`
}

/**
 * Flatten SurfaceEvents into a bounded conversation transcript.
 * Preserves the first human user request when long conversations truncate.
 * @param {readonly any[]} events - Surface events in model-history order.
 * @param {number} maxChars - Character bound for the transcript.
 * @returns {{ text: string, lastUserText: string | undefined, userVoice: string, truncated: boolean } | null}
 */
function buildTranscript(events, maxChars) {
  const messages = collectMessages(events)
  if (messages.length === 0 || messages[messages.length - 1].role !== 'assistant') return null

  const lastUserText = [...messages].reverse().find(message => message.role === 'user' && message.text !== '')?.text
  const firstUserIndex = messages.findIndex(message => message.role === 'user')
  const firstUserBlock = firstUserIndex >= 0
    ? `用户：${clipText(messages[firstUserIndex].display, Math.min(600, Math.floor(maxChars * 0.2)))}`
    : ''

  const picked = []
  let total = 0
  let earliestPicked = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const clipped = clipText(message.display, 4_000)
    let block = `${message.role === 'user' ? '用户' : '助手'}：${clipped}`
    if (total + block.length + 2 > maxChars) {
      if (picked.length > 0) break
      block = `${block.slice(0, Math.max(64, maxChars - 2)).trimEnd()}…`
    }
    picked.unshift(block)
    earliestPicked = index
    total = Math.min(maxChars, total + block.length + 2)
  }
  if (picked.length === 0) return null

  const truncated = picked.length < messages.length
  let headPrefix = ''
  if (truncated) {
    if (firstUserBlock !== '' && firstUserIndex < earliestPicked) {
      headPrefix = `${firstUserBlock}\n\n[中间更早的消息已省略]\n\n`
      while (picked.length > 2 && total + headPrefix.length > maxChars) {
        const dropped = picked.shift()
        total = Math.max(0, total - (dropped.length + 2))
      }
    } else {
      headPrefix = '[更早的消息已省略]\n\n'
    }
  }

  const voice = []
  let voiceChars = 0
  for (let index = messages.length - 1; index >= 0 && voice.length < VOICE_SAMPLE_LIMIT; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user' || message.text === '') continue
    const sample = clipText(message.text.replace(/\s+/gu, ' ').trim(), VOICE_SAMPLE_CHARS)
    if (voiceChars + sample.length + 2 > VOICE_TOTAL_CHARS) break
    voice.unshift(`- ${sample}`)
    voiceChars += sample.length + 3
  }
  return {
    text: `${headPrefix}${picked.join('\n\n')}`,
    lastUserText,
    userVoice: voice.join('\n'),
    truncated,
  }
}

/**
 * Concatenate the text blocks of one message content array.
 * @param {unknown} content - Message content blocks.
 */
function blocksText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Keep the head and tail of a long single message.
 * @param {string} text - Message text.
 * @param {number} limit - Maximum characters.
 */
function clipText(text, limit) {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.45)
  const tail = Math.floor(limit * 0.5)
  return `${text.slice(0, head)}\n…\n${text.slice(-tail)}`
}

/**
 * Turn raw model output into one editable, single-line suggestion.
 * @param {string} raw - Model text.
 * @param {string | undefined} lastUserText - Previous human message.
 */
function normalizeSuggestion(raw, lastUserText) {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (text === '' || /^(?:none|no prediction|无|无需预测|没有)[。.]?$/iu.test(text)) return null
  text = text.replace(/^```[a-z0-9_-]*\s*\n?/iu, '').replace(/\n?```\s*$/u, '').trim()
  text = text
    .replace(/^(?:(?:suggested|predicted)\s+(?:next\s+)?message|suggestion|prediction|next message|建议|预测|下一条消息)\s*[:：]\s*/iu, '')
    .replace(/^(?:user|用户)\s*[:：]\s*/iu, '')
    .trim()
  const pairs = [['"', '"'], ['“', '”'], ["'", "'"]]
  for (const [open, close] of pairs) {
    if (text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, -close.length).trim()
      break
    }
  }
  text = text.replace(/\s+/gu, ' ').trim()
  if (text === '') return null
  if (lastUserText !== undefined && loose(text) === loose(lastUserText)) return null
  return text
}

/**
 * Whitespace- and case-insensitive comparison form for duplicate rejection.
 * @param {string} text - Message text.
 */
function loose(text) {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase()
}

/**
 * Read a finite positive integer config value inside a fixed range.
 * @param {unknown} value - Candidate config value.
 * @param {number} fallback - Value used when the candidate is absent or invalid.
 * @param {number} min - Smallest accepted value.
 * @param {number} max - Largest accepted value.
 */
function positiveInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/**
 * @param {unknown} value - Candidate string.
 * @returns {string | undefined} Trimmed non-empty string.
 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Send one JSON response when the socket still accepts it.
 * @param {any} res - Node response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON body.
 */
function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}
