<?php

declare(strict_types=1);

final class Model {
    private array $runtime = [];
    private array $known = [];
    private array $fileIndex;
    private Composer\Autoload\ClassLoader $vendor;

    public function __construct(private Census $census, array $trace, private array $stan, private string $root, string $profile) {
        $this->fileIndex = array_flip($census->files);
        $vendor = "/opt/$profile/vendor";
        $this->vendor = new Composer\Autoload\ClassLoader($vendor);
        foreach (require $vendor . '/composer/autoload_psr4.php' as $prefix => $paths) $this->vendor->addPsr4($prefix, $paths);
        foreach (require $vendor . '/composer/autoload_namespaces.php' as $prefix => $paths) $this->vendor->add($prefix, $paths);
        $this->vendor->addClassMap(require $vendor . '/composer/autoload_classmap.php');
        foreach ($trace as $row) {
            if (count($row) === 4) {
                [$kind, $name, $canonical, $file] = $row;
                if ($this->word($kind, $name) !== $this->word($kind, $canonical)) continue;
                if ($file && str_starts_with($file, $root . '/')) continue;
                $this->known[$kind][$this->word($kind, $name)] = true;
            } else $this->runtime[$row[0]][] = array_slice($row, 1);
        }
    }

    private function word(string $kind, string $name): string {
        return $kind === 'constant' ? ltrim($name, '\\') : Census::classKey($name);
    }

    private function external(string $kind, string $name): bool {
        if (isset($this->known[$kind][$this->word($kind, $name)])) return true;
        if ($kind === 'function') return function_exists($name);
        if ($kind === 'constant') return defined($name);
        if (class_exists($name, false) || interface_exists($name, false) || trait_exists($name, false)) return true;
        return (bool)$this->vendor->findFile($name);
    }

    private function symbol(string $kind, array $names): array {
        foreach ($names as $name) {
            $key = $this->word($kind, $name);
            $found = match ($kind) {
                'type' => array_column($this->census->classes[$key] ?? [], 'id'),
                'function' => array_column($this->census->functions[$key] ?? [], 0),
                'constant' => $this->census->constants[$key] ?? [],
            };
            if (count($found) === 1) return ['id' => $found[0]];
            if (count($found) > 1) return ['unknown' => 'several-written-declarations'];
            if ($this->external($kind, $name)) return ['outside' => true];
        }
        return ['unknown' => 'unproved-name'];
    }

    private function writtenMember(string $owner, string $kind, string $name, ?string $context): ?array {
        if ($context && $owner !== $context) {
            $lexical = $this->census->member($context, $kind, $name);
            $privateHere = $lexical && $lexical[2] === $context && method_exists($lexical[1], 'isPrivate') && $lexical[1]->isPrivate();
            if ($privateHere && $this->census->extendsClass($owner, $context)) return $lexical;
        }
        $member = $this->census->member($owner, $kind, $name);
        if (!$member) return null;
        if (method_exists($member[1], 'isPrivate') && $member[1]->isPrivate() && $context !== $member[2]) return null;
        return $member;
    }

    private function reflected(string $owner, string $name, string $kind, string|false $file, int|false $line): array {
        if (!$file || !str_starts_with($file, $this->root . '/')) return ['outside' => true];
        $file = substr($file, strlen($this->root) + 1);
        $index = $this->fileIndex[$file] ?? null;
        if ($index === null) return ['unknown' => 'unanchored-reflection'];
        $member = $this->census->member(Census::classKey($owner), $kind, $name);
        if ($member && $this->census->sites[$member[0]]['at'][0] === $index) {
            if ($kind !== 'm' || $line === $member[1]->getStartLine()) return ['id' => $member[0]];
        }
        if ($kind !== 'm') return ['unknown' => 'unanchored-reflection'];
        $same = [];
        foreach ($this->census->classes as $classes) foreach ($classes as $class) {
            foreach ($class['members'] as $key => [$id, $node]) {
                if (!str_starts_with($key, 'm:') || $node->getStartLine() !== $line) continue;
                if ($this->census->sites[$id]['at'][0] === $index) $same[$id] = $key;
            }
        }
        $named = array_keys(array_filter($same, fn($key) => $key === 'm:' . strtolower($name)));
        if (count($named) === 1) return ['id' => $named[0]];
        if (count($same) === 1) return ['id' => array_key_first($same)];
        return ['unknown' => 'unanchored-reflection'];
    }

