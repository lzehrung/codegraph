<?php

declare(strict_types=1);

use PhpParser\Node;
use PhpParser\Node\Expr;
use PHPStan\Analyser\Scope;
use PHPStan\Rules\Rule;

/** @implements Rule<Expr> */
final class CodegraphReceiverRule implements Rule {
    public function getNodeType(): string { return Expr::class; }

    public function processNode(Node $node, Scope $scope): array {
        if (!($node instanceof Expr\MethodCall || $node instanceof Expr\NullsafeMethodCall ||
            $node instanceof Expr\PropertyFetch || $node instanceof Expr\NullsafePropertyFetch)) return [];
        if (!$node->name instanceof Node\Identifier) return [];
        $targets = $scope->getType($node->var)->getObjectClassNames();
        if (!$targets) return [];
        $row = [$scope->getFile(), $node->name->getStartFilePos(), $targets];
        if ($output = getenv('CODEGRAPH_PHP_STAN')) file_put_contents($output, json_encode($row, JSON_THROW_ON_ERROR) . "\n", FILE_APPEND);
        return [];
    }
}
