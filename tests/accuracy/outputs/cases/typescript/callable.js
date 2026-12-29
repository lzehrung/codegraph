export class JavaScriptWorker {
  arrow = (value) => value
  expression = function (value) { return value }
  number = 1
}
export function caller(worker = new JavaScriptWorker()) {
  return worker.arrow(1) + worker.expression(2)
}
