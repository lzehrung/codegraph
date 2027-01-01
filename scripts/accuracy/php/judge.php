<?php

declare(strict_types=1);

require '/opt/tools/vendor/autoload.php';
require __DIR__ . '/census.php';
require __DIR__ . '/model.php';
require __DIR__ . '/runner.php';
require __DIR__ . '/renames.php';

function collect(array $project, string $root, bool $useStan = true, bool $execute = true): array {
    $census = new Census($project['files']);
    $execution = $execute ? runProgram($project, $root) : null;
    $observations = instrumented($census, $root, $project, $execution);
    if (is_file($root . '/.trace.jsonl')) unlink($root . '/.trace.jsonl');
    $profile = $project['profile'] ?? 'tools';
    $static = $observations && $useStan && !str_starts_with($project['id'], 'program-') ? stan($census, $root, $observations) : [];
    return [(new Model($census, $observations, $static, $root, $profile))->answers($execution, $project['expected'] ?? null), $execution];
}

$request = json_decode(file_get_contents('request.json'), true, flags: JSON_THROW_ON_ERROR);
$result = [];
foreach ($request['projects'] as $i => $project) {
    $root = '/work/php-' . $i;
    install($root, $project);
    try {
        [$before, $execution] = collect($project, $root);
        $result[] = match ($request['action']) {
            'answers' => $before,
            'rename' => verifyRenames($project, $root, $before, $execution),
            default => throw new RuntimeException('Unknown PHP judge action'),
        };
    } finally {
        removeTree($root);
    }
}
$tools = ['versions' => 'PHP ' . PHP_VERSION . ' / PHP-Parser ' . Composer\InstalledVersions::getPrettyVersion('nikic/php-parser') . ' / PHPStan ' . Composer\InstalledVersions::getPrettyVersion('phpstan/phpstan')];
echo json_encode(compact('tools', 'result'), JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR), "\n";
