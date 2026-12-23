<?php

class Rows implements \Countable {
  public function count(): int { return 0; } // @def external_countable_count=count @rename external_countable_count unsafe
}
