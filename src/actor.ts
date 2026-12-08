import { Actor, Interleave } from 'terse-sdk/actor'
import { loadDocument, storeDocument, ThreadService, Registry } from './runtime.mjs'
import packages from './packages.generated.mjs'

const registry = new Registry(packages)
const services = new WeakMap<StandardThread, ThreadService>()

type ThreadEvent = { type: string, [key: string]: Json }
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function getService(actor: StandardThread, id: string, emit: (frame: ThreadEvent) => void): ThreadService {
  let service = services.get(actor)
  if (service) return service

  actor.db.exec('CREATE TABLE IF NOT EXISTS thread (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), doc TEXT NOT NULL)')
  const [row] = actor.db.exec<{ doc: string }>('SELECT doc FROM thread WHERE singleton = 1')
  service = new ThreadService({
    id, registry, doc: row ? loadDocument(id, row.doc, process.env.THREAD_STORAGE_KEY) : null,
    emit,
    instanceEnv: JSON.parse(process.env.THREAD_INSTANCE_ENV ?? '{}'),
    checkpoint(doc: object) {
      actor.db.exec('INSERT INTO thread VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET doc = excluded.doc', storeDocument(id, doc, process.env.THREAD_STORAGE_KEY))
    },
    setAlarm(time: number | null) {
      if (time === null) {
        if (actor.alarm.get() !== null) actor.alarm.delete()
      } else if (actor.alarm.get() !== time) actor.alarm.set(time)
    },
    async rpc(target: string, operation: string, input: unknown) {
      const reply = await StandardThread.get(target).request(operation, JSON.stringify(input))
      return JSON.parse(reply)
    }
  })
  services.set(actor, service)
  return service
}

export class StandardThread extends Actor {
  @Interleave
  async request(operation: string, input: string): Promise<string> {
    const result = await getService(this, this.id, frame => this.broadcast(frame)).request(operation, JSON.parse(input))
    return JSON.stringify(result ?? null)
  }

  @Interleave
  async onAlarm(): Promise<void> {
    await getService(this, this.id, frame => this.broadcast(frame)).wake()
  }
}
