import { Base } from "./base";
export function run() {
  const r = new (class extends Base { save() { return 2; } })();
  return r.save(); // @goto not_found=save @not-ref class_expression_override_base @not-ref class_expression_override_other
}
export function named() {
  const r = new Base();
  return r.save(); // @goto class_expression_override_base=save @not-ref class_expression_override_other
}
