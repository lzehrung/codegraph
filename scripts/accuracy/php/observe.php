<?php

declare(strict_types=1);

function __codegraph_receive(mixed $receiver, string $site, string $kind, string $name, ?string $scope): mixed {
    if (!is_object($receiver)) return $receiver;
    $class = new ReflectionClass($receiver);
    $lineage = [$class->getName(), ...array_values(class_parents($receiver)), ...array_values(class_implements($receiver))];
    $binding = [$site, null, null, false, false, $lineage];
    try {
        $lexical = $scope && is_a($receiver, $scope) ? new ReflectionClass($scope) : null;
        $method = $kind === 'm';
        $ref = null;
        if ($lexical && ($method ? $lexical->hasMethod($name) : $lexical->hasProperty($name))) {
            $candidate = $method ? $lexical->getMethod($name) : $lexical->getProperty($name);
            if ($candidate->isPrivate() && strcasecmp($candidate->getDeclaringClass()->getName(), $scope) === 0) $ref = $candidate;
        }
        $ref ??= $method ? $class->getMethod($name) : $class->getProperty($name);
        // Magic access and dynamically created properties do not name a written member.
        $owner = $ref->getDeclaringClass();
        if ($ref->isPrivate() && strcasecmp($owner->getName(), $scope ?? '') !== 0) return $receiver;
        if ($ref->isProtected() && (!$scope || (!is_a($receiver, $scope) && !is_a($scope, $owner->getName(), true)))) return $receiver;
        if (!$method && !$ref->isDefault()) return $receiver;
        $file = $method ? $ref->getFileName() : $owner->getFileName();
        $line = $method ? $ref->getStartLine() : $owner->getStartLine();
        $binding = [$site, $owner->getName(), $ref->getName(), $file, $line, $lineage];
    } catch (ReflectionException) {
        // Even if magic dispatch supplies the member, keep the actual receiver type.
    } finally {
        __codegraph_trace($binding);
    }
    return $receiver;
}

function __codegraph_trace(array $entry): void {
    static $stream = null, $seen = [];
    $row = json_encode($entry, JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR);
    if (isset($seen[$row])) return;
    $seen[$row] = true;
    $stream ??= fopen((string)getenv('CODEGRAPH_PHP_TRACE'), 'ab');
    fwrite($stream, $row . "\n");
}

if (getenv('CODEGRAPH_PHP_TRACE')) {
    register_shutdown_function(static function (): void {
        foreach ([...get_declared_classes(), ...get_declared_interfaces(), ...get_declared_traits()] as $name) {
            $type = new ReflectionClass($name);
            __codegraph_trace(['type', $name, $type->getName(), $type->getFileName()]);
        }
        foreach (get_defined_functions()['user'] as $name) {
            $fn = new ReflectionFunction($name);
            __codegraph_trace(['function', $name, $fn->getName(), $fn->getFileName()]);
        }
    });
}
require __DIR__ . '/loader.php';
