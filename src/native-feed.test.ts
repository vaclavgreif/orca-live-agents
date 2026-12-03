import { assert, test } from 'orca/testing'
import { NativeStatusFeed, parseStatusEvent, type StatusEvent, type StreamConnector } from './native-feed'

const session = { sessionId: 'chat', workspaceId: 'repo::/shop', state: 'working' as const, updatedAt: 20, since: 10 }
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('native status boundary drops prompts, tool inputs and reply text', () => {
  const parsed = parseStatusEvent({ type: 'snapshot', sessions: [
    { sessionId: 'chat', workspaceId: 'repo::/shop', status: 'working', updatedAt: 20, statusStartedAt: 10, conversationName: 'Build shop', latestPrompt: 'PRIVATE', toolInput: 'PRIVATE', lastAssistantMessage: 'PRIVATE' },
    { sessionId: 'bad', status: 'unexpected' }
  ] })
  assert.deepEqual(parsed, { type: 'snapshot', sessions: [{ ...session, title: 'Build shop' }] })
  assert.equal(JSON.stringify(parsed).includes('PRIVATE'), false)
  assert.equal(parseStatusEvent({ type: 'status', session: { sessionId: 'bad', workspaceId: 'w', status: 'working', updatedAt: Infinity } })?.type, 'status')
})

test('streams are shared per host, ignore stale frames, reconnect and dispose late connections', async () => {
  const connections: { receive(event: StatusEvent): void; lost(): void; signal: AbortSignal; closed: number }[] = []
  let changes = 0
  const connect: StreamConnector = async (_host, receive, lost, signal) => {
    const c = { receive, lost, signal, closed: 0 }; connections.push(c)
    return { close() { c.closed++ } }
  }
  const feed = new NativeStatusFeed(connect, () => { changes++ }, 5)
  feed.sync(['remote']); feed.sync(['remote'])
  await pause(1)
  assert.equal(connections.length, 1)
  assert.equal(feed.isLive('remote'), false)
  connections[0].receive({ type: 'snapshot', sessions: [session] })
  assert.equal(feed.isLive('remote'), true)
  connections[0].receive({ type: 'status', session: { ...session, state: 'done', updatedAt: 19 } })
  assert.equal(feed.get('remote', 'chat')?.state, 'working')
  connections[0].lost()
  assert.equal(feed.isLive('remote'), false)
  assert.equal(connections[0].signal.aborted, true)
  connections[0].receive({ type: 'status', session: { ...session, state: 'done', updatedAt: 30 } })
  await pause(20)
  assert.equal(connections.length, 2)
  connections[1].receive({ type: 'snapshot', sessions: [{ ...session, state: 'done', updatedAt: 40 }] })
  assert.equal(feed.get('remote', 'chat')?.state, 'done')
  feed.sync([])
  assert.equal(connections[1].signal.aborted, true)
  const count = changes
  connections[1].receive({ type: 'status', session })
  feed.dispose(); feed.sync(['remote'])
  await pause(10)
  assert.equal(changes, count)
  assert.equal(connections.length, 2)
})
