//! The languages that the engine reads, and which of them belong together.

use crate::engine::rules::Rules;

/// The languages this engine owns. Each has one grammar and one lowering.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Language {
    Go,
    JavaScript,
    TypeScript,
    Tsx,
}

/// Languages whose files can refer to each other. Shared code only compares families with each other. How one differs
/// from the rest is a question for its [`Rules`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Family {
    Go,
    Ecma,
}

/// The grammar that also reads JSON with comments, by its id.
pub(crate) const JSON_GRAMMAR: &str = "js";

impl Language {
    pub(crate) fn from_id(id: &str) -> Option<Self> {
        match id {
            "go" => Some(Self::Go),
            "js" => Some(Self::JavaScript),
            "ts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            _ => None,
        }
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::JavaScript => "js",
            Self::TypeScript => "ts",
            Self::Tsx => "tsx",
        }
    }

    pub(crate) fn family(self) -> Family {
        match self {
            Self::Go => Family::Go,
            Self::JavaScript | Self::TypeScript | Self::Tsx => Family::Ecma,
        }
    }

    pub(crate) fn rules(self) -> &'static Rules {
        self.family().rules()
    }
}
