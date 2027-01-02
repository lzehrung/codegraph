<?php

declare(strict_types=1);

function rejected(string $why, array $detail = []): array { return ['verdict' => 'falseSafe', 'why' => $why, ...$detail]; }
function undecided(string $why): array { return ['verdict' => 'unknown', 'why' => $why]; }

function rewrite(array $files, array $table, array $group): ?array {
    $edits = [];
    foreach ($group as $item) foreach ($item['edits'] as $edit) $edits[$edit['start'][0]][$edit['start'][1]][] = $edit;
    $shifts = [];
    foreach ($edits as $file => $lines) {
        if (!isset($table[$file])) return null;
        $rows = explode("\n", $files[$table[$file]]);
        foreach ($lines as $line => $changes) {
            if (!isset($rows[$line - 1])) return null;
            $text = mb_convert_encoding($rows[$line - 1], 'UTF-16LE', 'UTF-8');
            $last = intdiv(strlen($text), 2) + 1;
            usort($changes, fn($a, $b) => $b['start'][2] <=> $a['start'][2]);
            foreach ($changes as ['start' => [, , $start], 'end' => [$f, $endLine, $end], 'before' => $before, 'after' => $after]) {
                if ($f !== $file || $endLine !== $line || $start < 1 || $end <= $start || $end > $last || strpbrk($after, "\r\n") !== false) return null;
                $offset = ($start - 1) * 2;
                $width = ($end - $start) * 2;
                if (substr($text, $offset, $width) !== mb_convert_encoding($before, 'UTF-16LE', 'UTF-8')) return null;
                $new = mb_convert_encoding($after, 'UTF-16LE', 'UTF-8');
                $text = substr_replace($text, $new, $offset, $width);
                $shifts[$file][$line][] = [$end, intdiv(strlen($new) - $width, 2)];
                $last = $start;
            }
            $rows[$line - 1] = mb_convert_encoding($text, 'UTF-8', 'UTF-16LE');
        }
        $files[$table[$file]] = implode("\n", $rows);
    }
    $shift = static function (array $at) use ($shifts): array {
        [$file, $line, $col] = $at;
        foreach ($shifts[$file][$line] ?? [] as [$end, $delta]) if ($end <= $col) $at[2] += $delta;
        return $at;
    };
    return [$files, $shift, array_map(fn($file) => $table[$file], array_keys($edits))];
}

function lint(string $root, array $paths): array {
    if (!$paths) return [];
    [$status, $out, $err] = command([PHP_BINARY, '-d', 'display_errors=stderr', '-l', ...array_map(fn($f) => './' . $f, $paths)], $root);
    if (!$status) return [];
    preg_match_all('/^.*(?:Parse|Fatal) error: (.*?) in \.?\/?(.+?) on line \d+$/m', $err, $errors, PREG_SET_ORDER);
    if (!$errors) return [['file' => '', 'message' => trim($err ?: $out)]];
    return array_map(fn($match) => ['file' => $match[2], 'message' => $match[1]], $errors);
}

function bindingIndex(array $data): array { return array_column(array_map(fn($s) => [Census::key($s['at']), $s], $data['sites']), 1, 0); }

function sameRuntime(array $run, array $before, array $after, array $group): bool {
    if ($after === $before) return true;
    if ($run[0] !== 'unit' || $before[0] || $after[0] || $before[2] !== $after[2]) return false;
    // Successful PHPUnit 9 runs may print a test name in the no-assertions report.
    // The same report under a new name is not a different test result.
    $pattern = '/^(\d+\) [\w\\\\]+::)(\w+)(\r?\nThis test did not perform any assertions\r?$)/m';
    $names = array_column($group, 'name', 'next');
    $normalized = preg_replace_callback($pattern,
        fn($match) => $match[1] . ($names[$match[2]] ?? $match[2]) . $match[3], $after[1]);
    return $before[1] === $normalized;
}

