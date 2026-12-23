import { Repo } from "./a";
export function run(p: Repo) {
  return p.save(); // @goto nested_ns_shadows_import @known-gap wrong_nested_ns_shadows_import observed=nested_ns_shadows_import_decoy
}
namespace Other {
  export class Repo {
    save() { return 2; } // @def nested_ns_shadows_import_decoy=save
  }
}
