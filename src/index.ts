import 'dotenv/config'
import { type ModelMessage } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createMockModel } from './mock-model'
import { createInterface } from 'readline'
import { toolRegistry, type ToolDefinition } from './tools/registry'
import './tools'    // 副作用导入：触发工具注册
import { agentLoop, type BudgetState } from './agent/loop'
import { MCPClient } from './tools/mcp-client'
import { SessionStore } from './session/store'
import { PromptBuilder, coreRules, toolGuide, deferredTools, sessionContext, type PromptContext } from './context/prompt-builder'
import { microcompact, summarize, estimateTokens } from './context/compressor'
import { estimateMessagesTokens, applyDefense, TokenTracker} from './context/defense'
import { UsageTracker } from './usage/tracker'


// 定义模型
const qwen = createOpenAI({   // 创建 OpenAI 模型qwen，用于生成文本
  baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKey: process.env.DASHSCOPE_API_KEY as any,
})
const model = process.env.DASHSCOPE_API_KEY ? qwen.chat('qwen4-max') : createMockModel()

// 注册 tool_search 元工具
const toolSearchTool: ToolDefinition = {
  name: 'tool_search',
  description: '获取延迟工具的完整定义，传入工具名 (从系统提示的延迟工具列表中获取)，返回该工具的完整参数 Schema',
  parameters: { type: 'object', properties: { query: { type: 'string', description: '工具名, 如 “mcp__github__list_issues”。支持逗号分隔多个工具名 ' }  }, required: ['query'] },
  isConcurrencySafe: true,
  isReadOnly: true,
  execute: async ({ query }: { query: string }) => {
    const results = toolRegistry.searchTools(query)  // 搜出来哪些工具的searchHint 包含 query 字段
    return results.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  },

}
toolRegistry.register(toolSearchTool)

// 注册MCP服务中的工具
async function connectMCP() {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;

  let canSpawn = true;
  try {
    const { execSync } = await import('node:child_process');
    execSync('echo test', { stdio: 'ignore' });
  } catch {
    canSpawn = false;
  }

  if (githubToken && canSpawn) {
    // console.log('\n连接 GitHub MCP Server...');
    try {
      const client = new MCPClient(
        'pnpm', ['dlx', '@modelcontextprotocol/server-github'],
        { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken },
      );
      const tools = await toolRegistry.registerMCPServer('github', client);
      // console.log(`  已注册 ${tools.length} 个 MCP 工具`);
      return;
    } catch (err) {
      console.log(`  MCP 连接失败: ${err instanceof Error ? err.message : err}`);
    }
  }

  if (!githubToken) {
    console.log('\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，无法连接 GitHub MCP Server。');
  }
}

// 成本追踪
const tracker = new UsageTracker('.usage/total.jsonl')

