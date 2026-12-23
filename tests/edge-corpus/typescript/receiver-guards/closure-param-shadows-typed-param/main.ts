import { A } from "./a";
export function run(p: A, xs: { save(): number }[]) { // @def closure_param_shadows_typed_param=save
  return xs.map((p) => p.save()); // @goto closure_param_shadows_typed_param @known-gap missing_closure_param_shadows_typed_param observed=not_found
}
