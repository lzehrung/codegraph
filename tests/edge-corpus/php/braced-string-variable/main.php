<?php
function describe(): string
{
    $tool = 'saw'; // @def tool=$tool
    return "a ${tool}"; // @ref tool @known-gap missing_dollar_brace_interpolation observed=none
}

function other(): string
{
    $tool = 'axe'; // @def decoy=$tool
    return "a {$tool}"; // @ref decoy @not-ref tool
}
