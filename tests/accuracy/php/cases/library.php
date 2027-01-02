<?php

namespace Fixtures;

interface Meter { public function read(): int; } // @def requirement=read
class Base implements Meter {
    public function read(): int { return 4; } // @def base=read
}
class Row extends Base {
    public function read(): int { return 17; } // @def implementation=read
}
class Other {
    public function read(): int { return 0; } // @def decoy=read
}
function value(int $amount): int { return $amount; } // @def helper=value @def parameter=$amount
