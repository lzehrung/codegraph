<?php

declare(strict_types=1);

function command(array $argv, string $root, array $extra = [], int $seconds = 25): array {
    $out = tempnam('/tmp', 'php-out-');
    $err = tempnam('/tmp', 'php-err-');
    try {
        $env = ['PATH' => '/usr/local/bin:/usr/bin:/bin', 'HOME' => $root . '/.home', 'LC_ALL' => 'C', 'TZ' => 'UTC', 'TERM' => 'dumb', 'APP_ENV' => 'test', 'APP_DEBUG' => '0', 'NO_COLOR' => '1', ...$extra];
        $p = proc_open(['timeout', '-k', '1s', $seconds . 's', ...$argv], [0 => ['file', '/dev/null', 'r'], 1 => ['file', $out, 'w'], 2 => ['file', $err, 'w']], $pipes, $root, $env);
        if (!$p) throw new RuntimeException('Cannot start PHP tool');
        $status = proc_close($p);
        if (filesize($out) > 8 * 1024 * 1024 || filesize($err) > 8 * 1024 * 1024) throw new RuntimeException('PHP tool output exceeded its limit');
        return [$status, safeOutput(file_get_contents($out), $root), safeOutput(file_get_contents($err), $root)];
    } finally {
        unlink($out);
        unlink($err);
    }
}

function safeOutput(string $text, string $root): string {
    $text = mb_convert_encoding($text, 'UTF-8', 'UTF-8');
    $text = str_replace($root, '.', $text);
    // Only PHPunit's own nondeterministic summary line is ignored.
    return preg_replace('/^Time: [^\r\n]+, Memory: [^\r\n]+\r?$/m', 'Time and memory omitted', $text);
}

function writeSources(string $root, array $files): void {
    foreach ($files as $file => $text) {
        if (!is_string($file) || !preg_match('~^[\w .+@-]+(?:/[\w .+@-]+)*$~D', $file) || array_intersect(explode('/', $file), ['.', '..', 'vendor'])) {
            throw new RuntimeException("Invalid PHP input path: $file");
        }
        $target = $root . '/' . $file;
        if (!is_dir(dirname($target))) mkdir(dirname($target), 0777, true);
        file_put_contents($target, $text);
    }
}

function install(string $root, array $project): void {
    mkdir($root);
    writeSources($root, [...($project['support'] ?? []), ...$project['files']]);
    mkdir($root . '/vendor');
    mkdir($root . '/.home');
    file_put_contents($root . '/vendor/autoload.php', '<?php require_once ' . var_export(__DIR__ . '/loader.php', true) . ';');
    file_put_contents($root . '/.oracle.json', json_encode(['profile' => $project['profile'] ?? 'tools'], JSON_THROW_ON_ERROR));
}

function removeTree(string $root): void {
    foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST) as $entry) {
        if ($entry->isDir() && !$entry->isLink()) rmdir($entry->getPathname()); else unlink($entry->getPathname());
    }
    rmdir($root);
}

function runProgram(array $project, string $root, bool $trace = false): ?array {
    $runs = $project['runs'] ?? [];
    if (!$runs) return null;
    $prepend = __DIR__ . ($trace ? '/observe.php' : '/loader.php');
    $flags = ['-d', 'auto_prepend_file=' . $prepend, '-d', 'display_errors=stderr', '-d', 'zend.assertions=1', '-d', 'error_reporting=22527'];
    $output = [];
    $profile = $project['profile'] ?? 'tools';
    foreach ($runs as $run) {
        [$kind, $entry] = $run;
        if ($kind === 'unit') $args = ["/opt/$profile/vendor/bin/phpunit", '--no-configuration', '--do-not-cache-result', '--colors=never', ...array_slice($run, 2), $entry];
        elseif ($kind === 'file') $args = array_slice($run, 1);
        else throw new RuntimeException("Unknown PHP run recipe: $kind");
        $env = ['CODEGRAPH_PHP_CONFIG' => $root . '/.oracle.json'];
        if ($trace) $env['CODEGRAPH_PHP_TRACE'] = $root . '/.trace.jsonl';
        $output[] = command([PHP_BINARY, ...$flags, ...$args], $root, $env);
    }
    return $output;
}

function rows(string $path): iterable {
    if (!is_file($path)) return;
    $stream = fopen($path, 'r');
    try {
        while (($line = fgets($stream)) !== false) yield json_decode($line, true, flags: JSON_THROW_ON_ERROR);
    } finally { fclose($stream); }
}

function instrumented(Census $census, string $root, array $project, ?array $before): array {
    if (!$before || array_filter($before, fn($r) => $r[0])) return [];
    try {
        foreach ($census->traceEdits as $i => $edits) {
            $file = $census->files[$i];
            $source = $census->texts[$file];
            usort($edits, fn($a, $b) => [$a[0], $a[1]] <=> [$b[0], $b[1]]);
            $modified = '';
            $at = 0;
            foreach ($edits as [$offset, , $insert]) {
                $modified .= substr($source, $at, $offset - $at) . $insert;
                $at = $offset;
            }
            file_put_contents($root . '/' . $file, $modified . substr($source, $at));
        }
        $after = runProgram($project, $root, true);
        if ($after !== $before) return [];
        return iterator_to_array(rows($root . '/.trace.jsonl'), false);
    } finally {
        foreach ($census->traceEdits as $i => $_) {
            $file = $census->files[$i];
            file_put_contents($root . '/' . $file, $census->texts[$file]);
        }
    }
}

function stan(Census $census, string $root): array {
    if (!$census->files) return [];
    $config = $root . '/.oracle.neon';
    $result = $root . '/.stan.jsonl';
    file_put_contents($config, "parameters:\n    customRulesetUsed: true\n    treatPhpDocTypesAsCertain: false\n    tmpDir: .phpstan\nrules:\n    - CodegraphReceiverRule\n");
    $files = array_map(fn($file) => './' . $file, $census->files);
    [$status, $out] = command([PHP_BINARY, '-d', 'memory_limit=768M', '/opt/tools/vendor/bin/phpstan', 'analyse', '--configuration=' . $config,
        '--autoload-file=' . __DIR__ . '/stan.php', '--no-progress', '--no-interaction', '--error-format=json', ...$files],
        $root, ['CODEGRAPH_PHP_STAN' => $result], 90);
    // An incomplete analyser run cannot establish an absence of competing types.
    if ($status > 1) return [];
    $report = json_decode($out, true);
    if (!is_array($report['files'] ?? null) || !empty($report['errors'])) return [];
    $files = array_flip($census->files);
    $found = [];
    foreach (rows($result) as [$file, $offset, $types]) {
        $file = substr($file, strlen($root) + 1);
        if (!isset($files[$file]) || isset($census->errors[$file]) || isset($report['files']['./' . $file])) continue;
        $key = $files[$file] . ':' . $offset;
        $types = $types === null ? null : array_map(fn($name) => $name === null ? null : Census::classKey($name), $types);
        if (array_key_exists($key, $found) && $found[$key] !== $types) $types = null;
        $found[$key] = $types;
    }
    return array_filter($found);
}
