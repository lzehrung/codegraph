<?php
namespace Guard26\App;
class Main {
  private A $repo;
  private B $Repo;
  function run() {
    return $this->Repo->save(); // @goto property_case_sensitive @known-gap missing_property_case_sensitive observed=not_found
  }
}
