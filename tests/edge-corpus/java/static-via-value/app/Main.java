package app;

import lib.Repo;

class Main {
  int calls(Repo repo) { return repo.save(); } // @goto staticSave @ref staticSave @not-ref decoySave @rename staticSave safe
  int reads(Repo repo) { return repo.COUNT; } // @goto staticCount @ref staticCount @not-ref decoyCount @rename staticCount safe
  int control(Other repo) { return repo.save(); } // @goto decoySave @not-ref staticSave
}