    private function inferredMember(string $site, string $kind, string $name, ?string $context): array {
        [$class, $declaring] = $this->stan[$site] ?? [null, null];
        if (!$declaring) return [null, null];
        $classes = $this->census->classes[$class] ?? [];
        if (count($classes) === 1) {
            $member = $this->writtenMember($class, $kind, $name, $context);
            if ($member && $member[2] === $declaring) return [$class, ['id' => $member[0]]];
        } elseif ($classes || !$this->external('type', $class)) {
            return [null, null];
        }
        if (!isset($this->census->classes[$declaring]) && $this->external('type', $declaring)) {
            return [$class, ['outside' => true]];
        }
        return [null, null];
    }

    private function member(string $site, ?string $owner, string $kind, string $name, ?string $context): array {
        $written = $owner ? $this->writtenMember($owner, $kind, $name, $context) : null;
        [$inferredClass, $inferred] = $written ? [null, null] : $this->inferredMember($site, $kind, $name, $context);
        $seen = [];
        $exactReceiver = false;
        foreach ($this->runtime[$site] ?? [] as [$declaring, $word, $file, $line, $types]) {
            $lineage = array_map([Census::class, 'classKey'], $types);
            if ($owner && !str_starts_with($owner, 'anonymous:') && !in_array($owner, $lineage, true)) {
                return ['unknown' => 'written-runtime-disagreement'];
            }
            if ($inferredClass && !in_array($inferredClass, $lineage, true)) return ['unknown' => 'phpstan-disagreement'];
            if ($declaring === null) continue;
            $exactReceiver = $exactReceiver || $owner === $lineage[0];
            $got = $this->reflected($declaring, $word, $kind, $file, $line);
            $seen[$got['id'] ?? ($got['unknown'] ?? 'outside:' . $declaring . ':' . $word)] = $got;
        }
        if ($written || $inferred) {
            $answer = $written ? ['id' => $written[0]] : [...$inferred, 'inferred' => true];
            $alternates = [];
            foreach ($seen as $row) if (isset($row['id']) && $row['id'] !== ($answer['id'] ?? null)) $alternates[] = $row['id'];
            return [...$answer, 'alternates' => $alternates];
        }
        if (count($seen) !== 1) return ['unknown' => $seen ? 'several-runtime-targets' : 'unreached-or-dynamic-member'];
        $single = reset($seen);
        // Reflection on the written receiver itself can prove an inherited vendor
        // member. Reflection on a subclass alone cannot prove the base target.
        return [...$single, 'tentative' => !($exactReceiver && isset($single['outside']))];
    }

    private function result(string $id, array $q): array {
        return match ($q[0]) {
            'unknown' => ['unknown' => $q[1]],
            'external' => ['outside' => true],
            'direct' => ['id' => $q[1]],
            'alias' => ['id' => $q[1], 'alternates' => array_filter([$this->symbol($q[2], [$q[3]])['id'] ?? null])],
            'context' => [...$this->symbol('type', $q[1]), 'nonSpelling' => true],
            'member' => $this->member($id, ...array_slice($q, 1)),
            'include' => $this->include($q[1]),
            'argument' => $this->argument($q[1], $q[2]),
            'constructor-argument' => $this->parameter($this->writtenMember($q[1], 'm', '__construct', $q[3])[0] ?? null, $q[2]),
            default => $this->symbol($q[0], $q[1]),
        };
    }

    private function include(string $path): array {
        $parts = [];
        foreach (explode('/', $path) as $part) {
            if ($part === '..') array_pop($parts);
            elseif ($part !== '' && $part !== '.') $parts[] = $part;
        }
        $key = implode('/', $parts);
        return isset($this->fileIndex[$key]) ? ['module' => [$this->fileIndex[$key], 1, 1]] : ['unknown' => 'unproved-include'];
    }

