<?php
namespace Guard28\App;
use Guard28\BaseNs\Base;
use Guard28\B\Repo;
class Main extends Base {
  function run() {
    return $this->repo->save(); // @goto inherited_property_import_scope @known-gap missing_inherited_property_import_scope observed=not_found
  }
}
