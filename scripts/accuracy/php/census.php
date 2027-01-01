<?php

declare(strict_types=1);

use PhpParser\Error;
use PhpParser\Node;
use PhpParser\Node\{Expr, Identifier, Name, Param, Stmt, VarLikeIdentifier};
use PhpParser\NodeTraverser;
use PhpParser\NodeVisitor\NameResolver;
use PhpParser\ParserFactory;

final class Scope {
    public array $locals = [];
    public array $types = [];
    public array $written = [];
    public array $open = [];
    public array $aliases = [];

    public function __construct(
        public ?string $owner = null,
        public ?Scope $outer = null,
        public bool $arrow = false,
        public bool $top = false,
    ) {}
}

final class Census {
    public array $files;
    public array $sites = [];
    public array $declarations = [];
    public array $classes = [];
    public array $functions = [];
    public array $constants = [];
    public array $queries = [];
    public array $parameters = [];
    public array $errors = [];
    public array $traceEdits = [];
    public array $ast = [];
    private array $lines = [];
    private int $file;

    public function __construct(public array $texts) {
        $this->files = array_keys($texts);
        $parser = (new ParserFactory())->createForNewestSupportedVersion();
        foreach ($this->files as $i => $file) {
            $this->file = $i;
            $source = $texts[$file];
            $this->lines[$i] = [0];
            for ($p = strpos($source, "\n"); $p !== false; $p = strpos($source, "\n", $p + 1)) $this->lines[$i][] = $p + 1;
            try {
                $tree = $parser->parse($source) ?? [];
                $this->ast[$i] = (new NodeTraverser(new NameResolver(null, ['replaceNodes' => false])))->traverse($tree);
            } catch (Error $error) {
                $this->errors[$file] = $error->getRawMessage();
                $this->rawNames($source, true);
                continue;
            }
            $this->register($this->ast[$i], null);
        }
        foreach ($this->ast as $i => $tree) {
            $this->file = $i;
            $scope = new Scope(top: true);
            $this->scan($tree, $scope);
            $this->walk($tree, $scope, null, null);
            $this->rawNames($texts[$this->files[$i]], false);
        }
    }

    public static function classKey(string $name): string { return strtolower(ltrim($name, '\\')); }
    public static function key(array $at): string { return implode(':', $at); }

    private function where(int $offset): array {
        $lines = $this->lines[$this->file];
        $lo = 0;
        $hi = count($lines);
        while ($lo + 1 < $hi) {
            $mid = ($lo + $hi) >> 1;
            if ($lines[$mid] <= $offset) $lo = $mid; else $hi = $mid;
        }
        $prefix = substr($this->texts[$this->files[$this->file]], $lines[$lo], $offset - $lines[$lo]);
        return [$this->file, $lo + 1, intdiv(strlen(mb_convert_encoding($prefix, 'UTF-16LE', 'UTF-8')), 2) + 1];
    }

    private function site(int $offset, string $name, string $role): string {
        $key = $this->file . ':' . $offset;
        $this->sites[$key] ??= ['at' => $this->where($offset), 'name' => $name, 'role' => $role, 'targets' => [], 'alternates' => []];
        return $key;
    }

    private function named(Node $node, string $name, string $role): string {
        $offset = $node->getStartFilePos();
        if ($node instanceof Name) {
            $length = $node->getEndFilePos() - $offset + 1;
            $offset += $length - strlen($name);
        }
        return $this->site($offset, $name, $role);
    }

    private function declare(Node $node, string $name, string $kind): string {
        $id = $this->named($node, $name, 'decl');
        $at = $this->sites[$id]['at'];
        $this->sites[$id] = [...$this->sites[$id], 'role' => 'decl', 'reason' => $kind, 'targets' => [$at], 'declares' => true];
        $this->declarations[$id] = ['at' => $at];
        return $id;
    }

    private function query(string $id, array $want): void { $this->queries[$id] = $want; }

