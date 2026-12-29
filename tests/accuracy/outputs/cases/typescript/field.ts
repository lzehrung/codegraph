import { execute, counter } from './types'

type ConstructOnly = new () => object
export class RefWorker {
  run: typeof execute = execute
  alias = execute
  typed!: (value: number) => string
  flag: typeof counter = counter
  build!: ConstructOnly
}

export function caller(worker: RefWorker) {
  return worker.run(1) + worker.alias(2) + worker.typed(3)
}
new RefWorker().run(1)