async function main() {
  await connectMCP()  // 连接 MCP Server

  // Session 持久化
  const isContinue = process.argv.includes('--continue')
  const sessionId = 'default'
  const sessionStore = new SessionStore(sessionId)
  const timestamps = new Map<number, number>()
  const tokenTracker = new TokenTracker()  // 用于跟踪 token 用量

  let messages: ModelMessage[] = []
  if (isContinue && sessionStore.exists()) {
    messages = sessionStore.load(timestamps)  // 加载会话消息并记录时间戳
    tokenTracker.addMessages(messages)  // 更新tokenTracker
    console.log(`[Session] 恢复会话，共 ${messages.length} 条消息`)
  } else {
    console.log(`[Session] 新会话`)
  }

  // const allCount = toolRegistry.getAll().length
  // const acctiveTools = toolRegistry.getActiveTools()
  // const estimate = toolRegistry.countTokenEstimate()
  // console.log(`\n=== 工具统计 ===`);
  // console.log(`总工具数: ${allCount}`);
  // console.log(`当前活跃工具数: ${acctiveTools.length}`);
  // console.log(`延迟加载工具数: ${ allCount - acctiveTools.length }`);
  // console.log(`估算token数: ~${ estimate.active }(活跃) + ~${ estimate.deferred }(延迟，不占Prompt)`);
  

  const rl = createInterface({  // 创建 readline 接口，用于从命令行读取用户输入
    input: process.stdin,
    output: process.stdout,
  })


  // 通过 Prompt Pipe 组装 system prompt
  const promptBuilder = new PromptBuilder()
    .pipe('coreRules', coreRules())
    .pipe('toolGuide', toolGuide())
    .pipe('deferredTools', deferredTools())
    .pipe('sessionContext', sessionContext())
  
  const promptContext: PromptContext = {
    toolCount: toolRegistry.getActiveTools().length,
    deferredToolSummary: toolRegistry.getDeferredToolSummary(),
    sessionMessageCount: messages.length,
    sessionId,
  }
  
  const SYSTEM = promptBuilder.build(promptContext)

  // 压缩的三层防御
  const beforeTokens = estimateMessagesTokens(messages)
  console.log(`\n=== 三层即时防线 ===`);
  console.log(`[\n防线前] ${messages.length} 条消息, ~ ${beforeTokens} 个 token`);
  
  const defense = applyDefense(messages, timestamps)
  tokenTracker.replaceMessages(messages, defense.messages)
  messages = defense.messages  // 被压缩后的消息
  console.log(`[Layer 2: 截断] ${defense.truncated} 个超长结果被截断`);
  console.log(`[Layer 3: TTL] ${defense.softPruned} 个软修剪, ${defense.hardPruned} 个硬修剪`);
  console.log(`[防线后] ${messages.length} 条消息, ~${defense.tokenEstimate} tokens （节省了${beforeTokens - defense.tokenEstimate}）`);
  console.log(`三层防线后是要需要摘要压缩：${tokenTracker.status.needsAction}`)
  

  // // 启动时压缩
  // const beforeMCToken = estimateTokens(messages)
  // console.log(`[\n压缩前] ${messages.length} 条消息，${beforeMCToken} 个token`)
  // const mc = microcompact(messages)
  // messages = mc.messages
  // const afterMCToken = estimateTokens(messages)
  // console.log(`[Layer 1: Microcompact] 清理了 ${mc.cleared} 条工具调用结果，~ ${afterMCToken} 个token`);
  
  // let summary = ''
  // const compResult = await summarize(model, messages, summary)
  // messages = compResult.messages
  // summary = compResult.summary
  // const afterSummaryToken = estimateTokens(messages)
  // if (compResult.compressedCount > 0) {
  //   console.log(`[Layer 2: Summarize] 压缩了 ${compResult.compressedCount} 条消息，~ ${afterSummaryToken} 个token`);
  //   console.log(`[摘要预览] ${summary.slice(0, 150)}...`);
  // } else {
  //   console.log('[Layer 2: Summarize] 未触发摘要压缩');
  // }


  function ask() {
    rl.question('\nYou: ', async (input) => {
      const trimmed = input.trim()
      if (!trimmed || trimmed === 'exit') {
        console.log('Bye!')
        rl.close()
        await toolRegistry.closeAllMCPServers()   // 杀掉 MCP 子进程，释放 stdio 管道，事件循环才能清空退出
        return
      }

      const userMSG: ModelMessage = { role: 'user', content: trimmed }
      messages.push(userMSG)
      sessionStore.append(userMSG)

      const beforeLen = messages.length
      await agentLoop(model, toolRegistry, messages, SYSTEM, tracker)

      // 持久化本轮新增加的消息 (包含Agent Loop中会往messages里面push的消息)
      const newMessages = messages.slice(beforeLen)
      sessionStore.appendAll(newMessages)  // 追加的只有AgentLoop产生的消息
      ask()
    })
  }
  console.log('Mini Agent V0.5 is running - Agent-Loop (type "exit" to exit)')
  ask()
}

main().catch(console.error)