    private function rawNames(string $text, bool $error): void {
        $offset = 0;
        foreach (token_get_all($text) as $token) {
            if (is_string($token)) { $offset += strlen($token); continue; }
            [$type, $value] = $token;
            if (in_array($type, [T_STRING,T_VARIABLE,T_NAME_FULLY_QUALIFIED,T_NAME_QUALIFIED,T_NAME_RELATIVE], true)) {
                $part = strrpos($value, '\\');
                $skip = $part === false ? 0 : $part + 1;
                $key = $this->site($offset + $skip, substr($value, $skip), 'name');
                if (!isset($this->queries[$key]) && !isset($this->declarations[$key]) && !$this->sites[$key]['targets']) {
                    $this->sites[$key]['unknown'] = true;
                    $this->sites[$key]['reason'] = $error ? 'parse-error' : ($type === T_VARIABLE ? 'unproved-slot' : 'unclassified-name');
                }
            }
            $offset += strlen($value);
        }
    }

    private function register(mixed $value, ?string $owner): void {
        if (is_array($value)) { foreach ($value as $child) $this->register($child, $owner); return; }
        if (!$value instanceof Node) return;
        if ($value instanceof Stmt\ClassLike) {
            $owner = $this->className($value);
            $extends = $value->extends ?? [];
            $bases = $extends instanceof Name ? [$extends] : $extends;
            $parents = array_map(fn($name) => self::classKey($this->full($name)), $bases);
            $id = $value->name ? $this->declare($value->name, $value->name->name, 'type') : null;
            $this->classes[$owner][] = ['id' => $id, 'parents' => $parents, 'traits' => [], 'members' => [], 'adapted' => false,
                'interfaces' => array_map(fn($name) => self::classKey($this->full($name)), $value->implements ?? [])];
        } elseif ($value instanceof Stmt\Function_) {
            $id = $this->declare($value->name, $value->name->name, 'function');
            $this->functions[self::classKey((string)$value->namespacedName)][] = [$id, $value];
        } elseif ($value instanceof Stmt\Const_) {
            foreach ($value->consts as $item) {
                $id = $this->declare($item->name, $item->name->name, 'constant');
                $this->constants[(string)$item->namespacedName][] = $id;
            }
        } elseif ($owner !== null && isset($this->classes[$owner])) {
            $last = array_key_last($this->classes[$owner]);
            $row = &$this->classes[$owner][$last];
            if ($value instanceof Stmt\ClassMethod) {
                $id = $this->declare($value->name, $value->name->name, 'method');
                $row['members']['m:' . strtolower($value->name->name)] = [$id, $value];
                foreach ($value->params as $p) {
                    if (!$p->flags || !$p->var instanceof Expr\Variable || !is_string($p->var->name)) continue;
                    $id = $this->declare($p->var, '$' . $p->var->name, 'property');
                    $row['members']['p:' . $p->var->name] = [$id, $p];
                }
            } elseif ($value instanceof Stmt\Property) {
                foreach ($value->props as $item) {
                    $id = $this->declare($item->name, '$' . $item->name->name, 'property');
                    $row['members']['p:' . $item->name->name] = [$id, $value];
                }
            } elseif ($value instanceof Stmt\ClassConst) {
                foreach ($value->consts as $item) {
                    $id = $this->declare($item->name, $item->name->name, 'constant');
                    $row['members']['c:' . $item->name->name] = [$id, $value];
                }
            } elseif ($value instanceof Stmt\EnumCase) {
                $id = $this->declare($value->name, $value->name->name, 'enum-case');
                $row['members']['c:' . $value->name->name] = [$id, $value];
            } elseif ($value instanceof Stmt\TraitUse) {
                foreach ($value->traits as $trait) $row['traits'][] = self::classKey($this->full($trait));
                $row['adapted'] = $row['adapted'] || (bool)$value->adaptations;
            }
            unset($row);
        }
        foreach ($value->getSubNodeNames() as $field) $this->register($value->$field, $owner);
    }

