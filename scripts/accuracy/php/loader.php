<?php

declare(strict_types=1);

function codegraphLoader(string $root, array $project): void {
    if (!empty($GLOBALS['codegraphPhpLoaded'])) return;
    $GLOBALS['codegraphPhpLoaded'] = true;
    $profile = $project['profile'] ?? 'tools';
    if (!in_array($profile, ['tools', 'demo', 'password'], true)) throw new RuntimeException('Unknown PHP dependency profile');
    require_once "/opt/$profile/vendor/autoload.php";
    $loader = new Composer\Autoload\ClassLoader();
    $manifest = is_file($root . '/composer.json') ? json_decode(file_get_contents($root . '/composer.json'), true, flags: JSON_THROW_ON_ERROR) : [];
    foreach (['autoload', 'autoload-dev'] as $field) {
        $rules = $manifest[$field] ?? [];
        foreach ($rules['psr-4'] ?? [] as $prefix => $dirs) {
            $loader->addPsr4($prefix, array_map(fn($p) => $root . '/' . $p, (array)$dirs));
        }
        foreach ($rules['psr-0'] ?? [] as $prefix => $dirs) {
            $loader->add($prefix, array_map(fn($p) => $root . '/' . $p, (array)$dirs));
        }
    }
    $loader->register(true);
    foreach (['autoload', 'autoload-dev'] as $field) {
        foreach ($manifest[$field]['files'] ?? [] as $file) require_once $root . '/' . $file;
    }
}

if (($config = getenv('CODEGRAPH_PHP_CONFIG')) && is_file($config)) {
    codegraphLoader(getcwd(), json_decode(file_get_contents($config), true, flags: JSON_THROW_ON_ERROR));
}
