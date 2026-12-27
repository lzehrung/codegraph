<?php
$size = 1; // @def outer=$size
$grow = function (int $size) { // @def param=$size
    $more = $size + 1; // @goto param=$size @known-gap wrong_closure_parameter observed=outer
    return $more + $size; // @not-ref outer @known-gap wrong_closure_parameter observed=present
};
