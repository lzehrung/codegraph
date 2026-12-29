import { KEY, makeKey } from './types'

declare module './types' {
  interface Context { extra: number }
}

export class Computed {
  [KEY]() { return 1 }
  [makeKey()]() { return 2 }
  KEY() { return 3 }
}