    private function scan(mixed $node, Scope $s): void {
        if (is_array($node)) { foreach ($node as $child) $this->scan($child, $s); return; }
        if (!$node instanceof Node || $node instanceof Node\FunctionLike || $node instanceof Stmt\ClassLike) return;
        if ($node instanceof Stmt\Global_) {
            foreach ($node->vars as $var) if ($var instanceof Expr\Variable && is_string($var->name)) $s->open[$var->name] = true;
        }
        if ($node instanceof Expr\Variable && !is_string($node->name)) $s->open['*'] = true;
        if ($node instanceof Expr\Assign || $node instanceof Expr\AssignRef || $node instanceof Expr\AssignOp) {
            if ($node->var instanceof Expr\Variable && is_string($node->var->name)) $s->written[$node->var->name] = true;
        }
        foreach ($node->getSubNodeNames() as $field) $this->scan($node->$field, $s);
    }

    private function className(Stmt\ClassLike $n): string {
        return $n->name ? self::classKey((string)$n->namespacedName) : 'anonymous:' . $this->file . ':' . $n->getStartFilePos();
    }

    public function full(Name $n): string { return (string)($n->getAttribute('resolvedName') ?? $n); }

    private function lookupNames(Name $n): array {
        $resolved = $n->getAttribute('resolvedName');
        if ($resolved) return [(string)$resolved];
        $scoped = $n->getAttribute('namespacedName');
        return $scoped && (string)$scoped !== (string)$n ? [(string)$scoped, (string)$n] : [(string)$n];
    }

    public function writtenType(?Node $n, ?string $owner): ?string {
        if ($n instanceof Node\NullableType) return $this->writtenType($n->type, $owner);
        if (!$n instanceof Name) return null;
        $special = strtolower((string)$n);
        if ($special === 'self' || $special === 'static') return $owner;
        if ($special === 'parent') return $this->classes[$owner][0]['parents'][0] ?? null;
        return self::classKey($this->full($n));
    }

    public function member(string $owner, string $kind, string $name, array $seen = []): ?array {
        if (isset($seen[$owner]) || count($this->classes[$owner] ?? []) !== 1) return null;
        $seen[$owner] = true;
        $class = $this->classes[$owner][0];
        $key = $kind . ':' . ($kind === 'm' ? strtolower($name) : $name);
        if (isset($class['members'][$key])) return [...$class['members'][$key], $owner];
        if ($class['adapted']) return null;
        $trait = null;
        foreach ($class['traits'] as $base) {
            $found = $this->member($base, $kind, $name, $seen);
            if ($found && $trait && $trait[0] !== $found[0]) return null;
            $trait ??= $found;
        }
        if ($trait) return $trait;
        foreach ($class['parents'] as $base) {
            $found = $this->member($base, $kind, $name, $seen);
            if ($found) return $found;
        }
        return null;
    }

    public function extendsClass(string $owner, string $base): bool {
        $parents = [$owner];
        $seen = [];
        while ($parents) {
            $name = array_pop($parents);
            if ($name === $base) return true;
            if (isset($seen[$name]) || count($this->classes[$name] ?? []) !== 1) continue;
            $seen[$name] = true;
            foreach ($this->classes[$name][0]['parents'] as $parent) $parents[] = $parent;
        }
        return false;
    }

