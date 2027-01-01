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

function inferred(): int {
    $row = [new Row];
    return $row[0]->read(); // @inferred implementation=read @notTarget decoy=read
}
function inferredWithoutExecution(): int {
    $row = new Row;
    return $row->read(); // @inferred implementation=read
}
/** @param Row $receiver */
function docOnly($receiver): int {
    return $receiver->read(); // @observed implementation=read
}
function unionReceiver(bool $pick): int {
    $receiver = $pick ? new Row : new \Fixtures\Other;
    return $receiver->read(); // @observed implementation=read
}
function externalReceiver(): string {
    $clock = new \DateTimeImmutable('2000-01-01');
    return $clock->format('Y'); // @inferredOutside format
}
function makeBase(): \Fixtures\Base { return new Row; }
function inferredWithOverride(): int {
    $receiver = makeBase();
    return $receiver->read(); // @inferred base=read @alternate implementation=read @notTarget decoy=read
}
inferred();
docOnly(new Row);
unionReceiver(true);
inferredWithOverride();
