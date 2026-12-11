import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { AGY_BRIDGE_ERROR, McpToolBridge } from '../src/bridge/mcp-bridge.js'
import type { BridgeParkedCall } from '../src/bridge/mcp-bridge.js'
import { renderToolSignature } from '../src/session/tool-args.js'

const BRIDGE_CALL_TOOL_NAME = 'read_note'
const BRIDGE_DISCOVER_TOOL_NAME = 'dsh_discover_tools'

const READ_TOOL: ToolSchema = {
  name: 'read_note',
  description: 'Read a note by path',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' } },
    required: ['file_path'],
  },
}

const bridges: McpToolBridge[] = []
const clients: Client[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => undefined)
})

async function connectClient(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  await client.connect(transport)
  clients.push(client)
  return client
}

describe('Plan A concurrent multi-scope McpToolBridge', () => {
  it('supports two conversations running concurrent tool calls and deliveries without interference', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    bridge.beginRound([READ_TOOL], 'conv-A::chat')
    bridge.beginRound([READ_TOOL], 'conv-B::chat')

    const parkedA: BridgeParkedCall[] = []
    const parkedB: BridgeParkedCall[] = []
    bridge.onParked('conv-A::chat', (call) => parkedA.push(call))
    bridge.onParked('conv-B::chat', (call) => parkedB.push(call))

    const clientA = await connectClient(bridge.url!, bridge.tokenFor('conv-A::chat'))
    const clientB = await connectClient(bridge.url!, bridge.tokenFor('conv-B::chat'))

    // 同时发起两个对话的工具调用
    const callA = clientA.callTool({ name: BRIDGE_CALL_TOOL_NAME, arguments: { file_path: 'a.txt' } })
    const callB = clientB.callTool({ name: BRIDGE_CALL_TOOL_NAME, arguments: { file_path: 'b.txt' } })

    await new Promise((r) => setTimeout(r, 30))
    expect(parkedA).toHaveLength(1)
    expect(parkedB).toHaveLength(1)
    expect(parkedA[0]!.arguments).toContain('a.txt')
    expect(parkedB[0]!.arguments).toContain('b.txt')

    // 取消 conv-A 不应影响 conv-B 的待回喂调用
    bridge.resetPending('A cancelled', 'conv-A::chat')
    const resA = await callA
    expect(resA.isError).toBe(true)
    expect(bridge.hasPending(parkedB[0]!.callId)).toBe(true)

    await bridge.deliverResults([{ callId: parkedB[0]!.callId, text: 'content-of-b', isError: false }])
    const resB = await callB
    expect(resB.isError).not.toBe(true)
    expect(JSON.stringify(resB.content)).toContain('content-of-b')
  })

  it('rejects calls missing required arguments immediately without parking', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound([READ_TOOL], 'conv-C::chat')

    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-C::chat', (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-C::chat'))
    const result = await client.callTool({ name: BRIDGE_CALL_TOOL_NAME, arguments: {} })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain(AGY_BRIDGE_ERROR.INVALID_ARGUMENTS)
    expect(parked).toHaveLength(0)
  })

  it('deduplicates concurrent start() calls and closes channels on invalidateScope()', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await Promise.all([bridge.start(), bridge.start(), bridge.start()])
    expect(bridge.listening).toBe(true)
    const boundUrl = bridge.url
    expect(boundUrl).toBeTruthy()
    await bridge.start()
    expect(bridge.url).toBe(boundUrl)

    bridge.beginRound([READ_TOOL], 'conv-D::chat')
    const client = await connectClient(boundUrl!, bridge.tokenFor('conv-D::chat'))
    bridge.invalidateScope('conv-D::chat', 'session invalidated')
    expect(bridge.hasScope('conv-D::chat')).toBe(false)
    await expect(client.callTool({ name: BRIDGE_CALL_TOOL_NAME, arguments: { name: 'read_note', arguments: { file_path: 'x.txt' } } })).rejects.toThrow()
  })

  it('lists only the two bridge entries and discovers and calls tools from an oversized catalog', async () => {
    const longProse = 'Detailed instructions for executing commands safely. '.repeat(25)
    const bashLike: ToolSchema = {
      name: 'bash',
      description: longProse,
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: longProse },
          command: { type: 'string', description: longProse },
          sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: longProse },
        },
        required: ['description', 'command'],
      },
    }
    const target = 'mcp__jadx__get_main_application_classes_names'
    const oversized: ToolSchema[] = [
      bashLike,
      ...Array.from({ length: 149 }, (_, idx) => ({
        name: idx === 0 ? target : idx === 1 ? 'bad tool/name' : `extra_tool_${idx}`,
        description: `Tool ${idx}: ${'verbose description text '.repeat(18)}`,
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: `Target parameter ${idx}: ${'details '.repeat(20)}` },
          },
          required: ['target'],
        },
      })),
    ]

    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound(oversized, 'conv-E::chat')
    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-E::chat', (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-E::chat'))
    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name)).toContain('bash')
    expect(listed.tools.map((t) => t.name)).toContain('dsh_call_tool')
    expect(listed.tools.map((t) => t.name)).not.toContain('bad tool/name')
    for (const tool of listed.tools) expect(tool._meta).toEqual({ 'antigravity/alwaysLoad': true })

    expect(listed.tools.find(tool => tool.name === 'bash')?.inputSchema).toMatchObject({ type: 'object', required: ['description', 'command'] })
    expect(listed.tools.some(tool => tool.name === 'bad tool/name')).toBe(false)
    expect(parked).toHaveLength(0)

    const missingArgRes = await client.callTool({
      name: target,
      arguments: {},
    })
    expect(missingArgRes.isError).toBe(true)
    expect(JSON.stringify(missingArgRes.content)).toContain('缺少必填参数 target')

    const routedCall = client.callTool({
      name: target,
      arguments: { target: 'ok-val' },
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(parked).toHaveLength(1)
    expect(parked[0]!.name).toBe(target)
    expect(JSON.parse(parked[0]!.arguments)).toEqual({ target: 'ok-val' })
    await bridge.deliverResults([{ callId: parked[0]!.callId, text: 'routed-ok', isError: false }])
    const routedRes = await routedCall
    expect(routedRes.isError).not.toBe(true)
    expect(JSON.stringify(routedRes.content)).toContain('routed-ok')
  })

  it('keeps MCP entries stable while discovery reflects mid-turn changes on the same client', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    const owner = 'conv-dynamic::chat'
    bridge.beginRound([READ_TOOL], owner)
    const parked: BridgeParkedCall[] = []
    bridge.onParked(owner, (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor(owner))
    let listChangedCount = 0
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount += 1
    })

    const initial = await client.listTools()
    expect(initial.tools.map((t) => t.name)).toEqual(['read_note'])
    expect(initial.tools.some(tool => tool.name === 'office_render')).toBe(false)

    const inFlight = client.callTool({ name: BRIDGE_CALL_TOOL_NAME, arguments: { file_path: 'doc.md' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(parked).toHaveLength(1)

    // 工具未变更时不推送 list_changed
    bridge.publishTools([READ_TOOL], owner)
    // 模拟加载 skill 后动态新增工具
    const dynamicTool: ToolSchema = {
      name: 'office_render',
      description: 'Render office document',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }
    bridge.publishTools([READ_TOOL, dynamicTool], owner)

    await bridge.deliverResults([{ callId: parked[0]!.callId, text: 'loaded', isError: false }])
    const callRes = await inFlight
    expect(callRes.isError).not.toBe(true)
    expect(listChangedCount).toBe(1)

    const updated = await client.listTools()
    expect(updated.tools.map(tool => tool.name)).toEqual(['read_note', 'office_render'])
  })

  it('renders JSON Schema constraints in signatures and serves full uncompressed schemas locally via dsh_discover_tools(names)', async () => {
    const constrained: ToolSchema = {
      name: 'memory_image',
      description: '读取记忆图片。格式：image 必须填完整占位符 [图片 <id> <mime> <宽>×<高> <字节>字节]。',
      parameters: {
        type: 'object',
        properties: {
          image: {
            type: 'string',
            minLength: 8,
            maxLength: 200,
            pattern: '^\\[图片 .+\\]$',
            description: '占位符：必须与上下文一致，例如 [图片 img1 image/png 100×100 123字节]',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: '最多返回条数',
          },
          tags: {
            type: 'array',
            items: { type: 'string', format: 'uri' },
            minItems: 1,
            maxItems: 5,
          },
        },
        required: ['image'],
      },
    }

    const sig = renderToolSignature(constrained)
    expect(sig).toContain('image: string(len 8..200, /^\\[图片 .+\\]$/)')
    expect(sig).toContain('limit?: integer(1..8)')
    expect(sig).toContain('tags?: string(uri)[](1..5)')

    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound([constrained], 'conv-schema-router')
    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-schema-router', (call) => parked.push(call))
    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-schema-router'))

    const descRes = await client.listTools()
    expect(descRes.tools.find(tool => tool.name === 'memory_image')?.description).toContain('[图片 <id> <mime> <宽>×<高> <字节>字节]')
    expect(descRes.tools.find(tool => tool.name === 'memory_image')?.inputSchema).toEqual(constrained.parameters)
    expect(parked).toHaveLength(0)

    // 缺参报错同步带出缺失参数的原始说明
    const missingRes = await client.callTool({
      name: 'memory_image',
      arguments: {},
    })
    expect(missingRes.isError).toBe(true)
    expect(JSON.stringify(missingRes.content)).toContain('占位符：必须与上下文一致')
    expect(parked).toHaveLength(0)
  })

  it('Issue #17: generates cross-instance unique callIds across bridge rebuilds/restarts within provider length limits', async () => {
    const bridge1 = new McpToolBridge()
    const bridge2 = new McpToolBridge()
    bridges.push(bridge1, bridge2)
    await Promise.all([bridge1.start(), bridge2.start()])

    bridge1.beginRound([READ_TOOL], 'conv-restart::chat')
    bridge2.beginRound([READ_TOOL], 'conv-restart::chat')

    const ids1: string[] = []
    const ids2: string[] = []
    bridge1.onParked('conv-restart::chat', (call) => {
      ids1.push(call.callId)
      void bridge1.deliverResults([{ callId: call.callId, text: 'ok1', isError: false }])
    })
    bridge2.onParked('conv-restart::chat', (call) => {
      ids2.push(call.callId)
      void bridge2.deliverResults([{ callId: call.callId, text: 'ok2', isError: false }])
    })

    const client1 = await connectClient(bridge1.url!, bridge1.tokenFor('conv-restart::chat'))
    const client2 = await connectClient(bridge2.url!, bridge2.tokenFor('conv-restart::chat'))

    await client1.callTool({ name: 'read_note', arguments: { file_path: '1.txt' } })
    await client1.callTool({ name: 'read_note', arguments: { file_path: '2.txt' } })
    await client2.callTool({ name: 'read_note', arguments: { file_path: '3.txt' } })

    expect(ids1).toHaveLength(2)
    expect(ids2).toHaveLength(1)
    expect(ids1[0]).not.toBe(ids1[1])
    expect(ids1[0]).not.toBe(ids2[0])
    expect(ids1[1]).not.toBe(ids2[0])
    for (const id of [...ids1, ...ids2]) {
      expect(id).toMatch(/^dsh-tools-[0-9a-f]{12}-\d+$/)
      expect(id.length).toBeLessThanOrEqual(40)
    }
  })

  it('Issue #19: disables Node default 5-minute HTTP requestTimeout on loopback MCP server', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    expect(bridge.requestTimeout).toBe(0)
  })
})