    private function valueType(Node $n, Scope $s, int $hops = 0): ?string {
        if ($hops > 5) return null;
        if ($n instanceof Expr\Variable && is_string($n->name)) {
            if ($n->name === 'this') return $s->owner;
            for ($scope = $s; $scope; $scope = $scope->arrow ? $scope->outer : null) {
                if (array_key_exists($n->name, $scope->types)) return $scope->types[$n->name];
            }
            return null;
        }
        if ($n instanceof Expr\New_) {
            if ($n->class instanceof Name) return $this->writtenType($n->class, $s->owner);
            if ($n->class instanceof Stmt\Class_) return $this->className($n->class);
        }
        if ($n instanceof Expr\FuncCall && $n->name instanceof Name) {
            $fn = $this->functions[self::classKey($this->full($n->name))] ?? [];
            return count($fn) === 1 ? $this->writtenType($fn[0][1]->returnType, null) : null;
        }
        if (!($n->name ?? null) instanceof Identifier) return null;
        if ($n instanceof Expr\MethodCall || $n instanceof Expr\NullsafeMethodCall || $n instanceof Expr\PropertyFetch || $n instanceof Expr\NullsafePropertyFetch) {
            $owner = $this->valueType($n->var, $s, $hops + 1);
            $kind = $n instanceof Expr\MethodCall || $n instanceof Expr\NullsafeMethodCall ? 'm' : 'p';
        } elseif (($n instanceof Expr\StaticCall || $n instanceof Expr\StaticPropertyFetch) && $n->class instanceof Name) {
            $owner = $this->writtenType($n->class, $s->owner);
            $kind = $n instanceof Expr\StaticCall ? 'm' : 'p';
        } else return null;
        if (!$owner || !($member = $this->member($owner, $kind, $n->name->name))) return null;
        return $this->writtenType($member[1]->returnType ?? $member[1]->type ?? null, $member[2]);
    }

    private function local(Expr\Variable $n, Scope $s, bool $assign = false): ?string {
        if (!is_string($n->name)) return null;
        $name = $n->name;
        $id = $this->named($n, '$' . $name, 'local');
        if (in_array($name, ['this', 'GLOBALS', '_SERVER', '_GET', '_POST', '_REQUEST', '_ENV', '_SESSION', '_COOKIE', '_FILES', 'argc', 'argv'], true)) {
            $this->query($id, ['external']);
            return $id;
        }
        if (isset($s->open[$name]) || isset($s->open['*'])) {
            $this->query($id, ['unknown', 'dynamic-scope']);
            return $id;
        }
        $known = null;
        for ($scope = $s; $scope; $scope = $scope->arrow ? $scope->outer : null) {
            if ($known = $scope->locals[$name] ?? null) break;
        }
        if (!$known && $assign) $s->locals[$name] = $this->declare($n, '$' . $name, 'local');
        else $this->query($id, $known ? ['direct', $known] : ['unknown', 'unproved-slot']);
        return $id;
    }

    private function functionScope(Node\FunctionLike $node, Scope $outer): Scope {
        $owner = $node instanceof Stmt\Function_ ? null : $outer->owner;
        $s = new Scope($owner, $outer, $node instanceof Expr\ArrowFunction);
        $this->scan($node->getStmts(), $s);
        $callable = $node instanceof Stmt\ClassMethod || $node instanceof Stmt\Function_
            ? $this->named($node->name, $node->name->name, 'decl') : null;
        foreach ($node->getParams() as $p) {
            if (!$p->var instanceof Expr\Variable || !is_string($p->var->name)) continue;
            $name = $p->var->name;
            $s->locals[$name] = $this->declare($p->var, '$' . $name, $p->flags ? 'property-parameter' : 'parameter');
            if ($callable) $this->parameters[$callable][$name] = $s->locals[$name];
            $s->types[$name] = isset($s->written[$name]) ? null : $this->writtenType($p->type, $owner);
        }
        if ($node instanceof Expr\Closure) {
            foreach ($node->uses as $use) {
                if (!is_string($use->var->name)) continue;
                $name = $use->var->name;
                $this->local($use->var, $outer);
                if (isset($outer->locals[$name])) $s->locals[$name] = $outer->locals[$name];
                if (!$use->byRef && !isset($s->written[$name])) $s->types[$name] = $outer->types[$name] ?? null;
            }
        }
        return $s;
    }