    private function argument(string $call, string $name): array {
        $query = $this->census->queries[$call] ?? null;
        if (!$query) return ['unknown' => 'unproved-argument-owner'];
        if ($query[0] === 'alias') $query = [$query[2], [$query[3]]];
        $target = $this->result($call, $query);
        if (!isset($target['id']) || !empty($target['tentative'])) return ['unknown' => 'unproved-argument-owner'];
        return $this->parameter($target['id'], $name);
    }

    private function parameter(?string $declaration, string $name): array {
        $param = $this->census->parameters[$declaration][$name] ?? null;
        if ($param) return ['id' => $param];
        return ['unknown' => 'unproved-argument-label'];
    }

    private function overrides(): array {
        $relations = [];
        foreach ($this->census->classes as $classes) {
            if (count($classes) !== 1) continue;
            $class = $classes[0];
            foreach ($class['members'] as $key => [$id, $node]) {
                if (!str_starts_with($key, 'm:') || $node->isPrivate() || $key === 'm:__construct') continue;
                foreach ([...$class['parents'], ...$class['interfaces']] as $parent) {
                    $member = $this->census->member($parent, 'm', substr($key, 2));
                    if ($member && !$member[1]->isPrivate()) {
                        $relations[] = ['override', [$this->census->sites[$id]['at']], [$this->census->sites[$member[0]]['at']]];
                    }
                }
            }
        }
        return $relations;
    }

    public function answers(?array $execution, ?string $expected): array {
        $byId = $this->census->sites;
        $records = $this->census->declarations;
        foreach ($this->census->queries as $id => $query) {
            $row = $this->result($id, $query);
            $site = &$byId[$id];
            if (isset($row['id'])) {
                $target = $byId[$row['id']]['at'];
                $site['targets'] = [$target];
                if (!empty($row['nonSpelling']) || $site['role'] === 'argument') {
                    $records[$row['id']]['renameDropped'][] = $site['at'];
                }
                if ($query[0] === 'alias') {
                    foreach ($row['alternates'] as $original) {
                        // An alias reaches the original, but its spelling belongs to
                        // the import binding even when a list follows the original.
                        $records[$original]['optional'][] = $site['at'];
                        $records[$original]['renameDropped'][] = $site['at'];
                    }
                }
            }
            if (!empty($row['alternates'])) {
                $site['alternates'] = array_values(array_map(fn($target) => $byId[$target]['at'], $row['alternates']));
                $site['gotoOnly'] = true;
            }
            if (isset($row['module'])) {
                $site['targets'] = [$row['module']];
                $site['alternates'] = [$row['module']];
                $site['module'] = $site['gotoOnly'] = $site['gotoModule'] = true;
            }
            if (isset($row['unknown'])) {
                $site['unknown'] = true;
                $site['reason'] = $row['unknown'];
            }
            if (!empty($row['inferred'])) $site['reason'] = 'phpstan-native';
            if (!empty($row['tentative'])) {
                $site['tentative'] = true;
                if (!$site['targets']) {
                    $site['unknown'] = true;
                    $site['reason'] ??= 'observed-outside-only';
                }
            }
            unset($site);
        }
        $sites = array_values($byId);
        $declarations = array_values($records);
        $disagreements = [];
        foreach ($sites as $site) {
            if (in_array($site['reason'] ?? '', ['phpstan-disagreement', 'written-runtime-disagreement'], true)) {
                $disagreements[] = [$site['at'], $site['reason']];
            }
        }
        usort($sites, fn($a, $b) => $a['at'] <=> $b['at']);
        usort($declarations, fn($a, $b) => $a['at'] <=> $b['at']);
        $witness = $expected === null ? null : ($execution && $execution[0][0] === 0 && trim($execution[0][1]) === $expected);
        return ['files' => $this->census->files, 'sites' => $sites, 'declarations' => $declarations, 'relations' => $this->overrides(),
            'disagreements' => $disagreements, 'errors' => (object)$this->census->errors, 'witness' => $witness,
            'coverage' => ['runs' => $execution ? array_column($execution, 0) : [], 'observedSites' => count($this->runtime), 'stanSites' => count($this->stan)]];
    }
}