function verifyRenames(array $project, string $root, array $before, ?array $execution): array {
    $index = bindingIndex($before);
    $uncertain = [];
    foreach ($before['sites'] as $site) if (!empty($site['unknown']) || !empty($site['tentative'])) $uncertain[strtolower(ltrim($site['name'], '$'))] = true;
    $checkedLint = [];
    $check = function (array $group) use ($project, $root, $before, $execution, $index, $uncertain, &$checkedLint): array {
        $rewrite = rewrite($project['files'], $before['files'], $group);
        if (!$rewrite) return rejected('preview edits do not apply');
        [$files, $shift, $changed] = $rewrite;
        $copy = $root . '-rename';
        $modified = [...$project, 'files' => $files];
        install($copy, $modified);
        try {
            // Baseline diagnostics are measured only on files actually edited.
            $errors = lint($copy, $changed);
            foreach ($errors as $error) {
                $file = $error['file'];
                if (!$file) return undecided('native syntax check did not identify a file');
                $checkedLint[$file] ??= lint($root, [$file]);
                if (!in_array($error, $checkedLint[$file], true)) return rejected('new PHP compiler error', ['errors' => [$error]]);
            }
            $runnable = $execution && !array_filter($execution, fn($r) => $r[0]);
            [$after, $afterRun] = collect($modified, $copy, false, (bool)$runnable);
            if ($runnable && $afterRun !== $execution) {
                foreach ($afterRun as $i => $run) {
                    if (!sameRuntime($project['runs'][$i], $execution[$i], $run, $group)) {
                        return rejected('PHP program or tests changed', ['before' => $execution[$i], 'after' => $run]);
                    }
                }
            }
            $new = bindingIndex($after);
            $open = !$runnable || (bool)$errors;
            foreach ($group as ['at' => $at, 'name' => $name, 'next' => $next]) {
                $site = $index[Census::key($at)] ?? [];
                if (empty($site['declares'])) { $open = true; continue; }
                $now = $new[Census::key($shift($at))] ?? [];
                if (ltrim($now['name'] ?? '', '$') !== ltrim($next, '$')) {
                    return rejected('declaration did not acquire the requested spelling', ['binding' => $at]);
                }
                if (isset($uncertain[strtolower(ltrim($name, '$'))])) $open = true;
            }
            $relationKeys = array_fill_keys(array_map('serialize', $after['relations']), true);
            foreach ($before['relations'] as [$kind, $from, $to]) {
                if (!isset($relationKeys[serialize([$kind, array_map($shift, $from), array_map($shift, $to)])])) {
                    return rejected('PHP override or witness changed', ['binding' => $from[0]]);
                }
            }
            foreach ($before['sites'] as $site) {
                if (!empty($site['unknown']) || empty($site['targets'])) continue;
                $at = $shift($site['at']);
                $current = $new[Census::key($at)] ?? null;
                if (!$current || !empty($current['unknown'])) {
                    // Named arguments are resolved against the declaration's written parameter names.
                    if ($site['role'] === 'argument' && $current && $current['reason'] === 'unproved-argument-label') {
                        return rejected('PHP named argument lost its parameter', ['binding' => $site['at']]);
                    }
                    $open = true;
                    continue;
                }
                if (array_map($shift, $site['targets']) === $current['targets']) continue;
                if (!empty($site['tentative']) || !empty($current['tentative'])) { $open = true; continue; }
                return rejected('written PHP binding changed', ['binding' => $site['at']]);
            }
            return $open ? undecided('no closed proof for every affected binding') : ['verdict' => 'equivalent'];
        } finally {
            removeTree($copy);
        }
    };
    $isolate = function (array $group) use (&$isolate, $check): array {
        $result = $check($group);
        if ($result['verdict'] !== 'falseSafe' || count($group) === 1) return array_fill(0, count($group), $result);
        $middle = count($group) >> 1;
        return [...$isolate(array_slice($group, 0, $middle)), ...$isolate(array_slice($group, $middle))];
    };
    return array_map($isolate, $project['renames']);
}
