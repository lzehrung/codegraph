<?php

declare(strict_types=1);

use PhpParser\Node;
use PhpParser\Node\Expr;
use PHPStan\Analyser\Scope;
use PHPStan\Rules\Rule;
use PHPStan\Type\TypeCombinator;

/** @implements Rule<Expr> */
final class CodegraphReceiverRule implements Rule {
    public function getNodeType(): string { return Expr::class; }

    public function processNode(Node $node, Scope $scope): array {
        if (!($node instanceof Expr\MethodCall || $node instanceof Expr\NullsafeMethodCall ||
            $node instanceof Expr\PropertyFetch || $node instanceof Expr\NullsafePropertyFetch)) return [];
        if (!$node->name instanceof Node\Identifier) return [];
        $row = [$scope->getFile(), $node->name->getStartFilePos(), $this->receiver($node, $scope)];
        if ($output = getenv('CODEGRAPH_PHP_STAN')) file_put_contents($output, json_encode($row, JSON_THROW_ON_ERROR) . "\n", FILE_APPEND);
        return [];
    }

    private function receiver(Expr $node, Scope $scope): ?array {
        $type = $scope->getNativeType($node->var);
        if ($node instanceof Expr\NullsafeMethodCall || $node instanceof Expr\NullsafePropertyFetch) {
            $type = TypeCombinator::removeNull($type);
        }
        $names = $type->getObjectClassNames();
        if (!$type->isObject()->yes() || count($names) !== 1) return null;
        $classes = $type->getObjectClassReflections();
        if (count($classes) !== 1) return null;
        $class = $classes[0];
        $name = $node->name->name;
        $declaring = null;
        if ($node instanceof Expr\MethodCall || $node instanceof Expr\NullsafeMethodCall) {
            if ($class->hasNativeMethod($name)) {
                $method = $class->getNativeMethod($name);
                if ($scope->canCallMethod($method)) $declaring = $method->getDeclaringClass()->getName();
            }
        } elseif ($class->hasNativeProperty($name)) {
            $property = $class->getNativeProperty($name);
            if ($scope->canAccessProperty($property)) $declaring = $property->getDeclaringClass()->getName();
        }
        return [$class->getName(), $declaring];
    }
}
