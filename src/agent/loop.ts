import { streamText, type ModelMessage } from 'ai'
import { detect, resetHistory, recordResult, recordCall, markHistory, rollbackHistory } from './loop-detection'
import { isRetryAble, calculateDelay, sleep } from './retry'
import { ToolRegistry } from '../tools/tool-registry'

const MAX_STEPS = 10   // 最大循环次数
const MAX_RETRIES = 3   // 最大重试次数

export interface BudgetState {
  used: number
  limit: number
}

export async function agentLoop(
  model: any,
  tools: ToolRegistry,
  messages: ModelMessage[],
  system: string,
  budget: BudgetState,
) {
  let step = 0

  resetHistory()  // 重置工具执行的历史记录

  while (step < MAX_STEPS) {
    step++
    console.log(`\n --- Step ${step} ---`)


    let hasToolCall = false    // 当前这轮有没有工具调用
    let fullText = ''          // 当前这轮模型的输出文本
    let shouldBreak = false    // 是否需要熔断
    let stepResponse: Awaited<ReturnType<typeof streamText>['response']> | undefined  // 成功的 attempt 才会有值
    let pendingWarnings: string[] = []  // 暂存警告消息，流结束后再注入，保证时序正确
    let stepUsage: Awaited<ReturnType<typeof streamText>['usage']> | undefined  // 成功的 attempt 才会有值

    // 步骤重试：应该包裹 streamText, 和 result的处理
    let lastError: unknown
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const historyMark = markHistory()  // attempt 开始前的历史快照，失败时回滚
      try {
        const result = streamText({
          model,
          system: system + tools.getDeferredToolSummary(),   // 每次请求实时生成延迟工具清单，与 toAISDKFormat 同步，避免启动时快照过期
          tools: tools.toAISDKFormat(),
          messages,
          maxRetries: 0,   // 不重试
          onError: () => { }
          // 不配置 stopWhen, 就只会跑一次
        })

        for await (const part of result.fullStream) {
          // fullStream 是ai库生成的实时消费流：里面装的是模型的输出，并且当工具调用完毕后ai库会自动的将结果推入这个流，streamText 那边边推，这边边收，不是遍历已完成的结果
          // console.log(part)
          switch (part.type) {
            case 'text-delta':
              process.stdout.write(part.text)
              fullText += part.text
              break;
            case 'tool-call':
              hasToolCall = true
              console.log(`\n [调用: ${part.toolName}(${JSON.stringify(part.input)})]`)
              // 检测是否需要熔断或者警告（必须在 recordCall 之前跑，阈值语义才是"第 N 次重复时触发"）
              const detection = detect(part.toolName, part.input)
              recordCall(part.toolName, part.input)  // 无条件记录，保证警告档能升级到熔断档
              if (detection.stuck) {  // 至少到了危险警告阶段
                console.log(` ${detection.message}`)
                if (detection.level === 'critical') {  // 直接熔断
                  shouldBreak = true
                } else {
                  // 警告阈值：先暂存，等本步消息写回后再注入（不能当场 push，否则会排在本次 tool-call 之前）
                  pendingWarnings.push(detection.message)
                }
              }
              break;
            case 'tool-result':
              console.log(`\n [结果: ${JSON.stringify(part.output)}]`)
              recordResult(part.toolName, part.input, part.output)  // part 自带 toolName/input，直接回填结果指纹
              break;
          }
        }

        stepResponse = await result.response   // 流关闭后取本步的完整消息（含 assistant 的 tool-call 和工具的 tool-result），追加进 messages 供下一轮使用
        stepUsage = await result.usage   // 流关闭后取本步的Token用量
        break
      } catch (error) {
        lastError = error
        if (!isRetryAble(error)) throw error  // 不可重试的错误直接抛出
        rollbackHistory(historyMark)  // 回滚失败 attempt 已记录的工具调用，避免污染重复检测
        const delay = calculateDelay(attempt)
        console.log(` [重试 第 ${attempt}/${MAX_RETRIES} 次，${delay}ms 后重试]`)  // 计算重试延迟，单位毫秒
        await sleep(delay)
        hasToolCall = false
        fullText = ''
        shouldBreak = false
        pendingWarnings = []
      }
    }

    // 重试耗尽仍失败：for 条件退出不会 rethrow，这里兜底抛出，避免在 stepResponse 上崩溃
    if (!stepResponse) throw lastError

    // 判断是否需要熔断
    if (shouldBreak) {
      console.log('\n [死循环检测触发，Agent已停止]')
      break
    }

    messages.push(...stepResponse.messages)
    // 警告在流结束后注入：排在本次 assistant tool-call / tool-result 之后，模型看到的时序才是"先调用、后被警告"
    if (pendingWarnings.length > 0) {
      messages.push({
        role: 'user' as const,
        content: `[系统提醒] ${pendingWarnings.join('；')}，请换个思路解决问题，不要重复调用同一个工具`,
      })
    }

    // Token预算追踪：记录当前这轮的Token用量 (输入 + 输出 的Token计算已经在 streamText 中做了)
    const inputTokens = typeof stepUsage?.inputTokens === 'number' ? stepUsage.inputTokens : ((stepUsage?.inputTokens as any)?.total || 0)
    const outputTokens = typeof stepUsage?.outputTokens === 'number' ? stepUsage.outputTokens : ((stepUsage?.outputTokens as any)?.total || 0)
    budget.used += inputTokens + outputTokens
    const pct = Math.round((budget.used / budget.limit) * 100)
    console.log(` [Token预算已使用: ${budget.used}/${budget.limit}，${pct}%]`)

    // 检查是否超过预算
    if (budget.used > budget.limit) {
      console.log('\n [Token预算耗尽，Agent已强制停止]')
      break
    }

    // 退出条件
    if (!hasToolCall) {
      if (fullText) {
        console.log()
      }
      break
    }

    // 还有工具调用，继续循环
    console.log(' -> 模型仍在工作，继续下一步...')
  }

  if (step >= MAX_STEPS) {
    console.log('循环次数超过最大限制，循环结束')
  }

  // console.log(messages[messages.length - 1].content)
}