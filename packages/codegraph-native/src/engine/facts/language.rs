//! The languages that the engine reads, and which of them belong together.

use crate::engine::rules::Rules;

/// The languages this engine owns. Each has one grammar and one lowering.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Language {
    Go,
    JavaScript,
    TypeScript,
    Tsx,
    Python,
    CSharp,
    Rust,
    Java,
    Kotlin,
}

/// Languages whose files can refer to each other. Shared code only compares families with each other. How one differs
/// from the rest is a question for its [`Rules`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Family {
    Go,
    Ecma,
    Python,
    CSharp,
    Rust,
    Jvm,
}

/// The grammar that also reads JSON with comments, by its id.
pub(crate) const JSON_GRAMMAR: &str = "js";

pub(crate) const LANGUAGES: [Language; 9] = [
    Language::Go,
    Language::JavaScript,
    Language::TypeScript,
    Language::Tsx,
    Language::Python,
    Language::CSharp,
    Language::Rust,
    Language::Java,
    Language::Kotlin,
];

impl Language {
    pub(crate) fn from_id(id: &str) -> Option<Self> {
        LANGUAGES.into_iter().find(|each| each.id() == id)
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::JavaScript => "js",
            Self::TypeScript => "ts",
            Self::Tsx => "tsx",
            Self::Python => "python",
            Self::CSharp => "csharp",
            Self::Rust => "rust",
            Self::Java => "java",
            Self::Kotlin => "kotlin",
        }
    }

    pub(crate) fn family(self) -> Family {
        match self {
            Self::Go => Family::Go,
            Self::JavaScript | Self::TypeScript | Self::Tsx => Family::Ecma,
            Self::Python => Family::Python,
            Self::CSharp => Family::CSharp,
            Self::Rust => Family::Rust,
            Self::Java | Self::Kotlin => Family::Jvm,
        }
    }

    pub(crate) fn rules(self) -> &'static Rules {
        match self {
            Self::Kotlin => &crate::engine::rules::jvm::KOTLIN,
            _ => self.family().rules(),
        }
    }
}
