//! Ruby in the engine.

mod above;
mod files;
mod lists;
mod methods;
mod names;
mod uses;
mod values;

use super::support::{ask, Fixture};

/// What the name behind `|` in each quote of `main.rb` means, in a project with these files besides.
fn check(others: &[(&str, &str)], main: &str, expected: &[(&str, &str)]) {
    let files: Vec<_> = others.iter().copied().chain([("main.rb", main)]).collect();
    let now = Fixture::new(&files).now();
    for (quote, meant) in expected {
        let found = ask(&now, "main.rb", main, quote).join(" and ");
        assert_eq!(found, *meant, "{quote}");
    }
}
