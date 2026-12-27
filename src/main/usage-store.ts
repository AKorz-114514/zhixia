import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  normalizeUsageEvent,
  summarizeUsage,
  type UsageEvent,
  type UsageSummary
} from '../core/usage'

const MAX_EVENTS = 2000

/**
 * Append-only local usage ledger. It is intentionally separate from `.not`
 * packages and from the searchable note index; clearing it never touches notes.
 */
export class UsageStore {
  readonly filePath: string
  private events: UsageEvent[] = []

  constructor(filePath: string) {
    this.filePath = filePath
    this.load()
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return
      const lines = readFileSync(this.filePath, 'utf8').split(/\r?\n/)
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const event = normalizeUsageEvent(JSON.parse(line))
          if (event) this.events.push(event)
        } catch {
          // Ignore a damaged line; the rest of the ledger stays useful.
        }
      }
      if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS)
    } catch {
      this.events = []
    }
  }

  record(event: UsageEvent): void {
    this.events.push(event)
    if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS)
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
    } catch {
      // A ledger write failure must never block the actual AI action.
    }
  }

  summary(now = new Date()): UsageSummary {
    return summarizeUsage(this.events, now)
  }

  recent(limit = 20): UsageEvent[] {
    return this.events.slice(-Math.max(1, Math.min(200, limit))).reverse()
  }

  clear(): void {
    this.events = []
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(this.filePath, '', 'utf8')
    } catch {
      // Ignore: the in-memory ledger is still cleared.
    }
  }
}
