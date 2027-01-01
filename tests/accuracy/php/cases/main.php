<?php

namespace Demo;

require __DIR__ . '/library.php';
use Fixtures\Meter;
use Fixtures\Row;
use function Fixtures\value as calculate; // @def alias=calculate @use helper=value

function typed(Meter $receiver): int {
    return $receiver->read(); // @use requirement=read @alternate implementation=read
}
function observed($receiver): int {
    return $receiver->read(); // @observed implementation=read
}
function unknown($receiver): int {
    return $receiver->read(); // @unknown read
}
function computed(Row $receiver, string $word): int {
    return $receiver->$word(); // @unknown word=$word
}
print calculate(amount: typed(new Row) + observed(new Row) - 17); // @use alias=calculate @use parameter=amount
strlen(''); // @outside strlen
