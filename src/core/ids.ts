export function newId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function newNoteId(): string {
  return newId('nt')
}

export function newBlockId(): string {
  return newId('bk')
}

export function newSourceId(): string {
  return newId('src')
}

export function newRelationId(): string {
  return newId('rel')
}

export function newDraftId(): string {
  return newId('draft')
}

export function newTaskId(): string {
  return newId('task')
}
