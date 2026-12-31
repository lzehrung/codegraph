import type { Worker } from './types'

export class ArrowWorker implements Worker {
  run = (value: number) => String(value)
}
export class ExpressionWorker implements Worker {
  run = function (value: number) { return String(value) }
}
export class MethodWorker implements Worker {
  run(value: number) { return String(value) }
}
export class ValueWorker { run = 1 }