    private function walk(mixed $node, Scope $s, ?Node $parent, ?string $field): void {
        if (is_array($node)) { foreach ($node as $child) $this->walk($child, $s, $parent, $field); return; }
        if (!$node instanceof Node) return;
        if ($node instanceof Stmt\Namespace_) {
            $s = new Scope(top: true);
            $this->scan($node->stmts, $s);
        }
        if ($node instanceof Stmt\ClassLike) $s = new Scope($this->className($node), $s);
        if ($node instanceof Node\FunctionLike) $s = $this->functionScope($node, $s);
        if ($node instanceof Stmt\Use_ || $node instanceof Stmt\GroupUse) {
            foreach ($node->uses as $use) {
                $kind = $use->type ?: $node->type;
                $type = match ($kind) { Stmt\Use_::TYPE_FUNCTION => 'function', Stmt\Use_::TYPE_CONSTANT => 'constant', default => 'type' };
                $to = isset($node->prefix) ? $node->prefix . '\\' . $use->name : (string)$use->name;
                $id = $this->named($use->name, $use->name->getLast(), 'import');
                $this->query($id, [$type, [$to]]);
                if ($use->alias) {
                    $alias = $this->declare($use->alias, $use->alias->name, 'alias');
                    $binding = [$alias, $type, $to];
                    $s->aliases[$type . ':' . self::classKey($use->alias->name)] = $binding;
                    $this->query($alias, ['alias', ...$binding]);
                }
            }
            return;
        }
        if ($node instanceof Name) {
            if ($parent instanceof Stmt\Namespace_) {
                $this->declare($node, $node->getLast(), 'namespace');
                return;
            }
            $name = $node->getLast();
            $type = match (true) {
                $parent instanceof Expr\FuncCall => 'function',
                $parent instanceof Expr\ConstFetch => 'constant',
                default => 'type',
            };
            $id = $this->named($node, $name, $type);
            for ($scope = $s; $scope; $scope = $scope->outer) {
                $alias = $node->isUnqualified() ? ($scope?->aliases[$type . ':' . self::classKey($name)] ?? null) : null;
                if ($alias && $this->full($node) === $alias[2]) {
                    $this->query($id, ['alias', ...$alias]);
                    return;
                }
            }
            $names = $this->lookupNames($node);
            if ($type === 'type' && in_array(strtolower($name), ['self','parent','static'], true)) {
                $context = $this->writtenType($node, $s->owner);
                $this->query($id, $context ? ['context', [$context]] : ['unknown', 'unproved-class-context']);
            } else $this->query($id, [$type, $names]);
            return;
        }
        if ($node instanceof Identifier && (
            $field === 'type' || $field === 'returnType' ||
            $parent instanceof Node\NullableType || $parent instanceof Node\UnionType || $parent instanceof Node\IntersectionType
        )) {
            $this->query($this->named($node, $node->name, 'builtin-type'), ['external']);
            return;
        }
        if ($node instanceof Expr\Variable) {
            if ($parent instanceof Param || $parent instanceof Node\ClosureUse) return;
            $assign = ($parent instanceof Expr\Assign || $parent instanceof Expr\AssignRef || $parent instanceof Stmt\StaticVar) && $field === 'var';
            $assign = $assign || $parent instanceof Stmt\Catch_ || ($parent instanceof Stmt\Foreach_ && $field !== 'expr');
            if ($this->local($node, $s, $assign)) return;
        }
        $query = $this->memberSite($node, $s);
        if ($query) $this->query($query[0], $query[1]);
        if ($node instanceof Expr\CallLike && !$node->isFirstClassCallable()) {
            $call = $query[0] ?? null;
            if ($node instanceof Expr\FuncCall && $node->name instanceof Name) {
                $call = $this->named($node->name, $node->name->getLast(), 'function');
            }
            foreach ($node->getArgs() as $arg) {
                if (!$arg->name) continue;
                $id = $this->named($arg->name, $arg->name->name, 'argument');
                if ($node instanceof Expr\New_ && $owner = $this->valueType($node, $s)) {
                    $this->query($id, ['constructor-argument', $owner, $arg->name->name, $s->owner]);
                } else $this->query($id, $call ? ['argument', $call, $arg->name->name] : ['unknown', 'unproved-argument-owner']);
            }
        }
        if ($node instanceof Expr\Include_) {
            [$offset, $name, $target] = $this->includePath($node->expr);
            if (!$target) $offset = $node->getStartFilePos();
            $id = $this->site($offset, $name, 'include');
            $this->query($id, $target ? ['include', $target] : ['unknown', 'computed-include']);
        }
        // A right-hand read sees the preceding slot, not the assignment being visited.
        if ($node instanceof Expr\Assign || $node instanceof Expr\AssignRef) {
            $this->walk($node->expr, $s, $node, 'expr');
            $this->walk($node->var, $s, $node, 'var');
            return;
        }
        foreach ($node->getSubNodeNames() as $sub) {
            if ($sub === 'name' && $query && $query[1] === ['unknown', 'computed-member']) continue;
            $this->walk($node->$sub, $s, $node, $sub);
        }
    }

