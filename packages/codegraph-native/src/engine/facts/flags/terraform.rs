//! Declaration marks that only Terraform reads. Each says which block declares it.
own_flags! {
    VARIABLE = 0 => variable,
    LOCAL = 1 => local,
    OUTPUT = 2 => output,
    MODULE = 3 => module,
    CHECK = 4 => check,
    RESOURCE = 5 => resource,
    DATA = 6 => data,
    EPHEMERAL = 7 => ephemeral,
    ACTION = 8 => action,
}
