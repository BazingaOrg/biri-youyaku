export type PasteKind = 'text' | 'new-link' | 'existing'
export type PastePrimary = 'generate' | 'read'

export interface PasteMatch {
  documentId: string
  title: string
  bvid?: string | null
  savedAt?: number | null
}

export interface PasteAction {
  kind: PasteKind
  primary: PastePrimary | null
  existing: PasteMatch | null
}

export function resolvePasteAction(input: {
  isLink: boolean
  existing?: PasteMatch | null
}): PasteAction {
  if (!input.isLink) {
    return {kind: 'text', primary: null, existing: null}
  }
  if (input.existing) {
    return {kind: 'existing', primary: 'read', existing: input.existing}
  }
  return {kind: 'new-link', primary: 'generate', existing: null}
}