    private function memberSite(Node $n, Scope $s): ?array {
        $kind = match (true) {
            $n instanceof Expr\MethodCall, $n instanceof Expr\NullsafeMethodCall, $n instanceof Expr\StaticCall => 'm',
            $n instanceof Expr\PropertyFetch, $n instanceof Expr\NullsafePropertyFetch, $n instanceof Expr\StaticPropertyFetch => 'p',
            $n instanceof Expr\ClassConstFetch => 'c',
            default => null,
        };
        if (!$kind) return null;
        $role = match ($kind) { 'm' => 'method', 'p' => 'property', default => 'constant' };
        if (!$n->name instanceof Identifier && !$n->name instanceof VarLikeIdentifier) {
            $name = $n->name instanceof Expr\Variable && is_string($n->name->name) ? '$' . $n->name->name : '{expression}';
            return [$this->named($n->name, $name, 'dynamic-member'), ['unknown', 'computed-member']];
        }
        $name = $n->name->name;
        $id = $this->named($n->name, $n instanceof Expr\StaticPropertyFetch ? ('$' . $name) : $name, $role);
        $class = $n->class ?? null;
        $value = $n->var ?? null;
        $owner = $class instanceof Name ? $this->writtenType($class, $s->owner) : null;
        if ($class instanceof Name && strtolower((string)$class) === 'static') {
            return [$id, ['unknown', 'late-static-dispatch']];
        }
        if ($value instanceof Expr) {
            $owner = $this->valueType($value, $s);
            // Method receivers are read once. Do not wrap a continuing nullsafe chain
            // or a property's receiver in an lvalue expression.
            $hasOptional = $this->optionalReceiver($value);
            if (!$hasOptional && ($kind === 'm' || $value instanceof Expr\Variable) &&
                !($n instanceof Expr\CallLike && $n->isFirstClassCallable())) {
                $this->observe($value, $id, $kind, $name, $s);
            }
        }
        if ($kind === 'c' && strtolower($name) === 'class') return [$id, ['external']];
        return [$id, ['member', $owner, $kind, $name, $s->owner]];
    }

    private function optionalReceiver(Expr $node): bool {
        for ($part = $node; $part instanceof Expr; $part = $part->var ?? null) {
            if ($part instanceof Expr\NullsafeMethodCall || $part instanceof Expr\NullsafePropertyFetch) return true;
        }
        return false;
    }

    private function observe(Expr $value, string $id, string $kind, string $name, Scope $s): void {
        $start = $value->getStartFilePos();
        $end = $value->getEndFilePos() + 1;
        $this->traceEdits[$this->file][] = [$start, -($end - $start), '\\__codegraph_receive('];
        $values = array_map(fn($value) => var_export($value, true), [$id, $kind, $name, $s->owner]);
        $this->traceEdits[$this->file][] = [$end, PHP_INT_MIN + ($end - $start), ', ' . implode(', ', $values) . ')'];
    }

    private function includePath(Expr $n): array {
        if ($n instanceof Node\Scalar\String_) {
            return [$n->getStartFilePos() + 1, $n->value, $n->value];
        }
        if ($n instanceof Expr\BinaryOp\Concat && $n->left instanceof Node\Scalar\MagicConst\Dir && $n->right instanceof Node\Scalar\String_) {
            return [$n->right->getStartFilePos() + 1, $n->right->value, dirname($this->files[$this->file]) . '/' . ltrim($n->right->value, '/')];
        }
        return [$n->getStartFilePos(), '{expression}', null];
    }
}
