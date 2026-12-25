import { Repo } from "./a";

// The imported `Repo` opens the class in `namespace Other`.
export function run(p: Repo) {
  p.save();
}
namespace Other {
  export class Repo {
    save() {}
  }
}
