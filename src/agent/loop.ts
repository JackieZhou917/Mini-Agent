import { streamText, type ModelMessage } from 'ai'

const MAX_STEPS = 10   // 最大循环次数

export interface BudgetState  {
  used: number
  limit: number
}

export async function agentLoop(
  model: any,
  tools: any,
  messages: ModelMessage[],
  system: string,
  budget: BudgetState,
) {
  let step = 0

  while (step < MAX_STEPS) {
    step++
    console.log(`\n --- Step ${step} ---`)
    const result = streamText({
      model,
      system,
      tools,
      messages
      // 不配置 stopWhen, 就只会跑一次
    })

    let hasToolCall = false
    let fullText = ''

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
          break;
        case 'tool-result':
          console.log(`\n [结果: ${JSON.stringify(part.output)}]`)
          break;
      }
    }

    const stepMessages = await result.response  // 流关闭后取本步的完整消息（含 assistant 的 tool-call 和工具的 tool-result），追加进 messages 供下一轮使用
    messages.push(...stepMessages.messages)

    // 退出条件
    if (!hasToolCall) {
      if(fullText) {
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